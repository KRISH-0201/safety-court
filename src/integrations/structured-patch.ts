import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface StructuredJsonPatch {
  readonly kind: "json-search-replace";
  readonly filePath: string;
  readonly search: string;
  readonly replace: string;
}

export interface UnifiedDiffPatch {
  readonly kind: "unified-diff";
  readonly filePath: string;
  readonly diffText: string;
}

export type ExtractedTirionPatch = StructuredJsonPatch | UnifiedDiffPatch;

export interface PatchValidationResult {
  readonly valid: boolean;
  readonly unifiedDiff?: string;
  readonly error?: string;
}

/**
 * Checks that a candidate file path is a safe relative path matching `expectedFilePath`
 * with no absolute prefix, drive letter, UNC prefix, or `..` traversal.
 */
export function validatePatchFilePath(candidatePath: string, expectedFilePath: string): { valid: boolean; error?: string } {
  const trimmed = candidatePath.trim();
  if (!trimmed) {
    return { valid: false, error: "Patch filePath is empty." };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    return { valid: false, error: `Patch rejected: absolute path is not allowed (${trimmed}).` };
  }

  const normalizedCandidate = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  const normalizedExpected = expectedFilePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");

  const segments = normalizedCandidate.split("/");
  if (segments.some((seg) => seg === ".." || seg === "")) {
    return { valid: false, error: `Patch rejected: invalid or traversal path (${trimmed}).` };
  }

  if (normalizedCandidate !== normalizedExpected) {
    return {
      valid: false,
      error: `Patch rejected: target path "${normalizedCandidate}" does not match expected issue file "${normalizedExpected}".`
    };
  }

  return { valid: true };
}

/**
 * Strips optional markdown code fences from Tirion `final_text`.
 */
function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline === -1) {
    return trimmed;
  }
  const closingIndex = trimmed.lastIndexOf("\n```");
  if (closingIndex <= firstNewline) {
    return trimmed;
  }
  const afterClosing = trimmed.slice(closingIndex + 4).trim();
  if (afterClosing.length > 0) {
    return trimmed;
  }
  return trimmed.slice(firstNewline + 1, closingIndex).trim();
}

function extractUnifiedDiffHeaders(diffText: string): {
  minusHeaders: string[];
  plusHeaders: string[];
} {
  const minusHeaders: string[] = [];
  const plusHeaders: string[] = [];
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("---")) {
      const rest = line.slice(3).trim();
      if (rest.length > 0 && (line.length === 3 || line[3] === " " || line[3] === "\t")) {
        minusHeaders.push(rest);
      }
    } else if (line.startsWith("+++")) {
      const rest = line.slice(3).trim();
      if (rest.length > 0 && (line.length === 3 || line[3] === " " || line[3] === "\t")) {
        plusHeaders.push(rest);
      }
    }
  }
  return { minusHeaders, plusHeaders };
}

/**
 * Extracts either a unified Git diff or a structured JSON `{ filePath, search, replace }`
 * patch from Tirion's `final_text`.
 */
