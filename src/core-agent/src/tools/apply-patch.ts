import { fileFailure, type FileFailureDiagnostic } from "./file-diagnostics.js";
import { parameterErrorContent } from '../../../../bin/tool-parameter-errors.cjs';
import { matchRecoveryContext } from "./match-context.js";
import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defineTool, type AgentTool, type ToolContext, type ToolResult } from "./base.js";

export type ApplyPatchOperation = "add" | "update" | "delete";
export type ApplyPatchPathRole = "source" | "destination";

export interface ApplyPatchPathCheck {
  path: string;
  role: ApplyPatchPathRole;
  operation: ApplyPatchOperation;
  sourcePath: string;
  destinationPath: string;
}

export interface ApplyPatchSnapshot {
  path: string;
  content: string;
  stat: fs.Stats;
  hash: string;
}

export interface ApplyPatchContentCheck {
  path: string;
  content: string;
  operation: "add" | "update";
}

export interface ApplyPatchCommittedFile {
  operation: ApplyPatchOperation;
  sourcePath: string;
  destinationPath: string;
  beforeHash?: string;
  afterHash?: string;
  beforeContent?: string;
  afterContent?: string;
}

export interface ApplyPatchToolHooks {
  /** Host path resolution. Defaults to resolving against ToolContext.workingDir. */
  resolvePath?: (rawPath: string, ctx: ToolContext) => string;
  /** Host authorization/scope hook, called for every source and destination. */
  validatePath?: (
    check: ApplyPatchPathCheck,
    ctx: ToolContext,
  ) => void | ToolResult | Promise<void | ToolResult>;
  /** Host validation for an existing source after it has been read and hashed. */
  validateExisting?: (
    snapshot: ApplyPatchSnapshot,
    check: ApplyPatchPathCheck,
    ctx: ToolContext,
  ) => void | ToolResult | Promise<void | ToolResult>;
  /** Host validation for new bytes before staging. */
  validateContent?: (
    check: ApplyPatchContentCheck,
    ctx: ToolContext,
  ) => void | ToolResult | Promise<void | ToolResult>;
  /** Optional host lock provider. Defaults to a process-local keyed lock. */
  acquirePaths?: (
    absolutePaths: readonly string[],
    ctx: ToolContext,
  ) => (() => void) | Promise<() => void>;
  /** Best-effort notification after the transaction is committed. */
  onCommitted?: (
    file: ApplyPatchCommittedFile,
    ctx: ToolContext,
  ) => void | Promise<void>;
}

type ParsedPatchLine = { kind: " " | "+" | "-"; text: string };
type ParsedPatchHunk = {
  header?: string;
  lines: ParsedPatchLine[];
  endOfFile: boolean;
  noNewlineAtEnd: boolean;
};
type ParsedPatchFile =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo?: string; hunks: ParsedPatchHunk[] };
type PatchWrite = {
  operation: ApplyPatchOperation;
  sourceAbs: string;
  destinationAbs: string;
  next?: string;
  mode?: number;
  sourceStat?: fs.Stats;
  tempPath?: string;
  backupPath?: string;
  backupMoved?: boolean;
  targetReplaced?: boolean;
  publishedNewTarget?: fs.BigIntStats;
};
type StagedPatchFile = PatchWrite & {
  parsed: ParsedPatchFile;
  before?: string;
  beforeHash?: string;
  afterHash?: string;
};

export const APPLY_PATCH_MAX_CHARS = 1_000_000;
export const APPLY_PATCH_MAX_FILES = 32;
export const APPLY_PATCH_MAX_HUNKS = 128;

function patchError(code: string, message: string): string {
  return `${code}: ${message}`;
}

function isPatchFileHeader(line: string): boolean {
  return line.startsWith("*** Add File:")
    || line.startsWith("*** Delete File:")
    || line.startsWith("*** Update File:");
}

function patchPathFromHeader(line: string, prefix: string): string | null {
  const value = line.slice(prefix.length).trim();
  if (!value || value.includes("\0")) return null;
  return value;
}

/**
 * Say what is wrong with a header instead of only that something is.
 *
 * 2026-08-08: a caller wrote `*** Update File /path` and read back "expected
 * Add File, Delete File, or Update File; received: *** Update File /path".
 * Expected and received are word-for-word identical there — the difference is
 * one colon — so it could not self-correct, abandoned apply_patch, and spent
 * three more round trips failing at a different tool. A near miss must name
 * the character that is wrong.
 */
