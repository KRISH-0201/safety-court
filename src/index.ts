import { loadDotEnvFile, SafetyCourtPipeline, type SafetyCourtConfig } from "./workflow/pipeline.js";
import type { ExecutionMode } from "./types.js";

export interface CliOptions {
  readonly mode?: ExecutionMode;
  readonly repoPath?: string;
  readonly resume?: boolean;
  readonly useLocalOllama?: boolean;
  readonly useTirion?: boolean;
  readonly help?: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let mode: ExecutionMode | undefined;
  let repoPath: string | undefined;
  let resume = true;
  let useLocalOllama = false;
  let useTirion: boolean | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      mode = "dry-run";
    } else if (arg === "--live") {
      mode = "live";
    } else if (arg === "--no-resume") {
      resume = false;
    } else if (arg === "--use-ollama") {
      useLocalOllama = true;
    } else if (arg === "--use-tirion") {
      useTirion = true;
    } else if (arg === "--mock-fixer") {
      useTirion = false;
    } else if (arg === "--repo" && i + 1 < argv.length) {
      repoPath = argv[i + 1];
      i += 1;
    }
  }

  return { mode, repoPath, resume, useLocalOllama, useTirion, help };
}

function printHelp(): void {
  console.log(`Safety Court - Autonomous Crash-Resilient Technical Debt Remediation

Usage:
  npm run dry-run                 Run Mode A (local mock SonarQube + disposable repo + checkpoints)
  npm run live                    Run Mode B (real SonarQube + Tirion CLI + GitHub PRs)
  node dist/index.js [options]

Options:
  --dry-run                       Force local dry-run mode (no external credentials required)
  --live                          Force live integration mode
  --no-resume                     Start a fresh run instead of resuming an unfinished checkpoint
  --use-ollama                    Consult local Ollama (qwen2.5-coder:3b) during Judge evaluation
  --use-tirion                    Use Tirion CLI coding worker (default in --live mode)
  --mock-fixer                    Use deterministic mock fixer instead of Tirion CLI
  --repo <path>                   Target Git repository path
  -h, --help                      Show this help message
`);
}

async function main(): Promise<void> {
  loadDotEnvFile();
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }

  const config: Partial<SafetyCourtConfig> = {
    ...(parsed.mode ? { mode: parsed.mode } : {}),
    ...(parsed.repoPath ? { repoPath: parsed.repoPath } : {}),
    resume: parsed.resume,
    useLocalOllama: parsed.useLocalOllama,
    ...(parsed.useTirion !== undefined ? { useTirion: parsed.useTirion } : {})
  };

  const pipeline = new SafetyCourtPipeline(config);
  const result = await pipeline.run();

  console.log("\n=== Safety Court Summary ===");
  console.log(`Run ID:       ${result.report.runId}`);
  console.log(`Mode:         ${result.report.mode} (simulated=${result.report.simulated})`);
  console.log(`Resumed:      ${result.resumed}`);
  console.log(`Total Issues: ${result.report.totalIssues}`);
  console.log(`Scouted:      ${result.report.counts.scouted}`);
  console.log(`Scored:       ${result.report.counts.scored}`);
  console.log(`Fixed:        ${result.report.counts.fixed}`);
  console.log(`Verified:     ${result.report.counts.verified}`);
  console.log(`PRs Opened:   ${result.report.counts.pr_opened}`);
  console.log(`Skipped:      ${result.report.counts.skipped}`);
  console.log(`Reverted:     ${result.report.counts.reverted}`);
  console.log(`Failed:       ${result.report.counts.failed}`);
  console.log(`Report (MD):  ${result.report.reportMarkdownPath}`);
  console.log(`Report (JSON):${result.report.reportJsonPath}`);
  console.log(`Log File:     ${result.report.logFilePath}`);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("index.js") || process.argv[1].endsWith("index.ts"));

if (isEntrypoint) {
  main().catch((error) => {
    console.error("Safety Court fatal error:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
