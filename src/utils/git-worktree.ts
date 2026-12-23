import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface WorktreeInfo {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
}

export interface WorktreeDiffInfo {
  readonly hasChanges: boolean;
  readonly changedFiles: readonly string[];
  readonly stat: string;
  readonly patch: string;
}

/**
 * Runs `git` using `execFile` (no shell interpolation) to prevent command injection.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 20_000
): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    return { ok: true, exitCode: 0, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  } catch (error) {
    const err = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof err.code === "number" ? err.code : 1;
    return {
      ok: false,
      exitCode,
      stdout: (err.stdout ?? "").trimEnd(),
      stderr: (err.stderr ?? err.message ?? "git command failed").trimEnd()
    };
  }
}

export async function isGitRepository(repoPath: string): Promise<boolean> {
  if (!existsSync(repoPath)) return false;
  const res = await runGit(repoPath, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout.trim() === "true";
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!res.ok || !res.stdout.trim() || res.stdout.trim() === "HEAD") {
    return "main";
  }
  return res.stdout.trim();
}

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") start += 1;
  while (end > start && value[end - 1] === "-") end -= 1;
  return value.slice(start, end);
}

export function sanitizeBranchSegment(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return trimHyphens(normalized).slice(0, 48) || "issue";
}

/**
 * Creates a clean isolated Git worktree and branch for a single issue.
 * Never touches the repository's main working tree or main branch.
 */
export async function createIssueWorktree(params: {
  readonly repoPath: string;
  readonly worktreesDir: string;
  readonly issueId: string;
  readonly baseBranch: string;
  readonly attempt?: number;
}): Promise<WorktreeInfo> {
  const absRepo = path.resolve(params.repoPath);
  const absWorktrees = path.resolve(params.worktreesDir);
  mkdirSync(absWorktrees, { recursive: true });

  const slug = sanitizeBranchSegment(params.issueId);
  const suffix = params.attempt && params.attempt > 1 ? `-try${params.attempt}` : "";
  const branchName = `safety-court/${slug}${suffix}`;
  const worktreePath = path.join(absWorktrees, `${slug}${suffix}`);

  await runGit(absRepo, ["worktree", "prune"]);

  if (existsSync(worktreePath)) {
    await runGit(absRepo, ["worktree", "remove", "--force", worktreePath]);
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  }

  // Delete leftover branch from an interrupted previous attempt if any.
  await runGit(absRepo, ["branch", "-D", branchName]);

  const addRes = await runGit(absRepo, [
    "worktree",
    "add",
    "-b",
    branchName,
    worktreePath,
    params.baseBranch
  ]);

  if (!addRes.ok) {
    throw new Error(`Failed to create Git worktree for ${params.issueId}: ${addRes.stderr || addRes.stdout}`);
  }

  return {
    worktreePath,
    branchName,
    baseBranch: params.baseBranch
  };
}

/** Inspects uncommitted + committed diff relative to base branch in the isolated worktree. */
export async function getWorktreeDiff(worktreePath: string, baseBranch: string): Promise<WorktreeDiffInfo> {
  const statusRes = await runGit(worktreePath, ["status", "--porcelain"]);
  const unstagedFiles = statusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.slice(2).trim());

  const diffStatRes = await runGit(worktreePath, ["diff", "--stat", baseBranch]);
  const diffPatchRes = await runGit(worktreePath, ["diff", baseBranch]);
  const diffNamesRes = await runGit(worktreePath, ["diff", "--name-only", baseBranch]);

  const committedNames = diffNamesRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const changedFiles = [...new Set([...unstagedFiles, ...committedNames])];
  const hasChanges = changedFiles.length > 0 || diffPatchRes.stdout.trim().length > 0;

  return {
    hasChanges,
    changedFiles,
    stat: diffStatRes.stdout || statusRes.stdout,
    patch: diffPatchRes.stdout
  };
}

export async function commitWorktreeChanges(
  worktreePath: string,
  message: string
): Promise<{ readonly committed: boolean; readonly sha?: string; readonly error?: string }> {
  const status = await runGit(worktreePath, ["status", "--porcelain"]);
  if (!status.stdout.trim()) {
    return { committed: false, error: "No modified files to commit." };
  }

  const addRes = await runGit(worktreePath, ["add", "-A"]);
  if (!addRes.ok) {
    return { committed: false, error: addRes.stderr };
  }

  const commitRes = await runGit(worktreePath, [
    "-c",
    "user.name=Safety Court Bot",
    "-c",
    "user.email=safety-court@local",
    "commit",
    "-m",
    message
  ]);

  if (!commitRes.ok) {
    return { committed: false, error: commitRes.stderr || commitRes.stdout };
  }

  const shaRes = await runGit(worktreePath, ["rev-parse", "HEAD"]);
  return { committed: true, sha: shaRes.stdout.trim() };
}

