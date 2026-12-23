import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import { chatCompletionsModel } from "@future-agi/omega-core/framework";
import type { JudgeDecision, NormalizedIssue } from "../types.js";
import type { CheckpointManager } from "../workflow/checkpoint.js";
import type { SafetyCourtLogger } from "../utils/logger.js";

export interface JudgeAgentDeps {
  readonly checkpoint: CheckpointManager;
  readonly logger: SafetyCourtLogger;
  readonly useLocalOllama?: boolean;
  readonly ollamaBaseUrl?: string;
  readonly ollamaModel?: string;
  readonly ollamaTimeoutMs?: number;
}

export interface JudgedCandidate {
  readonly issue: NormalizedIssue;
  readonly decision: JudgeDecision;
}

const HIGH_RISK_FILE_PATTERN = /(auth|secret|token|password|crypto|credential|permission|oauth|payment|billing|\.env|security)/i;
const HIGH_RISK_TAG_PATTERN = /^(security|cwe|owasp|injection|xss|csrf|ssrf|crypto|authentication)$/i;
const KNOWN_SAFE_RULES = new Set([
  "javascript:S3504",
  "javascript:S1481",
  "javascript:S1128",
  "javascript:S1854",
  "typescript:S3504",
  "typescript:S1481",
  "typescript:S1128",
  "typescript:S1854",
  "typescript:S1874"
]);

/**
 * Validates that any configured LLM URL stays strictly local (loopback Ollama only),
 * enforcing the cost and privacy invariant that code never leaves to cloud LLM endpoints.
 */
export function assertLocalOllamaUrl(urlString: string): URL {
  const parsed = new URL(urlString);
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (!isLoopback) {
    throw new Error(
      `Refusing non-local LLM endpoint "${urlString}". Safety Court permits local Ollama loopback URLs only.`
    );
  }
  return parsed;
}

/**
 * Deterministic safety & risk scoring policy. Fail-closed: security-sensitive,
 * high-effort, blocker, or poorly understood issues are always skipped.
 */
export function scoreIssueDeterministically(issue: NormalizedIssue): JudgeDecision {
  const evaluatedAt = new Date().toISOString();
  const reasons: string[] = [];
  let riskScore = 15;
  let forceSkip = false;

  if (issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT") {
    forceSkip = true;
    riskScore = Math.max(riskScore, 92);
    reasons.push(`Issue type ${issue.type} is security-sensitive`);
  }

  if (HIGH_RISK_FILE_PATTERN.test(issue.filePath)) {
    forceSkip = true;
    riskScore = Math.max(riskScore, 88);
    reasons.push(`Target path "${issue.filePath}" touches sensitive domain logic`);
  }

  if (issue.tags.some((tag) => HIGH_RISK_TAG_PATTERN.test(tag))) {
    forceSkip = true;
    riskScore = Math.max(riskScore, 86);
    reasons.push(`Security tag detected (${issue.tags.join(", ")})`);
  }

  if (issue.severity === "BLOCKER") {
    forceSkip = true;
    riskScore = Math.max(riskScore, 85);
    reasons.push("BLOCKER severity requires human review");
  } else if (issue.severity === "CRITICAL") {
    riskScore += 30;
    reasons.push("CRITICAL severity increases blast radius");
  } else if (issue.severity === "MAJOR") {
    riskScore += 12;
  } else if (issue.severity === "MINOR" || issue.severity === "INFO") {
    riskScore += 0;
  }

  if ((issue.effortMinutes ?? 10) > 30) {
    forceSkip = true;
    riskScore = Math.max(riskScore, 75);
    reasons.push(`Estimated effort ${issue.effortMinutes}min exceeds 30min safe threshold`);
  }

  const ruleKnownSafe = KNOWN_SAFE_RULES.has(issue.rule);
  if (!ruleKnownSafe && issue.type !== "CODE_SMELL") {
    forceSkip = true;
    riskScore = Math.max(riskScore, 72);
    reasons.push(`Rule ${issue.rule} (${issue.type}) is not in safe auto-remediation allowlist`);
  } else if (!ruleKnownSafe && issue.severity !== "MINOR" && issue.severity !== "INFO") {
    riskScore += 20;
    reasons.push(`Unfamiliar rule ${issue.rule} with severity ${issue.severity}`);
  }

  riskScore = Math.min(100, Math.max(0, riskScore));
  const shouldSkip = forceSkip || riskScore >= 65;

  const complexity: JudgeDecision["complexity"] =
    riskScore >= 65 || (issue.effortMinutes ?? 10) > 20
      ? "high"
      : (issue.effortMinutes ?? 10) > 10 || riskScore >= 35
        ? "medium"
        : "low";

  const severityBonus =
    issue.severity === "MAJOR" ? 15 : issue.severity === "MINOR" ? 10 : issue.severity === "INFO" ? 5 : 0;
  const priorityScore = shouldSkip ? 0 : Math.max(1, Math.min(100, 100 - riskScore + severityBonus));

  const explanation = shouldSkip
    ? `SKIP: ${reasons.join("; ")}.`
    : `ACCEPT: Safe localized ${issue.type} (${issue.rule}) in ${issue.filePath}:${issue.line} with risk=${riskScore}/100.`;

  return {
    issueId: issue.id,
    decision: shouldSkip ? "skip" : "accept",
    riskScore,
    priorityScore,
    complexity,
    explanation,
    decidedBy: "deterministic-policy",
    evaluatedAt
  };
}

