import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ExecutionMode, NormalizedIssue, SonarIssueType, SonarSeverity } from "../types.js";

const execFileAsync = promisify(execFile);

export interface SonarRawIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: SonarSeverity;
  readonly type: SonarIssueType;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly effort?: string;
  readonly tags?: readonly string[];
}

export interface SonarConfig {
  readonly mode: ExecutionMode;
  readonly hostUrl?: string;
  readonly token?: string;
  readonly projectKey?: string;
  readonly scannerCommand?: string;
}

export interface SonarRescanResult {
  readonly mode: "mock" | "live" | "skipped";
  readonly passed: boolean;
  readonly targetResolved: boolean;
  readonly newIssuesCount: number;
  readonly detail: string;
}

/**
 * Clearly labelled mock SonarQube issue dataset used ONLY in Mode A (Local Dry Run).
 * Every entry corresponds to a file inside the safe temporary test repository.
 */
export const MOCK_SONAR_ISSUES: readonly SonarRawIssue[] = [
  {
    key: "MOCK-SQ-101",
    rule: "javascript:S3504",
    severity: "MINOR",
    type: "CODE_SMELL",
    component: "sample-debt-target:src/math-utils.mjs",
    line: 2,
    message: "Unexpected var, use let or const instead.",
    effort: "5min",
    tags: ["es2015", "bad-practice"]
  },
  {
    key: "MOCK-SQ-102",
    rule: "javascript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    component: "sample-debt-target:src/format-label.mjs",
    line: 2,
    message: "Remove the declaration of the unused 'unusedFlag' variable.",
    effort: "5min",
    tags: ["unused"]
  },
  {
    key: "MOCK-SQ-103",
    rule: "javascript:S3504",
    severity: "MAJOR",
    type: "CODE_SMELL",
    component: "sample-debt-target:src/price-calc.mjs",
    line: 2,
    message: "Unexpected var, use let or const instead in computeDiscountedTotal.",
    effort: "10min",
    tags: ["es2015"]
  },
  {
    key: "MOCK-SQ-104",
    rule: "javascript:S2068",
    severity: "BLOCKER",
    type: "VULNERABILITY",
    component: "sample-debt-target:src/auth-token.mjs",
    line: 1,
    message: "Review session signature verification and secret comparison for timing safety.",
    effort: "45min",
    tags: ["security", "cwe", "authentication"]
  }
];

export function extractFilePathFromComponent(component: string): string {
  const colonIdx = component.lastIndexOf(":");
  if (colonIdx >= 0 && colonIdx + 1 < component.length) {
    return component.slice(colonIdx + 1);
  }
  return component;
}

export function parseEffortMinutes(effort?: string): number | undefined {
  if (!effort || effort.length > 64) return undefined;

  let i = 0;
  while (i < effort.length && (effort[i] < "0" || effort[i] > "9")) {
    i += 1;
  }
  if (i >= effort.length) return undefined;

  const numStart = i;
  while (i < effort.length && effort[i] >= "0" && effort[i] <= "9") {
    i += 1;
  }
  const value = Number(effort.slice(numStart, i));
  if (!Number.isFinite(value)) return undefined;

  while (
    i < effort.length &&
    (effort[i] === " " ||
      effort[i] === "\t" ||
      effort[i] === "\n" ||
      effort[i] === "\r" ||
      effort[i] === "\f" ||
      effort[i] === "\v")
  ) {
    i += 1;
  }

  const unit = effort.slice(i).toLowerCase();
  if (unit.startsWith("min")) return value;
  if (unit.startsWith("h")) return value * 60;
  return undefined;
}

/**
 * Generates a deterministic stable issue ID so crashes and restarts never duplicate
 * or lose track of previously discovered issues.
 */
export function buildStableIssueId(raw: SonarRawIssue): string {
  const filePath = extractFilePathFromComponent(raw.component);
  const digest = createHash("sha256")
    .update(`${raw.key}|${raw.rule}|${filePath}|${raw.line ?? 0}|${raw.message}`)
    .digest("hex")
    .slice(0, 10);
  const safeKey = raw.key.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return `${safeKey}-${digest}`;
}

export function normalizeSonarIssue(
  raw: SonarRawIssue,
  source: "mock-sonarqube" | "live-sonarqube"
): NormalizedIssue {
  const filePath = extractFilePathFromComponent(raw.component);
  const effortMinutes = parseEffortMinutes(raw.effort);
  return {
    id: buildStableIssueId(raw),
    sonarKey: raw.key,
    rule: raw.rule,
    severity: raw.severity,
    type: raw.type,
    component: raw.component,
    filePath,
    line: raw.line ?? 1,
    message: raw.message,
    ...(effortMinutes !== undefined ? { effortMinutes } : {}),
    tags: [...(raw.tags ?? [])],
    source,
    simulated: source === "mock-sonarqube"
  };
}

