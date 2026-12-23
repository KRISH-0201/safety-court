import { agent, tool } from "@future-agi/omega-sdk";
import type { NormalizedIssue } from "../types.js";
import type { SonarIntegration } from "../integrations/sonar.js";
import type { CheckpointManager } from "../workflow/checkpoint.js";
import type { SafetyCourtLogger } from "../utils/logger.js";

export interface ScoutAgentDeps {
  readonly sonar: SonarIntegration;
  readonly checkpoint: CheckpointManager;
  readonly logger: SafetyCourtLogger;
  readonly maxIssues?: number;
}

export interface ScoutResult {
  readonly issues: readonly NormalizedIssue[];
  readonly reusedFromCheckpoint: boolean;
}

/**
 * Scout Agent:
 * - Fetches issues from SonarQube (mock dataset in dry-run, live API in live mode)
 * - Normalizes fields and assigns deterministic stable IDs
 * - Saves discovered issues to atomic checkpoints without overwriting prior progress
 */
export class ScoutAgent {
  private readonly deps: ScoutAgentDeps;

  constructor(deps: ScoutAgentDeps) {
    this.deps = deps;
  }

  async run(): Promise<ScoutResult> {
    const state = this.deps.checkpoint.getState();

    if (state.scoutCompleted && Object.keys(state.issues).length > 0) {
      const existingIssues = this.deps.checkpoint.listIssueRecords().map((rec) => rec.issue);
      this.deps.logger.info("ScoutAgent", "Reusing previously scouted issues from checkpoint.", {
        count: existingIssues.length
      });
      return { issues: existingIssues, reusedFromCheckpoint: true };
    }

    const rawNormalized = await this.deps.sonar.fetchIssues(this.deps.maxIssues ?? 20);
    const dedupedMap = new Map<string, NormalizedIssue>();
    for (const issue of rawNormalized) {
      if (!dedupedMap.has(issue.id)) {
        dedupedMap.set(issue.id, issue);
      }
    }

    const issues = [...dedupedMap.values()];
    this.deps.checkpoint.markScoutCompleted(issues);

    this.deps.logger.info("ScoutAgent", "Discovered and normalized SonarQube issues.", {
      count: issues.length,
      simulated: issues.some((i) => i.simulated)
    });

    return { issues, reusedFromCheckpoint: false };
  }
}

export function createScoutTool(scoutAgent: ScoutAgent) {
  return tool({
    name: "scout_issues",
    description: "Discover and normalize SonarQube technical debt issues and checkpoint them.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      const result = await scoutAgent.run();
      return {
        count: result.issues.length,
        reusedFromCheckpoint: result.reusedFromCheckpoint,
        issueIds: result.issues.map((i) => i.id)
      };
    }
  });
}

export function createScoutOmegaAgent(scoutAgent: ScoutAgent) {
  const scoutTool = createScoutTool(scoutAgent);
  return agent({
    id: "scout-agent",
    name: "Scout Agent",
    instructions: "Call scout_issues to collect and normalize SonarQube issues.",
    tools: [scoutTool]
  });
}