/**
 * Judge Agent:
 * - Evaluates severity, complexity, and risk
 * - Prioritizes safe, simple issues
 * - Skips security-sensitive, high-risk, or poorly understood issues
 * - Optionally consults local Ollama (`qwen2.5-coder:3b`) via Omega SDK with zero cloud tracing
 */
export class JudgeAgent {
  private readonly deps: JudgeAgentDeps;

  constructor(deps: JudgeAgentDeps) {
    this.deps = deps;
  }

  async evaluateOne(issue: NormalizedIssue): Promise<JudgeDecision> {
    const base = scoreIssueDeterministically(issue);
    if (base.decision === "skip" || !this.deps.useLocalOllama) {
      return base;
    }

    const baseUrl = this.deps.ollamaBaseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434/v1";
    const modelName = this.deps.ollamaModel ?? process.env.OLLAMA_MODEL ?? "qwen2.5-coder:3b";

    try {
      assertLocalOllamaUrl(baseUrl);
      const reachable = await this.isLocalOllamaReachable(baseUrl);
      if (!reachable) {
        this.deps.logger.warn("JudgeAgent", "Local Ollama server unreachable; using deterministic policy.", {
          issueId: issue.id
        });
        return base;
      }

      const llmProvider = chatCompletionsModel({
        id: "ollama-judge",
        baseUrl,
        model: modelName,
        streamOptions: null,
        timeoutMs: this.deps.ollamaTimeoutMs ?? 25_000,
        totalTimeoutMs: this.deps.ollamaTimeoutMs ?? 30_000,
        retry: false
      });

      const judgeAgent = agent({
        id: "safety-court-judge-llm",
        name: "Safety Court Judge",
        model: "ollama-judge",
        temperature: 0,
        instructions: [
          "You are the Safety Court Judge. Respond ONLY with a compact JSON object:",
          '{"decision":"accept"|"skip","riskScore":number,"explanation":"short reason"}',
          "Skip anything risky, ambiguous, security-related, or multi-file."
        ].join(" ")
      });

      const app = createOmega({
        providers: [llmProvider],
        agents: [judgeAgent],
        autoTracing: false,
        streaming: "off",
        maxTurns: 1
      });

      const runOutput = await app.run(
        judgeAgent.spec.id,
        `Issue ${issue.sonarKey}: rule=${issue.rule}, severity=${issue.severity}, type=${issue.type}, file=${issue.filePath}:${issue.line}, message="${issue.message}". Evaluate safety.`
      );

      const contentText =
        typeof runOutput.content === "string" ? runOutput.content : JSON.stringify(runOutput.content);
      const parsed = this.tryParseJudgeJson(contentText);
      if (!parsed) {
        return base;
      }

      // Deterministic safety policy can veto LLM accept, and LLM can veto deterministic accept.
      const finalDecision: "accept" | "skip" = parsed.decision === "skip" ? "skip" : "accept";
      const mergedRisk = Math.max(base.riskScore, Math.min(100, Math.max(0, parsed.riskScore)));
      return {
        issueId: issue.id,
        decision: finalDecision,
        riskScore: mergedRisk,
        priorityScore: finalDecision === "skip" ? 0 : Math.max(1, 100 - mergedRisk),
        complexity: mergedRisk >= 65 ? "high" : mergedRisk >= 35 ? "medium" : "low",
        explanation: `${parsed.explanation} [checked by ${modelName} + deterministic guardrails]`,
        decidedBy: "ollama-llm",
        modelUsed: modelName,
        evaluatedAt: new Date().toISOString()
      };
    } catch (error) {
      this.deps.logger.warn("JudgeAgent", "Local Ollama judgment failed; falling back to deterministic policy.", {
        issueId: issue.id,
        reason: error instanceof Error ? error.message : String(error)
      });
      return base;
    }
  }

