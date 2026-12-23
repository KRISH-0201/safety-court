import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createOmega, defineHarness, tool } from "@future-agi/omega-sdk";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { defineWorkflow, inputStep, outputStep, toolStep } from "@future-agi/omega-core/framework";
import type {
  ExecutionMode,
  IssueCheckpointRecord,
  RunCheckpointState,
  RunReportSummary
} from "../types.js";
import { SafetyCourtLogger } from "../utils/logger.js";
import { CheckpointManager } from "./checkpoint.js";
import { FailureMemoryStore } from "../memory/failure-memory.js";
import { SonarIntegration } from "../integrations/sonar.js";
import { GitHubIntegration } from "../integrations/github.js";
import { resolveTirionTimeoutMs } from "../integrations/tirion.js";
import {
  ensureDryRunSampleRepo,
  getCurrentBranch,
  isGitRepository,
  revertAndCleanupWorktree
} from "../utils/git-worktree.js";
import { ScoutAgent } from "../agents/scout.js";
import { JudgeAgent } from "../agents/judge.js";
import { FixerAgent } from "../agents/fixer.js";
import { VerifierAgent } from "../agents/verifier.js";
import { ReporterAgent } from "../agents/reporter.js";

export interface SafetyCourtConfig {
  readonly mode: ExecutionMode;
  readonly repoPath?: string;
  readonly stateDir?: string;
  readonly runsDir?: string;
  readonly reportsDir?: string;
  readonly worktreesDir?: string;
  readonly stateFilePath?: string;
  readonly workflowRunsPath?: string;
  readonly omegaToolJournalPath?: string;
  readonly failureMemoryPath?: string;
  readonly omegaHarnessDir?: string;
  readonly runId?: string;
  readonly resume?: boolean;
  readonly useLocalOllama?: boolean;
  readonly ollamaBaseUrl?: string;
  readonly ollamaModel?: string;
  readonly useTirion?: boolean;
  readonly tirionCommand?: string;
  readonly tirionTimeoutMs?: number;
  readonly allowMockFallback?: boolean;
  readonly maxIssues?: number;
  readonly sonarHostUrl?: string;
  readonly sonarToken?: string;
  readonly sonarProjectKey?: string;
  readonly githubToken?: string;
  readonly githubOwner?: string;
  readonly githubRepo?: string;
  readonly silentConsole?: boolean;
  readonly reuseDryRunRepo?: boolean;
  readonly simulateBrokenFixForIssueKeys?: readonly string[];
  readonly onIssueProcessed?: (record: IssueCheckpointRecord, state: RunCheckpointState) => void | Promise<void>;
  readonly onCheckpointEvent?: (stage: string, state: RunCheckpointState) => void | Promise<void>;
}

export interface PipelineExecutionResult {
  readonly state: RunCheckpointState;
  readonly report: RunReportSummary;
  readonly resumed: boolean;
  readonly stepsExecuted: readonly string[];
}

/**
 * Loads `.env` values into `process.env` without overwriting already-exported variables
 * and without ever logging secret values.
 */
