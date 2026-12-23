import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FixAttemptResult, NormalizedIssue } from "../types.js";
import { getWorktreeDiff } from "../utils/git-worktree.js";
import { redactSecrets } from "../utils/logger.js";

export const DEFAULT_TIRION_TIMEOUT_MS = 300_000;

/**
 * Resolves the Tirion execution timeout in milliseconds from an explicit override,
 * `TIRION_TIMEOUT_MS`, `TIRION_TIMEOUT_SECONDS`, or the 300s local-LLM default.
 */
export function resolveTirionTimeoutMs(overrideMs?: number): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) {
    return overrideMs;
  }
  const envMs = Number(process.env.TIRION_TIMEOUT_MS);
  if (process.env.TIRION_TIMEOUT_MS && Number.isFinite(envMs) && envMs > 0) {
    return envMs;
  }
  const envSeconds = Number(process.env.TIRION_TIMEOUT_SECONDS);
  if (process.env.TIRION_TIMEOUT_SECONDS && Number.isFinite(envSeconds) && envSeconds > 0) {
    return envSeconds * 1000;
  }
  return DEFAULT_TIRION_TIMEOUT_MS;
}

export interface ParsedTirionResult {
  readonly sessionId?: string;
  readonly exitClassification?: string;
  readonly stopReason?: string;
  readonly toolCalls?: number;
  readonly toolSuccesses?: number;
  readonly toolErrors?: number;
  readonly toolDenials?: number;
  readonly finalTextPreview?: string;
}

/**
 * Safely parses Tirion's `--format result-json` stdout payload for diagnostic logging
 * and failure classification, redacting any secret-like tokens in `final_text`.
 */
export function parseTirionResultJson(stdout: string): ParsedTirionResult | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;

  const lines = trimmed.split(/\r?\n/).reverse();
  for (const candidate of [trimmed, ...lines]) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const tools = (parsed.tools && typeof parsed.tools === "object"
        ? parsed.tools
        : undefined) as Record<string, unknown> | undefined;
      const finalText = typeof parsed.final_text === "string" ? parsed.final_text : undefined;
      const redactedPreview = finalText
        ? redactSecrets(finalText.replace(/\s+/g, " ").trim()).slice(0, 300)
        : undefined;

      return {
        ...(typeof parsed.session_id === "string" ? { sessionId: parsed.session_id } : {}),
        ...(typeof parsed.exit_classification === "string"
          ? { exitClassification: parsed.exit_classification }
          : {}),
        ...(typeof parsed.stop_reason === "string" ? { stopReason: parsed.stop_reason } : {}),
        ...(typeof tools?.calls === "number" ? { toolCalls: tools.calls } : {}),
        ...(typeof tools?.successes === "number" ? { toolSuccesses: tools.successes } : {}),
        ...(typeof tools?.errors === "number" ? { toolErrors: tools.errors } : {}),
        ...(typeof tools?.denials === "number" ? { toolDenials: tools.denials } : {}),
        ...(redactedPreview ? { finalTextPreview: redactedPreview } : {})
      };
    } catch {
      // Try next candidate line.
    }
  }
  return undefined;
}

export interface TirionRunOptions {
  readonly command?: string;
  readonly commandArgsPrefix?: readonly string[];
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly issue: NormalizedIssue;
  readonly prompt: string;
  readonly timeoutMs?: number;
  readonly attempt: number;
  readonly ollamaModel?: string;
  readonly tirionHomeDir?: string;
  readonly forceMock?: boolean;
  readonly allowMockFallback?: boolean;
  readonly simulateBrokenFixForIssueKeys?: readonly string[];
}

const STRIPPED_CLOUD_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",

  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "AGENTCC_API_KEY",
  "TIRION_BUILD_PROVIDER_PROFILE"
];

/**
 * Ensures an isolated `TIRION_HOME` configuration exists with telemetry, trace uploads,
 * and remote feedback strictly disabled, bound to local Ollama (`qwen2.5-coder:3b`).
 */
export function ensurePrivacySafeTirionHome(tirionHomeDir: string, ollamaModel = "qwen2.5-coder:3b"): string {
  const absHome = path.resolve(tirionHomeDir);
  const configDir = path.join(absHome, "config");
  mkdirSync(configDir, { recursive: true });

  const settingsToml = `[telemetry]
enabled = false

[traces]
uploads_enabled = false

[feedback]
uploads_enabled = false

[diagnostics]
report_uploads_enabled = false

[memory]
enabled = false
auto_save = false

[provider_profiles.ollama]
num_ctx = 16384

[provider_profiles.ollama.authentication.primary]
source = "none"

[model_profiles.local_qwen]
provider_profile = "ollama"
base_model = "${ollamaModel.replace(/"/g, "")}"

[provider_profiles.google.authentication.primary]
source = "environment"
name = "GEMINI_API_KEY"

[model_profiles.gemini_worker]
provider_profile = "google"
base_model = "gemini-3.1-flash-lite"

[roles]
build = "gemini_worker"
utility = "local_qwen"
plan = "local_qwen"
ask = "local_qwen"
`;

  writeFileSync(path.join(configDir, "user-settings.toml"), settingsToml, "utf8");
  return absHome;
}