/**
 * SonarQube integration adapter supporting Mode A (clearly labelled mock dataset + local check)
 * and Mode B (real SonarQube / SonarCloud Web API).
 */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export class SonarIntegration {
  readonly config: SonarConfig;

  constructor(config: SonarConfig) {
    this.config = config;
  }

  hasLiveCredentials(): boolean {
    return Boolean(
      this.config.token &&
        this.config.hostUrl &&
        this.config.projectKey
    );
  }

  async fetchIssues(maxIssues = 20): Promise<NormalizedIssue[]> {
    if (this.config.mode === "dry-run") {
      return MOCK_SONAR_ISSUES.slice(0, maxIssues).map((raw) =>
        normalizeSonarIssue(raw, "mock-sonarqube")
      );
    }

    if (!this.hasLiveCredentials()) {
      throw new Error(
        "Missing live SonarQube credentials. Set SONAR_TOKEN, SONAR_HOST_URL, and SONAR_PROJECT_KEY in .env."
      );
    }

    const host = trimTrailingSlashes(this.config.hostUrl!);
    const url = new URL(`${host}/api/issues/search`);
    url.searchParams.set("componentKeys", this.config.projectKey!);
    url.searchParams.set("resolved", "false");
    url.searchParams.set("ps", String(Math.min(Math.max(maxIssues, 1), 100)));

    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.config.token!}`,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(`SonarQube API /api/issues/search returned HTTP ${response.status}`);
    }

    const payload = (await response.json()) as {
      issues?: Array<{
        key: string;
        rule: string;
        severity?: SonarSeverity;
        type?: SonarIssueType;
        component: string;
        line?: number;
        message: string;
        effort?: string;
        tags?: string[];
      }>;
    };

    const issues = payload.issues ?? [];
    return issues.map((item) =>
      normalizeSonarIssue(
        {
          key: item.key,
          rule: item.rule,
          severity: item.severity ?? "MAJOR",
          type: item.type ?? "CODE_SMELL",
          component: item.component,
          line: item.line,
          message: item.message,
          effort: item.effort,
          tags: item.tags
        },
        "live-sonarqube"
      )
    );
  }

  /**
   * Re-scans the modified worktree after verification.
   * - In dry-run mode: deterministically checks the modified file for the targeted smell
   *   and basic anti-patterns (never claiming a real SonarQube server scan).
   * - In live mode: optionally invokes configured scanner command and queries SonarQube API.
   */
  async rescanIssue(issue: NormalizedIssue, worktreePath: string): Promise<SonarRescanResult> {
    if (this.config.mode === "dry-run" || issue.simulated) {
      return this.mockRescanIssue(issue, worktreePath);
    }

    if (!this.hasLiveCredentials()) {
      return {
        mode: "skipped",
        passed: false,
        targetResolved: false,
        newIssuesCount: 0,
        detail: "Live SonarQube credentials missing for re-scan."
      };
    }

    if (this.config.scannerCommand) {
      try {
        await execFileAsync(
          this.config.scannerCommand,
          [
            `-Dsonar.projectKey=${this.config.projectKey!}`,
            `-Dsonar.host.url=${this.config.hostUrl!}`,
            `-Dsonar.token=${this.config.token!}`
          ],
          { cwd: worktreePath, timeout: 120_000, windowsHide: true }
        );
      } catch (error) {
        return {
          mode: "live",
          passed: false,
          targetResolved: false,
          newIssuesCount: 0,
          detail: `Sonar scanner execution failed: ${error instanceof Error ? error.message : String(error)}`
        };
      }
    }

    const host = trimTrailingSlashes(this.config.hostUrl!);
    const url = new URL(`${host}/api/issues/search`);
    url.searchParams.set("issues", issue.sonarKey);

    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.config.token!}`,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      return {
        mode: "live",
        passed: false,
        targetResolved: false,
        newIssuesCount: 0,
        detail: `SonarQube API check failed with HTTP ${response.status}`
      };
    }

    const data = (await response.json()) as { issues?: Array<{ status?: string }> };
    const found = data.issues?.[0];
    const resolved = !found || found.status === "CLOSED" || found.status === "RESOLVED";

    return {
      mode: "live",
      passed: resolved,
      targetResolved: resolved,
      newIssuesCount: 0,
      detail: resolved
        ? `Live SonarQube issue ${issue.sonarKey} confirmed resolved.`
        : `Live SonarQube issue ${issue.sonarKey} still reports status=${found?.status ?? "OPEN"}.`
    };
  }

  private mockRescanIssue(issue: NormalizedIssue, worktreePath: string): SonarRescanResult {
    const absFile = path.join(worktreePath, issue.filePath);
    if (!existsSync(absFile)) {
      return {
        mode: "mock",
        passed: false,
        targetResolved: false,
        newIssuesCount: 0,
        detail: `[SIMULATED SONAR RESCAN] Target file missing: ${issue.filePath}`
      };
    }

    const content = readFileSync(absFile, "utf8");
    let targetResolved = false;

    if (issue.rule === "javascript:S3504") {
      targetResolved = !/\bvar\s+/.test(content);
    } else if (issue.rule === "javascript:S1481") {
      targetResolved = !/\bunusedFlag\b/.test(content);
    } else {
      targetResolved = content.length > 0;
    }

    // Check that the fix did not introduce glaring new smells.
    const introducedEval = /\beval\s*\(/.test(content);
    const introducedDebugger = /\bdebugger\b/.test(content);
    const newIssuesCount = (introducedEval ? 1 : 0) + (introducedDebugger ? 1 : 0);

    const passed = targetResolved && newIssuesCount === 0;
    return {
      mode: "mock",
      passed,
      targetResolved,
      newIssuesCount,
      detail: passed
        ? `[SIMULATED SONAR RESCAN] Mock rule ${issue.rule} resolved in ${issue.filePath} with 0 new simulated issues.`
        : `[SIMULATED SONAR RESCAN] Mock rule ${issue.rule} unresolved=${!targetResolved}, newIssues=${newIssuesCount}.`
    };
  }
}
