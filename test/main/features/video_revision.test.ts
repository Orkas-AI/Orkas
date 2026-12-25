import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const workspace = vi.hoisted(() => vi.fn());
const upload = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/features/group_chat/conv_workspace', () => ({ readConversationAuthoringDir: workspace }));
vi.mock('../../../src/main/features/chat_attachments', () => ({ uploadAttachment: upload }));
import { stageCanvasRevision } from '../../../src/main/features/video_revision';

let root: string, page: string, base: string;
const current = () => true;
const change = () => ({ op: 'revise', base, changes: [{ id: 'sea', feedback: 'Keep the sun in view' }] });
const stage = (patch: object, file = page, active = current) =>
  stageCanvasRevision('alice', 'first', file, JSON.stringify(patch), active);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-revision-'));
  const dir = path.join(root, 'ad/videos/main/direction/000003');
  fs.mkdirSync(dir, { recursive: true });
  page = path.join(dir, 'storyboard.html');
  fs.writeFileSync(page, 'preview');
  const row = { id: 'v1', video_id: 'main', sha256: 'a'.repeat(64) };
  const board = { output: 'video', number: 3, next: 'produce', delivery: { id: row.id, sha256: row.sha256 },
    shots: [{ id: 'sea' }, { id: 'glass', locked: true }, { id: 'tin', scene3d: { primitive: 'can' } }] };
  base = createHash('sha256').update(JSON.stringify(board)).digest('hex');
  fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify({ ...board, revision: base }));
  fs.writeFileSync(path.join(root, 'ad/versions.json'), JSON.stringify({ versions: [row] }));
  workspace.mockReset().mockResolvedValue(root);
  upload.mockReset().mockResolvedValue({ ok: true, info: { name: 'changes-3-2.json' } });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('attaches only the confirmed revision to the source task and uses the actual deduplicated name', async () => {
  const patch = change();
  expect(await stage(patch)).toEqual({ name: 'changes-3-2.json' });
  expect(workspace).toHaveBeenCalledWith('alice', 'first');
  expect(upload).toHaveBeenCalledExactlyOnceWith('alice', 'first', 'changes-3.json', Buffer.from(JSON.stringify(patch)));
  expect(fs.readdirSync(path.dirname(page)).sort()).toEqual(['board.json', 'storyboard.html']);
});

it('accepts bounded 3D adjustments only for a planned subject without accepting model paths or scripts', async () => {
  const tune = (id: string, tuning: object) => stage({ ...change(), changes: [{ id, tuning }] });
  for (const patch of [{ model: 'other' }, { script: 'cmd' }, { light: 10 }, { spin: '3' }, {}, { samples: 1.5 }]) {
    await expect(tune('tin', patch)).rejects.toThrow();
  }
  await expect(tune('sea', { fov: 50 })).rejects.toThrow();
  expect(upload).not.toHaveBeenCalled();
  await expect(tune('tin', { light: 0.6, preferred: 'three', samples: 8 })).resolves.toMatchObject({ name: 'changes-3-2.json' });
  expect(upload).toHaveBeenCalledTimes(1);
});

it('accepts a text and palette revision, never an image or an additional command', async () => {
  const style = { name: '暮色', brief: '保留玻璃的高光', palette: ['#192445', '#ffaa60', '#f4ebd3'] };
  const patch = { ...change(), changes: [], style };
  for (const extra of [{ image: 'data:image/png;base64,AA' }, { op: 'approve' }, { palette: ['#202020'] },
    { palette: [...style.palette, '#111111'] }, { brief: 'x'.repeat(501) }]) {
    await expect(stage({ ...patch, style: { ...style, ...extra } })).rejects.toThrow();
  }
  await expect(stage({ ...patch, changes: [{ id: 'sea', locked: true }, { id: 'tin', locked: true }] })).rejects.toThrow();
  expect(upload).not.toHaveBeenCalled();
  await expect(stage(patch)).resolves.toMatchObject({ name: 'changes-3-2.json' });
  expect(upload).toHaveBeenCalledExactlyOnceWith('alice', 'first', 'changes-3.json', Buffer.from(JSON.stringify(patch)));
  await expect(stage({ ...patch, style: { brief: 'Keep the light, change only the surface finish.' } })).resolves.toMatchObject({ name: 'changes-3-2.json' });
});

it('rejects a different task, superseded movie or board and a replaced preview before upload', async () => {
  workspace.mockResolvedValueOnce(path.join(root, 'elsewhere'));
  await expect(stage(change())).rejects.toThrow();
  await expect(stage(change(), page, () => false)).rejects.toThrow();
  const next = path.join(path.dirname(page), '../000004');
  fs.mkdirSync(next);
  await expect(stage(change())).rejects.toThrow();
  fs.rmdirSync(next);
  fs.writeFileSync(path.join(root, 'ad/versions.json'), JSON.stringify({ versions: [{ id: 'v2', video_id: 'main' }] }));
  await expect(stage(change())).rejects.toThrow();
  expect(upload).not.toHaveBeenCalled();
});

it('never submits the current movie as a prior cut from an older page with duplicate entries', async () => {
  const file = path.join(path.dirname(page), 'board.json');
  const { revision, ...board } = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(revision).toBe(base);
  board.shots = [{ id: 'sea' }];
  board.delivery.id = 'v2';
  board.history = [{ id: 'v1', number: 1 }, { id: 'v2', number: 2 }, { id: 'v2', number: 3 }];
  base = createHash('sha256').update(JSON.stringify(board)).digest('hex');
  fs.writeFileSync(file, JSON.stringify({ ...board, revision: base }));
  fs.writeFileSync(path.join(root, 'ad/versions.json'), JSON.stringify({ versions: [
    { id: 'v1', video_id: 'main', sha256: 'b'.repeat(64) }, { ...board.delivery, video_id: 'main' },
  ] }));
  const restore = (id: string) => stage({ op: 'revise', base, changes: [], restore: id });
  await expect(restore('v2')).rejects.toThrow();
  expect(upload).not.toHaveBeenCalled();
  // A ledger entry alone is insufficient to restore an archived Web cut.
  await expect(restore('v1')).rejects.toThrow();
  expect(upload).not.toHaveBeenCalled();
});

it('refuses workflow commands, locked shots, unknown assets and hidden extra fields', async () => {
  for (const fields of [{ op: 'approve' }, { base: 'b'.repeat(64) }, { cid: 'other' }, { changes: [] },
    { changes: [{ id: 'unknown', line: 'hi' }] }, { changes: [{ id: 'glass', locked: false, voice: 'change' }] },
    { changes: [{ id: 'sea', still: 'other' }] }, { changes: [{ id: 'sea', voice: { op: 'complete' } }] }]) {
    await expect(stage({ ...change(), ...fields })).rejects.toThrow();
  }
  expect(upload).not.toHaveBeenCalled();
});