function patchHeaderHint(header: string): string {
  // Section verbs only. `*** Move to:` is a sub-header inside an Update
  // section, so pointing a caller at its punctuation here would answer a
  // question it did not ask — its real error is the position, not the colon.
  for (const verb of ["Add File", "Delete File", "Update File"] as const) {
    if (!header.startsWith(`*** ${verb}`) || header.startsWith(`*** ${verb}:`)) continue;
    const rest = header.slice(`*** ${verb}`.length);
    return rest.trim()
      ? ` — this looks like \`*** ${verb}:\` with the \`:\` missing`
      : ` — \`*** ${verb}:\` needs a path on the same line`;
  }
  const lower = header.toLowerCase();
  for (const verb of ["add file", "delete file", "update file"] as const) {
    if (lower.startsWith(`*** ${verb}`)) {
      return ` — the header verb is case-sensitive: \`*** ${verb.replace(/\b\w/g, (c) => c.toUpperCase())}:\``;
    }
  }
  if (/^(---|\+\+\+|@@|diff --git|index )/.test(header)) {
    return " — this is a unified diff; apply_patch takes `*** Update File: <path>` sections whose lines are prefixed with a space, `-`, or `+`";
  }
  return "";
}

/** Parse the file-oriented patch envelope used by Codex-style apply_patch.
 * It is intentionally a general text transaction, not a coding-mode protocol. */
