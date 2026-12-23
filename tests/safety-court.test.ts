import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MOCK_SONAR_ISSUES,
  SonarIntegration,
  buildStableIssueId,
  normalizeSonarIssue,
  parseEffortMinutes
} from "../dist/integrations/sonar.js";
import { GitHubIntegration } from "../dist/integrations/github.js";
import {
  DEFAULT_TIRION_TIMEOUT_MS,
  invokeTirionFixer,
  parseTirionResultJson,
  resolveTirionTimeoutMs,
  resolveWindowsTaskkillPath,
  runCommandWithTimeout
} from "../dist/integrations/tirion.js";
import { JudgeAgent, assertLocalOllamaUrl, scoreIssueDeterministically } from "../dist/agents/judge.js";
import {
  buildSafeSystemPath,
  extractTirionPatchPayload,
  isSafePathEntry,
  resolveGitExecutable,
  validateTirionPatch
} from "../dist/integrations/structured-patch.js";
import { ScoutAgent } from "../dist/agents/scout.js";
import { ReporterAgent } from "../dist/agents/reporter.js";
import { VerifierAgent } from "../dist/agents/verifier.js";
import { CheckpointManager } from "../dist/workflow/checkpoint.js";
import { FailureMemoryStore } from "../dist/memory/failure-memory.js";
import { SafetyCourtLogger, redactSecrets } from "../dist/utils/logger.js";
import {
  ensureDryRunSampleRepo,
  getWorktreeDiff,
  runGit,
  sanitizeBranchSegment
} from "../dist/utils/git-worktree.js";
import { resolvePipelineConfig, SafetyCourtPipeline } from "../dist/workflow/pipeline.js";
import type { NormalizedIssue, VerificationResult } from "../dist/types.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("1. Scout issue normalization produces deterministic stable IDs and normalizes fields", () => {
  const raw = MOCK_SONAR_ISSUES[0];
  const a = normalizeSonarIssue(raw, "mock-sonarqube");
  const b = normalizeSonarIssue(raw, "mock-sonarqube");

  assert.equal(a.id, b.id);
  assert.equal(a.id, buildStableIssueId(raw));
  assert.equal(a.filePath, "src/math-utils.mjs");
  assert.equal(a.line, 2);
  assert.equal(a.effortMinutes, 5);
  assert.equal(a.simulated, true);
  assert.equal(a.source, "mock-sonarqube");
});

test("2 & 3. Judge risk scoring prioritizes safe issues, skips security/high-risk issues, and rejects cloud LLM URLs", () => {
  assert.throws(() => assertLocalOllamaUrl("https://api.openai.com/v1"), /local Ollama/i);
  assert.doesNotThrow(() => assertLocalOllamaUrl("http://127.0.0.1:11434/v1"));

  const safeIssue = normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube");
  const unusedIssue = normalizeSonarIssue(MOCK_SONAR_ISSUES[1], "mock-sonarqube");
  const securityIssue = normalizeSonarIssue(MOCK_SONAR_ISSUES[3], "mock-sonarqube");

  const safeDecision = scoreIssueDeterministically(safeIssue);
  const unusedDecision = scoreIssueDeterministically(unusedIssue);
  const secDecision = scoreIssueDeterministically(securityIssue);

  assert.equal(safeDecision.decision, "accept");
  assert.equal(unusedDecision.decision, "accept");
  assert.ok(safeDecision.riskScore < 65);
  assert.ok(safeDecision.priorityScore > 0);
  assert.ok(safeDecision.explanation.includes("ACCEPT"));

  assert.equal(secDecision.decision, "skip");
  assert.ok(secDecision.riskScore >= 85);
  assert.equal(secDecision.priorityScore, 0);
  assert.ok(secDecision.explanation.includes("SKIP"));
});