export function buildTirionEnv(tirionHomeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_CLOUD_ENV_VARS) {
    delete env[key];
  }
  env.TIRION_HOME = tirionHomeDir;
  delete env.TIRION_OFFLINE;
  env.TIRION_DISABLE_TRACE_UPLOADS = "1";
  env.TIRION_DISABLE_TELEMETRY = "1";
  return env;
}

export interface SpawnedCommandOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly spawnError?: string;
}

export function resolveWindowsTaskkillPath(systemRoot = process.env.SystemRoot): string {
  if (!systemRoot || !systemRoot.trim()) {
    throw new Error("SystemRoot is not set; cannot resolve taskkill.exe safely.");
  }
  const trimmed = systemRoot.trim();
  if (!path.win32.isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) {
    throw new Error(`Unsafe SystemRoot path: ${trimmed}`);
  }
  if (!/^[A-Za-z]:\\Windows$/i.test(trimmed)) {
    throw new Error(`SystemRoot is not a valid Windows system directory: ${trimmed}`);
  }
  const taskkillPath = path.win32.join(trimmed, "System32", "taskkill.exe");
  if (process.platform === "win32" && (!existsSync(taskkillPath) || !statSync(taskkillPath).isFile())) {
    throw new Error(`Trusted taskkill.exe not found at ${taskkillPath}`);
  }
  return taskkillPath;
}

/**
 * Invokes an external CLI safely via `spawn` with `shell: false` (no shell interpolation)
 * and enforces a wall-clock timeout with forced process termination on hang.
 */
export function runCommandWithTimeout(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<SpawnedCommandOutput> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(params.command, [...params.args], {
        cwd: params.cwd,
        env: params.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      settled = true;
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: Date.now() - startedAt,
        spawnError: err instanceof Error ? err.message : String(err)
      });
      return;
    }

    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
        ...(spawnError ? { spawnError } : {})
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      finish(null, err.message);
    });

    child.on("close", (code) => {
      finish(code);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore termination race.
      }
      setTimeout(() => {
        if (!settled && child.pid) {
          if (process.platform === "win32") {
            const taskkillPath = resolveWindowsTaskkillPath();
            const system32Dir = path.win32.dirname(taskkillPath);
            spawn(taskkillPath, ["/T", "/F", "/PID", String(child.pid)], {
              env: {
                SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
                PATH: system32Dir
              },
              shell: false,
              windowsHide: true,
              stdio: "ignore"
            });
          } else {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore termination race.
            }
          }
          finish(143, `Process timed out after ${params.timeoutMs} ms`);
        }
      }, 1500);
    }, params.timeoutMs);
  });
}

/**
 * Deterministic local mock fixer used in Mode A dry-runs or when Tirion hangs/is unavailable.
 * Modifies only the isolated worktree file so real Git diffs, unit tests, and reverts are exercised.
 */
export async function applyMockFixInWorktree(params: {
  readonly issue: NormalizedIssue;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly attempt: number;
  readonly simulateBrokenFix?: boolean;
}): Promise<FixAttemptResult> {
  const startedAt = Date.now();
  const absFile = path.join(params.worktreePath, params.issue.filePath);

  if (!existsSync(absFile)) {
    return {
      attempt: params.attempt,
      engine: "mock-fixer",
      simulated: true,
      success: false,
      timedOut: false,
      exitCode: 1,
      stdout: "",
      stderr: `Target file not found in worktree: ${params.issue.filePath}`,
      worktreePath: params.worktreePath,
      branchName: params.branchName,
      changedFiles: [],
      durationMs: Date.now() - startedAt,
      error: `Missing file ${params.issue.filePath}`
    };
  }

  const original = readFileSync(absFile, "utf8");
  let updated = original;

  if (params.simulateBrokenFix) {
    // Deliberately introduce a regression (replace `var` while breaking the discount math)
    // so Verifier catches the broken test, retries up to max 2 attempts, and reverts!
    updated = original
      .replace(/\bvar\s+finalPrice\b/, "const finalPrice")
      .replace("price - price * discountRate", "price * discountRate");
  } else if (params.issue.rule === "javascript:S3504") {
    updated = original
      .replace(/\bvar\s+total\s*=\s*0;/g, "let total = 0;")
      .replace(/value\s*==\s*null/g, "value === null || value === undefined")
      .replace(/\bvar\s+/g, "let ");
  } else if (params.issue.rule === "javascript:S1481") {
    updated = original
      .split(/\r?\n/)
      .filter((line) => !line.includes("unusedFlag"))
      .join("\n");
  }

  if (updated === original) {
    return {
      attempt: params.attempt,
      engine: "mock-fixer",
      simulated: true,
      success: false,
      timedOut: false,
      exitCode: 1,
      stdout: "",
      stderr: "Mock fixer produced no diff.",
      worktreePath: params.worktreePath,
      branchName: params.branchName,
      changedFiles: [],
      durationMs: Date.now() - startedAt,
      error: "No matching code transformation produced a diff."
    };
  }

  writeFileSync(absFile, updated, "utf8");
  const diff = await getWorktreeDiff(params.worktreePath, params.baseBranch);

  return {
    attempt: params.attempt,
    engine: "mock-fixer",
    simulated: true,
    success: diff.hasChanges,
    timedOut: false,
    exitCode: diff.hasChanges ? 0 : 1,
    stdout: `[SIMULATED MOCK FIXER] Applied deterministic remediation for ${params.issue.rule} in ${params.issue.filePath}.`,
    stderr: "",
    worktreePath: params.worktreePath,
    branchName: params.branchName,
    changedFiles: diff.changedFiles,
    durationMs: Date.now() - startedAt,
    ...(diff.hasChanges ? {} : { error: "No Git diff detected after mock fix." })
  };
}