export function parseApplyPatch(patch: unknown): ParsedPatchFile[] | ToolResult {
  const invalid = (code: FileFailureDiagnostic["code"], message: string, reason: FileFailureDiagnostic["reason"], facts: Omit<FileFailureDiagnostic, "code" | "reason"> = {}): ToolResult => ({
    content: parameterErrorContent(message, [{ field: 'patch', reason, expected: message }], code), isError: true,
    observations: fileFailure(code, reason, { stage: "parse", ...facts }),
  });
  if (typeof patch !== "string" || !patch) {
    return invalid("E_BAD_INPUT", "`patch` must be a non-empty string", "patch_input");
  }
  if (patch.length > APPLY_PATCH_MAX_CHARS) {
    return invalid("E_PATCH_TOO_LARGE", `patch exceeds ${APPLY_PATCH_MAX_CHARS} characters`, "patch_size");
  }

  const lines = patch.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const beginMarker = lines[0] === "*** Begin Patch";
  const endMarker = lines[lines.length - 1] === "*** End Patch";
  if (!beginMarker || !endMarker) {
    const corrections: string[] = [];
    if (!beginMarker) corrections.push("The first line must be `*** Begin Patch`.");
    if (!endMarker) corrections.push("The last non-empty line must be `*** End Patch`.");
    return invalid("E_PATCH_FORMAT", `${corrections.join(" ")} No files were modified.`, "patch_envelope", {
      begin_marker: beginMarker,
      end_marker: endMarker,
    });
  }
  lines.shift();
  lines.pop();

  const files: ParsedPatchFile[] = [];
  let index = 0;
  let hunkCount = 0;
  while (index < lines.length) {
    if (files.length >= APPLY_PATCH_MAX_FILES) {
      return invalid("E_PATCH_TOO_LARGE", `patch contains more than ${APPLY_PATCH_MAX_FILES} file operations`, "file_limit");
    }

    const header = lines[index++];
    if (header.startsWith("*** Add File:")) {
      const filePath = patchPathFromHeader(header, "*** Add File:");
      if (!filePath) {
        return invalid("E_PATCH_FORMAT", "Add File requires a non-empty path", "file_path", { line: index + 1, file_index: files.length + 1 });
      }
      const contentLines: string[] = [];
      let noNewlineAtEnd = false;
      while (index < lines.length && !isPatchFileHeader(lines[index])) {
        const line = lines[index];
        if (line === "\\ No newline at end of file") {
          noNewlineAtEnd = true;
          index++;
          continue;
        }
        if (!line.startsWith("+")) {
          return invalid("E_PATCH_FORMAT", `${filePath}: every Add File content line must start with +`, "add_line_prefix", { line: index + 2, file_index: files.length + 1 });
        }
        contentLines.push(line.slice(1));
        index++;
      }
      const content = contentLines.join("\n") + (contentLines.length && !noNewlineAtEnd ? "\n" : "");
      files.push({ type: "add", path: filePath, content });
      continue;
    }

    if (header.startsWith("*** Delete File:")) {
      const filePath = patchPathFromHeader(header, "*** Delete File:");
      if (!filePath) {
        return invalid("E_PATCH_FORMAT", "Delete File requires a non-empty path", "file_path", { line: index + 1, file_index: files.length + 1 });
      }
      if (index < lines.length && !isPatchFileHeader(lines[index])) {
        return invalid("E_PATCH_FORMAT", `${filePath}: Delete File does not accept content lines`, "delete_content", { line: index + 2, file_index: files.length + 1 });
      }
      files.push({ type: "delete", path: filePath });
      continue;
    }

    if (!header.startsWith("*** Update File:")) {
      return invalid("E_PATCH_FORMAT", `expected \`*** Add File: <path>\`, \`*** Delete File: <path>\`, or \`*** Update File: <path>\`;`
            + ` received: ${header}${patchHeaderHint(header)}`, "file_header", { line: index + 1, file_index: files.length + 1 });
    }

    const filePath = patchPathFromHeader(header, "*** Update File:");
    if (!filePath) {
      return invalid("E_PATCH_FORMAT", "Update File requires a non-empty path", "file_path", { line: index + 1, file_index: files.length + 1 });
    }
    let moveTo: string | undefined;
    if (lines[index]?.startsWith("*** Move to:")) {
      moveTo = patchPathFromHeader(lines[index++], "*** Move to:") ?? undefined;
      if (!moveTo) {
        return invalid("E_PATCH_FORMAT", `${filePath}: Move to requires a non-empty path`, "file_path", { line: index + 1, file_index: files.length + 1 });
      }
    }

    const hunks: ParsedPatchHunk[] = [];
    while (index < lines.length && !isPatchFileHeader(lines[index])) {
      const hunkLine = index + 2;
      const hunkHeader = lines[index++];
      if (!hunkHeader.startsWith("@@")) {
        return invalid("E_PATCH_FORMAT", `${filePath}: expected a hunk beginning with @@`, "hunk_header", { line: index + 1, file_index: files.length + 1, hunk_index: hunks.length + 1 });
      }
      hunkCount++;
      if (hunkCount > APPLY_PATCH_MAX_HUNKS) {
        return invalid("E_PATCH_TOO_LARGE", `patch contains more than ${APPLY_PATCH_MAX_HUNKS} hunks`, "hunk_limit", { line: index + 1, file_index: files.length + 1, hunk_index: hunks.length + 1 });
      }

      let locator = hunkHeader.slice(2).trim();
      if (locator.endsWith("@@")) locator = locator.slice(0, -2).trim();
      if (/^-\d+(?:,\d+)?\s+\+\d+/.test(locator)) locator = "";
      const hunkLines: ParsedPatchLine[] = [];
      let endOfFile = false;
      let noNewlineAtEnd = false;
      while (index < lines.length && !isPatchFileHeader(lines[index]) && !lines[index].startsWith("@@")) {
        const line = lines[index];
        if (line === "*** End of File") {
          endOfFile = true;
          index++;
          break;
        }
        if (line === "\\ No newline at end of file") {
          noNewlineAtEnd = true;
          index++;
          continue;
        }
        const kind = line[0];
        if (kind !== " " && kind !== "+" && kind !== "-") {
          return invalid("E_PATCH_FORMAT", `${filePath}: hunk lines must start with space, +, or -`, "hunk_line_prefix", { line: index + 2, file_index: files.length + 1, hunk_index: hunks.length + 1 });
        }
        hunkLines.push({ kind, text: line.slice(1) });
        index++;
      }
      // Context-only hunks constrain the next search through the normal matcher
      // and cursor. Dropping them could apply a later edit to the wrong location.
      if (hunkLines.length === 0) {
        return invalid("E_PATCH_FORMAT", `${filePath}: a hunk must contain context, added, or removed lines`, "hunk_without_changes", { line: hunkLine, file_index: files.length + 1, hunk_index: hunks.length + 1, added_lines: 0, removed_lines: 0, context_lines: 0 });
      }
      hunks.push({
        ...(locator ? { header: locator } : {}),
        lines: hunkLines,
        endOfFile,
        noNewlineAtEnd,
      });
    }
    if (!hunks.length) {
      return invalid("E_PATCH_FORMAT", `${filePath}: Update File requires at least one hunk`, "missing_hunk", { line: index + 1, file_index: files.length + 1 });
    }
    files.push({ type: "update", path: filePath, ...(moveTo ? { moveTo } : {}), hunks });
  }

  if (!files.length) {
    return invalid("E_PATCH_FORMAT", "patch contains no file operations", "empty_patch");
  }
  return files;
}

function sequenceMatches(lines: readonly string[], sequence: readonly string[], at: number): boolean {
  if (at < 0 || at + sequence.length > lines.length) return false;
  for (let i = 0; i < sequence.length; i++) {
    if (lines[at + i] !== sequence[i]) return false;
  }
  return true;
}

function matchPositions(lines: readonly string[], sequence: readonly string[], from: number): number[] {
  const positions: number[] = [];
  for (let at = Math.max(0, from); at <= lines.length - sequence.length; at++) {
    if (sequenceMatches(lines, sequence, at)) positions.push(at);
  }
  return positions;
}

