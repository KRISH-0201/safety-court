import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  IssueCheckpointRecord,
  IssueWorkflowStatus,
  PullRequestResult,
  RunCheckpointState,
  RunReportSummary
} from "../types.js";
import type { GitHubIntegration } from "../integrations/github.js";
import type { CheckpointManager } from "../workflow/checkpoint.js";
import type { SafetyCourtLogger } from "../utils/logger.js";
import { commitWorktreeChanges } from "../utils/git-worktree.js";

function createEmptyStatusCounts(): Record<IssueWorkflowStatus, number> {
  return {
    scouted: 0,
    scored: 0,
    skipped: 0,
    fixed: 0,
    verified: 0,
    pr_opened: 0,
    reverted: 0,
    failed: 0
  };
}

function writeUtf8AtomicSync(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, content, { encoding: "utf8" });
  renameSync(tempPath, filePath);
}

export interface ReportAuditData {
  readonly totalIssues: number;
  readonly simulated: boolean;
  readonly counts: Record<IssueWorkflowStatus, number>;
  readonly finalCounts: Record<IssueWorkflowStatus, number>;
  readonly prOpened: Array<{
    readonly issueId: string;
    readonly title: string;
    readonly url?: string;
    readonly simulated: boolean;
  }>;
  readonly skipped: Array<{ readonly issueId: string; readonly reason: string }>;
  readonly reverted: Array<{ readonly issueId: string; readonly reason: string }>;
  readonly failed: Array<{ readonly issueId: string; readonly reason: string }>;
}

/**
 * Computes authoritative stage transition counts, final status counts, and
 * categorized issue lists directly from checkpoint records and transition history.
 */
export function computeReportAuditData(state: RunCheckpointState): ReportAuditData {
  const records = Object.values(state.issues);
  const simulated = state.mode === "dry-run" || records.some((r) => r.issue.simulated);

  const counts = createEmptyStatusCounts();
  const finalCounts = createEmptyStatusCounts();

  const prOpened: Array<{ readonly issueId: string; readonly title: string; readonly url?: string; readonly simulated: boolean }> = [];
  const skipped: Array<{ readonly issueId: string; readonly reason: string }> = [];
  const reverted: Array<{ readonly issueId: string; readonly reason: string }> = [];
  const failed: Array<{ readonly issueId: string; readonly reason: string }> = [];

  for (const rec of records) {
    finalCounts[rec.status] += 1;

    const reachedStatuses = new Set<IssueWorkflowStatus>(rec.history.map((entry) => entry.status));
    reachedStatuses.add("scouted");
    reachedStatuses.add(rec.status);

    if (rec.judge?.decision === "accept") {
      reachedStatuses.add("scored");
    } else if (rec.judge?.decision === "skip") {
      reachedStatuses.add("skipped");
    }
    if (rec.lastFix?.success) {
      reachedStatuses.add("fixed");
    }
    if (rec.verification?.passed) {
      reachedStatuses.add("verified");
    }
    if (rec.pullRequest?.opened) {
      reachedStatuses.add("pr_opened");
    }

    for (const status of reachedStatuses) {
      counts[status] += 1;
    }

    if (rec.status === "pr_opened" && rec.pullRequest) {
      prOpened.push({
        issueId: rec.issue.id,
        title: rec.pullRequest.title,
        url: rec.pullRequest.url,
        simulated: rec.pullRequest.simulated
      });
    } else if (rec.status === "skipped") {
      skipped.push({
        issueId: rec.issue.id,
        reason: rec.judge?.explanation ?? "Skipped by Judge Agent"
      });
    } else if (rec.status === "reverted") {
      reverted.push({
        issueId: rec.issue.id,
        reason: rec.revertReason ?? rec.lastError ?? "Verification failed; changes reverted"
      });
    } else if (rec.status === "failed") {
      failed.push({
        issueId: rec.issue.id,
        reason: rec.lastError ?? rec.revertReason ?? "Remediation failed"
      });
    }
  }

  return {
    totalIssues: records.length,
    simulated,
    counts,
    finalCounts,
    prOpened,
    skipped,
    reverted,
    failed
  };
}

export interface ReporterAgentDeps {
  readonly github: GitHubIntegration;
  readonly checkpoint: CheckpointManager;
  readonly logger: SafetyCourtLogger;
  readonly reportsDir?: string;
}