export function loadDotEnvFile(envPath = path.resolve(".env")): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function resolvePipelineConfig(overrides: Partial<SafetyCourtConfig> = {}): SafetyCourtConfig {
  const envMode = process.env.SAFETY_COURT_MODE === "live" ? "live" : "dry-run";
  const mode: ExecutionMode = overrides.mode ?? envMode;

  return {
    mode,
    repoPath: overrides.repoPath ?? (process.env.TARGET_REPO_PATH || undefined),
    stateDir: overrides.stateDir ?? path.resolve("state"),
    runsDir: overrides.runsDir ?? path.resolve("runs"),
    reportsDir: overrides.reportsDir ?? path.resolve("reports"),
    worktreesDir: overrides.worktreesDir ?? path.resolve("worktrees"),
    stateFilePath: overrides.stateFilePath,
    workflowRunsPath: overrides.workflowRunsPath,
    omegaToolJournalPath: overrides.omegaToolJournalPath,
    failureMemoryPath: overrides.failureMemoryPath,
    omegaHarnessDir: overrides.omegaHarnessDir,
    runId: overrides.runId,
    resume: overrides.resume ?? true,
    useLocalOllama: overrides.useLocalOllama ?? false,
    ollamaBaseUrl: overrides.ollamaBaseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434/v1",
    ollamaModel: overrides.ollamaModel ?? process.env.OLLAMA_MODEL ?? "qwen2.5-coder:3b",
    useTirion: overrides.useTirion ?? mode === "live",
    tirionCommand: overrides.tirionCommand ?? process.env.TIRION_COMMAND ?? "tirion",
    tirionTimeoutMs: resolveTirionTimeoutMs(overrides.tirionTimeoutMs),
    allowMockFallback: overrides.allowMockFallback ?? (overrides.useTirion === true ? false : mode === "dry-run"),
    maxIssues: overrides.maxIssues ?? 20,
    sonarHostUrl: overrides.sonarHostUrl ?? process.env.SONAR_HOST_URL,
    sonarToken: overrides.sonarToken ?? process.env.SONAR_TOKEN,
    sonarProjectKey: overrides.sonarProjectKey ?? process.env.SONAR_PROJECT_KEY,
    githubToken: overrides.githubToken ?? process.env.GITHUB_TOKEN,
    githubOwner: overrides.githubOwner ?? process.env.GITHUB_OWNER,
    githubRepo: overrides.githubRepo ?? process.env.GITHUB_REPO,
    silentConsole: overrides.silentConsole ?? false,
    reuseDryRunRepo: overrides.reuseDryRunRepo ?? false,
    simulateBrokenFixForIssueKeys: overrides.simulateBrokenFixForIssueKeys,
    onIssueProcessed: overrides.onIssueProcessed,
    onCheckpointEvent: overrides.onCheckpointEvent
  };
}

/**
 * Safety Court crash-resilient orchestration pipeline.
 *
 * Combines:
 * - Omega SDK (`defineHarness`, `createOmega`, `defineWorkflow`, `createWorkflowCheckpointer`)
 * - Atomic per-issue checkpointing (`CheckpointManager`)
 * - `@future-agi/omega-memory` failure memory (`FailureMemoryStore`)
 * - Five specialized agents (Scout, Judge, Fixer, Verifier, Reporter)
 * - Isolated Git worktrees with automatic revert on verification failure
 */
export class SafetyCourtPipeline {
  readonly config: SafetyCourtConfig;

  constructor(config: Partial<SafetyCourtConfig> = {}) {
    this.config = resolvePipelineConfig(config);
  }

