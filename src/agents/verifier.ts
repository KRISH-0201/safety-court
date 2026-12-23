import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FixAttemptResult, NormalizedIssue, VerificationResult } from "../types.js";
import type { SonarIntegration } from "../integrations/sonar.js";
import type { CheckpointManager } from "../workflow/checkpoint.js";
import type { FailureMemoryStore } from "../memory/failure-memory.js";
import type { SafetyCourtLogger } from "../utils/logger.js";
import { getWorktreeDiff } from "../utils/git-worktree.js";

const execFileAsync = promisify(execFile);

export interface VerifierAgentDeps {
  readonly sonar: SonarIntegration;
  readonly checkpoint: CheckpointManager;
  readonly failureMemory: FailureMemoryStore;
  readonly logger: SafetyCourtLogger;
  readonly testTimeoutMs?: number;
}

interface CommandCheckOutput {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly output: string;
}

const FORBIDDEN_CHANGED_PATH_PATTERN = /(^\.env|package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$)/i;

async function runWorktreeCheck(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number
): Promise<CommandCheckOutput> {
  const isWin = process.platform === "win32";
  const exe = isWin ? "cmd.exe" : command;
  const exeArgs = isWin ? ["/d", "/s", "/c", command, ...args] : [...args];
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Prevent Node's outer `node --test` runner from skipping nested `node --test` runs.
  delete env.NODE_TEST_CONTEXT;
  try {
    const { stdout, stderr } = await execFileAsync(exe, exeArgs, {
      cwd,
      env,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    return { ok: true, output: [stdout, stderr].filter(Boolean).join("\n").trim() };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: [err.stdout, err.stderr, err.message].filter(Boolean).join("\n").trim()
    };
  }
}

/**
 * Verifier Agent:
 * - Verifies actual Git diff exists and stays within safe bounds
 * - Checks TypeScript compilation where applicable (`tsconfig.json` present)
 * - Runs project tests (`npm test` / `node --test`)
 * - Re-scans via SonarQube integration (mock check in dry-run, live API in live mode)
 * - Rejects failed or incomplete verification
 */
export class VerifierAgent {
  private readonly deps: VerifierAgentDeps;

  constructor(deps: VerifierAgentDeps) {
    this.deps = deps;
  }

  async verifyFix(issue: NormalizedIssue, fixResult: FixAttemptResult): Promise<VerificationResult> {
    const worktreePath = fixResult.worktreePath;
    const timeoutMs = this.deps.testTimeoutMs ?? 60_000;
    const failureReasons: string[] = [];

    // 1. Check Git diff inside isolated worktree
    const diff = await getWorktreeDiff(worktreePath, fixResult.branchName ? "HEAD" : "main");
    // Compare against base branch if worktree already has commits or working tree edits
    const baseDiff = await getWorktreeDiff(worktreePath, (await this.resolveBaseBranch(issue.id)) ?? "main");
    const effectiveChangedFiles = baseDiff.changedFiles.length > 0 ? baseDiff.changedFiles : diff.changedFiles;
    const diffPresent = baseDiff.hasChanges || diff.hasChanges;

    if (!diffPresent || effectiveChangedFiles.length === 0) {
      failureReasons.push("No Git diff found in worktree; refusing unverified fix.");
    }

    const forbiddenFiles = effectiveChangedFiles.filter((file) => FORBIDDEN_CHANGED_PATH_PATTERN.test(file));
    if (forbiddenFiles.length > 0) {
      failureReasons.push(`Fix modified protected files: ${forbiddenFiles.join(", ")}`);
    }

    // 2. TypeScript compilation check when tsconfig.json exists
    let typecheckPassed = true;
    let typecheckOutput = "Skipped (no tsconfig.json in target repository).";
    if (existsSync(path.join(worktreePath, "tsconfig.json"))) {
      const tscRes = await runWorktreeCheck("npx", ["tsc", "--noEmit"], worktreePath, timeoutMs);
      typecheckPassed = tscRes.ok;
      typecheckOutput = tscRes.output || (tscRes.ok ? "tsc --noEmit passed" : "tsc --noEmit failed");
      if (!typecheckPassed) {
        failureReasons.push("TypeScript compilation failed.");
      }
    }

    // 3. Project tests
    let testsPassed = false;
    let testOutput = "";
    const pkgPath = path.join(worktreePath, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      const testScript = pkg.scripts?.test;
      if (testScript && !testScript.includes("no test specified")) {
        const testRes = await runWorktreeCheck("npm", ["test"], worktreePath, timeoutMs);
        testsPassed = testRes.ok;
        testOutput = testRes.output;
        if (!testsPassed) {
          failureReasons.push("Project test suite failed.");
        }
      } else {
        failureReasons.push("Target repository has no configured test script; incomplete verification rejected.");
        testOutput = "No configured npm test script.";
      }
    } else {
      failureReasons.push("Target repository has no package.json test runner; incomplete verification rejected.");
      testOutput = "Missing package.json.";
    }

    // 4. SonarQube re-scan / rule resolution verification
    const sonarRescan = await this.deps.sonar.rescanIssue(issue, worktreePath);
    if (!sonarRescan.passed) {
      failureReasons.push(sonarRescan.detail);
    }

    const passed =
      diffPresent &&
      forbiddenFiles.length === 0 &&
      typecheckPassed &&
      testsPassed &&
      sonarRescan.targetResolved &&
      sonarRescan.passed;

    const result: VerificationResult = {
      issueId: issue.id,
      passed,
      testsPassed,
      typecheckPassed,
      diffPresent,
      targetIssueResolved: sonarRescan.targetResolved,
      sonarRescanPassed: sonarRescan.passed,
      sonarRescanMode: sonarRescan.mode,
      changedFiles: effectiveChangedFiles,
      diffSummary: baseDiff.stat || diff.stat,
      testOutput: testOutput.slice(0, 4000),
      typecheckOutput: typecheckOutput.slice(0, 2000),
      failureReasons,
      verifiedAt: new Date().toISOString()
    };

    this.deps.checkpoint.recordVerification(issue.id, result);

    if (!passed) {
      await this.deps.failureMemory.recordFailure({
        issueId: issue.id,
        rule: issue.rule,
        filePath: issue.filePath,
        stage: "verifier",
        attempt: fixResult.attempt,
        error: failureReasons.join("; ")
      });
    } else {
      await this.deps.failureMemory.recordSuccess({
        issueId: issue.id,
        rule: issue.rule,
        filePath: issue.filePath,
        stage: "verifier",
        summary: `Verified fix for ${issue.rule} in ${issue.filePath} (${effectiveChangedFiles.length} file changed)`
      });
    }

    this.deps.logger.info("VerifierAgent", `Verification ${passed ? "PASSED" : "FAILED"} for ${issue.sonarKey}`, {
      issueId: issue.id,
      passed,
      testsPassed,
      typecheckPassed,
      diffPresent,
      sonarRescanMode: sonarRescan.mode,
      sonarRescanPassed: sonarRescan.passed,
      failureReasons
    });

    return result;
  }

  private async resolveBaseBranch(issueId: string): Promise<string | undefined> {
    try {
      return this.deps.checkpoint.getState().baseBranch;
    } catch {
      void issueId;
      return undefined;
    }
  }
}
