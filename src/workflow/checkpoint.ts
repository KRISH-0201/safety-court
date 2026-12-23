import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import {
  CorruptStoreFileError,
  FileWorkflowRunStore,
  createWorkflowCheckpointer,
  readJsonFileOrQuarantine,
  writeFileAtomicSync,
  type WorkflowCheckpointer
} from "@future-agi/omega-core";
import type {
  ExecutionMode,
  FixAttemptResult,
  IssueCheckpointRecord,
  IssueWorkflowStatus,
  JudgeDecision,
  NormalizedIssue,
  PullRequestResult,
  RunCheckpointState,
  VerificationResult
} from "../types.js";

export const DEFAULT_MAX_FIX_ATTEMPTS = 2;

export const TERMINAL_ISSUE_STATUSES: ReadonlySet<IssueWorkflowStatus> = new Set([
  "skipped",
  "pr_opened",
  "reverted",
  "failed"
]);

export interface CheckpointStoreOptions {
  readonly stateFilePath?: string;
  readonly workflowRunsPath?: string;
  readonly omegaHomeDir?: string;
}

/**
 * Atomic, crash-safe checkpoint persistence backed by `@future-agi/omega-core`
 * atomic JSON file primitives (`writeFileAtomicSync`, `readJsonFileOrQuarantine`)
 * and `FileWorkflowRunStore` + `createWorkflowCheckpointer`.
 */
export class CheckpointManager {
  readonly stateFilePath: string;
  readonly workflowRunsPath: string;
  readonly workflowRunStore: FileWorkflowRunStore;
  readonly workflowCheckpointer: WorkflowCheckpointer;
  private state: RunCheckpointState | undefined;

  constructor(options: CheckpointStoreOptions = {}) {
    this.stateFilePath = path.resolve(options.stateFilePath ?? path.join("state", "checkpoint.json"));
    this.workflowRunsPath = path.resolve(options.workflowRunsPath ?? path.join("state", "omega-workflow-runs.json"));
    const omegaHome = path.resolve(
      options.omegaHomeDir ?? path.join(path.dirname(this.workflowRunsPath), "omega-home")
    );
    mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
    mkdirSync(path.dirname(this.workflowRunsPath), { recursive: true });
    mkdirSync(omegaHome, { recursive: true });
    process.env.OMEGA_HOME = omegaHome;
    ensureOmegaStoreKeyFile(omegaHome);
    this.workflowRunStore = new FileWorkflowRunStore(this.workflowRunsPath);
    this.workflowCheckpointer = createWorkflowCheckpointer({
      store: this.workflowRunStore,
      durability: "sync"
    });
  }