  async run(): Promise<PipelineExecutionResult> {
    const stateDir = path.resolve(this.config.stateDir ?? "state");
    const runsDir = path.resolve(this.config.runsDir ?? "runs");
    const reportsDir = path.resolve(this.config.reportsDir ?? "reports");
    const worktreesDir = path.resolve(this.config.worktreesDir ?? "worktrees");

    const checkpoint = new CheckpointManager({
      stateFilePath: this.config.stateFilePath ?? path.join(stateDir, "checkpoint.json"),
      workflowRunsPath: this.config.workflowRunsPath ?? path.join(stateDir, "omega-workflow-runs.json"),
      omegaHomeDir: path.join(stateDir, "omega-home")
    });

    // Peek existing unfinished state before choosing repo/runId so crash recovery
    // stays bound to the exact same runId and sample repository path.
    const existing = this.config.resume !== false ? checkpoint.load() : undefined;
    const willResume = Boolean(existing && !existing.completed);

    let repoPath = this.config.repoPath ? path.resolve(this.config.repoPath) : undefined;
    let baseBranch = "main";

    if (willResume && existing) {
      repoPath = existing.repoPath;
      baseBranch = existing.baseBranch;
    } else if (this.config.mode === "dry-run" && !repoPath) {
      const sampleRepoDir = path.join(stateDir, "dry-run-sample-repo");
      if (this.config.reuseDryRunRepo && (await isGitRepository(sampleRepoDir))) {
        repoPath = sampleRepoDir;
        baseBranch = await getCurrentBranch(sampleRepoDir);
      } else {
        const fixture = await ensureDryRunSampleRepo(sampleRepoDir);
        repoPath = fixture.repoPath;
        baseBranch = fixture.baseBranch;
      }
    } else {
      repoPath = repoPath ?? process.cwd();
      if (!(await isGitRepository(repoPath))) {
        throw new Error(`Target repository is not a valid Git work tree: ${repoPath}`);
      }
      baseBranch = await getCurrentBranch(repoPath);
    }

    const generatedRunId =
      this.config.runId ??
      `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const { state: initialState, resumed } = checkpoint.initOrResume({
      runId: generatedRunId,
      mode: this.config.mode,
      repoPath,
      baseBranch,
      resume: this.config.resume
    });

    const logger = new SafetyCourtLogger({
      runId: initialState.runId,
      logDir: runsDir,
      silentConsole: this.config.silentConsole,
      extraSecrets: [
        ...(this.config.sonarToken ? [this.config.sonarToken] : []),
        ...(this.config.githubToken ? [this.config.githubToken] : [])
      ]
    });

    const failureMemory = new FailureMemoryStore(
      this.config.failureMemoryPath ?? path.join(stateDir, "failure-memory.json")
    );

    const sonar = new SonarIntegration({
      mode: this.config.mode,
      hostUrl: this.config.sonarHostUrl,
      token: this.config.sonarToken,
      projectKey: this.config.sonarProjectKey
    });

    const github = new GitHubIntegration({
      mode: this.config.mode,
      token: this.config.githubToken,
      owner: this.config.githubOwner,
      repo: this.config.githubRepo
    });

    const scoutAgent = new ScoutAgent({
      sonar,
      checkpoint,
      logger,
      maxIssues: this.config.maxIssues
    });

    const judgeAgent = new JudgeAgent({
      checkpoint,
      logger,
      useLocalOllama: this.config.useLocalOllama,
      ollamaBaseUrl: this.config.ollamaBaseUrl,
      ollamaModel: this.config.ollamaModel
    });

    const fixerAgent = new FixerAgent({
      repoPath,
      baseBranch,
      worktreesDir,
      checkpoint,
      failureMemory,
      logger,
      tirionCommand: this.config.tirionCommand,
      tirionTimeoutMs: this.config.tirionTimeoutMs,
      tirionHomeDir: path.join(stateDir, "tirion-home"),
      ollamaModel: this.config.ollamaModel,
      forceMockFixer: !this.config.useTirion,
      allowMockFallback: this.config.allowMockFallback,
      simulateBrokenFixForIssueKeys: this.config.simulateBrokenFixForIssueKeys
    });

    const verifierAgent = new VerifierAgent({
      sonar,
      checkpoint,
      failureMemory,
      logger
    });

    const reporterAgent = new ReporterAgent({
      github,
      checkpoint,
      logger,
      reportsDir
    });

    logger.info("Pipeline", resumed ? "Resuming unfinished Safety Court run." : "Starting new Safety Court run.", {
      runId: initialState.runId,
      mode: this.config.mode,
      repoPath,
      baseBranch,
      resumed,
      useLocalOllama: Boolean(this.config.useLocalOllama),
      useTirion: Boolean(this.config.useTirion)
    });

    // Install graceful Ctrl+C / SIGTERM interruption handler
    let interruptedBySignal = false;
    const abortController = new AbortController();
    const onSignal = (signalName: string) => {
      if (interruptedBySignal) return;
      interruptedBySignal = true;
      logger.warn("Pipeline", `Received ${signalName}; persisting checkpoint and stopping safely.`);
      checkpoint.markInterrupted(signalName);
      abortController.abort(new Error(`Interrupted by ${signalName}`));
    };

    const sigintListener = () => onSignal("SIGINT");
    const sigtermListener = () => onSignal("SIGTERM");
    process.on("SIGINT", sigintListener);
    process.on("SIGTERM", sigtermListener);

    const stepsExecuted: string[] = [];
    const harnessDir = this.config.omegaHarnessDir ?? path.join(stateDir, "omega-harness");
    const harness = await defineHarness({
      name: "safety-court",
      rootDir: harnessDir,
      sandbox: "local"
    }).start();

    try {
      const scoutTool = tool({
        name: "safety_court_scout",
        description: "Discover and normalize SonarQube issues.",
        annotations: { idempotent: true },
        inputSchema: { type: "object", additionalProperties: true },
        execute: async () => {
          stepsExecuted.push("scout");
          const result = await scoutAgent.run();
          await this.config.onCheckpointEvent?.("scout", checkpoint.getState());
          return {
            count: result.issues.length,
            reusedFromCheckpoint: result.reusedFromCheckpoint
          };
        }
      });

      const judgeTool = tool({
        name: "safety_court_judge",
        description: "Score issues for risk/complexity and filter unsafe changes.",
        annotations: { idempotent: true },
        inputSchema: { type: "object", additionalProperties: true },
        execute: async () => {
          stepsExecuted.push("judge");
          const accepted = await judgeAgent.run();
          await this.config.onCheckpointEvent?.("judge", checkpoint.getState());
          return {
            acceptedCount: accepted.length,
            acceptedIds: accepted.map((a) => a.issue.id)
          };
        }
      });

      const remediateTool = tool({
        name: "safety_court_remediate",
        description: "Fix, verify, re-scan, and open PRs or revert per accepted issue.",
        annotations: { idempotent: true },
        inputSchema: { type: "object", additionalProperties: true },
        execute: async () => {
          stepsExecuted.push("remediate");
          const candidates = checkpoint
            .listIssueRecords()
            .filter((rec) => rec.judge?.decision === "accept")
            .sort((a, b) => (b.judge?.priorityScore ?? 0) - (a.judge?.priorityScore ?? 0));

          for (const candidate of candidates) {
            if (interruptedBySignal) break;
            const issueId = candidate.issue.id;

            // Never repeat already-completed terminal work
            if (checkpoint.isIssueTerminal(issueId)) {
              logger.info("Pipeline", "Skipping already completed issue from checkpoint.", {
                issueId,
                status: candidate.status
              });
              continue;
            }

            let current = checkpoint.getIssueRecord(issueId)!;

            // Resume fast-path: already verified -> open PR without re-fixing/re-verifying
            if (current.status === "verified") {
              await reporterAgent.openPullRequestForVerifiedIssue(current);
              const updated = checkpoint.getIssueRecord(issueId)!;
              await this.config.onIssueProcessed?.(updated, checkpoint.getState());
              continue;
            }

            // Resume fast-path: already fixed in worktree -> verify directly
            if (current.status === "fixed" && current.lastFix && existsSync(current.lastFix.worktreePath)) {
              const verification = await verifierAgent.verifyFix(current.issue, current.lastFix);
              if (verification.passed) {
                await reporterAgent.openPullRequestForVerifiedIssue(checkpoint.getIssueRecord(issueId)!);
                const updated = checkpoint.getIssueRecord(issueId)!;
                await this.config.onIssueProcessed?.(updated, checkpoint.getState());
                continue;
              }
              await revertAndCleanupWorktree({
                repoPath,
                worktreePath: current.lastFix.worktreePath,
                branchName: current.lastFix.branchName
              });
              current = checkpoint.getIssueRecord(issueId)!;
              if (!checkpoint.canAttemptFix(issueId)) {
                checkpoint.recordReverted(issueId, verification.failureReasons.join("; "));
                const updated = checkpoint.getIssueRecord(issueId)!;
                await this.config.onIssueProcessed?.(updated, checkpoint.getState());
                continue;
              }
            }

            // Main bounded attempt loop (max 2 attempts)
            while (checkpoint.canAttemptFix(issueId) && !interruptedBySignal) {
              current = checkpoint.getIssueRecord(issueId)!;
              const fixResult = await fixerAgent.fixIssue(current);

              if (!fixResult.success) {
                await revertAndCleanupWorktree({
                  repoPath,
                  worktreePath: fixResult.worktreePath,
                  branchName: fixResult.branchName
                });
                const refreshed = checkpoint.getIssueRecord(issueId)!;
                if (!checkpoint.canAttemptFix(issueId)) {
                  if (refreshed.status !== "failed") {
                    checkpoint.recordFailed(issueId, fixResult.error ?? "Fixer failed after max attempts.");
                  }
                  break;
                }
                continue;
              }

              const verification = await verifierAgent.verifyFix(current.issue, fixResult);
              if (verification.passed) {
                await reporterAgent.openPullRequestForVerifiedIssue(checkpoint.getIssueRecord(issueId)!);
                // Keep branch in git for PR, clean up working tree directory safely only in dry-run?
                // Keep worktree intact or clean up? Cleaning up dry-run worktree directory after branch commit is safe; branch remains!
                break;
              }

              // Verification failed: immediately revert worktree changes
              await revertAndCleanupWorktree({
                repoPath,
                worktreePath: fixResult.worktreePath,
                branchName: fixResult.branchName
              });

              const afterVerify = checkpoint.getIssueRecord(issueId)!;
              if (!checkpoint.canAttemptFix(issueId)) {
                checkpoint.recordReverted(
                  issueId,
                  `Verification failed after ${afterVerify.attempts} attempt(s): ${verification.failureReasons.join("; ")}`
                );
                break;
              }
            }

            const finalRecord = checkpoint.getIssueRecord(issueId)!;
            await this.config.onIssueProcessed?.(finalRecord, checkpoint.getState());
            await this.config.onCheckpointEvent?.(`issue:${issueId}`, checkpoint.getState());
          }

          return {
            processedCount: candidates.length,
            interrupted: interruptedBySignal
          };
        }
      });

      const reportTool = tool({
        name: "safety_court_report",
        description: "Generate final morning report and mark workflow complete.",
        annotations: { idempotent: true },
        inputSchema: { type: "object", additionalProperties: true },
        execute: async () => {
          stepsExecuted.push("report");
          if (!interruptedBySignal) {
            checkpoint.markCompleted();
          }
          const summary = reporterAgent.generateMorningReport(checkpoint.getState());
          await this.config.onCheckpointEvent?.("report", checkpoint.getState());
          return {
            reportMarkdownPath: summary.reportMarkdownPath,
            reportJsonPath: summary.reportJsonPath
          };
        }
      });

      const workflow = defineWorkflow({
        id: "safety-court-workflow",
        name: "Safety Court Remediation Workflow",
        steps: [
          inputStep("input"),
          toolStep("scout", scoutTool, { arguments: {} }),
          toolStep("judge", judgeTool, { arguments: {} }),
          toolStep("remediate", remediateTool, { arguments: {} }),
          toolStep("report", reportTool, { arguments: {} }),
          outputStep("final")
        ]
      });

      const journalStore = new FileOmegaDurableTaskJournalStore(
        this.config.omegaToolJournalPath ?? path.join(stateDir, "omega-tool-journal.jsonl")
      );

      const app = createOmega({
        autoTracing: false,
        journal: { store: journalStore, runId: initialState.runId },
        tools: [scoutTool, judgeTool, remediateTool, reportTool]
      });

      // Choose threadId: reuse runId when resuming an aborted/crashed Omega run;
      // if the previous run record completed gracefully (e.g. SIGINT handled cleanly),
      // use a fresh continuation threadId so Omega runs remaining steps cleanly.
      const existingHead = (await checkpoint.workflowRunStore.listByThread(initialState.runId, { limit: 1 }))[0];
      const threadId =
        existingHead && existingHead.status === "succeeded"
          ? `${initialState.runId}-cont-${Date.now()}`
          : initialState.runId;

      const workflowOutput = await app.runWorkflow(
        workflow,
        { runId: initialState.runId, mode: this.config.mode },
        {
          threadId,
          checkpointer: checkpoint.workflowCheckpointer,
          signal: abortController.signal
        }
      );

      if (workflowOutput.status === "failed" && !interruptedBySignal) {
        const failedStep = workflowOutput.steps.find((step) => step.status === "failed");
        throw new Error(failedStep?.error ?? "Omega workflow failed without step error details.");
      }

      const finalState = checkpoint.getState();
      const finalReport = reporterAgent.generateMorningReport(finalState);

      return {
        state: finalState,
        report: finalReport,
        resumed,
        stepsExecuted
      };
    } catch (error) {
      if (interruptedBySignal) {
        const partialState = checkpoint.getState();
        const partialReport = reporterAgent.generateMorningReport(partialState);
        return {
          state: partialState,
          report: partialReport,
          resumed,
          stepsExecuted
        };
      }
      logger.error("Pipeline", "Pipeline execution failed.", {
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    } finally {
      process.off("SIGINT", sigintListener);
      process.off("SIGTERM", sigtermListener);
      await harness.stop();
    }
  }
}
