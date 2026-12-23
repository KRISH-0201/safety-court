import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { ensureDryRunSampleRepo } from "../dist/utils/git-worktree.js";
import type { RunCheckpointState } from "../dist/types.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Pull-the-plug crash recovery: abrupt termination mid-run resumes without repeating completed work", async () => {
  const dir = makeTempDir("sc-crash-");
  try {
    const repo = await ensureDryRunSampleRepo(path.join(dir, "repo"));
    const stateDir = path.join(dir, "state");
    const runsDir = path.join(dir, "runs");
    const reportsDir = path.join(dir, "reports");
    const worktreesDir = path.join(dir, "worktrees");

    const pipelineUrl = pathToFileURL(path.resolve("dist", "workflow", "pipeline.js")).href;
    const workerScriptPath = path.join(dir, "crash-worker.mjs");

    writeFileSync(
      workerScriptPath,
      `import { writeSync } from "node:fs";
import { SafetyCourtPipeline } from ${JSON.stringify(pipelineUrl)};
const crashAfterFirst = process.env.CRASH_AFTER_FIRST === "1";
const pipeline = new SafetyCourtPipeline({
  mode: "dry-run",
  repoPath: ${JSON.stringify(repo.repoPath)},
  stateDir: ${JSON.stringify(stateDir)},
  runsDir: ${JSON.stringify(runsDir)},
  reportsDir: ${JSON.stringify(reportsDir)},
  worktreesDir: ${JSON.stringify(worktreesDir)},
  useLocalOllama: false,
  useTirion: false,
  silentConsole: true,
  onIssueProcessed: async (record, state) => {
    if (crashAfterFirst) {
      writeSync(1, JSON.stringify({ phase: "crashing_after", issueId: record.issue.id, status: record.status, runId: state.runId }) + "\\n");
      // Hard abrupt termination simulating power loss / SIGKILL immediately after atomic checkpoint flush
      process.kill(process.pid, "SIGKILL");
    }
  }
});
const res = await pipeline.run();
writeSync(1, JSON.stringify({
  phase: "completed",
  resumed: res.resumed,
  runId: res.state.runId,
  stepsExecuted: res.stepsExecuted,
  counts: res.report.counts,
  completed: res.state.completed
}) + "\\n");
`,
      "utf8"
    );

    // Phase 1: Start workflow and crash abruptly right after the first issue completes & checkpoints
    const crashedRun = spawnSync(process.execPath, [workerScriptPath], {
      env: { ...process.env, CRASH_AFTER_FIRST: "1" },
      encoding: "utf8",
      timeout: 60_000
    });

    assert.notEqual(crashedRun.status, 0, "Worker should terminate abruptly during simulated crash");
    const crashLine = crashedRun.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith("{"));
    assert.ok(crashLine, `Expected crash marker output before SIGKILL. stderr=${crashedRun.stderr}`);
    const crashMarker = JSON.parse(crashLine) as {
      phase: string;
      issueId: string;
      status: string;
      runId: string;
    };
    assert.equal(crashMarker.phase, "crashing_after");
    assert.equal(crashMarker.status, "pr_opened");

    const checkpointPath = path.join(stateDir, "checkpoint.json");
    const midState = JSON.parse(readFileSync(checkpointPath, "utf8")) as RunCheckpointState;
    assert.equal(midState.completed, false);
    assert.equal(midState.scoutCompleted, true);
    assert.equal(midState.issues[crashMarker.issueId]?.status, "pr_opened");
    assert.equal(midState.issues[crashMarker.issueId]?.attempts, 1);

    // Phase 2: Restart in a brand-new Node process on the exact same checkpoint
    const resumedRun = spawnSync(process.execPath, [workerScriptPath], {
      env: { ...process.env, CRASH_AFTER_FIRST: "0" },
      encoding: "utf8",
      timeout: 60_000
    });

    assert.equal(resumedRun.status, 0, `Resumed run failed: ${resumedRun.stderr}`);
    const summaryLine = resumedRun.stdout
      .trim()
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.startsWith("{"));
    assert.ok(summaryLine, "Expected completed JSON summary from resumed process");
    const resumedSummary = JSON.parse(summaryLine) as {
      phase: string;
      resumed: boolean;
      runId: string;
      stepsExecuted: string[];
      counts: Record<string, number>;
      completed: boolean;
    };

    assert.equal(resumedSummary.resumed, true);
    assert.equal(resumedSummary.runId, crashMarker.runId);
    assert.equal(resumedSummary.completed, true);
    // Omega checkpointing should NOT re-execute scout or judge on resume after mid-remediation crash!
    assert.equal(resumedSummary.stepsExecuted.includes("scout"), false);
    assert.equal(resumedSummary.stepsExecuted.includes("judge"), false);
    assert.equal(resumedSummary.stepsExecuted.includes("remediate"), true);
    assert.equal(resumedSummary.stepsExecuted.includes("report"), true);

    const finalState = JSON.parse(readFileSync(checkpointPath, "utf8")) as RunCheckpointState;
    assert.equal(finalState.completed, true);
    assert.equal(Object.keys(finalState.issues).length, 4);
    assert.equal(finalState.issues[crashMarker.issueId]?.attempts, 1, "Completed issue must NOT be re-attempted");
    assert.equal(resumedSummary.counts.pr_opened, 2);
    assert.equal(resumedSummary.counts.skipped, 1);
    assert.equal(resumedSummary.counts.reverted, 1);

    // Check log file contains timestamped lines from both before and after crash
    const runLog = readFileSync(path.join(runsDir, `${crashMarker.runId}.log`), "utf8");
    assert.ok(runLog.includes("Starting new Safety Court run."));
    assert.ok(runLog.includes("Resuming unfinished Safety Court run."));
    assert.ok(runLog.includes("Skipping already completed issue from checkpoint."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
