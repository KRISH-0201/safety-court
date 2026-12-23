import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  failureMemoryFromToolResult,
  readJsonFileOrQuarantine,
  writeFileAtomicSync,
  type ToolResult
} from "@future-agi/omega-core";
import {
  InMemoryMemoryStore,
  OMEGA_MEMORY_SCOPE_REF_PROTOCOL,
  createMemoryWriteGate,
  type MemoryRecord,
  type MemorySearchResult,
  type MemorySnapshotBundle,
  type OmegaMemoryScopeRef
} from "@future-agi/omega-memory";

const WORKSPACE_ID = "safety-court";
const WORKSPACE_SCOPE_REF: OmegaMemoryScopeRef = {
  protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL as "omega-memory-scope-ref/v0",
  id: WORKSPACE_ID,
  scope: "workspace",
  workspaceId: WORKSPACE_ID
};

export interface FailureEntryInput {
  readonly issueId: string;
  readonly rule: string;
  readonly filePath: string;
  readonly stage: "scout" | "judge" | "fixer" | "verifier" | "reporter" | "pipeline";
  readonly error: string;
  readonly attempt?: number;
  readonly command?: string;
}

export interface SuccessEntryInput {
  readonly issueId: string;
  readonly rule: string;
  readonly filePath: string;
  readonly stage: "fixer" | "verifier" | "reporter";
  readonly summary: string;
  readonly command?: string;
}

/**
 * Persistent failure and remediation memory powered by `@future-agi/omega-memory`
 * (`InMemoryMemoryStore` + `createMemoryWriteGate` + versioned snapshots) and
 * `@future-agi/omega-core` (`failureMemoryFromToolResult` + atomic JSON persistence).
 *
 * Uses atomic temp+fsync+rename persistence (`writeFileAtomicSync`) instead of
 * symlink-based locks so it works reliably across Windows and sandboxed environments.
 */
export class FailureMemoryStore {
  readonly filePath: string;
  private readonly store = new InMemoryMemoryStore();
  private readonly writeGate = createMemoryWriteGate();
  private loaded = false;

  constructor(filePath = path.join("state", "failure-memory.json")) {
    this.filePath = path.resolve(filePath);
    mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    try {
      const snapshot = readJsonFileOrQuarantine(this.filePath) as MemorySnapshotBundle | undefined;
      if (snapshot && Array.isArray(snapshot.records)) {
        await this.store.restoreSnapshot(snapshot);
      }
    } catch {
      // Corrupt files are quarantined automatically by readJsonFileOrQuarantine.
    }
  }

  private async persist(): Promise<void> {
    const bundle = await this.store.exportSnapshot({ label: "safety-court-failure-memory" });
    writeFileAtomicSync(this.filePath, `${JSON.stringify(bundle, null, 2)}\n`);
  }

  /**
   * Distills a failed remediation outcome into a high-importance negative lesson
   * via Omega's failure-memory distiller and persists it through the secret-safe write gate.
   */
  async recordFailure(input: FailureEntryInput): Promise<MemoryRecord | undefined> {
    await this.ensureLoaded();

    const toolResult: ToolResult = {
      id: `${input.issueId}:${input.stage}:attempt-${input.attempt ?? 1}:${Date.now()}`,
      name: `safety-court:${input.stage}`,
      ok: false,
      content: input.error,
      error: input.error
    };

    const lesson = failureMemoryFromToolResult(toolResult, {
      command: input.command ?? `${input.stage} ${input.rule} (${input.filePath})`,
      goal: `remediate ${input.rule} in ${input.filePath}`,
      tags: ["safety-court", input.stage, input.rule, input.issueId],
      now: Date.now
    });

    if (!lesson) return undefined;

    const screened = this.writeGate.screen({
      scope: WORKSPACE_SCOPE_REF,
      content: { text: lesson.content }
    });

    if (screened.blocked) {
      return undefined;
    }

    const record = await this.store.put({
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      kind: "episodic",
      content: screened.content.text ?? lesson.content,
      tags: [...lesson.tags],
      importance: lesson.importance,
      metadata: {
        ...lesson.metadata,
        ...screened.guardMetadata,
        issueId: input.issueId,
        rule: input.rule,
        filePath: input.filePath,
        stage: input.stage,
        attempt: input.attempt ?? 1,
        recordedAt: new Date().toISOString()
      }
    });

    await this.persist();
    return record;
  }

  /**
   * Records a successful remediation pattern so future runs know what worked.
   */
  async recordSuccess(input: SuccessEntryInput): Promise<MemoryRecord | undefined> {
    await this.ensureLoaded();

    const toolResult: ToolResult = {
      id: `${input.issueId}:${input.stage}:ok:${Date.now()}`,
      name: `safety-court:${input.stage}`,
      ok: true,
      content: input.summary
    };

    const lesson = failureMemoryFromToolResult(toolResult, {
      command: input.command ?? `${input.stage} ${input.rule} (${input.filePath})`,
      goal: `remediate ${input.rule} in ${input.filePath}`,
      tags: ["safety-court", input.stage, input.rule, input.issueId],
      now: Date.now
    });

    if (!lesson) return undefined;

    const screened = this.writeGate.screen({
      scope: WORKSPACE_SCOPE_REF,
      content: { text: lesson.content }
    });

    if (screened.blocked) {
      return undefined;
    }

    const record = await this.store.put({
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      kind: "semantic",
      content: screened.content.text ?? lesson.content,
      tags: [...lesson.tags],
      importance: lesson.importance,
      metadata: {
        ...lesson.metadata,
        ...screened.guardMetadata,
        issueId: input.issueId,
        rule: input.rule,
        filePath: input.filePath,
        stage: input.stage,
        recordedAt: new Date().toISOString()
      }
    });

    await this.persist();
    return record;
  }

  /** Recalls prior failure/success lessons matching a rule, file path, or error query. */
  async recallLessons(query: string, limit = 5): Promise<MemorySearchResult[]> {
    await this.ensureLoaded();
    return this.store.search({
      text: query,
      scopes: ["workspace"],
      workspaceId: WORKSPACE_ID,
      limit
    });
  }

  async listAll(): Promise<MemoryRecord[]> {
    await this.ensureLoaded();
    return this.store.list("workspace", {
      identity: { workspaceId: WORKSPACE_ID }
    });
  }
}
