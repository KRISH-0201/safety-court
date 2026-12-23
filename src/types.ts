/**
 * Shared domain types for Safety Court.
 *
 * Defines normalized SonarQube issues, Judge verdicts, workflow states,
 * fixer execution results, verification checks, PR decisions, and reports.
 */

export type ExecutionMode = "dry-run" | "live";

export type IssueWorkflowStatus =
  | "scouted"
  | "scored"
  | "skipped"
  | "fixed"
  | "verified"
  | "pr_opened"
  | "reverted"
  | "failed";

export type SonarSeverity = "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
export type SonarIssueType = "CODE_SMELL" | "BUG" | "VULNERABILITY" | "SECURITY_HOTSPOT";

export interface NormalizedIssue {
  /** Stable deterministic ID derived from project, component, rule, line, and message */
  readonly id: string;
  /** Original SonarQube issue key */
  readonly sonarKey: string;
  readonly rule: string;
  readonly severity: SonarSeverity;
  readonly type: SonarIssueType;
  readonly component: string;
  readonly filePath: string;
  readonly line: number;
  readonly message: string;
  readonly effortMinutes?: number;
  readonly tags: readonly string[];
  /** Distinguishes clearly between simulated dry-run data and real SonarQube data */
  readonly source: "mock-sonarqube" | "live-sonarqube";
  readonly simulated: boolean;
}

export interface JudgeDecision {
  readonly issueId: string;
  readonly decision: "accept" | "skip";
  /** 0 (safest/simplest) to 100 (highest risk/complexity) */
  readonly riskScore: number;
  /** Higher priority means processed earlier (0-100) */
  readonly priorityScore: number;
  readonly complexity: "low" | "medium" | "high";
  readonly explanation: string;
  readonly decidedBy: "ollama-llm" | "deterministic-policy";
  readonly modelUsed?: string;
  readonly evaluatedAt: string;
}

export interface FixAttemptResult {
  readonly attempt: number;
  readonly engine: "tirion-cli" | "mock-fixer";
  readonly simulated: boolean;
  readonly success: boolean;
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly changedFiles: readonly string[];
  readonly durationMs: number;
  readonly error?: string;
}

export interface VerificationResult {
  readonly issueId: string;
  readonly passed: boolean;
  readonly testsPassed: boolean;
  readonly typecheckPassed: boolean;
  readonly diffPresent: boolean;
  readonly targetIssueResolved: boolean;
  readonly sonarRescanPassed: boolean;
  readonly sonarRescanMode: "mock" | "live" | "skipped";
  readonly changedFiles: readonly string[];
  readonly diffSummary: string;
  readonly testOutput: string;
  readonly typecheckOutput: string;
  readonly failureReasons: readonly string[];
  readonly verifiedAt: string;
}

export interface PullRequestResult {
  readonly opened: boolean;
  readonly simulated: boolean;
  readonly blockedReason?: string;
  readonly number?: number;
  readonly url?: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly merged: false;
  readonly createdAt: string;
}

export interface IssueCheckpointRecord {
  readonly issue: NormalizedIssue;
  readonly status: IssueWorkflowStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly judge?: JudgeDecision;
  readonly lastFix?: FixAttemptResult;
  readonly verification?: VerificationResult;
  readonly pullRequest?: PullRequestResult;
  readonly lastError?: string;
  readonly revertReason?: string;
  readonly updatedAt: string;
  readonly history: readonly {
    readonly status: IssueWorkflowStatus;
    readonly timestamp: string;
    readonly detail: string;
  }[];
}

export interface RunCheckpointState {
  readonly runId: string;
  readonly mode: ExecutionMode;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completed: boolean;
  readonly interrupted: boolean;
  readonly crashSimulated?: boolean;
  readonly scoutCompleted: boolean;
  readonly issues: Record<string, IssueCheckpointRecord>;
}

export interface RunReportSummary {
  readonly runId: string;
  readonly mode: ExecutionMode;
  readonly simulated: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly interrupted: boolean;
  readonly totalIssues: number;
  readonly counts: Record<IssueWorkflowStatus, number>;
  readonly finalCounts: Record<IssueWorkflowStatus, number>;
  readonly prOpened: readonly {
    readonly issueId: string;
    readonly title: string;
    readonly url?: string;
    readonly simulated: boolean;
  }[];
  readonly skipped: readonly {
    readonly issueId: string;
    readonly reason: string;
  }[];
  readonly reverted: readonly {
    readonly issueId: string;
    readonly reason: string;
  }[];
  readonly failed: readonly {
    readonly issueId: string;
    readonly reason: string;
  }[];
  readonly reportMarkdownPath: string;
  readonly reportJsonPath: string;
  readonly logFilePath: string;
}
