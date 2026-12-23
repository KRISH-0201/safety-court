import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadDotEnvFile, SafetyCourtPipeline } from "./workflow/pipeline.js";

const DURATION_MS = 6 * 60 * 60 * 1000;
const CYCLE_INTERVAL_MS = 5 * 60 * 1000;

const stateDir = path.resolve("state/overnight");
const runsDir = path.resolve("runs");
const logPath = path.join(runsDir, "overnight-runner.log");
const runStatePath = path.join(stateDir, "overnight-runner.json");

function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  appendFileSync(logPath, line + "\n", "utf8");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  loadDotEnvFile();
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });

  let startedAt = 0;

  if (existsSync(runStatePath)) {
    try {
      startedAt = JSON.parse(readFileSync(runStatePath, "utf8")).startedAt;
    } catch {
      startedAt = 0;
    }
  }

  if (!Number.isFinite(startedAt) || startedAt <= 0 || Date.now() - startedAt >= DURATION_MS) {
    startedAt = Date.now();
    writeFileSync(runStatePath, JSON.stringify({ startedAt }, null, 2), "utf8");
  }

  const deadline = startedAt + DURATION_MS;

  log(`OVERNIGHT RUN START/RESUME. Deadline: ${new Date(deadline).toISOString()}`);
  log("Mode: LIVE | Tirion: enabled | Mock fallback: disabled");

  while (Date.now() < deadline) {
    const cycleId = `overnight-${new Date().toISOString().replace(/[:.]/g, "-")}`;

    log(`Starting pipeline cycle: ${cycleId}`);

    try {
      const pipeline = new SafetyCourtPipeline({
        mode: "live",
        resume: true,
        useTirion: true,
        allowMockFallback: false,
        maxIssues: 20,
        runId: cycleId,
        silentConsole: false,
        stateDir,
        runsDir,
        reportsDir: path.resolve("reports"),
        worktreesDir: path.resolve("worktrees")
      });

      const result = await pipeline.run();

      log(
        `CYCLE COMPLETE: runId=${result.report.runId}, simulated=${result.report.simulated}, ` +
        `scouted=${result.report.counts.scouted}, fixed=${result.report.counts.fixed}, ` +
        `verified=${result.report.counts.verified}, PRs=${result.report.counts.pr_opened}, ` +
        `skipped=${result.report.counts.skipped}, reverted=${result.report.counts.reverted}, ` +
        `failed=${result.report.counts.failed}`
      );
    } catch (error) {
      log(`CYCLE ERROR: ${error instanceof Error ? error.message : String(error)}`);
    }

    const remaining = deadline - Date.now();
    if (remaining > 0) {
      log(`Waiting before next cycle. Remaining window: ${Math.round(remaining / 60000)} minutes.`);
      await sleep(Math.min(CYCLE_INTERVAL_MS, remaining));
    }
  }

  log("SIX-HOUR RUN WINDOW FINISHED.");
}

main().catch((error) => {
  log(`RUNNER FATAL ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