export function extractTirionPatchPayload(finalText: string): ExtractedTirionPatch | undefined {
  const cleaned = stripCodeFences(finalText);
  if (!cleaned) return undefined;

  // 1. Try JSON object `{ filePath, search, replace }`
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const jsonCandidate = cleaned.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
      if (
        typeof parsed.filePath === "string" &&
        typeof parsed.search === "string" &&
        typeof parsed.replace === "string"
      ) {
        return {
          kind: "json-search-replace",
          filePath: parsed.filePath,
          search: parsed.search,
          replace: parsed.replace
        };
      }
    } catch {
      // Fall through to unified diff detection.
    }
  }

  // 2. Try unified Git diff (`--- a/...` / `+++ b/...`)
  if (/^---\s+/m.test(cleaned) && /^\+\+\+\s+/m.test(cleaned) && /^@@\s+-\d+/m.test(cleaned)) {
    const { minusHeaders, plusHeaders } = extractUnifiedDiffHeaders(cleaned);
    const plusLines = plusHeaders.map((h) => (h.startsWith("b/") ? h.slice(2) : h));
    const minusLines = minusHeaders.map((h) => (h.startsWith("a/") ? h.slice(2) : h));

    if (plusLines.length !== 1 || minusLines.length !== 1) {
      return {
        kind: "unified-diff",
        filePath: plusLines[0] ?? "",
        diffText: cleaned
      };
    }

    const targetPath = plusLines[0];
    return {
      kind: "unified-diff",
      filePath: targetPath,
      diffText: cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`
    };
  }

  return undefined;
}

/**
 * Builds a valid single-hunk unified Git diff from an in-memory search/replace edit.
 */
function buildUnifiedDiffFromReplacement(params: {
  readonly filePath: string;
  readonly originalContent: string;
  readonly search: string;
  readonly replace: string;
}): { unifiedDiff?: string; error?: string } {
  if (!params.search) {
    return { error: "Patch rejected: search string cannot be empty." };
  }
  if (params.search === params.replace) {
    return { error: "Patch rejected: search and replace strings are identical." };
  }

  const eol = params.originalContent.includes("\r\n") ? "\r\n" : "\n";
  const normalizedOriginal = params.originalContent.replace(/\r\n/g, "\n");
  const normalizedSearch = params.search.replace(/\r\n/g, "\n");
  const normalizedReplace = params.replace.replace(/\r\n/g, "\n");

  const matchIndex = normalizedOriginal.indexOf(normalizedSearch);
  if (matchIndex === -1) {
    return { error: "Patch rejected: expected source content does not match target file." };
  }

  const secondMatchIndex = normalizedOriginal.indexOf(normalizedSearch, matchIndex + normalizedSearch.length);
  if (secondMatchIndex !== -1) {
    return { error: "Patch rejected: search string matched multiple locations; expected a unique match." };
  }

  const normalizedUpdated =
    normalizedOriginal.slice(0, matchIndex) +
    normalizedReplace +
    normalizedOriginal.slice(matchIndex + normalizedSearch.length);

  const oldLines = normalizedOriginal.split("\n");
  const newLines = normalizedUpdated.split("\n");

  // Trim trailing empty element caused by trailing newline when counting lines
  const hasTrailingNewline = normalizedOriginal.endsWith("\n");
  if (hasTrailingNewline && oldLines[oldLines.length - 1] === "") oldLines.pop();
  if (normalizedUpdated.endsWith("\n") && newLines[newLines.length - 1] === "") newLines.pop();

  let prefixLen = 0;
  while (prefixLen < oldLines.length && prefixLen < newLines.length && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefixLen && newEnd >= prefixLen && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const contextLines = 3;
  const hunkOldStart = Math.max(0, prefixLen - contextLines);
  const hunkOldEnd = Math.min(oldLines.length - 1, oldEnd + contextLines);
  const hunkNewStart = hunkOldStart;
  const hunkNewEnd = Math.min(newLines.length - 1, newEnd + contextLines);

  const oldCount = hunkOldEnd - hunkOldStart + 1;
  const newCount = hunkNewEnd - hunkNewStart + 1;

  const hunkBody: string[] = [];
  for (let i = hunkOldStart; i < prefixLen; i += 1) {
    hunkBody.push(` ${oldLines[i]}`);
  }
  for (let i = prefixLen; i <= oldEnd; i += 1) {
    hunkBody.push(`-${oldLines[i]}`);
  }
  for (let i = prefixLen; i <= newEnd; i += 1) {
    hunkBody.push(`+${newLines[i]}`);
  }
  for (let i = oldEnd + 1; i <= hunkOldEnd; i += 1) {
    hunkBody.push(` ${oldLines[i]}`);
  }

  const relPath = params.filePath.replace(/\\/g, "/");
  const diffLines = [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${hunkOldStart + 1},${oldCount} +${hunkNewStart + 1},${newCount} @@`,
    ...hunkBody
  ];

  // Note: git apply expects LF in patch headers/hunks; if the file uses CRLF, git apply matches lines
  // or we preserve `\n` for git apply. Using `\n` in unified diff is standard for git apply.
  void eol;
  return { unifiedDiff: `${diffLines.join("\n")}\n` };
}

/**
 * Validates an extracted Tirion patch against the worktree and expected issue file,
 * returning a validated unified Git diff ready for `git apply --check`.
 */
export function validateTirionPatch(params: {
  readonly patch: ExtractedTirionPatch;
  readonly worktreePath: string;
  readonly expectedFilePath: string;
}): PatchValidationResult {
  const pathCheck = validatePatchFilePath(params.patch.filePath, params.expectedFilePath);
  if (!pathCheck.valid) {
    return { valid: false, error: pathCheck.error };
  }

  const resolvedWorktree = path.resolve(params.worktreePath);
  const resolvedTarget = path.resolve(resolvedWorktree, params.expectedFilePath);
  if (!resolvedTarget.startsWith(`${resolvedWorktree}${path.sep}`)) {
    return { valid: false, error: "Patch rejected: resolved target escapes worktree boundary." };
  }
  if (!existsSync(resolvedTarget)) {
    return { valid: false, error: `Patch rejected: target file does not exist in worktree (${params.expectedFilePath}).` };
  }

  if (params.patch.kind === "unified-diff") {
    const { minusHeaders, plusHeaders } = extractUnifiedDiffHeaders(params.patch.diffText);
    const fileHeaders = [...minusHeaders, ...plusHeaders];
    if (fileHeaders.length !== 2) {
      return { valid: false, error: "Patch rejected: unified diff must target exactly one file." };
    }
    for (const header of fileHeaders) {
      if (header === "/dev/null") {
        return { valid: false, error: "Patch rejected: file creation/deletion is not allowed." };
      }
      const stripped = header.replace(/^[ab]\//, "");
      const headerCheck = validatePatchFilePath(stripped, params.expectedFilePath);
      if (!headerCheck.valid) {
        return { valid: false, error: headerCheck.error };
      }
    }
    return { valid: true, unifiedDiff: params.patch.diffText };
  }

  const originalContent = readFileSync(resolvedTarget, "utf8");
  const built = buildUnifiedDiffFromReplacement({
    filePath: params.expectedFilePath,
    originalContent,
    search: params.patch.search,
    replace: params.patch.replace
  });
  if (!built.unifiedDiff) {
    return { valid: false, error: built.error ?? "Failed to build unified diff from patch." };
  }
  return { valid: true, unifiedDiff: built.unifiedDiff };
}

function getTrustedSystemDirectories(): readonly string[] {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot && /^[A-Za-z]:\\Windows$/i.test(process.env.SystemRoot.trim())
      ? path.win32.normalize(process.env.SystemRoot.trim())
      : "C:\\Windows";
    const candidates = [
      path.win32.join(sysRoot, "System32"),
      sysRoot
    ];
    for (const pf of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (pf && /^[A-Za-z]:\\Program Files( \(x86\))?$/i.test(pf.trim())) {
        const normPf = path.win32.normalize(pf.trim());
        candidates.push(
          path.win32.join(normPf, "Git", "cmd"),
          path.win32.join(normPf, "Git", "bin"),
          path.win32.join(normPf, "Git", "mingw64", "bin")
        );
      }
    }
    return candidates.map((d) => d.toLowerCase());
  }

  return ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];
}