export function applyPatchHunks(
  original: string,
  filePath: string,
  hunks: readonly ParsedPatchHunk[],
): { content: string } | (ToolResult & { candidateLines?: number[]; recoveryAnchor?: { line: number; column: number } }) {
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lineEndings: string[] = original.match(/\r\n|\r|\n/g) ?? [];
  const normalized = original.replace(/\r\n?/g, "\n");
  let trailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  // A zero-byte file has no line to match or append after.
  if (trailingNewline || normalized.length === 0) lines.pop();
  else lineEndings.push("");
  let cursor = 0;
  let lineDelta = 0;

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
    const hunk = hunks[hunkIndex];
    const before = hunk.lines.filter((line) => line.kind !== "+").map((line) => line.text);
    const after = hunk.lines.filter((line) => line.kind !== "-").map((line) => line.text);
    let searchFrom = cursor;
    let anchorPositions: number[] = [];
    if (hunk.header) {
      anchorPositions = lines
        .map((line, at) => ({ line, at }))
        .filter(({ line, at }) => at >= cursor && line.trim().includes(hunk.header!.trim()))
        .map(({ at }) => at);
      if (anchorPositions.length === 1) searchFrom = anchorPositions[0];
    }

    let position: number;
    if (before.length === 0) {
      if (hunk.endOfFile) position = lines.length;
      else if (anchorPositions.length === 1) position = anchorPositions[0] + 1;
      else {
        return {
          content: patchError(
            "E_PATCH_AMBIGUOUS",
            `${filePath}: hunk ${hunkIndex + 1} is a pure insertion without unique context or End of File`,
          ),
          isError: true,
          observations: fileFailure("E_PATCH_AMBIGUOUS", "insertion_without_anchor", { stage: "match", hunk_index: hunkIndex + 1, match_count: anchorPositions.length }),
          candidateLines: anchorPositions.slice(0, 3).map((at) => at - lineDelta + 1),
        };
      }
    } else {
      const positions = matchPositions(lines, before, searchFrom)
        .filter((at) => !hunk.endOfFile || at + before.length === lines.length);
      if (positions.length === 0) {
        const anchorAt = hunk.header && anchorPositions.length === 1 ? anchorPositions[0] : undefined;
        // Earlier staged hunks have not been committed. Point into the original file.
        const recoveryAnchor = anchorAt === undefined ? undefined : {
          line: anchorAt - lineDelta + 1,
          column: lines[anchorAt].indexOf(hunk.header!.trim()) + 1,
        };
        return {
          content: patchError(
            "E_PATCH_NO_MATCH",
            `${filePath}: hunk ${hunkIndex + 1} does not match the current file`,
          ),
          isError: true,
          observations: fileFailure("E_PATCH_NO_MATCH", "no_match", { stage: "match", hunk_index: hunkIndex + 1, match_count: 0 }),
          ...(recoveryAnchor ? { recoveryAnchor } : {}),
        };
      }
      if (positions.length > 1) {
        return {
          content: patchError(
            "E_PATCH_AMBIGUOUS",
            `${filePath}: hunk ${hunkIndex + 1} matches ${positions.length} locations; include more unchanged context`,
          ),
          isError: true,
          observations: fileFailure("E_PATCH_AMBIGUOUS", "ambiguous_match", { stage: "match", hunk_index: hunkIndex + 1, match_count: positions.length }),
          candidateLines: positions.slice(0, 3).map((at) => at - lineDelta + 1),
        };
      }
      position = positions[0];
    }

    const removedEndings: string[] = [];
    let oldLine = position;
    for (const line of hunk.lines) {
      if (line.kind === "-") removedEndings.push(lineEndings[oldLine]);
      if (line.kind !== "+") oldLine++;
    }
    const nearbyEnding = lineEndings[position] || lineEndings[position - 1] || eol;
    oldLine = position;
    let replacedLine = 0;
    const newEndings: string[] = [];
    for (const line of hunk.lines) {
      if (line.kind === "+") {
        newEndings.push(removedEndings[replacedLine++] || nearbyEnding);
      } else {
        if (line.kind === " ") newEndings.push(lineEndings[oldLine]);
        oldLine++;
      }
    }
    lines.splice(position, before.length, ...after);
    lineEndings.splice(position, before.length, ...newEndings);
    cursor = position + after.length;
    // Candidates after the cursor are in the untouched original tail. Report
    // their original rows, since this transaction has not committed any bytes.
    lineDelta += after.length - before.length;
    if (hunk.endOfFile && hunk.noNewlineAtEnd) trailingNewline = false;
  }
  return { content: lines.map((line, index) => (
    line + (index === lines.length - 1 && !trailingNewline ? "" : lineEndings[index] || eol)
  )).join("") };
}

function fileHash(content: string): string {
  return `sha256:${crypto.createHash("sha256").update(content, "utf8").digest("hex")}`;
}