  async run(): Promise<JudgedCandidate[]> {
    const records = this.deps.checkpoint.listIssueRecords();
    const accepted: JudgedCandidate[] = [];

    for (const record of records) {
      if (record.status !== "scouted" && record.judge) {
        this.deps.logger.info("JudgeAgent", "Skipping re-evaluation for already-scored issue.", {
          issueId: record.issue.id,
          status: record.status
        });
        if (record.judge.decision === "accept" && !this.deps.checkpoint.isIssueTerminal(record.issue.id)) {
          accepted.push({ issue: record.issue, decision: record.judge });
        }
        continue;
      }

      const decision = await this.evaluateOne(record.issue);
      this.deps.checkpoint.recordJudgeDecision(record.issue.id, decision);

      this.deps.logger.info("JudgeAgent", `Evaluated issue ${record.issue.sonarKey}`, {
        issueId: record.issue.id,
        decision: decision.decision,
        riskScore: decision.riskScore,
        priorityScore: decision.priorityScore,
        decidedBy: decision.decidedBy,
        explanation: decision.explanation
      });

      if (decision.decision === "accept") {
        accepted.push({ issue: record.issue, decision });
      }
    }

    accepted.sort((a, b) => b.decision.priorityScore - a.decision.priorityScore);
    return accepted;
  }

  private async isLocalOllamaReachable(baseUrl: string): Promise<boolean> {
    const tagsUrl = baseUrl.replace(/\/v1\/?$/, "") + "/api/tags";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetch(tagsUrl, { method: "GET", signal: controller.signal });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private extractFirstJsonObject(text: string, maxScanChars = 32_768): string | undefined {
    if (text.length > maxScanChars) return undefined;
    const start = text.indexOf("{");
    if (start === -1) return undefined;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          return text.slice(start, i + 1);
        }
      }
    }
    return undefined;
  }

  private tryParseJudgeJson(
    content: string
  ): { readonly decision: "accept" | "skip"; readonly riskScore: number; readonly explanation: string } | undefined {
    const jsonSlice = this.extractFirstJsonObject(content);
    if (!jsonSlice) return undefined;
    try {
      const obj = JSON.parse(jsonSlice) as Record<string, unknown>;
      const decision = obj.decision === "skip" ? "skip" : obj.decision === "accept" ? "accept" : undefined;
      const riskScore = typeof obj.riskScore === "number" && Number.isFinite(obj.riskScore) ? obj.riskScore : undefined;
      const explanation = typeof obj.explanation === "string" && obj.explanation.trim().length > 0 ? obj.explanation.trim() : undefined;
      if (!decision || riskScore === undefined || !explanation) return undefined;
      return { decision, riskScore, explanation };
    } catch {
      return undefined;
    }
  }
}

export function createJudgeTool(judgeAgent: JudgeAgent) {
  return tool({
    name: "judge_issues",
    description: "Score risk and complexity of scouted issues and select safe fixes.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      const accepted = await judgeAgent.run();
      return {
        acceptedCount: accepted.length,
        acceptedIds: accepted.map((c) => c.issue.id)
      };
    }
  });
}
