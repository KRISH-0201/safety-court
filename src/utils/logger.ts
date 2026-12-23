import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG";

export interface LoggerOptions {
  readonly runId: string;
  readonly logDir?: string;
  readonly silentConsole?: boolean;
  readonly extraSecrets?: readonly string[];
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,})\b/g,
  /\b(?:squ_[A-Za-z0-9]{20,}|sqa_[A-Za-z0-9]{20,}|sqp_[A-Za-z0-9]{20,})\b/g,
  /\b(?:sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
  /("(?:token|password|secret|api_key|sonar_token|github_token)"\s*:\s*")[^"]*(")/gi,
  /((?:SONAR_TOKEN|GITHUB_TOKEN|API_KEY|TOKEN|PASSWORD|SECRET)\s*[=:]\s*)[^\s"'']+/gi
];

/**
 * Redacts known secret values and common token formats from log text so credentials
 * are never written to stdout or persisted log files.
 */
export function redactSecrets(input: string, knownSecrets: readonly string[] = []): string {
  let output = input;
  for (const secret of knownSecrets) {
    if (secret && secret.trim().length >= 4) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, (_match, prefix?: string, suffix?: string) =>
      typeof prefix === "string" && prefix.length > 0
        ? `${prefix}[REDACTED]${typeof suffix === "string" ? suffix : ""}`
        : "[REDACTED]"
    );
  }
  return output;
}

/**
 * Timestamped execution logger writing human-readable logs and structured JSONL events
 * into `runs/` with automatic secret redaction.
 */
export class SafetyCourtLogger {
  readonly runId: string;
  readonly logFilePath: string;
  readonly eventFilePath: string;
  private readonly silentConsole: boolean;
  private readonly secrets = new Set<string>();

  constructor(options: LoggerOptions) {
    this.runId = options.runId;
    const logDir = path.resolve(options.logDir ?? "runs");
    mkdirSync(logDir, { recursive: true });
    this.logFilePath = path.join(logDir, `${options.runId}.log`);
    this.eventFilePath = path.join(logDir, `${options.runId}.events.jsonl`);
    this.silentConsole = options.silentConsole ?? false;

    for (const secret of options.extraSecrets ?? []) {
      this.registerSecret(secret);
    }
    for (const envName of ["SONAR_TOKEN", "GITHUB_TOKEN", "AGENTCC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
      const value = process.env[envName];
      if (value) this.registerSecret(value);
    }
  }

  registerSecret(secret: string | undefined): void {
    if (secret && secret.trim().length >= 4) {
      this.secrets.add(secret);
    }
  }

  log(level: LogLevel, component: string, message: string, data?: Record<string, unknown>): void {
    const timestamp = new Date().toISOString();
    const secretList = [...this.secrets];
    const safeMessage = redactSecrets(message, secretList);
    const safeData = data ? JSON.parse(redactSecrets(JSON.stringify(data), secretList)) as Record<string, unknown> : undefined;

    const line = safeData
      ? `[${timestamp}] [${level}] [${component}] ${safeMessage} ${JSON.stringify(safeData)}`
      : `[${timestamp}] [${level}] [${component}] ${safeMessage}`;

    appendFileSync(this.logFilePath, `${line}\n`, "utf8");
    appendFileSync(
      this.eventFilePath,
      `${JSON.stringify({ timestamp, level, component, message: safeMessage, ...(safeData ? { data: safeData } : {}) })}\n`,
      "utf8"
    );

    if (!this.silentConsole) {
      if (level === "ERROR") {
        console.error(line);
      } else {
        console.log(line);
      }
    }
  }

  info(component: string, message: string, data?: Record<string, unknown>): void {
    this.log("INFO", component, message, data);
  }

  warn(component: string, message: string, data?: Record<string, unknown>): void {
    this.log("WARN", component, message, data);
  }

  error(component: string, message: string, data?: Record<string, unknown>): void {
    this.log("ERROR", component, message, data);
  }

  debug(component: string, message: string, data?: Record<string, unknown>): void {
    this.log("DEBUG", component, message, data);
  }
}