export function isSafePathEntry(dirPath: string): boolean {
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed === "." || !path.isAbsolute(trimmed)) {
    return false;
  }
  const normalized = path.resolve(trimmed);
  const comparable = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return getTrustedSystemDirectories().includes(comparable);
}

export function buildSafeSystemPath(rawPath = process.env.PATH ?? ""): string {
  const trusted = getTrustedSystemDirectories();
  const fromEnv = rawPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => isSafePathEntry(entry));

  if (fromEnv.length > 0) {
    return fromEnv.join(path.delimiter);
  }
  return trusted.filter((dir) => existsSync(dir)).join(path.delimiter);
}

export function resolveGitExecutable(
  rawPath = process.env.PATH ?? "",
  explicitExecutable = process.env.SAFETY_COURT_GIT_EXECUTABLE
): string {
  const exeName = process.platform === "win32" ? "git.exe" : "git";

  if (explicitExecutable && explicitExecutable.trim().length > 0) {
    const trimmed = explicitExecutable.trim();
    if (!path.isAbsolute(trimmed)) {
      throw new Error(`SAFETY_COURT_GIT_EXECUTABLE must be an absolute path: ${trimmed}`);
    }
    const base = path.basename(trimmed);
    const validName = process.platform === "win32" ? base.toLowerCase() === exeName : base === exeName;
    if (!validName) {
      throw new Error(`SAFETY_COURT_GIT_EXECUTABLE must point to ${exeName}: ${trimmed}`);
    }
    if (!existsSync(trimmed) || !statSync(trimmed).isFile()) {
      throw new Error(`SAFETY_COURT_GIT_EXECUTABLE does not exist or is not a regular file: ${trimmed}`);
    }
    return path.resolve(trimmed);
  }

  const safeDirs = buildSafeSystemPath(rawPath)
    .split(path.delimiter)
    .filter(Boolean);

  for (const dir of safeDirs) {
    const candidate = path.join(dir, exeName);
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }

  throw new Error("Unable to locate a trusted absolute git executable in safe system PATH directories.");
}

function runGitApply(worktreePath: string, args: readonly string[], patchText: string): Promise<{ code: number; stderr: string }> {
  const gitExecutable = resolveGitExecutable();
  const safePath = buildSafeSystemPath();
  return new Promise((resolve) => {
    const child = spawn(gitExecutable, [...args], {
      cwd: worktreePath,
      env: { ...process.env, PATH: safePath },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({ code: 1, stderr: err.message });
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stderr: stderr.trim() });
    });
    child.stdin?.write(patchText, "utf8");
    child.stdin?.end();
  });
}

/**
 * Validates a unified diff with `git apply --check` and applies it inside `worktreePath`.
 */
export async function validateAndApplyGitPatch(
  worktreePath: string,
  unifiedDiff: string
): Promise<{ applied: boolean; error?: string }> {
  const check = await runGitApply(worktreePath, ["apply", "--check", "--whitespace=nowarn", "-"], unifiedDiff);
  if (check.code !== 0) {
    return {
      applied: false,
      error: `git apply --check failed: ${check.stderr || `exitCode=${check.code}`}`
    };
  }

  const apply = await runGitApply(worktreePath, ["apply", "--whitespace=nowarn", "-"], unifiedDiff);
  if (apply.code !== 0) {
    return {
      applied: false,
      error: `git apply failed: ${apply.stderr || `exitCode=${apply.code}`}`
    };
  }

  return { applied: true };
}