/**
 * Runs Tirion CLI in an isolated worktree using local Ollama (`qwen2.5-coder:3b`)
 * with zero telemetry/trace uploads. Never claims success solely from stdout text:
 * requires an actual Git diff inside the worktree, and falls back to the mock fixer
 * only when `allowMockFallback` is explicitly true.
 */
export async function invokeTirionFixer(options: TirionRunOptions): Promise<FixAttemptResult> {
  const simulateBroken =
    options.simulateBrokenFixForIssueKeys?.includes(options.issue.sonarKey) ??
    options.issue.sonarKey === "MOCK-SQ-103";

  if (options.forceMock) {
    return applyMockFixInWorktree({
      issue: options.issue,
      worktreePath: options.worktreePath,
      branchName: options.branchName,
      baseBranch: options.baseBranch,
      attempt: options.attempt,
      simulateBrokenFix: simulateBroken
    });
  }

  const command = options.command || process.env.TIRION_COMMAND || "tirion";
  const timeoutMs = resolveTirionTimeoutMs(options.timeoutMs);
  const timeoutSeconds = Math.max(10, Math.ceil(timeoutMs / 1000));
  const tirionHome = ensurePrivacySafeTirionHome(
    options.tirionHomeDir ?? path.join("state", "tirion-home"),
    options.ollamaModel ?? process.env.OLLAMA_MODEL ?? "qwen2.5-coder:3b"
  );
  const env = buildTirionEnv(tirionHome);

  const args = [
    ...(options.commandArgsPrefix ?? []),
    "--ephemeral",
    "--no-memory-auto-save",
    "--no-subagents",
    "--in-process",
    "--cd",
    options.worktreePath,
    "--timeout",
    String(timeoutSeconds),
    "--format",
    "result-json",
    "--prompt",
    options.prompt
  ];

  const cmdResult = await runCommandWithTimeout({
    command,
    args,
    cwd: options.worktreePath,
    env,
    timeoutMs: timeoutMs + 5000
  });

  const diff = await getWorktreeDiff(options.worktreePath, options.baseBranch);
  const parsedResult = parseTirionResultJson(cmdResult.stdout);
  const timedOut = cmdResult.timedOut || cmdResult.exitCode === 143;
  const tirionWorked = !timedOut && !cmdResult.spawnError && cmdResult.exitCode === 0 && diff.hasChanges;

  if (tirionWorked) {
    return {
      attempt: options.attempt,
      engine: "tirion-cli",
      simulated: false,
      success: true,
      timedOut: false,
      exitCode: cmdResult.exitCode,
      stdout: cmdResult.stdout,
      stderr: cmdResult.stderr,
      worktreePath: options.worktreePath,
      branchName: options.branchName,
      changedFiles: diff.changedFiles,
      durationMs: cmdResult.durationMs
    };
  }

  const noDiffDetail =
    parsedResult?.toolCalls === 0
      ? `Tirion exited 0 with 0 tool calls (stop_reason=${parsedResult.stopReason ?? "unknown"}) and produced no Git diff in the worktree`
      : "Tirion completed without producing a Git diff in the worktree";

  const failureReason = cmdResult.spawnError
    ? `Tirion spawn error: ${cmdResult.spawnError}`
    : timedOut
      ? `Tirion timed out after ${timeoutMs} ms (exitCode=${cmdResult.exitCode ?? "null"})`
      : cmdResult.exitCode !== 0
        ? `Tirion exited with code ${cmdResult.exitCode}`
        : noDiffDetail;

  if (options.allowMockFallback) {
    const fallbackResult = await applyMockFixInWorktree({
      issue: options.issue,
      worktreePath: options.worktreePath,
      branchName: options.branchName,
      baseBranch: options.baseBranch,
      attempt: options.attempt,
      simulateBrokenFix: simulateBroken
    });
    return {
      ...fallbackResult,
      stderr: `${failureReason}; used mock-fixer fallback. ${cmdResult.stderr}`.trim()
    };
  }

  return {
    attempt: options.attempt,
    engine: "tirion-cli",
    simulated: false,
    success: false,
    timedOut,
    exitCode: cmdResult.exitCode,
    stdout: cmdResult.stdout,
    stderr: cmdResult.stderr,
    worktreePath: options.worktreePath,
    branchName: options.branchName,
    changedFiles: diff.changedFiles,
    durationMs: cmdResult.durationMs,
    error: failureReason
  };
}