test("4 & 6. Checkpoint persistence survives reloads, avoids duplicating Scout work, and blocks duplicate PRs", async () => {
  const dir = makeTempDir("sc-checkpoint-");
  try {
    const stateFile = path.join(dir, "state", "checkpoint.json");
    const wfFile = path.join(dir, "state", "wf.json");
    const logger = new SafetyCourtLogger({ runId: "test-cp", logDir: path.join(dir, "runs"), silentConsole: true });
    const sonar = new SonarIntegration({ mode: "dry-run" });

    const cm1 = new CheckpointManager({ stateFilePath: stateFile, workflowRunsPath: wfFile });
    cm1.initOrResume({
      runId: "test-cp",
      mode: "dry-run",
      repoPath: dir,
      baseBranch: "main"
    });

    const scout1 = new ScoutAgent({ sonar, checkpoint: cm1, logger });
    const first = await scout1.run();
    assert.equal(first.reusedFromCheckpoint, false);
    assert.equal(first.issues.length, 4);

    // Reload from disk in a brand new CheckpointManager instance
    const cm2 = new CheckpointManager({ stateFilePath: stateFile, workflowRunsPath: wfFile });
    const resumed = cm2.initOrResume({
      runId: "ignored-new-run-id",
      mode: "dry-run",
      repoPath: dir,
      baseBranch: "main"
    });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.state.runId, "test-cp");

    const scout2 = new ScoutAgent({ sonar, checkpoint: cm2, logger });
    const second = await scout2.run();
    assert.equal(second.reusedFromCheckpoint, true);
    assert.equal(second.issues.length, 4);

    // Duplicate PR prevention
    const targetId = first.issues[0].id;
    cm2.recordPullRequest(targetId, {
      opened: true,
      simulated: true,
      number: 101,
      url: "simulated://pull/101",
      branch: "safety-court/test",
      baseBranch: "main",
      title: "[SIMULATED] Test PR",
      merged: false,
      createdAt: new Date().toISOString()
    });
    assert.equal(cm2.hasOpenedPr(targetId), true);
    assert.throws(() =>
      cm2.recordPullRequest(targetId, {
        opened: true,
        simulated: true,
        number: 102,
        url: "simulated://pull/102",
        branch: "safety-court/test",
        baseBranch: "main",
        title: "[SIMULATED] Duplicate PR",
        merged: false,
        createdAt: new Date().toISOString()
      })
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("7. Maximum two fix attempts enforced by CheckpointManager", () => {
  const dir = makeTempDir("sc-attempts-");
  try {
    const cm = new CheckpointManager({
      stateFilePath: path.join(dir, "checkpoint.json"),
      workflowRunsPath: path.join(dir, "wf.json")
    });
    cm.initOrResume({ runId: "test-max", mode: "dry-run", repoPath: dir, baseBranch: "main" });
    const issue = normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube");
    cm.markScoutCompleted([issue]);
    cm.recordJudgeDecision(issue.id, scoreIssueDeterministically(issue));

    assert.equal(cm.canAttemptFix(issue.id), true);
    cm.recordFixAttempt(issue.id, {
      attempt: 1,
      engine: "mock-fixer",
      simulated: true,
      success: false,
      timedOut: false,
      exitCode: 1,
      stdout: "",
      stderr: "fail 1",
      worktreePath: dir,
      branchName: "safety-court/b1",
      changedFiles: [],
      durationMs: 5,
      error: "fail 1"
    });
    assert.equal(cm.canAttemptFix(issue.id), true);

    cm.recordFixAttempt(issue.id, {
      attempt: 2,
      engine: "mock-fixer",
      simulated: true,
      success: false,
      timedOut: false,
      exitCode: 1,
      stdout: "",
      stderr: "fail 2",
      worktreePath: dir,
      branchName: "safety-court/b2",
      changedFiles: [],
      durationMs: 5,
      error: "fail 2"
    });
    assert.equal(cm.canAttemptFix(issue.id), false);
    assert.equal(cm.getIssueRecord(issue.id)?.status, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8 & 9. Failed verification triggers revert, blocks PR creation, and records failure memory", async () => {
  const dir = makeTempDir("sc-verify-block-");
  try {
    const repo = await ensureDryRunSampleRepo(path.join(dir, "repo"));
    const stateDir = path.join(dir, "state");
    const runsDir = path.join(dir, "runs");
    const reportsDir = path.join(dir, "reports");
    const worktreesDir = path.join(dir, "worktrees");

    // Run full dry-run pipeline where MOCK-SQ-103 intentionally introduces a broken fix
    const pipeline = new SafetyCourtPipeline({
      mode: "dry-run",
      repoPath: repo.repoPath,
      stateDir,
      runsDir,
      reportsDir,
      worktreesDir,
      useLocalOllama: false,
      useTirion: false,
      silentConsole: true
    });

    const result = await pipeline.run();
    const records = Object.values(result.state.issues);

    const brokenIssue = records.find((r) => r.issue.sonarKey === "MOCK-SQ-103");
    assert.ok(brokenIssue);
    assert.equal(brokenIssue.status, "reverted");
    assert.equal(brokenIssue.attempts, 2);
    assert.equal(brokenIssue.verification?.passed, false);
    assert.equal(brokenIssue.pullRequest, undefined);

    // Ensure main branch in target repo remained untouched
    const mainDiff = await getWorktreeDiff(repo.repoPath, "HEAD");
    assert.equal(mainDiff.hasChanges, false);

    // Ensure broken branch was cleaned up
    const branches = await runGit(repo.repoPath, ["branch", "--list", `*${brokenIssue.issue.id}*`]);
    assert.equal(branches.stdout.trim(), "");

    // Direct ReporterAgent / GitHubIntegration check: PR is strictly blocked when verification.passed is false
    const logger = new SafetyCourtLogger({ runId: "pr-block", logDir: runsDir, silentConsole: true });
    const github = new GitHubIntegration({ mode: "dry-run" });
    const failedVerification: VerificationResult = {
      issueId: brokenIssue.issue.id,
      passed: false,
      testsPassed: false,
      typecheckPassed: true,
      diffPresent: true,
      targetIssueResolved: false,
      sonarRescanPassed: false,
      sonarRescanMode: "mock",
      changedFiles: ["src/price-calc.mjs"],
      diffSummary: "1 file changed",
      testOutput: "AssertionError",
      typecheckOutput: "skipped",
      failureReasons: ["Project test suite failed."],
      verifiedAt: new Date().toISOString()
    };

    const blockedPr = await github.openPullRequest({
      issue: brokenIssue.issue,
      verification: failedVerification,
      worktreePath: repo.repoPath,
      branchName: "safety-court/blocked",
      baseBranch: "main",
      explanation: "Test"
    });
    assert.equal(blockedPr.opened, false);
    assert.equal(blockedPr.merged, false);
    assert.ok(blockedPr.blockedReason?.includes("Verification failed"));

    // Verify failure memory persisted via @future-agi/omega-memory
    const fm = new FailureMemoryStore(path.join(stateDir, "failure-memory.json"));
    const lessons = await fm.listAll();
    assert.ok(lessons.length >= 1);
    assert.ok(lessons.some((l) => l.tags.includes("failure")));
    void logger;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10. Logger timestamps & secret redaction + Reporter morning report accuracy", () => {
  const dir = makeTempDir("sc-reporter-");
  try {
    const fakeSecret = "FAKE_GITHUB_TOKEN_1234567890";
    const logger = new SafetyCourtLogger({
      runId: "rep-run",
      logDir: path.join(dir, "runs"),
      silentConsole: true,
      extraSecrets: [fakeSecret]
    });

    logger.info("Test", `Using token=${fakeSecret}`, { token: fakeSecret });
    const logContent = readFileSync(logger.logFilePath, "utf8");
    assert.match(logContent, /^\[\d{4}-\d{2}-\d{2}T/);
    assert.equal(logContent.includes(fakeSecret), false);
    assert.ok(logContent.includes("[REDACTED]"));
    assert.equal(redactSecrets("Authorization: Bearer my-secret-token-value"), "Authorization: Bearer [REDACTED]");

    const cm = new CheckpointManager({
      stateFilePath: path.join(dir, "state", "checkpoint.json"),
      workflowRunsPath: path.join(dir, "state", "wf.json")
    });
    cm.initOrResume({ runId: "rep-run", mode: "dry-run", repoPath: dir, baseBranch: "main" });
    const issue1: NormalizedIssue = normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube");
    const issue2 = normalizeSonarIssue(MOCK_SONAR_ISSUES[3], "mock-sonarqube");
    cm.markScoutCompleted([issue1, issue2]);
    cm.recordJudgeDecision(issue1.id, scoreIssueDeterministically(issue1));
    cm.recordJudgeDecision(issue2.id, scoreIssueDeterministically(issue2));
    cm.recordVerification(issue1.id, {
      issueId: issue1.id,
      passed: true,
      testsPassed: true,
      typecheckPassed: true,
      diffPresent: true,
      targetIssueResolved: true,
      sonarRescanPassed: true,
      sonarRescanMode: "mock",
      changedFiles: ["src/math-utils.mjs"],
      diffSummary: "1 file changed",
      testOutput: "ok",
      typecheckOutput: "skipped",
      failureReasons: [],
      verifiedAt: new Date().toISOString()
    });
    cm.recordPullRequest(issue1.id, {
      opened: true,
      simulated: true,
      number: 42,
      url: "simulated://github.com/local/dry-run/pull/42",
      branch: "safety-court/fix-1",
      baseBranch: "main",
      title: "[SIMULATED] Fix S3504",
      merged: false,
      createdAt: new Date().toISOString()
    });

    const reporter = new ReporterAgent({
      github: new GitHubIntegration({ mode: "dry-run" }),
      checkpoint: cm,
      logger,
      reportsDir: path.join(dir, "reports")
    });

    const summary = reporter.generateMorningReport(cm.getState());
    assert.equal(summary.simulated, true);
    assert.equal(summary.counts.pr_opened, 1);
    assert.equal(summary.counts.skipped, 1);
    assert.equal(existsSync(summary.reportMarkdownPath), true);
    assert.equal(existsSync(summary.reportJsonPath), true);

    const md = readFileSync(summary.reportMarkdownPath, "utf8");
    assert.ok(md.includes("[SIMULATED DRY-RUN]"));
    assert.ok(md.includes("Never Auto-Merged"));
    assert.ok(md.includes("MOCK-SQ-101"));
    assert.ok(md.includes("MOCK-SQ-104"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("11. Tirion runner enforces timeouts, prevents shell injection, and rejects text-only responses without Git diff", async () => {
  const dir = makeTempDir("sc-tirion-guard-");
  try {
    // A. Hanging process is killed cleanly on timeout
    const hangResult = await runCommandWithTimeout({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: dir,
      env: process.env,
      timeoutMs: 300
    });
    assert.equal(hangResult.timedOut, true);

    // B. Text-only exit 0 without modifying files MUST NOT be accepted as a successful fix
    const repo = await ensureDryRunSampleRepo(path.join(dir, "repo"));
    const fakeScript = path.join(dir, "fake-tirion.mjs");
    writeFileSync(fakeScript, 'console.log("I fixed everything!"); process.exit(0);\n', "utf8");

    const tirionNoDiff = await invokeTirionFixer({
      command: process.execPath,
      commandArgsPrefix: [fakeScript],
      worktreePath: repo.repoPath,
      branchName: repo.baseBranch,
      baseBranch: repo.baseBranch,
      issue: normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube"),
      prompt: "Fix S3504",
      timeoutMs: 10_000,
      attempt: 1,
      tirionHomeDir: path.join(dir, "tirion-home"),
      allowMockFallback: false
    });

    assert.equal(tirionNoDiff.success, false);
    assert.equal(tirionNoDiff.exitCode, 0);
    assert.ok(tirionNoDiff.error?.includes("without producing a Git diff"));

    // C. VerifierAgent also rejects missing diff even if FixAttemptResult claims success
    const logger = new SafetyCourtLogger({ runId: "ver-nodiff", logDir: path.join(dir, "runs"), silentConsole: true });
    const cm = new CheckpointManager({
      stateFilePath: path.join(dir, "state", "cp.json"),
      workflowRunsPath: path.join(dir, "state", "wf.json")
    });
    cm.initOrResume({ runId: "ver-nodiff", mode: "dry-run", repoPath: repo.repoPath, baseBranch: repo.baseBranch });
    const issue = normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube");
    cm.markScoutCompleted([issue]);
    cm.recordJudgeDecision(issue.id, scoreIssueDeterministically(issue));

    const verifier = new VerifierAgent({
      sonar: new SonarIntegration({ mode: "dry-run" }),
      checkpoint: cm,
      failureMemory: new FailureMemoryStore(path.join(dir, "state", "fm.json")),
      logger
    });

    const verResult = await verifier.verifyFix(issue, {
      attempt: 1,
      engine: "tirion-cli",
      simulated: false,
      success: true,
      timedOut: false,
      exitCode: 0,
      stdout: "Claimed fixed without editing files",
      stderr: "",
      worktreePath: repo.repoPath,
      branchName: repo.baseBranch,
      changedFiles: [],
      durationMs: 10
    });

    assert.equal(verResult.passed, false);
    assert.equal(verResult.diffPresent, false);
    assert.ok(verResult.failureReasons.some((r) => r.includes("No Git diff")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("12. Report counters accurately reflect transitions and Markdown output is clean UTF-8", () => {
  const dir = makeTempDir("sc-report-audit-");
  try {
    const logger = new SafetyCourtLogger({
      runId: "report-audit",
      logDir: path.join(dir, "runs"),
      silentConsole: true
    });
    const cm = new CheckpointManager({
      stateFilePath: path.join(dir, "state", "cp.json"),
      workflowRunsPath: path.join(dir, "state", "wf.json")
    });
    cm.initOrResume({
      runId: "report-audit",
      mode: "dry-run",
      repoPath: dir,
      baseBranch: "main"
    });

    const issues = MOCK_SONAR_ISSUES.map((raw) => normalizeSonarIssue(raw, "mock-sonarqube"));
    cm.markScoutCompleted(issues);

    // Issue 0: scouted -> scored -> fixed -> verified -> pr_opened
    cm.recordJudgeDecision(issues[0].id, scoreIssueDeterministically(issues[0]));
    cm.recordFixAttempt(issues[0].id, {
      attempt: 1,
      engine: "mock-fixer",
      simulated: true,
      success: true,
      timedOut: false,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      worktreePath: dir,
      branchName: "fix-0",
      changedFiles: [issues[0].filePath],
      durationMs: 5
    });
    cm.recordVerification(issues[0].id, {
      passed: true,
      testsPassed: true,
      typecheckPassed: true,
      diffPresent: true,
      targetedIssueResolved: true,
      sonarRescanPassed: true,
      sonarRescanMode: "mock",
      changedFiles: [issues[0].filePath],
      failureReasons: [],
      summary: "passed"
    });
    cm.recordPullRequest(issues[0].id, {
      opened: true,
      simulated: true,
      merged: false,
      title: "Fix issue 0",
      body: "Body",
      headBranch: "fix-0",
      baseBranch: "main",
      url: "https://example.invalid/pr/1"
    });

    // Issue 1: scouted -> scored -> fixed -> reverted
    cm.recordJudgeDecision(issues[1].id, scoreIssueDeterministically(issues[1]));
    cm.recordFixAttempt(issues[1].id, {
      attempt: 1,
      engine: "mock-fixer",
      simulated: true,
      success: true,
      timedOut: false,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      worktreePath: dir,
      branchName: "fix-1",
      changedFiles: [issues[1].filePath],
      durationMs: 5
    });
    cm.recordReverted(issues[1].id, "Verification failed");

    // Issue 2: scouted -> scored -> fixed -> failed
    cm.recordJudgeDecision(issues[2].id, scoreIssueDeterministically(issues[2]));
    cm.recordFixAttempt(issues[2].id, {
      attempt: 1,
      engine: "mock-fixer",
      simulated: true,
      success: true,
      timedOut: false,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      worktreePath: dir,
      branchName: "fix-2",
      changedFiles: [issues[2].filePath],
      durationMs: 5
    });
    cm.recordFailed(issues[2].id, "Unexpected failure");

    // Issue 3: scouted -> skipped
    cm.recordJudgeDecision(issues[3].id, scoreIssueDeterministically(issues[3]));

    const reporter = new ReporterAgent({
      github: new GitHubIntegration({ mode: "dry-run" }),
      checkpoint: cm,
      logger,
      reportsDir: path.join(dir, "reports")
    });

    const summary = reporter.generateMorningReport(cm.getState());

    assert.equal(summary.totalIssues, 4);
    assert.deepEqual(summary.counts, {
      scouted: 4,
      scored: 3,
      skipped: 1,
      fixed: 3,
      verified: 1,
      pr_opened: 1,
      reverted: 1,
      failed: 1
    });
    assert.deepEqual(summary.finalCounts, {
      scouted: 0,
      scored: 0,
      skipped: 1,
      fixed: 0,
      verified: 0,
      pr_opened: 1,
      reverted: 1,
      failed: 1
    });

    const jsonReport = JSON.parse(readFileSync(summary.reportJsonPath, "utf8"));
    assert.deepEqual(jsonReport.counts, summary.counts);
    assert.deepEqual(jsonReport.finalCounts, summary.finalCounts);

    const mdBuffer = readFileSync(summary.reportMarkdownPath);
    const mdText = mdBuffer.toString("utf8");
    assert.equal(Buffer.from(mdText, "utf8").equals(mdBuffer), true);
    assert.equal(mdText.includes("Ã¢â‚¬â€"), false);
    assert.equal(mdText.includes("\uFFFD"), false);
    assert.ok(mdText.includes("- **Total Issues**: 4"));
    assert.ok(mdText.includes("- **Scouted**: 4"));
    assert.ok(mdText.includes("- **Scored (Selected by Judge)**: 3"));
    assert.ok(mdText.includes("- **Fixed**: 3"));
    assert.ok(mdText.includes("- **Verified**: 1"));
    assert.ok(mdText.includes("- **PRs Opened (awaiting human merge)**: 1"));
    assert.ok(mdText.includes("- **Skipped by Judge**: 1"));
    assert.ok(mdText.includes("- **Reverted**: 1"));
    assert.ok(mdText.includes("- **Failed**: 1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("13. Explicit --use-tirion disables mock-fixer fallback even in dry-run mode", async () => {
  assert.equal(resolvePipelineConfig({ mode: "dry-run" }).allowMockFallback, true);
  assert.equal(resolvePipelineConfig({ mode: "dry-run", useTirion: true }).allowMockFallback, false);
  assert.equal(resolvePipelineConfig({ mode: "live", useTirion: true }).allowMockFallback, false);

  const dir = makeTempDir("sc-no-fallback-");
  try {
    const pipeline = new SafetyCourtPipeline({
      mode: "dry-run",
      useTirion: true,
      tirionCommand: "nonexistent-tirion-binary-for-test",
      stateDir: path.join(dir, "state"),
      runsDir: path.join(dir, "runs"),
      reportsDir: path.join(dir, "reports"),
      worktreesDir: path.join(dir, "worktrees"),
      maxIssues: 1,
      silentConsole: true
    });

    const result = await pipeline.run();
    const records = Object.values(result.state.issues);
    assert.equal(records.length, 1);
    assert.equal(records[0].lastFix?.engine, "tirion-cli");
    assert.equal(records[0].lastFix?.simulated, false);
    assert.equal(records[0].lastFix?.success, false);
    assert.equal(result.report.counts.pr_opened, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("14. Tirion timeout configuration defaults to 300s and exit code 143 is classified as timedOut", async () => {
  const prevMs = process.env.TIRION_TIMEOUT_MS;
  const prevSec = process.env.TIRION_TIMEOUT_SECONDS;
  try {
    delete process.env.TIRION_TIMEOUT_MS;
    delete process.env.TIRION_TIMEOUT_SECONDS;
    assert.equal(DEFAULT_TIRION_TIMEOUT_MS, 300_000);
    assert.equal(resolveTirionTimeoutMs(), 300_000);
    assert.equal(resolvePipelineConfig().tirionTimeoutMs, 300_000);

    process.env.TIRION_TIMEOUT_SECONDS = "420";
    assert.equal(resolveTirionTimeoutMs(), 420_000);

    process.env.TIRION_TIMEOUT_MS = "180000";
    assert.equal(resolveTirionTimeoutMs(), 180_000);
    assert.equal(resolveTirionTimeoutMs(45_000), 45_000);
  } finally {
    if (prevMs === undefined) delete process.env.TIRION_TIMEOUT_MS;
    else process.env.TIRION_TIMEOUT_MS = prevMs;
    if (prevSec === undefined) delete process.env.TIRION_TIMEOUT_SECONDS;
    else process.env.TIRION_TIMEOUT_SECONDS = prevSec;
  }

  const dir = makeTempDir("sc-tirion-143-");
  try {
    const repo = await ensureDryRunSampleRepo(path.join(dir, "repo"), true);
    const exit143Result = await invokeTirionFixer({
      command: process.execPath,
      commandArgsPrefix: ["-e", "process.exit(143)", "--"],
      worktreePath: repo.repoPath,
      branchName: repo.baseBranch,
      baseBranch: repo.baseBranch,
      issue: normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube"),
      prompt: "Fix S3504",
      timeoutMs: 30_000,
      attempt: 1,
      tirionHomeDir: path.join(dir, "tirion-home"),
      allowMockFallback: false
    });

    assert.equal(exit143Result.engine, "tirion-cli");
    assert.equal(exit143Result.success, false);
    assert.equal(exit143Result.timedOut, true);
    assert.equal(exit143Result.exitCode, 143);
    assert.ok(exit143Result.error?.includes("timed out"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("15. Tirion result-json parser redacts secrets and exit 0 with 0 tool calls is rejected", async () => {
  const samplePayload = JSON.stringify({
    schema_version: 1,
    session_id: "sess_abc123",
    exit_classification: "success",
    stop_reason: "end_turn",
    tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
    final_text: '{"name":"apply_patch","token":"FAKE_SECRET_TOKEN_VALUE_1234567890"}'
  });

  const parsed = parseTirionResultJson(samplePayload);
  assert.ok(parsed);
  assert.equal(parsed.sessionId, "sess_abc123");
  assert.equal(parsed.stopReason, "end_turn");
  assert.equal(parsed.exitClassification, "success");
  assert.equal(parsed.toolCalls, 0);
  assert.equal(parsed.finalTextPreview?.includes("FAKE_SECRET_TOKEN_VALUE_1234567890"), false);
  assert.ok(parsed.finalTextPreview?.includes("[REDACTED]"));

  const dir = makeTempDir("sc-tirion-0tools-");
  try {
    const repo = await ensureDryRunSampleRepo(path.join(dir, "repo"), true);
    const script = `console.log(${JSON.stringify(samplePayload)});`;
    const zeroToolsResult = await invokeTirionFixer({
      command: process.execPath,
      commandArgsPrefix: ["-e", script, "--"],
      worktreePath: repo.repoPath,
      branchName: repo.baseBranch,
      baseBranch: repo.baseBranch,
      issue: normalizeSonarIssue(MOCK_SONAR_ISSUES[0], "mock-sonarqube"),
      prompt: "Fix S3504",
      timeoutMs: 30_000,
      attempt: 1,
      tirionHomeDir: path.join(dir, "tirion-home"),
      allowMockFallback: false
    });

    assert.equal(zeroToolsResult.engine, "tirion-cli");
    assert.equal(zeroToolsResult.success, false);
    assert.equal(zeroToolsResult.exitCode, 0);
    assert.equal(zeroToolsResult.timedOut, false);
    assert.deepEqual(zeroToolsResult.changedFiles, []);
    assert.ok(zeroToolsResult.error?.includes("0 tool calls"));
    assert.ok(zeroToolsResult.error?.includes("no Git diff"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("16. S8786 linear-time parsers preserve JSON extraction, fenced diff parsing, and branch sanitization", async () => {
  // 1. JudgeAgent bounded JSON scanner handles nested braces, strings with '}', and escaped quotes
  const judge = new JudgeAgent({
    checkpoint: {} as never,
    logger: new SafetyCourtLogger({ runId: "s8786-test", silentConsole: true })
  }) as unknown as {
    tryParseJudgeJson: (s: string) => { decision: string; riskScore: number; explanation: string } | undefined;
  };
  const tricky =
    'Here is my decision:\n{"decision":"accept","riskScore":12,"explanation":"Safe fix for } and \\"quoted\\" brace {x}"}\nDone.';
  const parsedJudge = judge.tryParseJudgeJson(tricky);
  assert.deepEqual(parsedJudge, {
    decision: "accept",
    riskScore: 12,
    explanation: 'Safe fix for } and "quoted" brace {x}'
  });

  // 1b. Oversized input containing valid JSON at its beginning must be rejected
  const oversized =
    '{"decision":"accept","riskScore":10,"explanation":"ok"}' + " ".repeat(40_000);
  assert.equal(judge.tryParseJudgeJson(oversized), undefined);

  // 1c. Exported sanitizeBranchSegment behavior
  assert.equal(sanitizeBranchSegment("---MOCK-SQ-101!!---"), "mock-sq-101");
  assert.equal(sanitizeBranchSegment("---"), "issue");

  // 2. Fenced unified diff extraction & validation
  const fencedDiff = [
    "```diff",
    "--- a/src/math-utils.mjs",
    "+++ b/src/math-utils.mjs",
    "@@ -1,3 +1,3 @@",
    " export function sumPositive(nums) {",
    "-  var total = 0;",
    "+  let total = 0;",
    "   for (const n of nums) {",
    "```"
  ].join("\n");
  const extracted = extractTirionPatchPayload(fencedDiff);
  assert.ok(extracted);
  assert.equal(extracted.kind, "unified-diff");
  assert.equal(extracted.filePath, "src/math-utils.mjs");

  const dir = makeTempDir("sc-s8786-");
  try {
    const repo = await ensureDryRunSampleRepo(path.join(dir, "repo"), true);
    const validated = validateTirionPatch({
      patch: extracted,
      worktreePath: repo.repoPath,
      expectedFilePath: "src/math-utils.mjs"
    });
    assert.equal(validated.valid, true);
    assert.ok(validated.unifiedDiff?.includes("+  let total = 0;"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("17. Effort parser, safe PATH filtering, Git executable resolution, and taskkill path validation", () => {
  // 1. Valid, invalid, whitespace (tabs/newlines/spaces), and oversized effort strings
  assert.equal(parseEffortMinutes("15min"), 15);
  assert.equal(parseEffortMinutes("15 min"), 15);
  assert.equal(parseEffortMinutes("15\tmin"), 15);
  assert.equal(parseEffortMinutes("15\nmin"), 15);
  assert.equal(parseEffortMinutes("2\r\nh"), 120);
  assert.equal(parseEffortMinutes("2 H"), 120);
  assert.equal(parseEffortMinutes(undefined), undefined);
  assert.equal(parseEffortMinutes(""), undefined);
  assert.equal(parseEffortMinutes("abc"), undefined);
  assert.equal(parseEffortMinutes("1234567890   "), undefined);
  assert.equal(parseEffortMinutes(`${"9".repeat(65)}min`), undefined);

  // 2. Arbitrary/writable PATH entries (including D:\Git\cmd, D:\Git\bin, '.', temp, user profile, LocalAppData, and custom dirs) are rejected
  assert.equal(isSafePathEntry("."), false);
  assert.equal(isSafePathEntry("relative/bin"), false);
  assert.equal(isSafePathEntry("D:\\Git\\cmd"), false);
  assert.equal(isSafePathEntry("D:\\Git\\bin"), false);
  assert.equal(isSafePathEntry("C:\\CustomWritable"), false);
  assert.equal(isSafePathEntry("D:\\tools\\bin"), false);
  assert.equal(isSafePathEntry(os.tmpdir()), false);
  if (process.env.USERPROFILE) assert.equal(isSafePathEntry(process.env.USERPROFILE), false);
  if (process.env.LOCALAPPDATA) assert.equal(isSafePathEntry(process.env.LOCALAPPDATA), false);
  if (process.platform === "win32" && process.env.ProgramFiles) {
    assert.equal(isSafePathEntry(path.win32.join(process.env.ProgramFiles, "Git", "cmd")), true);
  }

  const filteredPath = buildSafeSystemPath(
    [".", "D:\\Git\\cmd", "C:\\CustomWritable", os.tmpdir(), process.env.LOCALAPPDATA ?? "", "C:\\Windows\\System32"].filter(Boolean).join(path.delimiter)
  );
  assert.equal(filteredPath.includes("D:\\Git\\cmd"), false);
  assert.equal(filteredPath.includes("CustomWritable"), false);
  assert.equal(filteredPath.includes(os.tmpdir()), false);
  assert.ok(filteredPath.toLowerCase().includes("system32"));

  const fallbackPath = buildSafeSystemPath("");
  assert.equal(fallbackPath.toLowerCase().includes("d:\\git"), false);
  assert.equal(fallbackPath.includes(os.tmpdir()), false);
  assert.ok(fallbackPath.toLowerCase().includes("system32"));

  // 3. Absolute Git executable resolution rejects unsafe-only PATH and fails safely when no trusted Git exists
  assert.throws(
    () =>
      resolveGitExecutable(
        [".", "D:\\Git\\cmd", "D:\\Git\\bin", "C:\\CustomWritable", os.tmpdir(), process.env.LOCALAPPDATA ?? ""]
          .filter(Boolean)
          .join(path.delimiter),
        ""
      ),
    /Unable to locate a trusted absolute git executable/
  );

  // 3b. Explicit SAFETY_COURT_GIT_EXECUTABLE validation
  const gitTempDir = makeTempDir("sc-git-exe-");
  try {
    const exeName = process.platform === "win32" ? "git.exe" : "git";
    const validDummyGit = path.join(gitTempDir, exeName);
    const wrongExe = path.join(gitTempDir, process.platform === "win32" ? "cmd.exe" : "sh");
    writeFileSync(validDummyGit, "", "utf8");
    writeFileSync(wrongExe, "", "utf8");

    assert.equal(resolveGitExecutable("", validDummyGit), path.resolve(validDummyGit));
    assert.throws(() => resolveGitExecutable("", "relative/git.exe"), /must be an absolute path/);
    assert.throws(() => resolveGitExecutable("", path.join(gitTempDir, "missing", exeName)), /does not exist or is not a regular file/);
    assert.throws(() => resolveGitExecutable("", gitTempDir), new RegExp(`must point to ${exeName}`));
    assert.throws(() => resolveGitExecutable("", wrongExe), new RegExp(`must point to ${exeName}`));
  } finally {
    rmSync(gitTempDir, { recursive: true, force: true });
  }

  // 4. Absolute taskkill path construction & malicious SystemRoot handling
  assert.equal(resolveWindowsTaskkillPath("C:\\Windows"), "C:\\Windows\\System32\\taskkill.exe");
  assert.throws(() => resolveWindowsTaskkillPath(""), /SystemRoot is not set/);
  assert.throws(() => resolveWindowsTaskkillPath("relative\\Windows"), /Unsafe SystemRoot/);
  assert.throws(() => resolveWindowsTaskkillPath("C:\\Windows\\..\\Temp"), /Unsafe SystemRoot/);
  assert.throws(() => resolveWindowsTaskkillPath("C:\\CustomDir"), /not a valid Windows system directory/);
  assert.throws(() => resolveWindowsTaskkillPath("D:\\FakeWin"), /not a valid Windows system directory/);
  if (process.env.LOCALAPPDATA) {
    assert.throws(() => resolveWindowsTaskkillPath(process.env.LOCALAPPDATA), /not a valid Windows system directory/);
  }
});