/**
 * Reporter Agent:
 * - Opens GitHub PRs ONLY after verification passes and duplicate PR guard clears
 * - Never automatically merges PRs (`merged: false` invariant)
 * - Records skipped, failed, reverted, and successful tasks
 * - Generates timestamped Markdown and JSON morning reports
 */
export class ReporterAgent {
  private readonly deps: ReporterAgentDeps;
  readonly reportsDir: string;

  constructor(deps: ReporterAgentDeps) {
    this.deps = deps;
    this.reportsDir = path.resolve(deps.reportsDir ?? "reports");
    mkdirSync(this.reportsDir, { recursive: true });
  }

  async openPullRequestForVerifiedIssue(record: IssueCheckpointRecord): Promise<PullRequestResult> {
    const issue = record.issue;

    // Duplicate PR protection
    if (this.deps.checkpoint.hasOpenedPr(issue.id)) {
      const existingPr = record.pullRequest!;
      this.deps.logger.warn("ReporterAgent", "Duplicate PR prevented from checkpoint.", {
        issueId: issue.id,
        url: existingPr.url
      });
      return existingPr;
    }

    const verification = record.verification;
    const lastFix = record.lastFix;
    const baseBranch = this.deps.checkpoint.getState().baseBranch;
    const branchName = lastFix?.branchName ?? `safety-court/${issue.id}`;
    const title = `[Safety Court] Fix ${issue.rule} in ${issue.filePath}`;

    // Fail-closed gate: block PR if verification is missing or failed
    if (!verification || !verification.passed || !lastFix) {
      const blocked: PullRequestResult = {
        opened: false,
        simulated: this.deps.github.config.mode === "dry-run" || issue.simulated,
        blockedReason: verification?.failureReasons.join("; ") || "Verification did not pass.",
        branch: branchName,
        baseBranch,
        title,
        merged: false,
        createdAt: new Date().toISOString()
      };
      this.deps.checkpoint.recordPullRequest(issue.id, blocked);
      this.deps.logger.warn("ReporterAgent", "Blocked PR creation because verification failed.", {
        issueId: issue.id,
        blockedReason: blocked.blockedReason
      });
      return blocked;
    }

    // Commit verified changes in the isolated worktree branch before opening PR
    const commitRes = await commitWorktreeChanges(
      lastFix.worktreePath,
      `fix(${issue.sonarKey}): resolve ${issue.rule} in ${issue.filePath}`
    );
    if (!commitRes.committed) {
      this.deps.logger.warn("ReporterAgent", "Commit note before PR", {
        issueId: issue.id,
        detail: commitRes.error ?? "already committed"
      });
    }

    const pr = await this.deps.github.openPullRequest({
      issue,
      verification,
      worktreePath: lastFix.worktreePath,
      branchName,
      baseBranch,
      explanation: record.judge?.explanation ?? "Passed Safety Court Judge & Verifier checks."
    });

    this.deps.checkpoint.recordPullRequest(issue.id, pr);

    this.deps.logger.info("ReporterAgent", pr.opened ? "Pull Request opened (never auto-merged)." : "Pull Request blocked.", {
      issueId: issue.id,
      opened: pr.opened,
      simulated: pr.simulated,
      merged: pr.merged,
      url: pr.url,
      blockedReason: pr.blockedReason
    });

    return pr;
  }

  generateMorningReport(state: RunCheckpointState): RunReportSummary {
    const finishedAt = new Date().toISOString();
    const records = Object.values(state.issues);
    const audit = computeReportAuditData(state);

    const reportMarkdownPath = path.join(this.reportsDir, `morning-report-${state.runId}.md`);
    const reportJsonPath = path.join(this.reportsDir, `morning-report-${state.runId}.json`);
    const latestMarkdownPath = path.join(this.reportsDir, "latest-morning-report.md");

    const summary: RunReportSummary = {
      runId: state.runId,
      mode: state.mode,
      simulated: audit.simulated,
      startedAt: state.startedAt,
      finishedAt,
      interrupted: state.interrupted,
      totalIssues: audit.totalIssues,
      counts: audit.counts,
      finalCounts: audit.finalCounts,
      prOpened: audit.prOpened,
      skipped: audit.skipped,
      reverted: audit.reverted,
      failed: audit.failed,
      reportMarkdownPath,
      reportJsonPath,
      logFilePath: this.deps.logger.logFilePath
    };

    const markdown = this.renderMarkdownReport(state, summary, records);
    writeUtf8AtomicSync(reportMarkdownPath, markdown);
    writeUtf8AtomicSync(latestMarkdownPath, markdown);
    writeUtf8AtomicSync(reportJsonPath, `${JSON.stringify(summary, null, 2)}\n`);

    this.deps.logger.info("ReporterAgent", "Morning report generated.", {
      reportMarkdownPath,
      reportJsonPath,
      simulated: audit.simulated,
      counts: audit.counts,
      finalCounts: audit.finalCounts
    });

    return summary;
  }

