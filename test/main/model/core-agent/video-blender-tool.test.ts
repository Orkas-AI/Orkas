/**
 * video_studio blender.prepare through the real tool: Blender is ready (or the model is told to
 * make the shot another way), the scene kit lands in the production, and the model gets the
 * command to run its scene script with. Getting Blender is replaced here; video_blender.test.ts
 * covers the download and install themselves.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

const blender = vi.hoisted(() => ({
  next: null as unknown,
  calls: [] as Array<{ signal?: AbortSignal }>,
}));
vi.mock('../../../../src/main/features/video_blender', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/video_blender')>();
  return {
    ...actual,
    ensureBlender: vi.fn(async (opts: { signal?: AbortSignal; onProgress?: (p: unknown) => void } = {}) => {
      blender.calls.push({ ...(opts.signal ? { signal: opts.signal } : {}) });
      opts.onProgress?.({ phase: 'blender.download', message: 'Downloading Blender 5.3.1 (12 of 343 MB)', data: { percent: 3 } });
      if (blender.next instanceof Error) throw blender.next;
      return blender.next;
    }),
  };
});

const UID = 'blender-tool';
let root: string;
let workspace: string;
let previous: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-blender-tool-'));
  previous = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  blender.next = null;
  blender.calls = [];
  (await import('../../../../src/main/features/users')).activateUser(UID);
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(UID, workspace);
});

afterEach(() => {
  if (previous === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function makeTool() {
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  return createVideoTimelineTool({ userId: UID, cid: 'blender-chat', turnId: 'turn-1' } as any, { name: 'video_studio', execute: vi.fn() } as any);
}
const body = (result: any) => JSON.parse(result.content);

describe('video_studio blender.prepare', () => {
  it('advertises preparation on the desktop', async () => {
    const tool = await makeTool();
    expect((tool.inputSchema.properties as any).op.enum).toContain('blender.prepare');
  });

  it('returns Blender, the kit in the production and the command that runs a scene script', async () => {
    blender.next = {
      executable: '/venv/blender/5.3.1-darwin-arm64/Blender.app/Contents/MacOS/Blender',
      version: '5.3.1',
      source: 'downloaded',
      engines: ['eevee', 'cycles'],
      managedPath: path.join('5.3.1-darwin-arm64', 'Blender.app', 'Contents', 'MacOS', 'Blender'),
    };
    const events: Array<Record<string, unknown>> = [];
    const signal = new AbortController().signal;
    const tool = await makeTool();
    const result = await tool.execute({ op: 'blender.prepare', production_dir: 'lamp-ad' } as any,
      { workingDir: workspace, state: {}, signal, emitProgress: (e: Record<string, unknown>) => events.push(e) } as any);
    const out = body(result);
    expect(result.isError).toBeFalsy();
    expect(out).toMatchObject({ ok: true, op: 'blender.prepare', blender: { version: '5.3.1', engines: ['eevee', 'cycles'], source: 'downloaded' }, kit: 'blender/kit', kit_version: '10' });
    expect(out.catalog_command).toBe(out.command + ' blender/kit/native_assets.py --');
    expect(out.custom_shot_args).toEqual(['--review-assets']);
    expect(fs.existsSync(path.join(workspace, 'lamp-ad', 'blender', 'kit', 'studio.blend'))).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'lamp-ad', 'blender', 'kit', 'orkas_kit.py'))).toBe(true);
    if (process.platform === 'win32') {
      expect(out.command).toBe('& "$env:ORKAS_VENV_ROOT\\blender\\5.3.1-darwin-arm64\\Blender.app\\Contents\\MacOS\\Blender" -b --factory-startup -Y --python-exit-code 1 -P');
    } else {
      expect(out.command).toBe('"$ORKAS_VENV_ROOT/blender/5.3.1-darwin-arm64/Blender.app/Contents/MacOS/Blender" -b --factory-startup -Y --python-exit-code 1 -P');
      expect(out.message).toContain(`From the production directory, preview a scene script with ${out.command} blender/<shot>.py -- --stills 0,2`);
    }
    expect(out.message).toContain('media/blender/<shot>.mp4');
    expect(out.message).not.toContain('--engine cycles');
    // The download shows in the tool's progress, and stopping the turn reaches it.
    expect(events).toContainEqual(expect.objectContaining({ phase: 'blender.download', data: { percent: 3 } }));
    expect(blender.calls[0]?.signal).toBe(signal);
  });

  it('points at Cycles when EEVEE cannot render on this computer', async () => {
    blender.next = { executable: '/Applications/Blender.app/Contents/MacOS/Blender', version: '4.5.3', source: 'existing', engines: ['cycles'] };
    const tool = await makeTool();
    const out = body(await tool.execute({ op: 'blender.prepare', production_dir: 'lamp-ad' } as any, { workingDir: workspace, state: {} } as any));
    expect(out).toMatchObject({ ok: true, blender: { source: 'existing', engines: ['cycles'] } });
    // The user's own Blender is named by its path.
    expect(out.command.startsWith('"/Applications/Blender.app/Contents/MacOS/Blender" -b')
      || out.command.startsWith('& "/Applications/Blender.app/Contents/MacOS/Blender" -b')).toBe(true);
    expect(out.message).toContain('add --engine cycles');
  });

  it('tells the model to make the shot another way when Blender cannot be had', async () => {
    const { BlenderUnavailable } = await import('../../../../src/main/features/video_blender');
    blender.next = new BlenderUnavailable('E_BLENDER_DOWNLOAD', 'Blender could not be downloaded: no source answered.');
    const tool = await makeTool();
    const out = body(await tool.execute({ op: 'blender.prepare', production_dir: 'lamp-ad' } as any, { workingDir: workspace, state: {} } as any));
    expect(out).toMatchObject({ ok: false, op: 'blender.prepare', errorCode: 'E_BLENDER_DOWNLOAD' });
    expect(out.message).toContain('Blender could not be downloaded');
    expect(out.message).toContain('Make this shot with three.js or HTML instead, and tell the user Blender was not available.');
    expect(fs.existsSync(path.join(workspace, 'lamp-ad', 'blender'))).toBe(false);
  });

  it('does not suggest another way when the user stopped the download', async () => {
    const { BlenderUnavailable } = await import('../../../../src/main/features/video_blender');
    blender.next = new BlenderUnavailable('E_BLENDER_CANCELLED', 'The Blender download was stopped.');
    const tool = await makeTool();
    const out = body(await tool.execute({ op: 'blender.prepare', production_dir: 'lamp-ad' } as any, { workingDir: workspace, state: {} } as any));
    expect(out).toMatchObject({ ok: false, errorCode: 'E_BLENDER_CANCELLED', message: 'The Blender download was stopped.' });
  });

  it('needs the production it prepares', async () => {
    const tool = await makeTool();
    const out = body(await tool.execute({ op: 'blender.prepare' } as any, { workingDir: workspace, state: {} } as any));
    expect(out.ok).toBe(false);
    expect(out.message).toContain('production_dir is required');
    expect(blender.calls).toHaveLength(0);
  });
});