function recoveryContext(body: string, hash: string, guidance: string): string {
  const maxChars = 1_600;
  const excerpt = body.slice(0, maxChars);
  return [
    `<patch-recovery file_hash="${hash}" total_chars="${body.length}">`,
    excerpt + (body.length > maxChars ? `\n...[${body.length - maxChars} chars omitted]` : ""),
    "</patch-recovery>",
    guidance,
  ].join("\n");
}

function siblingPath(absolutePath: string, transactionId: string, suffix: "tmp" | "bak"): string {
  return path.join(
    path.dirname(absolutePath),
    `.${path.basename(absolutePath)}.core-agent-patch-${transactionId}.${suffix}`,
  );
}

class KeyedMutex {
  private tail = Promise.resolve();
  private pending = 0;

  async acquire(onIdle: () => void): Promise<() => void> {
    this.pending++;
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => { unlock = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pending--;
      unlock();
      if (this.pending === 0) onIdle();
    };
  }
}

const patchLocks = new Map<string, KeyedMutex>();

async function acquireDefaultLocks(paths: readonly string[]): Promise<() => void> {
  const releases: Array<() => void> = [];
  for (const absolutePath of [...new Set(paths)].sort()) {
    let mutex = patchLocks.get(absolutePath);
    if (!mutex) {
      mutex = new KeyedMutex();
      patchLocks.set(absolutePath, mutex);
    }
    const current = mutex;
    releases.push(await current.acquire(() => {
      if (patchLocks.get(absolutePath) === current) patchLocks.delete(absolutePath);
    }));
  }
  return () => {
    for (const release of releases.reverse()) release();
  };
}

function callbackError(value: void | ToolResult): ToolResult | null {
  return value && typeof value.content === "string" ? value : null;
}

type PatchWriteFailure = {
  code: "E_PATCH_STAGE_FAILED" | "E_PATCH_COMMIT_FAILED" | "E_PATCH_CONFLICT";
  error: unknown;
};

function checkPatchSource(file: PatchWrite): void {
  const current = fs.statSync(file.sourceAbs);
  const source = file.sourceStat!;
  if (current.dev !== source.dev || current.ino !== source.ino || current.size !== source.size
      || current.mtimeMs !== source.mtimeMs || current.ctimeMs !== source.ctimeMs) {
    throw new Error("The source changed before publication. Read the current file and rebuild the edit.");
  }
  if (file.operation === "update" && file.sourceAbs === file.destinationAbs) {
    const entry = fs.lstatSync(file.sourceAbs);
    if (!entry.isFile() || entry.nlink > 1 || entry.dev !== current.dev || entry.ino !== current.ino) {
      throw new Error("Safe replacement requires a regular file without multiple links.");
    }
    fs.accessSync(file.sourceAbs, fs.constants.W_OK);
  }
}

