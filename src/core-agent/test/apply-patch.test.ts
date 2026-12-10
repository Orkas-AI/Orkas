import fs from "node:fs/promises";
import nativeFs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fileFailureForLog } from "../src/tools/file-diagnostics.js";
import { createApplyPatchTool } from "../src/tools/apply-patch.js";
import type { ToolContext } from "../src/tools/base.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "core-apply-patch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function context(workingDir: string): ToolContext {
  return { workingDir, state: {} };
}

describe("apply_patch", () => {
  it.each([
    { name: "a zero-byte file", original: "", expected: "entry" },
    { name: "a real blank line", original: "\n", expected: "\nentry\n" },
    { name: "an unterminated line", original: "previous", expected: "previous\nentry" },
    { name: "an LF-terminated line", original: "previous\n", expected: "previous\nentry\n" },
    { name: "a CRLF-terminated line", original: "previous\r\n", expected: "previous\r\nentry\r\n" },
  ])("inserts at EOF in $name without changing the original line structure", async ({ original, expected }) => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    await fs.writeFile(target, original);
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: target.txt", "@@",
      "+entry", "*** End of File", "*** End Patch",
    ].join("\n") }, context(dir));
    expect(result.isError).toBeFalsy();
    expect(await fs.readFile(target)).toEqual(Buffer.from(expected));
  });

  it("cannot remove a blank line from a zero-byte file", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    await fs.writeFile(target, "");
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: target.txt", "@@",
      "-", "+entry", "*** End of File", "*** End Patch",
    ].join("\n") }, context(dir));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_PATCH_NO_MATCH");
    expect((await fs.readFile(target)).length).toBe(0);
  });

  it("changes only the requested text across mixed line endings", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    await fs.writeFile(target, "first\r\nkey=old\nkeep\rnext=old\r\nlast");
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: target.txt", "@@",
      " first", "-key=old", "+key=new", " keep", "@@",
      "-next=old", "+next=new", " last", "*** End Patch",
    ].join("\n") }, context(dir));
    expect(result.isError).toBeFalsy();
    expect(await fs.readFile(target)).toEqual(Buffer.from("first\r\nkey=new\nkeep\rnext=new\r\nlast"));
  });

  it("explains a rejected partial-line edit and accepts the complete-line correction without changing other bytes", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "style.css");
    const current = ".one{width:10px}.two{height:20px}";
    const next = ".one{width:12px}.two{height:20px}";
    await fs.writeFile(target, current + "\n");
    const tool = createApplyPatchTool();
    expect(tool.inputSchema.properties?.patch?.description).toMatch(/complete lines/i);
    const patch = (old: string, updated: string) => [
      "*** Begin Patch", "*** Update File: style.css", "@@", "-" + old, "+" + updated, "*** End Patch",
    ].join("\n");
    const failed = await tool.execute({ patch: patch("width:10px", "width:12px") }, context(dir));
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain("E_PATCH_NO_MATCH");
    expect(failed.content).toContain(current);
    expect(failed.content).toMatch(/no files changed/i);
    expect(failed.content).toMatch(/complete current lines/i);
    expect(await fs.readFile(target, "utf8")).toBe(current + "\n");
    const accepted = await tool.execute({ patch: patch(current, next) }, context(dir));
    expect(accepted.isError).toBeFalsy();
    expect(await fs.readFile(target, "utf8")).toBe(next + "\n");
  });

  it.each([
    ["delete", ["*** Delete File: source.txt"]],
    ["move", ["*** Update File: source.txt", "*** Move to: moved.txt", "@@", "-first", "+revised"]],
  ] as const)("preserves an editor save made before a %s is published", async (_operation, lines) => {
    const dir = await tempDir();
    const source = path.join(dir, "source.txt");
    await fs.writeFile(source, "first\n");
    const onCommitted = vi.fn();
    const tool = createApplyPatchTool({
      validateExisting: () => fs.writeFile(source, "updated by editor\n"),
      onCommitted,
    });
    const result = await tool.execute({ patch: [
      "*** Begin Patch", "*** Add File: extra.txt", "+extra", ...lines, "*** End Patch",
    ].join("\n") }, context(dir));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("source changed");
    expect(onCommitted).not.toHaveBeenCalled();
    expect(await fs.readFile(source, "utf8")).toBe("updated by editor\n");
    expect(await fs.readdir(dir)).toEqual(["source.txt"]);
  });

  it("leaves an entire patch untouched when moving a source would corrupt its encoding", async () => {
    const dir = await tempDir();
    const valid = path.join(dir, "valid.ini");
    const legacy = path.join(dir, "legacy.ini");
    const original = Buffer.concat([Buffer.from("title="), Buffer.from("d6d0cec4", "hex"), Buffer.from("\nmode=old\n")]);
    await fs.writeFile(valid, "mode=old\n");
    await fs.writeFile(legacy, original);
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: valid.ini", "@@", "-mode=old", "+mode=new",
      "*** Update File: legacy.ini", "*** Move to: output/legacy.ini", "@@", " mode=old", "*** End Patch",
    ].join("\n") }, context(dir));
    expect.soft(result.isError).toBe(true);
    expect.soft(result.content).toContain("E_NOT_EDITABLE");
    expect.soft(result.observations).toBeUndefined();
    expect.soft(await fs.readFile(valid, "utf8")).toBe("mode=old\n");
    await expect.soft(fs.readFile(legacy)).resolves.toEqual(original);
    expect((await fs.readdir(dir)).sort()).toEqual(["legacy.ini", "valid.ini"]);
  });

  it('bounds escaped ambiguity context and reports omitted insertion anchors', async () => {
    const dir = await tempDir();
    const original = Array.from({ length: 20 }, () => `anchor ${'"\\'.repeat(2000)}\n`).join('');
    await fs.writeFile(path.join(dir, 'target.txt'), original);
    const result = await createApplyPatchTool().execute({ patch: [
      '*** Begin Patch', '*** Update File: target.txt', '@@ anchor', '+inserted', '*** End Patch',
    ].join('\n') }, context(dir));
    expect(result.isError).toBe(true);
    const raw = result.content.split('<patch-recovery>\n')[1].split('\n</patch-recovery>')[0];
    expect(raw.length).toBeLessThanOrEqual(1600);
    const recovery = JSON.parse(raw);
    expect(recovery.match_count).toBe(20);
    expect(recovery.omitted_matches).toBe(17);
    expect(recovery.candidates.map((c: any) => c.line)).toEqual([1, 2, 3]);
    for (const candidate of recovery.candidates) {
      expect(candidate.text).toContain('anchor');
      expect(candidate.truncated).toBe(true);
      expect(candidate.text).toBe(original.slice(candidate.char_start, candidate.char_end));
    }
    expect(await fs.readFile(path.join(dir, 'target.txt'), 'utf8')).toBe(original);
  });

  it.each([
    { eol: '\n', remove: false }, { eol: '\r\n', remove: false },
    { eol: '\n', remove: true }, { eol: '\r\n', remove: true },
  ])("reports original candidate locations after staged line changes ($eol, remove=$remove)", async ({ eol, remove }) => {
    const dir = await tempDir();
    const original = ['start', ...Array.from({ length: 200 }, (_, i) => `padding ${i}`),
      'function first()', 'same', 'end first', 'function second()', 'same', 'end second', ''].join(eol);
    const target = path.join(dir, 'target.txt');
    await fs.writeFile(target, original);
    await fs.writeFile(path.join(dir, 'other.txt'), 'old\n');
    const tool = createApplyPatchTool();
    const result = await tool.execute({ patch: [
      '*** Begin Patch', '*** Update File: other.txt', '@@', '-old', '+new',
      '*** Update File: target.txt', '@@', '-start', ...(remove ? [] : ['+start', '+not committed']),
      '@@', '-same', '+changed', '*** End Patch',
    ].join('\n') }, context(dir));
    expect(result.isError).toBe(true);
    const recovery = JSON.parse(result.content.split('<patch-recovery>\n')[1].split('\n</patch-recovery>')[0]);
    expect(recovery.file_hash).toBe(`sha256:${crypto.createHash('sha256').update(original).digest('hex')}`);
    expect(recovery.match_count).toBe(2);
    expect(recovery.candidates.map((c: any) => c.line)).toEqual([203, 206]);
    expect(recovery.candidates.map((c: any) => c.column)).toEqual([1, 1]);
    expect(recovery.candidates[0].text).toContain(`function first()${eol}same`);
    expect(recovery.candidates[1].text).toContain(`function second()${eol}same`);
    for (const c of recovery.candidates) expect(c.text).toBe(original.slice(c.char_start, c.char_end));
    expect(JSON.stringify(result.observations)).not.toContain('function first');
    expect(result.content).not.toContain('not committed');
    expect(await fs.readFile(target, 'utf8')).toBe(original);
    expect(await fs.readFile(path.join(dir, 'other.txt'), 'utf8')).toBe('old\n');
    const retry = await tool.execute({ patch: [
      '*** Begin Patch', '*** Update File: target.txt', '@@', ' function second()',
      '-same', '+changed', '*** End Patch',
    ].join('\n') }, context(dir));
    expect(retry.isError).toBeUndefined();
    expect(await fs.readFile(target, 'utf8')).toBe(original.replace(`function second()${eol}same`, `function second()${eol}changed`));
  });

  it('drops unknown diagnostic labels instead of leaking arbitrary text into logs', () => {
    expect(fileFailureForLog({ code: 'private error text', reason: 'no_match' })).toBeUndefined();
    expect(fileFailureForLog({ code: 'E_NO_MATCH', reason: '/Users/test/private.txt' })).toBeUndefined();
    expect(fileFailureForLog(null)).toBeUndefined();
  });

  it.each([
    { name: 'empty first line', first: '', last: '*** End Patch', begin: false, end: true },
    { name: 'misspelled last line', first: '*** Begin Patch', last: '*** End patch', begin: true, end: false },
    { name: 'missing markers', first: '', last: '', begin: false, end: false },
    { name: 'markers inside code fences', first: '```diff\n*** Begin Patch', last: '*** End Patch\n```', begin: false, end: false },
  ])('identifies only the invalid boundary lines for $name before writing', async ({ first, last, begin, end }) => {
    const dir = await tempDir();
    const target = path.join(dir, 'target.txt');
    await fs.writeFile(target, 'old\n');
    const body = ['*** Update File: target.txt', '@@', '-old', '+new'];
    const tool = createApplyPatchTool();
    const ctx = context(dir);
    const rejected = await tool.execute({ patch: [first, ...body, last].join('\r\n') }, ctx);
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain('E_PATCH_FORMAT');
    expect(rejected.content.includes('first line must be `*** Begin Patch`')).toBe(!begin);
    expect(rejected.content.includes('last non-empty line must be `*** End Patch`')).toBe(!end);
    expect(rejected.content).toContain('No files were modified.');
    expect(rejected.observations?.fileFailure).toMatchObject({
      reason: 'patch_envelope', begin_marker: begin, end_marker: end,
    });
    expect(JSON.stringify(rejected.observations)).not.toContain('target.txt');
    expect(await fs.readFile(target, 'utf8')).toBe('old\n');

    const corrected = await tool.execute({
      patch: ['*** Begin Patch', ...body, '*** End Patch', ''].join('\r\n'),
    }, ctx);
    expect(corrected.isError).toBeUndefined();
    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
  });

  it.each([
    { body: '*** Begin Patch\n*** Update File: target.txt\n@@\n*** End Patch', reason: 'hunk_without_changes', facts: { line: 3, hunk_index: 1, added_lines: 0, removed_lines: 0, context_lines: 0 } },
    { body: '*** Begin Patch\n*** Update File: target.txt\n@@\n-invalid\nwrong prefix\n*** End Patch', reason: 'hunk_line_prefix', facts: { line: 5, hunk_index: 1 } },
    { body: '*** Begin Patch\n*** Update File: target.txt\n@@\n-absent private text\n+replacement\n*** End Patch', reason: 'no_match', facts: { match_count: 0 } },
  ])('diagnoses $reason without changing files or exposing their content in metadata', async ({ body, reason, facts }) => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'target.txt'), 'private content\n');
    const result = await createApplyPatchTool().execute({ patch: body }, context(dir));
    expect(result.isError).toBe(true);
    expect(result.observations?.fileFailure).toMatchObject({ reason, ...facts });
    const metadata = JSON.stringify(result.observations);
    for (const secret of ['private content', 'absent private text', 'target.txt', dir]) expect(metadata).not.toContain(secret);
    expect(await fs.readFile(path.join(dir, 'target.txt'), 'utf8')).toBe('private content\n');
  });

  it.each(["\n", "\r\n"])("uses context-only hunks to locate a later edit with %j line endings", async (eol) => {
    const dir = await tempDir();
    const original = [
      "def other():", "    return price", "def calculate():",
      "    price = 100", "    discount = 10", "    return price", "",
    ].join(eol);
    const target = path.join(dir, "target.py");
    await fs.writeFile(target, original);
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: target.py",
      "@@", " def calculate():", "@@", "     price = 100",
      "@@", "-    return price", "+    return price - discount", "*** End Patch",
    ].join("\n") }, context(dir));

    expect(result.isError).toBeUndefined();
    expect(await fs.readFile(target, "utf8")).toBe([
      "def other():", "    return price", "def calculate():",
      "    price = 100", "    discount = 10", "    return price - discount", "",
    ].join(eol));
  });

  it.each([
    { original: "different\nold\n", contextLine: "anchor", code: "E_PATCH_NO_MATCH" },
    { original: "anchor\nanchor\nold\n", contextLine: "anchor", code: "E_PATCH_AMBIGUOUS" },
    { original: "anchor\nold\n", contextLine: "anchor", code: "E_PATCH_NO_MATCH", trailingContext: "missing" },
  ])("rejects invalid context without committing any file: $code / $original", async ({ original, contextLine, code, trailingContext }) => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    await fs.writeFile(target, original);
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Add File: added.txt", "+must not be created",
      "*** Update File: target.txt", "@@", ` ${contextLine}`,
      "@@", "-old", "+new",
      ...(trailingContext ? ["@@", ` ${trailingContext}`] : []),
      "*** End Patch",
    ].join("\n") }, context(dir));

    expect(result.isError).toBe(true);
    expect(result.content).toContain(code);
    expect(await fs.readFile(target, "utf8")).toBe(original);
    expect((await fs.readdir(dir)).sort()).toEqual(["target.txt"]);
  });

  it("rejects a context-only update that produces no change", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    await fs.writeFile(target, "anchor\nunchanged\n");
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: target.txt", "@@", " anchor",
      "@@", " unchanged", "*** End Patch",
    ].join("\n") }, context(dir));

    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_PATCH_NO_CHANGE");
    expect(await fs.readFile(target, "utf8")).toBe("anchor\nunchanged\n");
  });

  it("explains duplicate resolved paths and accepts the corrected multi-hunk transaction", async () => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    const other = path.join(dir, "other.txt");
    const original = "first=old\nkeep\nlast=old\n";
    await fs.writeFile(target, original);
    await fs.writeFile(other, "old\n");
    const committed: string[] = [];
    const tool = createApplyPatchTool({ onCommitted(file) { committed.push(file.destinationPath); } });

    const rejected = await tool.execute({ patch: [
      "*** Begin Patch", "*** Update File: other.txt", "@@", "-old", "+new",
      "*** Update File: target.txt", "@@", "-first=old", "+first=new",
      `*** Update File: ${target}`, "@@", "-last=old", "+last=new", "*** End Patch",
    ].join("\n") }, context(dir));

    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain("E_PATCH_CONFLICT");
    expect(rejected.content).toContain("multiple @@ hunks");
    expect(rejected.content).toContain("one Update File block");
    expect(await fs.readFile(target, "utf8")).toBe(original);
    expect(await fs.readFile(other, "utf8")).toBe("old\n");
    expect(committed).toEqual([]);

    const corrected = await tool.execute({ patch: [
      "*** Begin Patch", "*** Update File: target.txt", "@@", "-first=old", "+first=new",
      "@@", "-last=old", "+last=new",
      "*** Update File: other.txt", "@@", "-old", "+new", "*** End Patch",
    ].join("\n") }, context(dir));
    expect(corrected.isError).toBeFalsy();
    expect(await fs.readFile(target, "utf8")).toBe("first=new\nkeep\nlast=new\n");
    expect(await fs.readFile(other, "utf8")).toBe("new\n");
    expect(committed.sort()).toEqual([other, target].sort());
  });

  it("explains a move destination collision without moving or creating any file", async () => {
    const dir = await tempDir();
    const source = path.join(dir, "source.txt");
    const dest = path.join(dir, "destination.txt");
    await fs.writeFile(source, "old\n");
    const result = await createApplyPatchTool().execute({ patch: [
      "*** Begin Patch", "*** Update File: source.txt", "*** Move to: destination.txt",
      "@@", "-old", "+new", "*** Add File: destination.txt", "+another", "*** End Patch",
    ].join("\n") }, context(dir));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_PATCH_CONFLICT");
    expect(result.content).toContain("move destinations");
    expect(await fs.readFile(source, "utf8")).toBe("old\n");
    await expect(fs.stat(dest)).rejects.toThrow();
  });

  it("commits add, update, move, and delete as one transaction", async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, "update.txt"), "alpha\r\nbeta\r\n", "utf8");
    await fs.writeFile(path.join(dir, "remove.txt"), "obsolete\n", "utf8");
    const committed: string[] = [];
    const tool = createApplyPatchTool({
      onCommitted(file) {
        committed.push(`${file.operation}:${path.basename(file.destinationPath)}`);
      },
    });

    const result = await tool.execute({
      patch: [
        "*** Begin Patch",
        "*** Update File: update.txt",
        "*** Move to: moved.txt",
        "@@",
        " alpha",
        "-beta",
        "+gamma",
        "*** Add File: added.txt",
        "+new",
        "*** Delete File: remove.txt",
        "*** End Patch",
      ].join("\n"),
    }, context(dir));

    expect(result.isError).toBeUndefined();
    expect(await fs.readFile(path.join(dir, "moved.txt"), "utf8")).toBe("alpha\r\ngamma\r\n");
    await expect(fs.stat(path.join(dir, "update.txt"))).rejects.toThrow();
    await expect(fs.readFile(path.join(dir, "added.txt"), "utf8")).resolves.toBe("new\n");
    await expect(fs.stat(path.join(dir, "remove.txt"))).rejects.toThrow();
    expect(committed.sort()).toEqual(["add:added.txt", "delete:remove.txt", "update:moved.txt"]);
    expect(result.observations?.fileChanges).toHaveLength(3);
    expect(result.observations?.fileChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operation: "rename",
        sourcePath: path.join(dir, "update.txt"),
        destinationPath: path.join(dir, "moved.txt"),
        beforeContent: "alpha\r\nbeta\r\n",
        afterContent: "alpha\r\ngamma\r\n",
        coverage: "exact",
      }),
      expect.objectContaining({
        operation: "create",
        sourcePath: path.join(dir, "added.txt"),
        beforeExists: false,
        afterContent: "new\n",
      }),
      expect.objectContaining({
        operation: "delete",
        sourcePath: path.join(dir, "remove.txt"),
        beforeContent: "obsolete\n",
        afterExists: false,
      }),
    ]));
  });

  it.each([
    { operation: "add", patchLines: ["*** Add File: destination.txt", "+from patch"] },
    { operation: "move", patchLines: [
      "*** Update File: source.txt", "*** Move to: destination.txt", "@@", "-original", "+from patch",
    ] },
  ])("preserves a competing save when a patch tries to $operation at the same path", async ({ patchLines }) => {
    const dir = await tempDir();
    const destination = path.join(dir, "destination.txt");
    const update = path.join(dir, "update.txt");
    const source = path.join(dir, "source.txt");
    await fs.writeFile(update, "before\n");
    await fs.writeFile(source, "original\n");
    const committed: string[] = [];
    const tool = createApplyPatchTool({
      async validateContent(check) {
        if (check.path === destination) await fs.writeFile(destination, "saved by editor\n", { flag: "wx" });
      },
      onCommitted(file) {
        committed.push(file.destinationPath);
      },
    });

    const result = await tool.execute({ patch: [
      "*** Begin Patch", "*** Add File: extra.txt", "+new file",
      "*** Update File: update.txt", "@@", "-before", "+after",
      ...patchLines, "*** End Patch",
    ].join("\n") }, context(dir));

    expect.soft(result.isError).toBe(true);
    expect.soft(result.content).toContain("E_PATCH_CONFLICT");
    expect.soft(result.observations).toBeUndefined();
    expect.soft(committed).toEqual([]);
    expect.soft(await fs.readFile(destination, "utf8")).toBe("saved by editor\n");
    expect.soft(await fs.readFile(update, "utf8")).toBe("before\n");
    await expect.soft(fs.readFile(source, "utf8")).resolves.toBe("original\n");
    expect((await fs.readdir(dir)).sort()).toEqual(["destination.txt", "source.txt", "update.txt"]);
  });

  it("keeps a newer save to a file already published by the patch during rollback", async () => {
    const dir = await tempDir();
    const first = path.join(dir, "first.txt");
    const last = path.join(dir, "last.txt");
    const tool = createApplyPatchTool({
      async validateContent(check) {
        if (check.path === last) await fs.writeFile(last, "other file\n", { flag: "wx" });
      },
    });
    const link = nativeFs.linkSync;
    const publish = vi.spyOn(nativeFs, "linkSync").mockImplementation((from, to) => {
      if (to === last) nativeFs.writeFileSync(first, "newer editor content\n");
      link(from, to);
    });
    try {
      const result = await tool.execute({ patch: [
        "*** Begin Patch", "*** Add File: first.txt", "+first patch",
        "*** Add File: last.txt", "+last patch", "*** End Patch",
      ].join("\n") }, context(dir));
      expect(result.isError).toBe(true);
      expect(result.content).toContain("E_PATCH_CONFLICT");
      expect(await fs.readFile(first, "utf8")).toBe("newer editor content\n");
      expect(await fs.readFile(last, "utf8")).toBe("other file\n");
      expect((await fs.readdir(dir)).sort()).toEqual(["first.txt", "last.txt"]);
    } finally {
      publish.mockRestore();
    }
  });

  it("preflights every path before changing any file", async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, "first.txt"), "old\n", "utf8");
    const tool = createApplyPatchTool({
      validatePath(check) {
        if (check.path.endsWith("denied.txt")) {
          return { content: "E_DENIED: host rejected path", isError: true };
        }
      },
    });

    const result = await tool.execute({
      patch: [
        "*** Begin Patch",
        "*** Update File: first.txt",
        "@@",
        "-old",
        "+new",
        "*** Add File: denied.txt",
        "+no",
        "*** End Patch",
      ].join("\n"),
    }, context(dir));

    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_DENIED");
    await expect(fs.readFile(path.join(dir, "first.txt"), "utf8")).resolves.toBe("old\n");
    await expect(fs.stat(path.join(dir, "denied.txt"))).rejects.toThrow();
  });

  it("returns recovery context when a hunk is stale or ambiguous", async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, "target.txt"), "same\nsame\n", "utf8");
    const tool = createApplyPatchTool();
    const result = await tool.execute({
      patch: [
        "*** Begin Patch",
        "*** Update File: target.txt",
        "@@",
        "-same",
        "+changed",
        "*** End Patch",
      ].join("\n"),
    }, context(dir));

    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_PATCH_AMBIGUOUS");
    expect(result.content).toContain("<patch-recovery");
    await expect(fs.readFile(path.join(dir, "target.txt"), "utf8")).resolves.toBe("same\nsame\n");
  });

  it("writes no file when a later file's hunk matches nothing", async () => {
    // Model evaluation reports this failure as side-effect free
    // (requester decision 2026-12-07), which holds only while it commits nothing.
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, "first.txt"), "alpha\n", "utf8");
    await fs.writeFile(path.join(dir, "second.txt"), "beta\n", "utf8");
    const result = await createApplyPatchTool().execute({
      patch: [
        "*** Begin Patch",
        "*** Update File: first.txt",
        "@@",
        "-alpha",
        "+ALPHA",
        "*** Update File: second.txt",
        "@@",
        "-gamma",
        "+GAMMA",
        "*** End Patch",
      ].join("\n"),
    }, context(dir));

    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_PATCH_NO_MATCH");
    await expect(fs.readFile(path.join(dir, "first.txt"), "utf8")).resolves.toBe("alpha\n");
    await expect(fs.readFile(path.join(dir, "second.txt"), "utf8")).resolves.toBe("beta\n");
    expect((await fs.readdir(dir)).sort()).toEqual(["first.txt", "second.txt"]);
  });

  it.each(["ordinary line", "long escaped line"])(
    "repairs a late hunk using an original-file anchor after an earlier hunk shifts lines (%s)",
    async (kind) => {
      const dir = await tempDir();
      const target = path.join(dir, "target.txt");
      const sibling = path.join(dir, "sibling.txt");
      const header = "configure preview";
      const prefix = kind === "long escaped line" ? '"\\'.repeat(1500) : "";
      const current = "preview_timeout = 30";
      const changed = "preview_timeout = 60";
      const originalRows = [
        "revision = 3",
        ...Array.from({ length: 150 }, (_, index) => `filler row ${index + 1}`),
        prefix + header,
        current,
        "keep this footer",
      ];
      const original = originalRows.join("\r\n") + "\r\n";
      await fs.writeFile(target, original);
      await fs.writeFile(sibling, "unpublished\n");
      const tool = createApplyPatchTool();
      const apply = (oldLine: string) => tool.execute({
        patch: [
          "*** Begin Patch", "*** Update File: sibling.txt", "@@", "-unpublished", "+published",
          "*** Update File: target.txt", "@@", "-revision = 3", "+revision = 4", "+audited = true",
          "@@ " + header, "-" + oldLine, "+" + changed, "*** End Patch",
        ].join("\n"),
      }, context(dir));

      const failure = await apply("preview_timeout = 10");
      expect(failure.isError).toBe(true);
      expect(failure.content).toContain("E_PATCH_NO_MATCH");
      expect(failure.observations?.fileFailure).toMatchObject({ hunk_index: 2, match_count: 0 });
      await expect(fs.readFile(target, "utf8")).resolves.toBe(original);
      await expect(fs.readFile(sibling, "utf8")).resolves.toBe("unpublished\n");

      const excerpt = /<patch-recovery>\n([^\n]+)\n<\/patch-recovery>/.exec(failure.content)?.[1];
      expect(excerpt, "the failure must provide a bounded, targeted excerpt").toBeDefined();
      expect(excerpt!.length).toBeLessThanOrEqual(1600);
      const recovery = JSON.parse(excerpt!);
      expect(recovery).toMatchObject({
        file_hash: `sha256:${crypto.createHash("sha256").update(original).digest("hex")}`,
        match_count: 0,
        anchor: { line: 152, column: prefix.length + 1 },
      });
      const { anchor } = recovery;
      expect(anchor.text).toBe(original.slice(anchor.char_start, anchor.char_end));
      expect(anchor.text).toContain(header);
      expect(JSON.stringify(failure.observations)).not.toContain(current);
      const recoveredLine = anchor.text.split("\r\n").find((line: string) => line.startsWith("preview_timeout"));
      expect(recoveredLine).toBe(current);

      expect((await apply(recoveredLine)).isError).toBeFalsy();
      const updated = original.replace("revision = 3", "revision = 4\r\naudited = true").replace(current, changed);
      await expect(fs.readFile(target, "utf8")).resolves.toBe(updated);
      await expect(fs.readFile(sibling, "utf8")).resolves.toBe("published\n");
    },
  );

  it.each([
    ["no locator", "@@", ""],
    ["missing anchor", "@@ configure preview", ""],
    ["duplicate anchors", "@@ configure preview", "configure preview\nconfigure preview\n"],
  ])("keeps generic no-match recovery with %s", async (_scenario, locator, anchors) => {
    const dir = await tempDir();
    const target = path.join(dir, "target.txt");
    const original = "file header\n" + "filler row\n".repeat(200) + anchors + "preview_timeout = 30\n";
    await fs.writeFile(target, original);
    const result = await createApplyPatchTool().execute({
      patch: [
        "*** Begin Patch", "*** Update File: target.txt", locator,
        "-preview_timeout = 10", "+preview_timeout = 60", "*** End Patch",
      ].join("\n"),
    }, context(dir));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("E_PATCH_NO_MATCH");
    expect(result.content).toContain('total_chars="' + original.length + '">\nfile header');
    expect(result.content).not.toContain("preview_timeout = 30");
    await expect(fs.readFile(target, "utf8")).resolves.toBe(original);
  });
});