  /**
   * Loads an existing checkpoint state from disk, quarantining corrupted JSON files
   * instead of silently losing evidence.
   */
  load(): RunCheckpointState | undefined {
    if (!existsSync(this.stateFilePath)) {
      this.state = undefined;
      return undefined;
    }
    try {
      const parsed = readJsonFileOrQuarantine(this.stateFilePath);
      if (parsed && typeof parsed === "object") {
        this.state = parsed as RunCheckpointState;
        return this.state;
      }
      return undefined;
    } catch (error) {
      if (error instanceof CorruptStoreFileError) {
        this.state = undefined;
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Starts a fresh checkpoint or resumes an unfinished one when `resume` is true.
   */
  initOrResume(params: {
    readonly runId: string;
    readonly mode: ExecutionMode;
    readonly repoPath: string;
    readonly baseBranch: string;
    readonly resume?: boolean;
  }): { readonly state: RunCheckpointState; readonly resumed: boolean } {
    const existing = params.resume !== false ? this.load() : undefined;
    if (existing && !existing.completed) {
      const resumedState: RunCheckpointState = {
        ...existing,
        interrupted: false,
        crashSimulated: false,
        updatedAt: new Date().toISOString()
      };
      this.state = resumedState;
      this.save();
      return { state: resumedState, resumed: true };
    }

    const now = new Date().toISOString();
    const fresh: RunCheckpointState = {
      runId: params.runId,
      mode: params.mode,
      repoPath: params.repoPath,
      baseBranch: params.baseBranch,
      startedAt: now,
      updatedAt: now,
      completed: false,
      interrupted: false,
      scoutCompleted: false,
      issues: {}
    };
    this.state = fresh;
    this.save();
    return { state: fresh, resumed: false };
  }

  getState(): RunCheckpointState {
    if (!this.state) {
      throw new Error("Checkpoint state has not been initialized.");
    }
    return this.state;
  }

  /** Atomically writes the current checkpoint state using temp + fsync + rename. */
  save(): void {
    if (!this.state) return;
    const updated: RunCheckpointState = {
      ...this.state,
      updatedAt: new Date().toISOString()
    };
    this.state = updated;
    writeFileAtomicSync(this.stateFilePath, `${JSON.stringify(updated, null, 2)}\n`);
  }

  markScoutCompleted(issues: readonly NormalizedIssue[]): void {
    const current = this.getState();
    const nextIssues: Record<string, IssueCheckpointRecord> = { ...current.issues };
    const now = new Date().toISOString();

    for (const issue of issues) {
      if (nextIssues[issue.id]) {
        // Never overwrite already-progressed issue state during resume.
        continue;
      }
      nextIssues[issue.id] = {
        issue,
        status: "scouted",
        attempts: 0,
        maxAttempts: DEFAULT_MAX_FIX_ATTEMPTS,
        updatedAt: now,
        history: [
          {
            status: "scouted",
            timestamp: now,
            detail: `Discovered ${issue.severity} ${issue.type} at ${issue.filePath}:${issue.line} (${issue.source})`
          }
        ]
      };
    }

    this.state = {
      ...current,
      scoutCompleted: true,
      issues: nextIssues
    };
    this.save();
  }

  getIssueRecord(issueId: string): IssueCheckpointRecord | undefined {
    return this.getState().issues[issueId];
  }

  listIssueRecords(): IssueCheckpointRecord[] {
    return Object.values(this.getState().issues);
  }

  isIssueTerminal(issueId: string): boolean {
    const record = this.getIssueRecord(issueId);
    return record ? TERMINAL_ISSUE_STATUSES.has(record.status) : false;
  }

  hasOpenedPr(issueId: string): boolean {
    const record = this.getIssueRecord(issueId);
    return Boolean(record && (record.status === "pr_opened" || record.pullRequest?.opened === true));
  }

  canAttemptFix(issueId: string): boolean {
    const record = this.getIssueRecord(issueId);
    if (!record) return false;
    if (this.isIssueTerminal(issueId)) return false;
    return record.attempts < record.maxAttempts;
  }

  recordJudgeDecision(issueId: string, decision: JudgeDecision): IssueCheckpointRecord {
    const status: IssueWorkflowStatus = decision.decision === "skip" ? "skipped" : "scored";
    return this.updateIssue(issueId, (prev) => ({
      ...prev,
      status,
      judge: decision,
      history: [
        ...prev.history,
        {
          status,
          timestamp: decision.evaluatedAt,
          detail: `${decision.decision.toUpperCase()} (risk=${decision.riskScore}, priority=${decision.priorityScore}): ${decision.explanation}`
        }
      ]
    }));
  }

  recordFixAttempt(issueId: string, fixResult: FixAttemptResult): IssueCheckpointRecord {
    const now = new Date().toISOString();
    return this.updateIssue(issueId, (prev) => {
      const nextStatus: IssueWorkflowStatus = fixResult.success
        ? "fixed"
        : prev.attempts + 1 >= prev.maxAttempts
          ? "failed"
          : prev.status;

      return {
        ...prev,
        status: nextStatus,
        attempts: prev.attempts + 1,
        lastFix: fixResult,
        lastError: fixResult.error ?? (fixResult.success ? undefined : `Fixer exited with code ${fixResult.exitCode}`),
        history: [
          ...prev.history,
          {
            status: nextStatus,
            timestamp: now,
            detail: fixResult.success
              ? `Fix attempt ${fixResult.attempt} succeeded via ${fixResult.engine} (${fixResult.changedFiles.length} files changed)`
              : `Fix attempt ${fixResult.attempt} failed via ${fixResult.engine}: ${fixResult.error ?? fixResult.stderr.slice(0, 140)}`
          }
        ]
      };
    });
  }

  recordVerification(issueId: string, verification: VerificationResult): IssueCheckpointRecord {
    return this.updateIssue(issueId, (prev) => {
      const nextStatus: IssueWorkflowStatus = verification.passed ? "verified" : prev.status;
      return {
        ...prev,
        status: nextStatus,
        verification,
        lastError: verification.passed ? undefined : verification.failureReasons.join("; "),
        history: [
          ...prev.history,
          {
            status: nextStatus,
            timestamp: verification.verifiedAt,
            detail: verification.passed
              ? `Verification passed (tests=${verification.testsPassed}, ts=${verification.typecheckPassed}, diff=${verification.diffPresent})`
              : `Verification failed: ${verification.failureReasons.join("; ")}`
          }
        ]
      };
    });
  }

  recordPullRequest(issueId: string, pr: PullRequestResult): IssueCheckpointRecord {
    if (this.hasOpenedPr(issueId)) {
      throw new Error(`Duplicate PR creation blocked for issue ${issueId}`);
    }
    return this.updateIssue(issueId, (prev) => {
      const nextStatus: IssueWorkflowStatus = pr.opened ? "pr_opened" : "failed";
      return {
        ...prev,
        status: nextStatus,
        pullRequest: pr,
        lastError: pr.opened ? undefined : pr.blockedReason ?? "PR creation blocked",
        history: [
          ...prev.history,
          {
            status: nextStatus,
            timestamp: pr.createdAt,
            detail: pr.opened
              ? `${pr.simulated ? "[SIMULATED] " : ""}PR opened on ${pr.branch}: ${pr.url ?? pr.title}`
              : `PR blocked: ${pr.blockedReason ?? "unknown reason"}`
          }
        ]
      };
    });
  }

  recordReverted(issueId: string, reason: string, finalFailed = false): IssueCheckpointRecord {
    const now = new Date().toISOString();
    const targetStatus: IssueWorkflowStatus = finalFailed ? "failed" : "reverted";
    return this.updateIssue(issueId, (prev) => ({
      ...prev,
      status: targetStatus,
      revertReason: reason,
      lastError: reason,
      history: [
        ...prev.history,
        {
          status: targetStatus,
          timestamp: now,
          detail: `Reverted changes: ${reason}`
        }
      ]
    }));
  }

  recordFailed(issueId: string, reason: string): IssueCheckpointRecord {
    const now = new Date().toISOString();
    return this.updateIssue(issueId, (prev) => ({
      ...prev,
      status: "failed",
      lastError: reason,
      history: [
        ...prev.history,
        {
          status: "failed",
          timestamp: now,
          detail: `Marked failed: ${reason}`
        }
      ]
    }));
  }

  markInterrupted(reason?: string): void {
    if (!this.state) return;
    this.state = {
      ...this.state,
      interrupted: true,
      ...(reason ? { crashSimulated: reason === "simulated_crash" } : {})
    };
    this.save();
  }

  markCompleted(): void {
    if (!this.state) return;
    this.state = {
      ...this.state,
      completed: true,
      interrupted: false
    };
    this.save();
  }

  private updateIssue(
    issueId: string,
    updater: (prev: IssueCheckpointRecord) => IssueCheckpointRecord
  ): IssueCheckpointRecord {
    const current = this.getState();
    const existing = current.issues[issueId];
    if (!existing) {
      throw new Error(`Unknown issue in checkpoint: ${issueId}`);
    }
    const updatedRecord = {
      ...updater(existing),
      updatedAt: new Date().toISOString()
    };
    this.state = {
      ...current,
      issues: {
        ...current.issues,
        [issueId]: updatedRecord
      }
    };
    this.save();
    return updatedRecord;
  }
}

/**
 * Ensures `<omegaHome>/store.key` exists using exclusive open (`O_CREAT | O_EXCL`)
 * instead of `linkSync`, avoiding `EPERM` on Windows/sandboxed filesystems while
 * keeping Omega's AES-256-GCM store encryption active.
 */
function ensureOmegaStoreKeyFile(omegaHome: string): void {
  if (process.env.OMEGA_STORE_KEY?.trim()) return;
  const keyFile = path.join(omegaHome, "store.key");
  if (existsSync(keyFile)) return;
  try {
    const fd = openSync(keyFile, "wx", 0o600);
    try {
      writeSync(fd, `${randomBytes(32).toString("base64")}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "EEXIST") {
      throw error;
    }
  }
}
