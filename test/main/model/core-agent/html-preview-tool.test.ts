import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from '../../../helpers/fixture-sharp';
import { runProgramWithTools } from '../../../helpers/programmatic-tools';
import { formatParameterError } from '../../../../bin/tool-parameter-errors.cjs';

const UID = 'html-preview-tool-user';
const CID = 'html-preview-tool-conversation';

let root: string;
let previousWorkspaceRoot: string | undefined;

async function expectLosslessImageMatch(
  actual: { data: string; mediaType?: string },
  expected: Buffer,
) {
  expect(actual.mediaType).toBe('image/webp');
  const actualPixels = await sharp(Buffer.from(actual.data, 'base64')).ensureAlpha().raw().toBuffer();
  const expectedPixels = await sharp(expected).ensureAlpha().raw().toBuffer();
  expect(actualPixels).toEqual(expectedPixels);
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-html-preview-tool-'));
  previousWorkspaceRoot = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const permissions = await import('../../../../src/main/features/permissions');
  permissions.setLocalExecMode('workspace_approval');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.ORKAS_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function buildTool(rendered: {
  ok: boolean;
  blockers?: string[];
} = { ok: true }) {
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const userWorkspace = await import('../../../../src/main/features/user_workspace');
  const selected = userWorkspace.setWorkspacePath(UID, workspace);
  if (!selected.ok) throw new Error(selected.error);

  const feature = await import('../../../../src/main/features/html_preview');
  const screenshots = await Promise.all([
    sharp({
      create: {
        width: 144,
        height: 90,
        channels: 4,
        background: { r: 28, g: 88, b: 160, alpha: 1 },
      },
    }).png({ compressionLevel: 0 }).toBuffer(),
    sharp({
      create: {
        width: 39,
        height: 84,
        channels: 4,
        background: { r: 244, g: 168, b: 64, alpha: 1 },
      },
    }).png({ compressionLevel: 0 }).toBuffer(),
  ]);
  const baseResult = {
    evidence: {
      ok: rendered.ok,
      entryPath: path.join(workspace, 'index.html'),
      blockedResourceCount: 0,
      blockedResourceSamples: [],
      blockers: rendered.blockers ?? [],
      warnings: [],
      viewports: [
        {
          name: 'desktop',
          width: 1440,
          height: 900,
          screenshotWidth: 1440,
          screenshotHeight: 900,
          readyState: 'complete',
          title: 'Preview',
          visibleTextChars: 12,
          scrollWidth: 1440,
          scrollHeight: 900,
          horizontalOverflowPx: 0,
          focusableCount: 1,
          headingCount: 1,
          missingAltCount: 0,
          failedImageCount: 0,
          layoutIssues: [],
          consoleErrors: [],
        },
        {
          name: 'mobile',
          width: 390,
          height: 844,
          screenshotWidth: 390,
          screenshotHeight: 844,
          readyState: 'complete',
          title: 'Preview',
          visibleTextChars: 12,
          scrollWidth: rendered.ok ? 390 : 418,
          scrollHeight: 844,
          horizontalOverflowPx: rendered.ok ? 0 : 28,
          focusableCount: 1,
          headingCount: 1,
          missingAltCount: 0,
          failedImageCount: 0,
          layoutIssues: [],
          consoleErrors: [],
        },
      ],
      screenshotCaptures: [
        { viewport: 'desktop', width: 1440, height: 900, captured: true },
        { viewport: 'mobile', width: 390, height: 844, captured: true },
      ],
      visual_evidence: {
        attached: true,
        viewports: ['desktop', 'mobile'],
        policy: 'attached_only_after_runtime_dom_checks_passed',
      },
      interactions: {
        performed: true,
        viewport: 'desktop',
        controlsExercised: 2,
        stateChangesObserved: 1,
        artifactMessagesObserved: 0,
        downloadCandidates: ['Download resume'],
        formsFound: 1,
        formsSubmitted: 1,
        hashLinksChecked: 2,
        mailtoLinksChecked: 1,
        downloads: [{
          filename: 'resume.txt',
          mimeType: 'text/plain',
          totalBytes: 128,
          urlKind: 'blob',
        }],
        keyboard: {
          method: 'tab-key',
          focusableFound: 1,
          tabStopsVisited: 1,
          uniqueTabStopsVisited: 1,
          visibleFocusIndicators: 1,
          sequence: ['Contact'],
          failures: [],
        },
        failures: [],
      },
    },
    screenshots,
  } as any;
  const render = vi.spyOn(feature, 'renderResponsiveHtmlPreview').mockImplementation(
    async (_entryPath, requestedViewports, _deps, options) => {
      const requestedNames = requestedViewports.map((viewport) => viewport.name);
      const selectedIndexes = requestedNames.map((name) => name === 'desktop' ? 0 : 1);
      const interactionEvidence = options?.interactions === false
        ? {
          ...baseResult.evidence.interactions,
          performed: false,
          controlsExercised: 0,
          stateChangesObserved: 0,
          artifactMessagesObserved: 0,
          downloadCandidates: [],
          formsFound: 0,
          formsSubmitted: 0,
          hashLinksChecked: 0,
          mailtoLinksChecked: 0,
          downloads: [],
          failures: [],
        }
        : baseResult.evidence.interactions;
      return {
        evidence: {
          ...baseResult.evidence,
          viewports: baseResult.evidence.viewports.filter(
            (viewport: { name: string }) => requestedNames.includes(viewport.name),
          ),
          screenshotCaptures: baseResult.evidence.screenshotCaptures.filter(
            (capture: { viewport: string }) => requestedNames.includes(capture.viewport),
          ),
          visual_evidence: {
            ...baseResult.evidence.visual_evidence,
            viewports: requestedNames,
          },
          interactions: {
            ...interactionEvidence,
            viewport: requestedNames[0],
          },
        },
        screenshots: selectedIndexes.map((index) => baseResult.screenshots[index]),
      };
    },
  );

  const localTools = await import('../../../../src/main/model/core-agent/local-tools');
  const tool = localTools.createLocalTools({ userId: UID, cid: CID })
    .find((candidate) => candidate.name === 'html_preview');
  if (!tool) throw new Error('html_preview tool missing');
  return {
    render,
    screenshots,
    tool,
    workspace,
    context: { workingDir: workspace, state: {}, signal: undefined } as any,
  };
}

function nextModelImages(result: Awaited<ReturnType<typeof runProgramWithTools>>) {
  return result.requests[1].messages.flatMap((message: any) =>
    Array.isArray(message.content) ? message.content.flatMap((block: any) =>
      block.type === 'tool_result' ? block.images ?? [] : []) : []);
}

it('tells the app author which manifest fields to fix before retrying a file preview', async () => {
  const { tool, workspace, render, context } = await buildTool();
  const { previewBundle } = await import('../../../../src/main/features/web_apps/preview');
  const html = '<!doctype html><h1>Pickup list</h1>';
  const manifest = JSON.stringify({ name: 'Pickup list', version: '1.0', entrypoint: 'index.html' });
  fs.writeFileSync(path.join(workspace, 'index.html'), html);
  fs.writeFileSync(path.join(workspace, 'orkas-app.json'), manifest);
  render.mockImplementationOnce(async entry => {
    await previewBundle(entry);
    throw new Error('Invalid bundle unexpectedly reached rendering');
  });

  const rejected = await tool.execute({ path: 'index.html' }, context);
  expect(rejected.isError).toBe(true);
  expect(rejected.content).toMatch(/^E_HTML_PREVIEW_FAILED: E_MANIFEST/);
  expect(rejected.content).toContain('orkas-app.json');
  expect(rejected.content).toMatch(/sdkVersion.*capabilities.*required/);
  expect(fs.readFileSync(path.join(workspace, 'orkas-app.json'), 'utf8')).toBe(manifest);
  expect(fs.readFileSync(path.join(workspace, 'index.html'), 'utf8')).toBe(html);
});

describe('programmatic html_preview', () => {
  it.each([
    [{ path: 'index.html' }, [{ name: 'desktop', width: 1440, height: 900 }], 0, { fileViewer: true }],
    [{ path: 'index.html', artifact_id: null, steps: [{ action: 'read_text', selector: 'button', expected: 'Review' }] },
      [{ name: 'desktop', width: 1440, height: 900 }], 0,
      { fileViewer: true, steps: [{ action: 'read_text', selector: 'button', expected: 'Review' }] }],
    [{ path: 'index.html', target: 'mobile', screenshots: true, interactions: false,
      mobile: { width: 360, height: 780 } }, [{ name: 'mobile', width: 360, height: 780 }], 1,
    { fileViewer: true, interactions: false }],
    [{ path: 'index.html', target: 'responsive', screenshots: true,
      desktop: { width: 1280, height: 720 }, mobile: { width: 390, height: 844 } },
    [{ name: 'desktop', width: 1280, height: 720 }, { name: 'mobile', width: 390, height: 844 }], 2,
    { fileViewer: true }],
  ])('preserves direct parameters, defaults and model-visible pixels for %j', async (input, viewports, count, options) => {
    const { tool, workspace, render, screenshots } = await buildTool();
    const source = '<!doctype html><button>Review</button>';
    fs.writeFileSync(path.join(workspace, 'index.html'), source);
    const result = await runProgramWithTools([tool], `
      const preview = await tools.html_preview(${JSON.stringify(input)});
      if (!preview.ok) throw Error(preview.content);
      if ('images' in preview) throw Error('Image bytes entered the guest');
      text(preview.content);
    `, workspace, UID);
    expect(result.isError, result.content).not.toBe(true);
    expect(render).toHaveBeenCalledExactlyOnceWith(path.join(workspace, 'index.html'), viewports, {}, options);
    expect(result.content).toContain('"ok":true');
    const images = nextModelImages(result);
    expect(images).toHaveLength(count);
    for (const [index, image] of images.entries()) {
      await expectLosslessImageMatch(image, screenshots[input.target === 'mobile' ? 1 : index]);
    }
    expect(fs.readFileSync(path.join(workspace, 'index.html'), 'utf8')).toBe(source);
  });

  it('labels and attaches the requested after-steps screenshot after the initial mobile image', async () => {
    const { tool, workspace, render, screenshots } = await buildTool();
    const entry = path.join(workspace, 'index.html');
    fs.writeFileSync(entry, '<!doctype html><button>Expand navigation</button>');
    const steps = [{ action: 'click', selector: 'button' }];
    const renderInitial = render.getMockImplementation()!;
    render.mockImplementation(async (...args) => {
      const initial = await renderInitial(...args);
      return {
        ...initial,
        evidence: {
          ...initial.evidence,
          afterSteps: { status: 'captured', viewport: { ...initial.evidence.viewports[0], width: 360 } },
        },
        afterStepsScreenshot: screenshots[0],
      };
    });
    const input = { path: 'index.html', target: 'mobile', mobile: { width: 360 }, steps,
      capture_after_steps: true, screenshots: true };
    const result = await runProgramWithTools([tool], `
      const preview = await tools.html_preview(${JSON.stringify(input)});
      if (!preview.ok) throw Error(preview.content);
      if ('images' in preview) throw Error('Image bytes entered the guest');
      text(preview.content);
    `, workspace, UID);
    expect(result.isError, result.content).not.toBe(true);
    expect(render).toHaveBeenCalledExactlyOnceWith(entry, [{ name: 'mobile', width: 360, height: 844 }],
      {}, { fileViewer: true, steps, captureAfterSteps: true });
    expect(result.content).toContain('"after_steps":{"image_number":2,"viewport":"mobile"}');
    const images = nextModelImages(result);
    expect(images).toHaveLength(2);
    await expectLosslessImageMatch(images[0], screenshots[1]);
    await expectLosslessImageMatch(images[1], screenshots[0]);
  });

  it('previews the ID returned by native creation in the same program and delivers one app', async () => {
    const { workspace, render, screenshots } = await buildTool();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const created = vi.fn();
    const tools = createLocalTools({ userId: UID, cid: CID, onArtifactCreated: created,
      artifactInteractionSmoke: async () => ({ ok: true, blockers: [], warnings: [] }) });
    const result = await runProgramWithTools(tools, `
      const app = await tools.create_artifact({ title: 'Preview app', files: [
        { path: 'index.html', content: '<!doctype html><button>Review</button>' }
      ] });
      if (!app.ok) throw Error(app.content);
      const id = app.content.split('(id ')[1].split(')')[0];
      const preview = await tools.html_preview({ artifact_id: id, path: '', screenshots: true });
      if (!preview.ok) throw Error(preview.content);
      text(preview.content);
    `, workspace, UID);
    expect(result.isError, result.content).not.toBe(true);
    expect(created).toHaveBeenCalledOnce();
    expect(result.content).toContain(`"artifact_id":"${created.mock.calls[0][0].id}"`);
    expect(result.content).toContain('"artifact_revision":1');
    expect(result.content).not.toContain(root);
    expect(render).toHaveBeenCalledOnce();
    expect(render.mock.calls[0][3]).toMatchObject({ bridgeJavaScript: expect.any(String) });
    expect(fs.existsSync(path.join(workspace, 'index.html'))).toBe(false);
    expect(nextModelImages(result)).toHaveLength(1);
    await expectLosslessImageMatch(nextModelImages(result)[0], screenshots[0]);
  });

  it.each([
    [{}, 'E_BAD_INPUT'],
    [{ path: 'index.html', artifact_id: 'app' }, 'E_BAD_INPUT'],
    [{ artifact_id: 'unknown-app' }, 'E_HTML_PREVIEW_NOT_FOUND'],
    [{ path: 'index.html', target: 'tablet' }, 'E_BAD_INPUT'],
    [{ path: 'index.html', screenshots: 'true' }, 'E_BAD_INPUT'],
    [{ path: 'index.html', interactions: 'false' }, 'E_BAD_INPUT'],
    [{ path: 'index.html', target: 'mobile', mobile: { width: 360.5 } }, 'E_BAD_INPUT'],
    [{ path: 'missing.html' }, 'E_HTML_PREVIEW_NOT_FOUND'],
    [{ path: '../outside.html', artifact_id: null }, 'E_PATH_OUT_OF_SCOPE'],
  ])('returns a recoverable child failure without rendering an invalid request: %j', async (input, code) => {
    const { tool, workspace, render } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button>Review</button>');
    fs.writeFileSync(path.join(root, 'outside.html'), '<!doctype html><button>Private</button>');
    const result = await runProgramWithTools([tool], `
      const rejected = await tools.html_preview(${JSON.stringify(input)});
      if (rejected.ok || !rejected.content.includes(${JSON.stringify(code)})) throw Error('Invalid request accepted');
      const recovered = await tools.html_preview({ path: 'index.html' });
      if (!recovered.ok) throw Error(recovered.content);
      text('Recovered from ' + ${JSON.stringify(code)});
    `, workspace, UID);
    expect(result.isError, result.content).not.toBe(true);
    expect(result.content).toContain(`Recovered from ${code}`);
    expect(render).toHaveBeenCalledOnce();
    expect(nextModelImages(result)).toEqual([]);
  });

  it('returns a browser failure without images and permits an explicit recovery', async () => {
    const { tool, workspace, render } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button>Review</button>');
    render.mockRejectedValueOnce(new Error('E_HTML_PREVIEW_BROWSER_UNAVAILABLE: browser unavailable'));
    const result = await runProgramWithTools([tool], `
      const failed = await tools.html_preview({ path: 'index.html', screenshots: true });
      if (failed.ok) throw Error('Failed preview reported success');
      text(failed.content);
      const recovered = await tools.html_preview({ path: 'index.html' });
      if (!recovered.ok) throw Error(recovered.content);
      text('Recovery passed');
    `, workspace, UID);
    expect(result.isError, result.content).not.toBe(true);
    expect(result.content).toContain('E_HTML_PREVIEW_BROWSER_UNAVAILABLE');
    expect(result.content).toContain('Recovery passed');
    expect(render).toHaveBeenCalledTimes(2);
    expect(nextModelImages(result)).toEqual([]);
  });
});

describe('html_preview tool', () => {
  it('publishes a desktop default while keeping responsive review opt-in in the model-facing schema', async () => {
    const { tool } = await buildTool();

    expect(tool.inputSchema).toMatchObject({
      required: [],
      properties: {
        target: {
          default: 'desktop',
          enum: ['responsive', 'desktop', 'mobile'],
        },
        screenshots: {
          default: false,
          type: 'boolean',
        },
        interactions: {
          default: true,
          type: 'boolean',
        },
      },
    });
    const properties = tool.inputSchema.properties as any;
    expect(tool.description).toContain('isolated browser');
    expect(properties.artifact_id.description).toContain('current conversation');
    expect(properties.target.description).toContain('Defaults to desktop');
    expect(properties.target.description).toContain('responsive only when viewport-dependent reflow is explicitly requested');
    expect(properties.screenshots.description).toContain('Defaults to false');
    expect(properties.screenshots.description).toContain('never invokes a separate vision API');
    expect(properties.interactions.description).toContain('Set false for visual-only UI review');
  });

  it('previews a newly created conversation app by its durable ID without a workspace copy', async () => {
    const { render, workspace, context, screenshots } = await buildTool();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    let artifactId = '';
    const create = createLocalTools({
      userId: UID, cid: CID,
      artifactInteractionSmoke: async () => ({ ok: true, blockers: [], warnings: [] }),
      onArtifactCreated: (artifact) => { artifactId = artifact.id; },
    }).find(tool => tool.name === 'create_artifact')!;
    const created = await create.execute({
      files: [{ path: 'index.html', content: '<!doctype html><button>Preview</button><script src="__orkas/bridge.js"></script>' }],
    }, context);
    expect(created.isError).toBeUndefined();
    expect(artifactId).not.toBe('');
    expect(fs.existsSync(path.join(workspace, 'index.html'))).toBe(false);
    const preview = createLocalTools({ userId: UID, cid: CID }).find(tool => tool.name === 'html_preview')!;
    const result = await preview.execute({ artifact_id: artifactId, target: 'responsive', screenshots: true }, context);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, artifact_id: artifactId, artifact_revision: 1 });
    expect(JSON.parse(result.content)).not.toHaveProperty('entryPath');
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const entry = artifacts.resolveArtifactFilePath(UID, CID, artifactId, 'index.html');
    expect(entry.ok).toBe(true);
    expect(render).toHaveBeenCalledWith((entry as { absPath: string }).absPath,
      expect.arrayContaining([expect.objectContaining({ name: 'desktop' }), expect.objectContaining({ name: 'mobile' })]),
      {}, expect.objectContaining({ bridgeJavaScript: expect.any(String) }));
    expect(render.mock.calls[0][3]?.fileViewer).not.toBe(true);
    expect(fs.existsSync(path.join(path.dirname((entry as { absPath: string }).absPath), '__orkas', 'bridge.js'))).toBe(false);
    expect(result.content).not.toContain(root);
    await expectLosslessImageMatch(result.images![0], screenshots[0]);
    render.mockClear();
    const explicit = await preview.execute({
      artifact_id: artifactId, steps: [{ action: 'click', selector: 'button' }],
    }, context);
    expect(explicit.isError).toBe(true);
    expect(explicit.content).toContain('E_BAD_INPUT');
    expect(explicit.content).toMatch(/artifact_id.*omit.*steps.*capture_after_steps/i);
    const fields = preview.inputSchema.properties as any;
    expect(fields.steps.description).toMatch(/orkas-app.json/);
    expect(fields.download_check.description).toMatch(/orkas-app.json/);
    expect(render).not.toHaveBeenCalled();
  });

  it('explains how to recover from steps with interactions disabled on a local page', async () => {
    const { tool, render, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<button>Preview</button>');
    const visual = await tool.execute({
      path: 'index.html', interactions: false, steps: [{ action: 'click', selector: 'button' }],
    }, context);
    expect(visual.isError).toBe(true);
    expect(visual.content).toMatch(/interactions:false.*omit/i);
    expect(visual.content).not.toContain('artifact_id');
    expect(render).not.toHaveBeenCalled();
  });

  it('rejects mixed-revision evidence and reads the committed correction on a fresh preview', async () => {
    const { tool, render, context } = await buildTool();
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const created = await artifacts.createArtifact(UID, CID, '', {
      files: [{ path: 'index.html', content: '<button>Cancel</button>' }],
    });
    if (!created.ok) throw new Error('fixture creation failed');
    const input = { artifact_id: created.artifactId };
    const original = render.getMockImplementation()!;
    render.mockImplementationOnce(async (...args) => {
      const captured = await original(...args);
      const updated = await artifacts.createArtifact(UID, CID, '', {
        artifactId: created.artifactId, files: [{ path: 'index.html', content: '<button>Close</button>' }],
      });
      expect(updated).toMatchObject({ ok: true, revision: 2 });
      return captured;
    });
    const stale = await tool.execute({ ...input, screenshots: true }, context);
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_HTML_PREVIEW_CHANGED');
    expect(stale.content).not.toContain(root);
    expect(stale.images).toBeUndefined();
    expect(render).toHaveBeenCalledOnce();
    const current = await tool.execute(input, context);
    expect(JSON.parse(current.content)).toMatchObject({ ...input, artifact_revision: 2, ok: true });
    expect(current.images).toBeUndefined();
  });

  it('keeps an older app previewable without guessing its unrecorded revision', async () => {
    const { tool, context } = await buildTool();
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const created = await artifacts.createArtifact(UID, CID, '', {
      files: [{ path: 'index.html', content: '<button>Legacy</button>' }],
    });
    if (!created.ok) throw new Error('fixture creation failed');
    const dir = artifacts.resolveArtifactDir(UID, CID, created.artifactId);
    if (!dir.ok) throw new Error('fixture resolution failed');
    const meta = path.join(dir.dirPath, '__orkas-meta.json');
    fs.writeFileSync(meta, JSON.stringify({ title: 'Legacy' }));
    const result = await tool.execute({ artifact_id: created.artifactId }, context);
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, artifact_id: created.artifactId, artifact_revision: null });
    expect(JSON.parse(fs.readFileSync(meta, 'utf8'))).toEqual({ title: 'Legacy' });
  });

  it.each(['', ' \t ', null])('previews the same app with an empty local path placeholder (%j)', async alternate => {
    const { tool, render, context } = await buildTool();
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const created = await artifacts.createArtifact(UID, CID, '', {
      files: [{ path: 'index.html', content: '<!doctype html><button>Retained app</button>' }],
    });
    if (!created.ok) throw new Error('fixture creation failed');
    const entry = artifacts.resolveArtifactFilePath(UID, CID, created.artifactId, 'index.html');
    if (!entry.ok) throw new Error('fixture resolution failed');
    const bytes = fs.readFileSync(entry.absPath);
    const result = await tool.execute({ artifact_id: created.artifactId, path: alternate, screenshots: true }, context);
    expect(result.isError, result.content).toBeUndefined();
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, artifact_id: created.artifactId });
    expect(render).toHaveBeenCalledExactlyOnceWith(entry.absPath, [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { bridgeJavaScript: expect.any(String) });
    expect(result.images).toHaveLength(1);
    expect(fs.readFileSync(entry.absPath)).toEqual(bytes);
  });

  it.each([
    [{}, 'missing_source'],
    [{ artifact_id: '' }, 'missing_source'],
    [{ path: '  ', artifact_id: null }, 'missing_source'],
    [{ artifact_id: 'app', path: 'index.html' }, 'conflicting_sources'],
  ] as Array<[Record<string, unknown>, string]>)('rejects missing or ambiguous preview sources before rendering: %j', async (input, reason) => {
    const { tool, render, context } = await buildTool();
    const result = await tool.execute(input, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BAD_INPUT');
    expect(JSON.parse(result.content)).toMatchObject({ issues: [
      { field: 'path', reason }, { field: 'artifact_id', reason },
    ] });
    expect(render).not.toHaveBeenCalled();
  });

  it.each([
    [{ path: ['index.html'], artifact_id: null }, 'path'],
    [{ path: 'index.html', artifact_id: false }, 'artifact_id'],
  ] as const)('rejects non-string preview sources without choosing another target: %j', async (input, field) => {
    const { tool, workspace, render, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button>Review</button>');
    const result = await tool.execute(input, context);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field, reason: 'invalid_type' }] });
    expect(render).not.toHaveBeenCalled();
  });

  it.each(['other-conversation', 'other-user', 'missing', '../index.html', 'symlink-entry', 'symlink-directory'])(
    'does not render an inaccessible artifact (%s), even with broad local access', async (scenario) => {
      const { tool, render, context } = await buildTool();
      const permissions = await import('../../../../src/main/features/permissions');
      permissions.setLocalExecMode('all_files_auto');
      const artifacts = await import('../../../../src/main/features/chat_artifacts');
      const uid = scenario === 'other-user' ? 'another-user' : UID;
      const cid = scenario === 'other-conversation' ? 'another-conversation' : CID;
      const created = await artifacts.createArtifact(uid, cid, '', {
        files: [{ path: 'index.html', content: '<!doctype html><button>Private app</button>' }],
      });
      if (!created.ok) throw new Error('fixture creation failed');
      const resolved = artifacts.resolveArtifactDir(uid, cid, created.artifactId);
      if (!resolved.ok) throw new Error('fixture resolution failed');
      if (scenario.startsWith('symlink')) {
        const outside = path.join(root, 'outside-app');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'index.html'), '<button>Private</button>');
        const target = scenario === 'symlink-entry' ? path.join(resolved.dirPath, 'index.html') : resolved.dirPath;
        fs.rmSync(target, { recursive: true });
        fs.symlinkSync(scenario === 'symlink-entry' ? path.join(outside, 'index.html') : outside, target);
      }
      const artifactId = scenario === 'missing' ? 'unknown-app' : scenario === '../index.html' ? scenario : created.artifactId;
      const result = await tool.execute({ artifact_id: artifactId, path: null }, context);
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain(root);
      expect(render).not.toHaveBeenCalled();
    },
  );

  it('requires a conversation binding for artifact IDs', async () => {
    const { context, render } = await buildTool();
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const tool = createLocalTools({ userId: UID }).find(tool => tool.name === 'html_preview')!;
    const result = await tool.execute({ artifact_id: 'app' }, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_NO_CONVERSATION');
    expect(render).not.toHaveBeenCalled();
  });

  it('rejects an app after the active account changes', async () => {
    const { context, render, tool } = await buildTool();
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const created = await artifacts.createArtifact(UID, CID, '', {
      files: [{ path: 'index.html', content: '<button>Private app</button>' }],
    });
    if (!created.ok) throw new Error('fixture creation failed');
    const users = await import('../../../../src/main/features/users');
    users.activateUser('different-account');
    const result = await tool.execute({ artifact_id: created.artifactId }, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_NO_CONVERSATION');
    expect(render).not.toHaveBeenCalled();
  });

  it('withholds the previous account’s evidence if the account changes during rendering', async () => {
    const { context, render, tool } = await buildTool();
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const users = await import('../../../../src/main/features/users');
    const created = await artifacts.createArtifact(UID, CID, '', {
      files: [{ path: 'index.html', content: '<button>Private app</button>' }],
    });
    if (!created.ok) throw new Error('fixture creation failed');
    const original = render.getMockImplementation()!;
    render.mockImplementationOnce(async (...args) => {
      users.activateUser('different-account');
      return original(...args);
    });
    const result = await tool.execute({ artifact_id: created.artifactId, screenshots: true }, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_HTML_PREVIEW_CHANGED');
    expect(result.content).not.toContain(created.artifactId);
    expect(result.images).toBeUndefined();
  });

  it('returns app screenshots with layout findings without exposing its storage path', async () => {
    const { context, render, tool } = await buildTool({ ok: false, blockers: ['mobile: horizontal overflow is 28px'] });
    const artifacts = await import('../../../../src/main/features/chat_artifacts');
    const created = await artifacts.createArtifact(UID, CID, '', {
      files: [{ path: 'index.html', content: '<button>App with overflow</button>' }],
    });
    if (!created.ok) throw new Error('fixture creation failed');
    const result = await tool.execute({ artifact_id: created.artifactId, screenshots: true }, context);
    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    expect(JSON.parse(result.content)).toMatchObject({
      artifact_id: created.artifactId, artifact_revision: 1, blockers: ['mobile: horizontal overflow is 28px'],
      visual_evidence: { attached: true, viewports: ['desktop'] },
    });
    expect(result.content).not.toContain(root);
    render.mockRejectedValueOnce(new Error(`cannot load ${root}/private-artifact/index.html`));
    const failed = await tool.execute({ artifact_id: created.artifactId }, context);
    expect(failed.content).toContain('E_HTML_PREVIEW_FAILED');
    expect(failed.content).not.toContain(root);
  });

  it('returns deterministic evidence without model images by default', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Audit only</main>');

    const result = await tool.execute({ path: 'index.html' }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toBeUndefined();
    expect(JSON.parse(result.content)).not.toHaveProperty('artifact_revision');
    expect(JSON.parse(result.content)).toMatchObject({
      ok: true,
      viewports: [{ name: 'desktop' }],
      visual_evidence: {
        attached: false,
        reason: 'not_requested',
      },
    });
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true });
  });

  it('returns inconclusive observations without a tool error and retains requested screenshots', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button aria-pressed="true">Review</button>');
    const original = render.getMockImplementation()!;
    render.mockImplementation(async (...args) => {
      const result = await original(...args);
      result.evidence.warnings = ['interaction outcome is inconclusive'];
      result.evidence.interactions.warnings = ['enabled control produced no observable outcome: Review'];
      result.evidence.interactions.warningCount = 1;
      return result;
    });
    const result = await tool.execute({ path: 'index.html', screenshots: true }, context);
    expect(result.isError).toBeFalsy();
    expect(result.images).toHaveLength(1);
    expect(JSON.parse(result.content)).toMatchObject({ ok: true,
      warnings: ['interaction outcome is inconclusive'], interactions: { warningCount: 1,
        warnings: ['enabled control produced no observable outcome: Review'] } });
  });

  it('keeps visual review evidence while explicitly skipping control and form playback', async () => {
    const { render, tool, workspace, context } = await buildTool();
    const entry = path.join(workspace, 'index.html');
    fs.writeFileSync(entry, '<!doctype html><form><button type="submit">Sign in</button></form>');

    const result = await tool.execute({
      path: 'index.html',
      interactions: false,
      screenshots: true,
    }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    expect(JSON.parse(result.content)).toMatchObject({
      ok: true,
      viewports: [{ name: 'desktop', consoleErrors: [] }],
      interactions: {
        performed: false,
        controlsExercised: 0,
        formsSubmitted: 0,
        keyboard: {
          method: 'tab-key',
          visibleFocusIndicators: 1,
        },
      },
      visual_evidence: {
        attached: true,
        viewports: ['desktop'],
      },
    });
    expect(render).toHaveBeenCalledWith(
      entry,
      [{ name: 'desktop', width: 1440, height: 900 }],
      {},
      { interactions: false, fileViewer: true },
    );
  });

  it('passes explicit offline steps without running generic playback and returns a failed assertion as evidence', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><output>Wrong</output>');
    const steps = [{ action: 'read_text', selector: 'output', expected: 'Correct' }];
    const original = render.getMockImplementation()!;
    render.mockImplementation(async (...args) => {
      const result = await original(...args);
      result.evidence.ok = false;
      result.evidence.blockers = ['Explicit preview steps did not pass'];
      result.evidence.stepEvidence = { status: 'failed', viewport: 'desktop', requested: 1,
        results: [{ index: 1, action: 'read_text', status: 'failed', actual: 'Wrong', reason: 'expected_mismatch' }] };
      return result;
    });
    const result = await tool.execute({ path: 'index.html', steps }, context);
    expect(result.isError).toBeFalsy();
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true, steps });
    expect(JSON.parse(result.content)).toMatchObject({ ok: false, stepEvidence: {
      status: 'failed', results: [{ actual: 'Wrong', reason: 'expected_mismatch' }],
    } });
  });

  it('forwards new explicit read actions without changing the existing call contract', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><a href="mailto:sample@example.com">Contact</a>');
    const steps = [
      { action: 'read_attribute', selector: 'a', attribute: 'href', expected: 'mailto:sample@example.com' },
      { action: 'read_inline_download', selector: '#resume', contains: 'example.com' },
    ];
    const result = await tool.execute({ path: 'index.html', steps }, context);
    expect(result.isError).toBeFalsy();
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true, steps });
  });

  it('identifies the unsupported field and action before running any preview step', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button>Go</button><output>Ready</output>');
    const result = await tool.execute({ path: 'index.html', steps: [
      { action: 'click', selector: 'button' },
      { action: 'read_text', selector: 'output', contains: 'Ready' },
    ] }, context);

    const receipt = JSON.parse(formatParameterError(result.content, result.isError));
    expect(result.isError).toBe(true);
    expect(receipt).toMatchObject({
      code: 'E_BAD_INPUT',
      message: 'steps[1].contains is not supported for action read_text.',
      issues: [{ field: 'steps[1].contains', reason: 'unsupported_field',
        expected: expect.stringMatching(/expected.*exact/i) }],
    });
    expect(render).not.toHaveBeenCalled();
  });

  it('lists supported attributes at the rejected step and accepts a supported read on correction', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button aria-pressed="true">Go</button>');
    const fields = (tool.inputSchema.properties as any).steps.items.properties;
    expect(fields.contains.description).toMatch(/only read_inline_download/i);
    expect(fields.expected.description).toMatch(/exact.*omit/i);
    const read = (attribute: string) => tool.execute({ path: 'index.html', steps: [
      { action: 'click', selector: 'button' },
      { action: 'read_attribute', selector: 'button', attribute },
    ] }, context);
    const rejected = await read('aria-invalid');
    expect(rejected.isError).toBe(true);
    expect(render).not.toHaveBeenCalled();
    const receipt = JSON.parse(formatParameterError(rejected.content, rejected.isError));
    expect(receipt).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field: 'steps[1].attribute' }] });
    expect(receipt.issues[0].expected).toContain('aria-pressed');
    for (const name of fields.attribute.enum) expect(receipt.issues[0].expected).toContain(name);
    expect(rejected.content).not.toContain('aria-invalid');
    expect((await read('aria-pressed')).isError).toBeFalsy();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('reports an unrecognized step field without reflecting submitted keys or values', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button>Go</button>');
    const result = await tool.execute({ path: 'index.html', steps: [
      { action: 'click', selector: 'button', 'user-provided-key': 'user-provided-value' },
    ] }, context);

    expect(result.isError).toBe(true);
    expect(JSON.parse(formatParameterError(result.content, result.isError))).toMatchObject({
      code: 'E_BAD_INPUT',
      message: 'steps[0]: unexpected field for action click.',
      issues: [{ field: 'steps[0]', expected: expect.stringContaining('selector') }],
    });
    expect(result.content).not.toContain('user-provided');
    expect(render).not.toHaveBeenCalled();
  });

  it('forwards opt-in actual download assertions in ordinary preview', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><a href="data:text/plain,Sample" download="resume.txt">Download</a>');
    const download_check = { filename: 'resume.txt', mime_type: 'text/plain', text_contains: 'Sample' };
    const result = await tool.execute({ path: 'index.html', download_check }, context);
    expect(result.isError).toBeFalsy();
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true, downloadCheck: download_check });
  });

  it.each([
    { steps: [] },
    { capture_after_steps: 'true', steps: [{ action: 'click', selector: 'button' }] },
    { capture_after_steps: true },
    { capture_after_steps: true, download_check: { filename: 'resume.txt' } },
    { download_check: {} },
    { download_check: { filename: 'resume.txt', text_contains: '' } },
    { download_check: { filename: 'resume.txt', url: 'https://example.invalid' } },
    { interactions: false, download_check: { filename: 'resume.txt' } },
    { steps: [{ action: 'read_text', selector: 'body' }], download_check: { filename: 'resume.txt' } },
    { steps: [{ action: 'evaluate', selector: 'body', value: 'anything' }] },
    { steps: [{ action: 'fill', selector: '#name' }] },
    { steps: [{ action: 'read_text', selector: 'output', value: 'unexpected' }] },
    { steps: [{ action: 'click', selector: 'button', expected: 'wrong field' }] },
    { steps: [{ action: 'click', selector: 'button', script: 'anything' }] },
    { steps: [{ action: 'read_attribute', selector: 'a' }] },
    { steps: [{ action: 'read_attribute', selector: 'a', attribute: 'onclick' }] },
    { steps: [{ action: 'read_text', selector: 'a', attribute: 'href' }] },
    { steps: [{ action: 'read_inline_download', selector: 'a', contains: '' }] },
    { steps: [{ action: 'read_inline_download', selector: 'a', contains: 'x', expected: 'x' }] },
    { steps: [{ action: 'read_text', selector: 'a'.repeat(257) }] },
    { steps: Array.from({length:13}, () => ({action:'click', selector:'button'})) },
    { interactions: false, steps: [{ action: 'click', selector: 'button' }] },
  ])('rejects invalid or conflicting explicit preview steps before rendering (%j)', async (args) => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><button>Go</button>');
    const result = await tool.execute({ path: 'index.html', ...args }, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BAD_INPUT');
    expect(render).not.toHaveBeenCalled();
  });

  it('renders both viewports only for an explicitly responsive deliverable and returns both inline screenshots', async () => {
    const { render, screenshots, tool, workspace, context } = await buildTool();
    const entry = path.join(workspace, 'index.html');
    fs.writeFileSync(entry, '<!doctype html><button>Contact</button>');

    const result = await tool.execute({
      path: 'index.html',
      target: 'responsive',
      screenshots: true,
    }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(2);
    for (const [index, image] of (result.images ?? []).entries()) {
      expect(image.mediaType).toBe('image/webp');
      const encoded = Buffer.from(image.data, 'base64');
      expect(encoded.length).toBeLessThan(screenshots[index].length);
      const sourcePixels = await sharp(screenshots[index]).ensureAlpha().raw().toBuffer();
      const encodedPixels = await sharp(encoded).ensureAlpha().raw().toBuffer();
      expect(encodedPixels).toEqual(sourcePixels);
    }
    expect(JSON.parse(result.content)).toMatchObject({
      ok: true,
      interactions: {
        formsSubmitted: 1,
        keyboard: {
          method: 'tab-key',
          uniqueTabStopsVisited: 1,
          visibleFocusIndicators: 1,
        },
        downloads: [{ filename: 'resume.txt', totalBytes: 128 }],
      },
      screenshotCaptures: [
        { viewport: 'desktop', width: 1440, height: 900, captured: true },
        { viewport: 'mobile', width: 390, height: 844, captured: true },
      ],
      viewports: [
        { name: 'desktop', width: 1440, height: 900 },
        { name: 'mobile', width: 390, height: 844 },
      ],
    });
    expect(render).toHaveBeenCalledWith(entry, [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ], {}, { fileViewer: true });
  });

  it.each([true, false])('retains layout findings and honors screenshots=%s', async requested => {
    const { tool, workspace, context, screenshots } = await buildTool({
      ok: false,
      blockers: ['mobile: horizontal overflow is 28px'],
    });
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Wide</main>');

    const result = await tool.execute({
      path: 'index.html',
      target: 'responsive',
      screenshots: requested,
    }, context);

    expect(result.isError).toBeUndefined();
    if (requested) {
      expect(result.images).toHaveLength(2);
      for (const [i, screenshot] of screenshots.entries()) {
        await expectLosslessImageMatch(result.images![i], screenshot);
      }
    } else {
      expect(result.images).toBeUndefined();
    }
    expect(JSON.parse(result.content)).toMatchObject({
      ok: false,
      blockers: ['mobile: horizontal overflow is 28px'],
      interactions: {
        formsSubmitted: 1,
        downloads: [{ filename: 'resume.txt' }],
      },
      visual_evidence: requested
        ? { attached: true, viewports: ['desktop', 'mobile'] }
        : { attached: false, reason: 'not_requested' },
      viewports: [{ name: 'desktop' }, { name: 'mobile', horizontalOverflowPx: 28 }],
    });
  });

  it('renders only the declared fixed target instead of paying for an irrelevant visual viewport', async () => {
    const { render, screenshots, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Desktop canvas</main>');

    const result = await tool.execute({
      path: 'index.html',
      target: 'desktop',
      screenshots: true,
    }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    await expectLosslessImageMatch(result.images![0], screenshots[0]);
    expect(JSON.parse(result.content)).toMatchObject({
      viewports: [{ name: 'desktop' }],
      screenshotCaptures: [{ viewport: 'desktop' }],
      visual_evidence: { viewports: ['desktop'] },
    });
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true });
  });

  it('renders exactly one mobile screenshot for an explicitly mobile artifact', async () => {
    const { render, screenshots, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Mobile canvas</main>');

    const result = await tool.execute({
      path: 'index.html',
      target: 'mobile',
      screenshots: true,
    }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    await expectLosslessImageMatch(result.images![0], screenshots[1]);
    expect(JSON.parse(result.content)).toMatchObject({
      viewports: [{ name: 'mobile' }],
      screenshotCaptures: [{ viewport: 'mobile' }],
      visual_evidence: { viewports: ['mobile'] },
    });
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'mobile', width: 390, height: 844 },
    ], {}, { fileViewer: true });
  });

  it('defaults an omitted target to one lossless desktop screenshot', async () => {
    const { render, screenshots, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Fixed canvas</main>');

    const result = await tool.execute({ path: 'index.html', screenshots: true }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    await expectLosslessImageMatch(result.images![0], screenshots[0]);
    expect(JSON.parse(result.content)).toMatchObject({
      viewports: [{ name: 'desktop' }],
      screenshotCaptures: [{ viewport: 'desktop' }],
      visual_evidence: { viewports: ['desktop'] },
    });
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true });
  });

  it('rejects an unknown target instead of silently treating it as responsive', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Fixed canvas</main>');

    const result = await tool.execute({ path: 'index.html', target: 'tablet' }, context);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('must be responsive, desktop, or mobile when provided');
    expect(render).not.toHaveBeenCalled();
  });

  it('rejects truthy strings so screenshot attachment cannot be enabled ambiguously', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Audit</main>');

    const result = await tool.execute({
      path: 'index.html',
      screenshots: 'true',
    }, context);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('`screenshots` must be a boolean');
    expect(render).not.toHaveBeenCalled();
  });

  it('rejects ambiguous interaction-check inputs', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Audit</main>');

    const result = await tool.execute({
      path: 'index.html',
      interactions: 'false',
    }, context);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('`interactions` must be a boolean');
    expect(render).not.toHaveBeenCalled();
  });

  it('validates only the selected fixed viewport configuration', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Desktop canvas</main>');

    const result = await tool.execute({
      path: 'index.html',
      target: 'desktop',
      mobile: { width: 768, height: 844 },
    }, context);

    expect(result.isError).toBeUndefined();
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1440, height: 900 },
    ], {}, { fileViewer: true });
  });

  it('keeps responsive viewport order and applies both user-requested dimensions', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Responsive</main>');

    const result = await tool.execute({
      path: 'index.html',
      target: 'responsive',
      screenshots: true,
      desktop: { width: 1280, height: 720 },
      mobile: { width: 360, height: 780 },
    }, context);

    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(2);
    expect(render).toHaveBeenCalledWith(path.join(workspace, 'index.html'), [
      { name: 'desktop', width: 1280, height: 720 },
      { name: 'mobile', width: 360, height: 780 },
    ], {}, { fileViewer: true });
  });

  it('preserves browser-unavailable as an infrastructure-specific result code', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>Preview</main>');
    render.mockRejectedValueOnce(new Error(
      'E_HTML_PREVIEW_BROWSER_UNAVAILABLE: Electron BrowserWindow is unavailable',
    ));

    const result = await tool.execute({ path: 'index.html' }, context);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toMatch(/^E_HTML_PREVIEW_BROWSER_UNAVAILABLE:/);
  });

  it('rejects invalid, missing, and out-of-workspace entries before starting the renderer', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>OK</main>');
    const outside = path.join(root, 'outside.html');
    fs.writeFileSync(outside, '<!doctype html><main>Outside</main>');

    const invalidViewport = await tool.execute({
      path: 'index.html',
      target: 'responsive',
      mobile: { width: 360.5, height: 844 },
    }, context);
    const missing = await tool.execute({ path: 'missing.html' }, context);
    const outOfScope = await tool.execute({ path: outside }, context);

    expect(invalidViewport).toMatchObject({ isError: true });
    expect(invalidViewport.content).toContain('mobile.width');
    expect(missing).toMatchObject({ isError: true });
    expect(missing.content).toContain('E_HTML_PREVIEW_NOT_FOUND');
    expect(outOfScope).toMatchObject({ isError: true });
    expect(outOfScope.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(render).not.toHaveBeenCalled();
  });

  it('renders with default out-of-range viewport dimensions and preserves valid dimensions', async () => {
    const { render, tool, workspace, context } = await buildTool();
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><main>OK</main>');
    const result = await tool.execute({ path: 'index.html', target: 'responsive',
      desktop: { width: 100, height: 720 }, mobile: { width: 768, height: 10000 } }, context);
    expect(result.isError).toBeFalsy();
    expect(render).toHaveBeenCalledOnce();
    expect(render.mock.calls[0][1]).toEqual([
      { name: 'desktop', width: 1440, height: 720 }, { name: 'mobile', width: 390, height: 844 },
    ]);
    for (const width of [null, 'wide', '100000', 360.5]) {
      expect((await tool.execute({ path: 'index.html', target: 'mobile', mobile: { width } }, context)).isError).toBe(true);
    }
    expect(render).toHaveBeenCalledOnce();
  });
});
