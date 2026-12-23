import type { ExecutionMode, NormalizedIssue, PullRequestResult, VerificationResult } from "../types.js";
import { runGit } from "../utils/git-worktree.js";

export interface GitHubConfig {
  readonly mode: ExecutionMode;
  readonly token?: string;
  readonly owner?: string;
  readonly repo?: string;
}

export interface OpenPullRequestInput {
  readonly issue: NormalizedIssue;
  readonly verification: VerificationResult;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly explanation: string;
}

/**
 * GitHub PR adapter supporting Mode A (clearly labelled simulated PRs)
 * and Mode B (real GitHub REST API PR creation).
 *
 * SAFETY INVARIANTS:
 * - Never opens a PR unless verification passed (`verification.passed === true`).
 * - Never automatically merges pull requests (`merged: false` always).
 */
export class GitHubIntegration {
  readonly config: GitHubConfig;

  constructor(config: GitHubConfig) {
    this.config = config;
  }

  hasLiveCredentials(): boolean {
    return Boolean(this.config.token && this.config.owner && this.config.repo);
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestResult> {
    const title = `[Safety Court] Fix ${input.issue.rule} in ${input.issue.filePath}`;
    const createdAt = new Date().toISOString();

    // Fail-closed gate: block PR creation if verification failed.
    if (!input.verification.passed) {
      return {
        opened: false,
        simulated: this.config.mode === "dry-run",
        blockedReason: `Verification failed: ${input.verification.failureReasons.join("; ") || "incomplete checks"}`,
        branch: input.branchName,
        baseBranch: input.baseBranch,
        title,
        merged: false,
        createdAt
      };
    }

    if (this.config.mode === "dry-run" || input.issue.simulated) {
      const simNumber = Math.abs(
        [...input.issue.id].reduce((acc, ch) => Number(BigInt.asIntN(32, BigInt(Math.trunc(acc * 31 + ch.charCodeAt(0))))), 7)
      ) % 9000 + 1000;

      return {
        opened: true,
        simulated: true,
        number: simNumber,
        url: `simulated://github.com/local/dry-run/pull/${simNumber}`,
        branch: input.branchName,
        baseBranch: input.baseBranch,
        title: `[SIMULATED] ${title}`,
        merged: false,
        createdAt
      };
    }

    if (!this.hasLiveCredentials()) {
      return {
        opened: false,
        simulated: false,
        blockedReason: "Missing GITHUB_TOKEN, GITHUB_OWNER, or GITHUB_REPO for live PR creation.",
        branch: input.branchName,
        baseBranch: input.baseBranch,
        title,
        merged: false,
        createdAt
      };
    }

    // Push isolated branch to origin before opening PR.
    const pushRes = await runGit(input.worktreePath, ["push", "-u", "origin", input.branchName], 60_000);
    if (!pushRes.ok) {
      return {
        opened: false,
        simulated: false,
        blockedReason: `Failed to push branch ${input.branchName}: ${pushRes.stderr || pushRes.stdout}`,
        branch: input.branchName,
        baseBranch: input.baseBranch,
        title,
        merged: false,
        createdAt
      };
    }

    const body = [
      "## Safety Court Automated Remediation",
      "",
      `- **Issue Key**: \`${input.issue.sonarKey}\``,
      `- **Rule**: \`${input.issue.rule}\` (${input.issue.severity} ${input.issue.type})`,
      `- **File**: \`${input.issue.filePath}:${input.issue.line}\``,
      `- **Judge Rationale**: ${input.explanation}`,
      "",
      "### Verification Summary",
      `- Tests passed: ${input.verification.testsPassed}`,
      `- Typecheck passed: ${input.verification.typecheckPassed}`,
      `- Sonar rescan (${input.verification.sonarRescanMode}): ${input.verification.sonarRescanPassed}`,
      `- Changed files: ${input.verification.changedFiles.join(", ")}`,
      "",
      "_This PR was opened autonomously by Safety Court and requires human review before merging._"
    ].join("\n");

    const response = await fetch(
      `https://api.github.com/repos/${this.config.owner!}/${this.config.repo!}/pulls`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.token!}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          title,
          head: input.branchName,
          base: input.baseBranch,
          body,
          draft: false
        })
      }
    );

    if (!response.ok) {
      return {
        opened: false,
        simulated: false,
        blockedReason: `GitHub API returned HTTP ${response.status}`,
        branch: input.branchName,
        baseBranch: input.baseBranch,
        title,
        merged: false,
        createdAt
      };
    }

    const prData = (await response.json()) as { number: number; html_url: string };
    return {
      opened: true,
      simulated: false,
      number: prData.number,
      url: prData.html_url,
      branch: input.branchName,
      baseBranch: input.baseBranch,
      title,
      merged: false,
      createdAt
    };
  }
}