function commitPatchFiles(files: readonly PatchWrite[], transactionId: string): PatchWriteFailure | null {
  const sources = files.filter(file => file.operation !== "add");
  try {
    for (const file of sources) checkPatchSource(file);
    for (const file of files) {
      if (file.operation === "delete") continue;
      fs.mkdirSync(path.dirname(file.destinationAbs), { recursive: true });
      file.tempPath = siblingPath(file.destinationAbs, transactionId, "tmp");
      fs.writeFileSync(file.tempPath, file.next!, {
        encoding: "utf8",
        flag: "wx",
        mode: file.mode === undefined ? undefined : 0o600,
      });
      if (process.platform !== "win32" && file.sourceStat) {
        const staged = fs.statSync(file.tempPath);
        if (staged.uid !== file.sourceStat.uid || staged.gid !== file.sourceStat.gid) {
          fs.chownSync(file.tempPath, file.sourceStat.uid, file.sourceStat.gid);
        }
      }
      if (file.mode !== undefined) fs.chmodSync(file.tempPath, file.mode);
    }
  } catch (error) {
    for (const file of files) {
      if (file.tempPath) {
        try { fs.unlinkSync(file.tempPath); } catch { /* best effort */ }
      }
    }
    return { code: "E_PATCH_STAGE_FAILED", error };
  }

  let commitFailure: PatchWriteFailure | undefined;
  let newDestination: string | undefined;
  try {
    if (files.length === 1 && files[0].operation === "update" && files[0].sourceAbs === files[0].destinationAbs) {
      const file = files[0];
      checkPatchSource(file);
      fs.renameSync(file.tempPath!, file.destinationAbs);
      return null;
    }
    // Claim new destinations without replacing a concurrent save. Resolve
    // destination conflicts before the transaction mutates any existing path.
    for (const file of files) {
      if (file.operation !== "add" && file.destinationAbs === file.sourceAbs) continue;
      const staged = fs.lstatSync(file.tempPath!, { bigint: true });
      newDestination = file.destinationAbs;
      fs.linkSync(file.tempPath!, newDestination);
      file.publishedNewTarget = staged;
      newDestination = undefined;
    }
    for (const file of sources) checkPatchSource(file);
    for (const file of files) {
      if (file.operation !== "add") {
        file.backupPath = siblingPath(file.sourceAbs, transactionId, "bak");
        fs.renameSync(file.sourceAbs, file.backupPath);
        file.backupMoved = true;
      }
      if (file.operation === "update" && file.destinationAbs === file.sourceAbs) {
        fs.renameSync(file.tempPath!, file.destinationAbs);
        file.targetReplaced = true;
      }
    }
  } catch (error) {
    commitFailure = newDestination && (error as NodeJS.ErrnoException).code === "EEXIST"
      ? { code: "E_PATCH_CONFLICT", error: new Error(`${newDestination}: target already exists`) }
      : { code: "E_PATCH_COMMIT_FAILED", error };
  }

  if (commitFailure) {
    for (const file of [...files].reverse()) {
      const published = file.publishedNewTarget;
      if (published) {
        try {
          const current = fs.lstatSync(file.destinationAbs, { bigint: true });
          if (current.dev === published.dev && current.ino === published.ino
              && current.size === published.size && current.mtimeNs === published.mtimeNs) {
            fs.unlinkSync(file.destinationAbs);
          }
        } catch { /* Keep any competing save. */ }
      }
      if (file.targetReplaced && fs.existsSync(file.destinationAbs)) {
        try { fs.unlinkSync(file.destinationAbs); } catch { /* best effort */ }
      }
      if (file.backupMoved && file.backupPath && fs.existsSync(file.backupPath)) {
        try { fs.renameSync(file.backupPath, file.sourceAbs); } catch { /* best effort */ }
      }
      if (file.tempPath && fs.existsSync(file.tempPath)) {
        try { fs.unlinkSync(file.tempPath); } catch { /* best effort */ }
      }
    }
    return commitFailure;
  }

  for (const file of files) {
    if (file.publishedNewTarget && file.tempPath) {
      try { fs.unlinkSync(file.tempPath); } catch { /* best effort */ }
    }
    if (file.backupPath) {
      try { fs.unlinkSync(file.backupPath); } catch { /* best effort */ }
    }
  }
  return null;
}

/** Publish bytes prepared by the host's legacy text replacement under its existing lock. */
export function commitExistingTextReplacement(filePath: string, content: string, stat: fs.Stats): void {
  const failure = commitPatchFiles([{
    operation: "update",
    sourceAbs: filePath,
    destinationAbs: filePath,
    next: content,
    mode: stat.mode,
    sourceStat: stat,
  }], crypto.randomUUID());
  if (failure) throw failure.error;
}