/**
 * Reverts uncommitted/branch changes and cleans up the isolated Git worktree and branch.
 */
export async function revertAndCleanupWorktree(params: {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly branchName: string;
}): Promise<void> {
  const absRepo = path.resolve(params.repoPath);
  if (existsSync(params.worktreePath)) {
    await runGit(params.worktreePath, ["reset", "--hard", "HEAD"]);
    await runGit(params.worktreePath, ["clean", "-fd"]);
    await runGit(absRepo, ["worktree", "remove", "--force", params.worktreePath]);
    if (existsSync(params.worktreePath)) {
      rmSync(params.worktreePath, { recursive: true, force: true });
    }
  }
  await runGit(absRepo, ["worktree", "prune"]);
  await runGit(absRepo, ["branch", "-D", params.branchName]);
}

/**
 * Creates a safe, disposable Git repository for Mode A (Local Dry Run) with real
 * commits, real tests (`node --test`), and intentional code-quality issues matching
 * the mock SonarQube dataset.
 */
export async function ensureDryRunSampleRepo(repoDir: string): Promise<{ readonly repoPath: string; readonly baseBranch: string }> {
  const absRepo = path.resolve(repoDir);
  if (existsSync(absRepo)) {
    rmSync(absRepo, { recursive: true, force: true });
  }
  mkdirSync(path.join(absRepo, "src"), { recursive: true });
  mkdirSync(path.join(absRepo, "tests"), { recursive: true });

  writeFileSync(
    path.join(absRepo, "package.json"),
    `${JSON.stringify(
      {
        name: "sample-debt-target",
        version: "1.0.0",
        type: "module",
        scripts: {
          test: "node --test tests/*.test.mjs"
        }
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  // Issue 1 (safe, simple): uses `var` and `==` instead of `const` and `===`
  writeFileSync(
    path.join(absRepo, "src", "math-utils.mjs"),
    `export function sumPositive(values) {
  var total = 0;
  for (const value of values) {
    if (value == null) continue;
    if (value > 0) {
      total += value;
    }
  }
  return total;
}

export function clampPercent(value) {
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}
`,
    "utf8"
  );

  // Issue 2 (safe, simple): dead unused helper / unused parameter
  writeFileSync(
    path.join(absRepo, "src", "format-label.mjs"),
    `export function formatLabel(prefix, name) {
  const unusedFlag = "legacy";
  return \`\${prefix.trim()}: \${name.trim()}\`;
}
`,
    "utf8"
  );

  // Issue 3 (will simulate a failing fix / verification failure to test revert + PR block)
  writeFileSync(
    path.join(absRepo, "src", "price-calc.mjs"),
    `export function computeDiscountedTotal(price, discountRate) {
  var finalPrice = price - price * discountRate;
  return Math.round(finalPrice * 100) / 100;
}
`,
    "utf8"
  );

  // Issue 4 (high risk security issue -> Judge must SKIP)
  writeFileSync(
    path.join(absRepo, "src", "auth-token.mjs"),
    `export function verifySessionSignature(token, expectedSecret) {
  // Intentionally flagged for security review; Judge should skip automatic changes.
  return token === expectedSecret;
}
`,
    "utf8"
  );

  writeFileSync(
    path.join(absRepo, "tests", "sample.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { sumPositive, clampPercent } from "../src/math-utils.mjs";
import { formatLabel } from "../src/format-label.mjs";
import { computeDiscountedTotal } from "../src/price-calc.mjs";

test("sumPositive sums only positive numbers", () => {
  assert.equal(sumPositive([1, -2, null, 4]), 5);
  assert.equal(clampPercent(150), 100);
});

test("formatLabel formats prefix and name", () => {
  assert.equal(formatLabel("dept", "court"), "dept: court");
});

test("computeDiscountedTotal rounds properly", () => {
  assert.equal(computeDiscountedTotal(100, 0.15), 85);
});
`,
    "utf8"
  );

  const initRes = await runGit(absRepo, ["init", "-b", "main"]);
  if (!initRes.ok) {
    // Fallback for older git init without -b
    await runGit(absRepo, ["init"]);
    await runGit(absRepo, ["checkout", "-B", "main"]);
  }
  await runGit(absRepo, ["config", "user.name", "Safety Court Fixture"]);
  await runGit(absRepo, ["config", "user.email", "fixture@safety-court.local"]);
  await runGit(absRepo, ["add", "."]);
  const commitRes = await runGit(absRepo, ["commit", "-m", "chore: initial sample repo with simulated tech debt"]);
  if (!commitRes.ok) {
    throw new Error(`Failed to commit dry-run sample repo: ${commitRes.stderr || commitRes.stdout}`);
  }

  return { repoPath: absRepo, baseBranch: "main" };
}