  private renderMarkdownReport(
    state: RunCheckpointState,
    summary: RunReportSummary,
    records: readonly IssueCheckpointRecord[]
  ): string {
    const modeBanner = summary.simulated
      ? "> **[SIMULATED DRY-RUN]** Results below come from the local mock SonarQube dataset, temporary sample repo, and simulated PR output. They do NOT represent changes on a real SonarQube server or GitHub repository."
      : "> **[LIVE MODE]** Results below come from configured SonarQube and GitHub integrations. Pull requests are never auto-merged.";

    const lines: string[] = [
      `# Safety Court Morning Report (${state.runId})`,
      "",
      modeBanner,
      "",
      "## Run Summary",
      `- **Mode**: \`${state.mode}\` (simulated=${summary.simulated})`,
      `- **Started At**: ${state.startedAt}`,
      `- **Finished At**: ${summary.finishedAt}`,
      `- **Target Repo**: \`${state.repoPath}\` (base branch: \`${state.baseBranch}\`)`,
      `- **Total Issues**: ${summary.totalIssues}`,
      `- **Scouted**: ${summary.counts.scouted}`,
      `- **Scored (Selected by Judge)**: ${summary.counts.scored}`,
      `- **Fixed**: ${summary.counts.fixed}`,
      `- **Verified**: ${summary.counts.verified}`,
      `- **PRs Opened (awaiting human merge)**: ${summary.counts.pr_opened}`,
      `- **Skipped by Judge**: ${summary.counts.skipped}`,
      `- **Reverted**: ${summary.counts.reverted}`,
      `- **Failed**: ${summary.counts.failed}`,
      `- **Execution Log**: \`${summary.logFilePath}\``,
      "",
      "## Pull Requests Opened (Never Auto-Merged)",
      ...(summary.prOpened.length > 0
        ? summary.prOpened.map(
            (pr) => `- \`${pr.issueId}\`: **${pr.title}** - ${pr.url ?? "(local branch only)"} (${pr.simulated ? "SIMULATED" : "LIVE"})`
          )
        : ["- None"]),
      "",
      "## Skipped Issues (Risk / Security Guardrails)",
      ...(summary.skipped.length > 0
        ? summary.skipped.map((item) => `- \`${item.issueId}\`: ${item.reason}`)
        : ["- None"]),
      "",
      "## Reverted & Failed Issues",
      ...[...summary.reverted, ...summary.failed].map((item) => `- \`${item.issueId}\`: ${item.reason}`),
      ...([...summary.reverted, ...summary.failed].length === 0 ? ["- None"] : []),
      "",
      "## Per-Issue Audit Trail",
      ...records.flatMap((rec) => [
        `### ${rec.issue.sonarKey} (\`${rec.issue.id}\`) - Status: \`${rec.status}\``,
        `- Rule: \`${rec.issue.rule}\` | Severity: \`${rec.issue.severity}\` | Type: \`${rec.issue.type}\``,
        `- Location: \`${rec.issue.filePath}:${rec.issue.line}\``,
        `- Attempts: ${rec.attempts}/${rec.maxAttempts}`,
        ...(rec.judge ? [`- Judge: ${rec.judge.explanation} (decidedBy=${rec.judge.decidedBy})`] : []),
        ...(rec.verification
          ? [
              `- Verification: passed=${rec.verification.passed} | tests=${rec.verification.testsPassed} | typecheck=${rec.verification.typecheckPassed} | sonarRescan=${rec.verification.sonarRescanMode}:${rec.verification.sonarRescanPassed}`
            ]
          : []),
        ...(rec.revertReason ? [`- Revert Reason: ${rec.revertReason}`] : []),
        ...(rec.lastError ? [`- Last Error: ${rec.lastError}`] : []),
        ""
      ])
    ];

    return `${lines.join("\n")}\n`;
  }
}
