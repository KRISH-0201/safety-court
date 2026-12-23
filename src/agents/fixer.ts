import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FixAttemptResult, IssueCheckpointRecord, NormalizedIssue } from "../types.js";
import type { CheckpointManager } from "../workflow/checkpoint.js";
import type { FailureMemoryStore } from "../memory/failure-memory.js";
import { redactSecrets, type SafetyCourtLogger } from "../utils/logger.js";
import { createIssueWorktree } from "../utils/git-worktree.js";
import { invokeTirionFixer, parseTirionResultJson } from "../integrations/tirion.js";

export interface FixerAgentDeps {
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly worktreesDir: string;
  readonly checkpoint: CheckpointManager;
  readonly failureMemory: FailureMemoryStore;
  readonly logger: SafetyCourtLogger;
  readonly tirionCommand?: string;
  readonly tirionTimeoutMs?: number;
  readonly tirionHomeDir?: string;
  readonly ollamaModel?: string;
  readonly forceMockFixer?: boolean;
  readonly allowMockFallback?: boolean;
  readonly simulateBrokenFixForIssueKeys?: readonly string[];
}

/**
 * Reads a bounded window around the reported line in the target file so Tirion
 * receives only the specific issue and minimal repository context.
 */
export function readBoundedFileContext(worktreePath: string, filePath: string, targetLine: number, radius = 25): string {
  const absPath = path.join(worktreePath, filePath);
  if (!existsSync(absPath)) {
    return "(file not found in worktree)";
  }
  const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
  const start = Math.max(0, targetLine - 1 - radius);
  const end = Math.min(lines.length, targetLine - 1 + radius + 1);
  return lines
    .slice(start, end)
    .map((line, idx) => `${start + idx + 1}: ${line}`)
    .join("\n");
}

export function buildControlledFixPrompt(params: {
  readonly issue: NormalizedIssue;
  readonly fileExcerpt: string;
  readonly recalledLessons: readonly string[];
}): string {
  const lessonSection =
    params.recalledLessons.length > 0
      ? `\nPrior failure lessons to avoid repeating:\n- ${params.recalledLessons.join("\n- ")}\n`
      : "";

  return [
    "Fix ONLY the single technical debt issue described below. Do not refactor unrelated files.",
    `Sonar Key: ${params.issue.sonarKey}`,
    `Rule: ${params.issue.rule}`,
    `Severity: ${params.issue.severity}`,
    `File: ${params.issue.filePath}:${params.issue.line}`,
    `Message: ${params.issue.message}`,
    lessonSection,
    "Relevant file excerpt:",
    "```",
    params.fileExcerpt,
    "```",
    "Requirements:",
    "- Make the smallest safe change that resolves the issue.",
    "- Preserve existing functionality and keep all tests passing.",
    "- Do not modify unrelated files or add secrets."
  ].join("\n");
}

/**
 * Fixer Agent:
 * - Creates an isolated Git worktree per issue (never edits main directly)
 * - Recalls past failure lessons from Omega FailureMemoryStore
 * - Invokes Tirion CLI (or mock fixer in dry-run/fallback) with bounded context and timeout
 * - Captures stdout, stderr, exit code, and actual Git diff
 * - Enforces max 2 attempts per issue via CheckpointManager
 */
export class FixerAgent {
  private readonly deps: FixerAgentDeps;

  constructor(deps: FixerAgentDeps) {
    this.deps = deps;
  }

  async fixIssue(record: IssueCheckpointRecord): Promise<FixAttemptResult> {
    const issue = record.issue;
    if (!this.deps.checkpoint.canAttemptFix(issue.id)) {
      throw new Error(`Issue ${issue.id} has exhausted fix attempts or is already terminal (${record.status}).`);
    }

    const attempt = record.attempts + 1;
    const worktree = await createIssueWorktree({
      repoPath: this.deps.repoPath,
      worktreesDir: this.deps.worktreesDir,
      issueId: issue.id,
      baseBranch: this.deps.baseBranch,
      attempt
    });

    this.deps.logger.info("FixerAgent", "Created isolated Git worktree for issue remediation.", {
      issueId: issue.id,
      attempt,
      worktreePath: worktree.worktreePath,
      branchName: worktree.branchName
    });

    const memories = await this.deps.failureMemory.recallLessons(`${issue.rule} ${issue.filePath}`, 3);
    const recalledLessons = memories.map((m) => m.record.content);
    const excerpt = readBoundedFileContext(worktree.worktreePath, issue.filePath, issue.line);
    const prompt = buildControlledFixPrompt({
      issue,
      fileExcerpt: excerpt,
      recalledLessons
    });

    const result = await invokeTirionFixer({
      command: this.deps.tirionCommand,
      worktreePath: worktree.worktreePath,
      branchName: worktree.branchName,
      baseBranch: this.deps.baseBranch,
      issue,
      prompt,
      timeoutMs: this.deps.tirionTimeoutMs,
      attempt,
      ollamaModel: this.deps.ollamaModel,
      tirionHomeDir: this.deps.tirionHomeDir,
      forceMock: this.deps.forceMockFixer,
      allowMockFallback: this.deps.allowMockFallback,
      simulateBrokenFixForIssueKeys: this.deps.simulateBrokenFixForIssueKeys
    });

    this.deps.checkpoint.recordFixAttempt(issue.id, result);

    if (!result.success) {
      await this.deps.failureMemory.recordFailure({
        issueId: issue.id,
        rule: issue.rule,
        filePath: issue.filePath,
        stage: "fixer",
        attempt,
        error: result.error ?? `Fix attempt failed with exitCode=${result.exitCode}`
      });
    }

    const parsedTirion =
      result.engine === "tirion-cli" ? parseTirionResultJson(result.stdout) : undefined;
    const redactedStderrPreview =
      !result.success && result.stderr
        ? redactSecrets(result.stderr.replace(/\s+/g, " ").trim()).slice(0, 400)
        : undefined;

    this.deps.logger.info("FixerAgent", "Completed fix attempt.", {
      issueId: issue.id,
      attempt,
      engine: result.engine,
      simulated: result.simulated,
      success: result.success,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      changedFiles: result.changedFiles,
      durationMs: result.durationMs,
      ...(result.error ? { error: result.error } : {}),
      ...(parsedTirion
        ? {
            tirionSessionId: parsedTirion.sessionId,
            tirionStopReason: parsedTirion.stopReason,
            tirionExitClassification: parsedTirion.exitClassification,
            tirionToolCalls: parsedTirion.toolCalls,
            ...( !result.success && parsedTirion.finalTextPreview
              ? { tirionFinalTextPreview: parsedTirion.finalTextPreview }
              : {})
          }
        : {}),
      ...(redactedStderrPreview ? { stderrPreview: redactedStderrPreview } : {})
    });

    return result;
  }
}