export function createApplyPatchTool(hooks: ApplyPatchToolHooks = {}): AgentTool {
  return defineTool({
    name: "apply_patch",
    // Adapted from Codex 3d2ee51 core/assets/tools/apply_patch.lark: retain
    // Orkas's required @@ hunks, empty adds and no-newline markers. Grammar
    // constrains syntax only; the parser and host still own all validation.
    // pi-ai maps Responses custom input back to { patch: string }.
    constrainedSampling: {
      type: "grammar",
      variants: {
        openai_lark: String.raw`start: "*** Begin Patch" NL file+ "*** End Patch" NL*
file: "*** Add File:" TEXT NL ("+" TEXT? NL | no_nl)*
    | "*** Delete File:" TEXT NL
    | "*** Update File:" TEXT NL ("*** Move to:" TEXT NL)? hunk+
hunk: "@@" TEXT? NL ((" " | "+" | "-") TEXT? NL | no_nl)+ ("*** End of File" NL)?
no_nl: "\\ No newline at end of file" NL
TEXT: /[^\r\n]+/
NL: /\r\n|\r|\n/`,
      },
    },
    description:
      "Apply one or more targeted edits in a single transactional patch. Read existing targets first; validation or conflicts leave every target unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        patch: {
          type: "string",
          description:
            "*** Begin Patch / *** End Patch; *** Add File, *** Delete File, *** Update File (*** Move to). One operation per resolved path incl move destinations; multiple @@ hunks per update. Complete lines: space context, - remove, + add. Absolute or cwd-relative.",
        },
      },
      required: ["patch"],
    },
    async execute(input, ctx) {
      const parsed = parseApplyPatch(input.patch);
      if (!Array.isArray(parsed)) return parsed;

      const resolvePath = hooks.resolvePath
        ?? ((rawPath: string, toolCtx: ToolContext) => path.resolve(toolCtx.workingDir ?? ".", rawPath));
      const staged: StagedPatchFile[] = [];
      const touchedBy = new Map<string, number>();

      for (let index = 0; index < parsed.length; index++) {
        const operation = parsed[index];
        const sourceAbs = resolvePath(operation.path, ctx);
        const destinationAbs = operation.type === "update" && operation.moveTo
          ? resolvePath(operation.moveTo, ctx)
          : sourceAbs;
        const checks: ApplyPatchPathCheck[] = [{
          path: sourceAbs,
          role: "source",
          operation: operation.type,
          sourcePath: sourceAbs,
          destinationPath: destinationAbs,
        }];
        if (destinationAbs !== sourceAbs) {
          checks.push({
            path: destinationAbs,
            role: "destination",
            operation: operation.type,
            sourcePath: sourceAbs,
            destinationPath: destinationAbs,
          });
        }
        for (const check of checks) {
          const owner = touchedBy.get(check.path);
          if (owner !== undefined && owner !== index) {
            return {
              content: patchError(
                "E_PATCH_CONFLICT",
                `multiple operations touch the same path: ${check.path}. Use one operation per resolved path, including move destinations. Combine same-file edits as multiple @@ hunks in one Update File block. No files changed.`,
              ),
              isError: true,
            };
          }
          touchedBy.set(check.path, index);
          const denied = callbackError(await hooks.validatePath?.(check, ctx));
          if (denied) return denied;
        }
        staged.push({ parsed: operation, operation: operation.type, sourceAbs, destinationAbs });
      }

      const transactionId = crypto.randomBytes(10).toString("hex");
      const release = hooks.acquirePaths
        ? await hooks.acquirePaths([...touchedBy.keys()].sort(), ctx)
        : await acquireDefaultLocks([...touchedBy.keys()]);
      try {
        for (const file of staged) {
          const operation = file.parsed;
          if (operation.type === "add") {
            if (fs.existsSync(file.destinationAbs)) {
              return {
                content: patchError(
                  "E_PATCH_CONFLICT",
                  `${file.destinationAbs}: Add File target already exists`,
                ),
                isError: true,
              };
            }
            if (operation.content.includes("\0")) {
              return {
                content: patchError(
                  "E_NOT_EDITABLE",
                  `${file.destinationAbs}: apply_patch supports text files only`,
                ),
                isError: true,
              };
            }
            const denied = callbackError(await hooks.validateContent?.({
              path: file.destinationAbs,
              content: operation.content,
              operation: "add",
            }, ctx));
            if (denied) return denied;
            file.next = operation.content;
            file.afterHash = fileHash(operation.content);
            continue;
          }

          let stat: fs.Stats;
          try {
            stat = fs.statSync(file.sourceAbs);
          } catch {
            return {
              content: patchError("E_PATCH_CONFLICT", `${file.sourceAbs}: target does not exist`),
              isError: true,
            };
          }
          if (!stat.isFile()) {
            return {
              content: patchError(
                "E_NOT_EDITABLE",
                `${file.sourceAbs}: apply_patch supports regular text files only`,
              ),
              isError: true,
            };
          }
          let current: string;
          try {
            const bytes = fs.readFileSync(file.sourceAbs);
            if (operation.type === "update" && !isUtf8(bytes)) {
              return {
                content: patchError("E_NOT_EDITABLE", `${file.sourceAbs}: patching requires valid UTF-8. Use an encoding-aware editor to preserve the original bytes.`),
                isError: true,
              };
            }
            current = bytes.toString("utf8");
          } catch (error) {
            return {
              content: patchError(
                "E_PATCH_READ_FAILED",
                `${file.sourceAbs}: ${(error as Error).message}`,
              ),
              isError: true,
            };
          }
          if (current.includes("\0")) {
            return {
              content: patchError(
                "E_NOT_EDITABLE",
                `${file.sourceAbs}: apply_patch supports regular text files only`,
              ),
              isError: true,
            };
          }
          const currentHash = fileHash(current);
          const sourceCheck: ApplyPatchPathCheck = {
            path: file.sourceAbs,
            role: "source",
            operation: operation.type,
            sourcePath: file.sourceAbs,
            destinationPath: file.destinationAbs,
          };
          const denied = callbackError(await hooks.validateExisting?.({
            path: file.sourceAbs,
            content: current,
            stat,
            hash: currentHash,
          }, sourceCheck, ctx));
          if (denied) return denied;
          if (file.destinationAbs !== file.sourceAbs && fs.existsSync(file.destinationAbs)) {
            return {
              content: patchError(
                "E_PATCH_CONFLICT",
                `${file.destinationAbs}: Move to target already exists`,
              ),
              isError: true,
            };
          }

          file.beforeHash = currentHash;
          file.before = current;
          file.mode = stat.mode;
          file.sourceStat = stat;
          if (operation.type === "delete") continue;
          const applied = applyPatchHunks(current, file.sourceAbs, operation.hunks);
          if ("isError" in applied && applied.isError) {
            const { candidateLines, recoveryAnchor, ...failure } = applied;
            let excerpt: string | undefined;
            if (candidateLines?.length) {
              excerpt = matchRecoveryContext(current, currentHash, candidateLines.map((line) => ({ line })),
                applied.observations!.fileFailure!.match_count!, 1600);
            } else if (recoveryAnchor) {
              excerpt = matchRecoveryContext(current, currentHash, [recoveryAnchor], 0, 1600, "anchor");
            }
            const lineGuidance = failure.observations?.fileFailure?.code === "E_PATCH_NO_MATCH"
              ? "No files changed. Rebuild the hunk using complete current lines, not substrings; read the file if the excerpt is incomplete. Do not retry the unchanged patch."
              : "";
            const recovery = excerpt
              ? `<patch-recovery>\n${excerpt}\n</patch-recovery>${lineGuidance ? `\n${lineGuidance}` : ""}`
              : recoveryContext(current, currentHash, lineGuidance || "Read the current file and rebuild the patch against these bytes; do not retry the unchanged patch.");
            return {
              ...failure,
              content: `${failure.content}\n${recovery}`,
            };
          }
          if (applied.content === current && file.destinationAbs === file.sourceAbs) {
            return {
              content: patchError("E_PATCH_NO_CHANGE", `${file.sourceAbs}: patch produces no change`),
              isError: true,
            };
          }
          const contentDenied = callbackError(await hooks.validateContent?.({
            path: file.destinationAbs,
            content: applied.content,
            operation: "update",
          }, ctx));
          if (contentDenied) return contentDenied;
          file.next = applied.content;
          file.afterHash = fileHash(applied.content);
        }

        const failure = commitPatchFiles(staged, transactionId);
        if (failure) {
          return {
            content: patchError(failure.code, (failure.error as Error).message),
            isError: true,
          };
        }

        const committed: ApplyPatchCommittedFile[] = staged.map((file) => ({
          operation: file.parsed.type,
          sourcePath: file.sourceAbs,
          destinationPath: file.destinationAbs,
          ...(file.beforeHash ? { beforeHash: file.beforeHash } : {}),
          ...(file.afterHash ? { afterHash: file.afterHash } : {}),
          ...(file.parsed.type !== "add" && file.parsed.type !== "delete" && file.next !== undefined
            ? { afterContent: file.next }
            : {}),
          ...(file.parsed.type === "add" && file.next !== undefined ? { afterContent: file.next } : {}),
          ...(file.before !== undefined ? { beforeContent: file.before } : {}),
        }));
        const callbackWarnings: string[] = [];
        for (const file of committed) {
          try {
            await hooks.onCommitted?.(file, ctx);
          } catch (error) {
            callbackWarnings.push(`${file.destinationPath}: ${(error as Error).message}`);
          }
        }

        return {
          content: JSON.stringify({
            ok: true,
            transaction: transactionId,
            files: committed.map((file) => ({
              path: file.sourcePath,
              operation: file.operation,
              ...(file.destinationPath !== file.sourcePath ? { moved_to: file.destinationPath } : {}),
              ...(file.afterHash ? { file_hash: file.afterHash } : {}),
            })),
            ...(callbackWarnings.length ? { callback_warnings: callbackWarnings } : {}),
          }),
          observations: {
            fileChanges: committed.map((file) => {
              const renamed = file.destinationPath !== file.sourcePath;
              return {
                operation: renamed
                  ? "rename" as const
                  : file.operation === "add"
                    ? "create" as const
                    : file.operation === "delete"
                      ? "delete" as const
                      : "update" as const,
                sourcePath: file.sourcePath,
                ...(renamed ? { destinationPath: file.destinationPath } : {}),
                beforeExists: file.operation !== "add",
                afterExists: file.operation !== "delete",
                ...(file.beforeHash ? { beforeHash: file.beforeHash } : {}),
                ...(file.afterHash ? { afterHash: file.afterHash } : {}),
                ...(file.beforeContent !== undefined
                  ? {
                      beforeContent: file.beforeContent,
                      beforeBytes: Buffer.byteLength(file.beforeContent),
                    }
                  : {}),
                ...(file.afterContent !== undefined
                  ? {
                      afterContent: file.afterContent,
                      afterBytes: Buffer.byteLength(file.afterContent),
                    }
                  : {}),
                coverage: "exact" as const,
              };
            }),
          },
        };
      } finally {
        release();
      }
    },
  });
}

export const applyPatchTool = createApplyPatchTool();