// PF-04: invalid last hunk publishes nothing; multi-call work respects the existing 32-file boundary.
it.each([1, 20, 31, 32, 33, 100])('PF-04 preserves complete %i-file work across bounded patch transactions', async count => {
  const dir = await tempDir(), original = 'start\n' + 'unchanged\n'.repeat(1000) + 'end\n';
  const names = Array.from({ length: count }, (_, n) => `source-${n}.txt`);
  await Promise.all(names.map(name => fs.writeFile(path.join(dir, name), original)));
  const tool = createApplyPatchTool();
  const patch = (selected: string[], invalid: boolean) => ['*** Begin Patch', ...selected.flatMap((name, n) => [
    `*** Update File: ${name}`, '@@', `-${invalid && n === selected.length - 1 ? 'missing' : 'start'}`, '+changed',
  ]), '*** End Patch'].join('\n');
  const rejected = await tool.execute({ patch: patch(names.slice(0, 32), true) }, context(dir));
  expect(rejected.isError).toBe(true); expect(rejected.content).toContain('E_PATCH_NO_MATCH');
  if (count > 32) {
    const oversized = await tool.execute({ patch: patch(names, false) }, context(dir));
    expect(oversized.isError).toBe(true); expect(oversized.content).toContain('E_PATCH_TOO_LARGE');
  }
  for (const name of names) expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(original);
  const start = performance.now();
  for (let offset = 0; offset < count; offset += 32) {
    const accepted = await tool.execute({ patch: patch(names.slice(offset, offset + 32), false) }, context(dir));
    expect(accepted.isError).not.toBe(true);
  }
  const elapsedMs = performance.now() - start;
  for (const name of names) expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(original.replace('start', 'changed'));
  expect((await fs.readdir(dir)).sort()).toEqual(names.sort());
  console.log('[PF-04 patch transaction]', JSON.stringify({ files: count, transactions: Math.ceil(count / 32),
    sourceBytes: Buffer.byteLength(original) * count, elapsedMs }));
});
