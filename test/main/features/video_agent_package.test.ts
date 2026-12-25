import * as fs from 'node:fs';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { validateAgentSpec } from '../../../src/main/quality';
import { VIDEO_STUDIO_TOOL_CONTRACT } from '../../../src/main/features/video_studio_skill_contract';
import { videoFrameSupport, videoModelSpec } from '../../../src/main/features/video_models';
import { compileVideoPage, parseVideoManifest, validateVideoTimeline } from '../../../src/main/features/video_timeline';
import { createVideoStudioTool } from '../../../src/main/model/core-agent/video-studio-tool';
import { createVideoTimelineTool } from '../../../src/main/model/core-agent/video-timeline-tool';
import { AGENT_FALLBACK_TOOL_GROUP_IDS, toolNamesForGroups } from '../../../src/main/model/core-agent/tool-catalog';

// The VideoStudio package reaches users through the marketplace and the tool through
// App releases, so what the package tells the model must match what this App's tool does.

const pcRoot = process.cwd();
const packageDir = path.join(pcRoot, 'resources', 'builtin', 'marketplace', 'agents', '79df9cc89f5f');
const agent = JSON.parse(fs.readFileSync(path.join(packageDir, 'agent.json'), 'utf8')) as Record<string, any>;

function textFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'scripts' || entry.name === 'assets' ? [] : textFiles(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

const skillFiles = textFiles(path.join(packageDir, 'skills'));
const modelText = [
  { file: 'agent.json', text: [agent.workflow, ...agent.knowhow, ...agent.standards].join('\n') },
  ...skillFiles.map((file) => ({ file: path.relative(packageDir, file), text: fs.readFileSync(file, 'utf8') })),
];

function toolOps(): string[] {
  const opts = { userId: 'package-contract' };
  const tool = createVideoTimelineTool(opts, createVideoStudioTool(opts));
  return (tool.inputSchema as { properties: { op: { enum: string[] } } }).properties.op.enum;
}

function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split('.').map(Number);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

describe('the VideoStudio package', () => {
  it('keeps the documented ledger, timeline and page usable together, and rejects broken bindings', () => {
    const reference = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/timeline.md'), 'utf8');
    const blocks = [...reference.matchAll(/```(json|html)\n([\s\S]*?)\n```/g)];
    const examples = blocks.filter((block) => block[1] === 'json').map((block) => JSON.parse(block[2]));
    const manifest = parseVideoManifest(examples.find((value) => value.schema_version === 4)).manifest!;
    const assets = examples.find((value) => Array.isArray(value.assets)).assets;
    const product = examples.find((value) => Array.isArray(value.facts));
    const html = blocks.find((block) => block[1] === 'html')![2];
    expect(manifest).not.toBeNull();
    expect(validateVideoTimeline({ manifest, assets, product })).toEqual([]);
    const compiled = compileVideoPage({ html, manifest, product, baseHref: 'file:///example/videos/main/' });
    expect(compiled.issues).toEqual([]);
    expect(compiled.html).toContain('¥199');
    for (const scene of manifest.scenes) {
      for (const clip of scene.clips ?? []) {
        expect(compiled.scenes[scene.id].subtree).toContain(`data-clip="${clip.id}"`);
        expect(assets.some((asset: { id: string }) => asset.id === clip.asset)).toBe(true);
      }
    }
    // A plausible missing picture or typo must still be detected by the actual validators.
    const clip = manifest.scenes.flatMap((scene) => scene.clips ?? [])[0];
    expect(clip).toBeDefined();
    expect(validateVideoTimeline({ manifest, assets: assets.filter((asset: { id: string }) => asset.id !== clip.asset), product })
      .some((issue) => issue.code === 'TIMELINE_ASSET_UNKNOWN')).toBe(true);
    expect(compileVideoPage({ html: html.replace(`data-clip="${clip.id}"`, 'data-clip="missing-clip"'),
      manifest, product, baseHref: 'file:///example/videos/main/' }).issues
      .some((issue) => issue.code === 'PAGE_CLIP_UNKNOWN')).toBe(true);
  });

  it('owns current-file measurement reuse in audio guidance without relaxing delivery checks', () => {
    const audio = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/audio.md'), 'utf8');
    const levels = (audio.split('## Levels')[1] ?? '').replace(/\s+/g, ' ');
    for (const field of ['video.render', 'probe', 'media_qa', 'loudness', 'video.ship', 'version.integrated_lufs', 'warnings']) {
      expect(levels).toContain(`\`${field}\``);
    }
    expect(levels).toMatch(/same unchanged.*file/i);
    expect(levels).toMatch(/missing.*failed.*unknown/i);
    expect(levels).toMatch(/chang.*fresh/i);
    expect(levels).toMatch(/missing measurement|specific concern/i);
    expect(levels).toMatch(/fade.*not|not.*fade/i);
    const entry = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    for (const op of ['video.check', 'video.sheet', 'video.render', 'video.ship']) expect(entry).toContain(`\`${op}\``);
    expect(agent.workflow).not.toContain('integrated_lufs');
  });

  it('routes source images and reference videos to their supported inspection tools', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const brief = guide.split('## 1. Brief')[1].split('## 2. Material')[0];
    expect(brief).toMatch(/images with `read_files`/);
    expect(brief).toMatch(/reference videos with `reference\.inspect`/);
  });

  it('distinguishes plain subtitles from designed page text in its owning route', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const route = guide.split('## Production routes')[1].split('## 1. Brief')[0];
    expect(route).toMatch(/designed text.*page/i);
    expect(route).toMatch(/read.*@skill\/stage-edit.*subtitles on existing footage.*`burnsubs`/i);
    const edit = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/SKILL.md'), 'utf8');
    expect(edit).toMatch(/UTF-8 subtitle file.*`write_file`/i);
    expect(edit).toMatch(/escape notation.*requested as literal text/i);
    // 2026-12-06: four of six talk-to-camera runs lost on captions each run wrote by script
    // (words rewritten, a sentence at once, a line off the frame). Spoken words go through `captions`.
    expect(edit).toContain('Other ops: `captions`, `burnsubs`');
    expect(edit).toContain('To caption what someone says in the video, transcribe the finished cut with `speech.transcribe` (`timestamps: "word"`) and run `--op captions --input render/cut.mp4 --transcript <that transcript> --output subs/captions.srt`, then `burnsubs` that file. It writes the words as heard, one short phrase at a time in step with the speech, each line fitting the frame. `--emphasis 浇透,9天` highlights those words or numbers wherever they are said; `--fixes \'{"交透":"浇透"}\'` corrects words the transcript misheard; the result names any it did not find. `--headings \'{"再说换盆":"换盆：只大一圈"}\'` shows each heading');
    // Review 2026-12-11 VIDEO-1: the examples were the talking-head case's own topic, number and first
    // heading and a lamp fixture's mishearing; a run copied "20%" into a talk that says 两成. They must
    // not come back in the Skill, its reference or the tool's error examples.
    const captionSources = [
      edit,
      fs.readFileSync(path.join(packageDir, 'skills/stage-edit/references/transcript-and-screen-grounded-editing.md'), 'utf8'),
      fs.readFileSync(path.join(packageDir, 'skills/stage-edit/scripts/edit_video.js'), 'utf8'),
    ];
    for (const source of captionSources) expect(source).not.toMatch(/三个坑|规则太复杂|户眼|无极|"康"|heard as 康|20%/);
    expect(edit).toContain('For other caption text, put the intended caption characters directly in a UTF-8 subtitle file with `write_file`');
    const grounded = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/references/transcript-and-screen-grounded-editing.md'), 'utf8').replace(/\s+/g, ' ');
    expect(grounded).toContain('**Auto-captions:** make the `.srt` with `--op captions` from a transcript of the finished cut, not of the source: every cut moves the times after it. Pass misheard names, numbers and product words in `--fixes`');
    // The implementation and font caveat stay in the editing Skill, rather
    // than becoming another resident command manual.
    expect(agent.workflow).not.toContain('burnsubs');
    expect(route).not.toContain('drawtext');
  });

  it('owns repair, honest blocked stops and optional enhancements without deferring requirements', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const delivery = guide.split('## 5. Deliver')[1].split('## When to stop and ask')[0];
    expect(delivery).toMatch(/unmet requirements.*repair/i);
    expect(delivery).toMatch(/incomplete/i);
    expect(delivery).toMatch(/existing rework limit/i);
    // 2026-12-06 baseline: 6 of 32 runs replied that the video was not finished, or that they
    // would do the next step, and ended the turn with that step still theirs to take.
    expect(delivery).toMatch(/End a turn only on a delivered video that meets the request, a question from When to stop and ask, or a blocker/);
    expect(delivery).toMatch(/A reply that the video is not finished, or that you will do it next, stops without doing it\./);
    expect(delivery).toMatch(/optional enhancements.*request is satisfied/i);
    expect(delivery).not.toMatch(/each known gap that can still be closed needs one/i);
    expect(agent.standards.join('\n')).toMatch(/unmet requirements.*incomplete/i);
    expect(agent.standards.join('\n')).not.toMatch(/next steps.*each gap/i);
  });

  it('carries the workflow and completion standards once through the real named-Agent prompt', async () => {
    const { normalizeAgent } = await import('../../../src/main/features/agents');
    const { _buildAgentInGroupSystemPromptForTest } = await import('../../../src/main/features/group_chat/bus');
    const prompt = await _buildAgentInGroupSystemPromptForTest(normalizeAgent(agent, 'builtin')!, '/tmp/video-package-contract', 'zh');
    expect(prompt.split(agent.workflow)).toHaveLength(2);
    for (const standard of agent.standards) expect(prompt.split(standard)).toHaveLength(2);
    for (const displayOnly of agent.knowhow) expect(prompt).not.toContain(displayOnly);
    expect(prompt).not.toMatch(/next steps.*each gap/i);
  });

  it('routes ads with nothing to sell to marketing guidance, and makes test versions as copies', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const writing = guide.split('## 2. Material')[0];
    expect(writing).toContain('(@skill/video-craft/references/marketing.md)');
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    expect(craft).toContain('(references/marketing.md)');
    const ads = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/ads.md'), 'utf8');
    expect(ads).toContain('(@skill/video-craft/references/marketing.md)');

    // Versions for a test reuse the revision copy the main Skill owns, so they share
    // footage and voice instead of paying for the same shots again.
    const revision = guide.split('## Changing a video')[1] ?? '';
    expect(revision).toMatch(/test variant, gets a copy: `videos\/main` to `videos\/<new id>`/);
    const marketing = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/marketing.md'), 'utf8')
      .replace(/\s+/g, ' ');
    const versions = marketing.split('## Versions for testing and placements')[1] ?? '';
    expect(versions).toContain('copy `videos/main` to `videos/<id>`');
    expect(versions).toMatch(/change one thing in each/);
    // Claims without a source stay off screen, as the Agent's standards require.
    expect(agent.standards.join(' ')).toMatch(/claim with no source stays off screen/i);
    expect(marketing).toMatch(/need a source the user or the page gave/);
  });

  it('keeps a short ad from going silent or ending as slides, and discloses findings that affect use', () => {
    // 2026-11-12 live brand ad: two clips, then three flat text cards still for ~3.5 s each,
    // no music and no voice; the checks flagged both and the reply mentioned neither.
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const audio = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/audio.md'), 'utf8')
      .replace(/\s+/g, ' ');
    const music = audio.split('## Music')[1]?.split('## Narration')[0] ?? '';
    expect(music).toMatch(/do not deliver a silent ad unless the user asked for none/);
    expect(music).toMatch(/short voice-over made with `generate_speech`/);
    // Two free reruns read "narration" as caption text and still shipped no audio track.
    const make = guide.split('## 3. Make')[1]?.split('## 4. Check')[0] ?? '';
    expect(make).toMatch(/An ad goes out with sound unless the user asked for none/);
    expect(make).toMatch(/`narration\.text` alone only shows captions/);
    expect(music).not.toMatch(/deliver without music and say so/);
    const marketing = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/marketing.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(marketing).toMatch(/few shots can be generated, carry them through to the end/);
    expect(marketing).toMatch(/plain text cards over a flat background reads as slides/);

    // Routine findings guide the agent, and users hear about findings that affect delivery.
    const delivery = guide.split('## 5. Deliver')[1].split('## When to stop and ask')[0];
    expect(delivery).toMatch(/Report routine results only when asked/);
    expect(delivery).toMatch(/distinguishing the page preview from the delivered file/);
    expect(delivery).toMatch(/remaining finding that affects use or needs a user decision/);
    const checks = ['video_timeline_render.ts', 'video_timeline_ship.ts']
      .map((name) => fs.readFileSync(path.join(pcRoot, 'src/main/features', name), 'utf8')).join('\n');
    for (const code of ['SCENE_MOSTLY_EMPTY', 'DELIVERY_MOSTLY_STATIC']) expect(checks).toContain(`'${code}'`);
  });

  it('guides finalized narration into the speech batch while preserving timing dependencies', () => {
    const audio = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/audio.md'), 'utf8');
    const narration = (audio.split('## Narration')[1]?.split('## Captions')[0] ?? '').replace(/\s+/g, ' ');
    expect(narration).toMatch(/voice one planned line.*keep that take.*then call `preflight`.*same voice settings.*remaining `lines`/i);
    expect(narration).toMatch(/finalized.*independent.*two.*consecutive.*`generate_speech` calls.*same tool batch/i);
    expect(narration).toMatch(/separate output paths/i);
    expect(narration).toMatch(/wait.*measured duration.*before.*rewrit|wait.*measured duration.*before.*revoic/i);
  });

  it('checks new fixed-picture narration against locked windows while reusing existing audio', () => {
    const editing = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/references/transcript-and-screen-grounded-editing.md'), 'utf8');
    const narration = editing.split('## Ground narration on on-screen text')[1]?.replace(/\s+/g, ' ') ?? '';
    expect(narration).toMatch(/multiple lines.*keep the first planned take.*`preflight`.*same voice settings/i);
    expect(narration).toMatch(/remaining lines that still need synthesis.*at most 50/i);
    expect(narration).toMatch(/ordered, non-overlapping windows within the measured picture duration/i);
    expect(narration).toMatch(/keep.*picture.*start.*end.*shorten.*when editing is allowed/i);
    expect(narration).toMatch(/verbatim.*estimated or measured.*ask/i);
    expect(narration).toMatch(/reuse any existing takes that fit.*verify the actual audio.*mix/i);
    const localization = editing.split('## Ground narration on on-screen text')[0]?.replace(/\s+/g, ' ') ?? '';
    expect(localization).toMatch(/`--fit-dub` on the existing sound first/i);
    expect(localization).toMatch(/at most once within existing spending authority/i);
    expect(localization).toMatch(/multiple new lines.*fixed-picture synthesis/i);
  });

  it('keeps configured-service preflight and bounded external spending separate from private credits', () => {
    const spend = agent.workflow.split('### 4. Spend')[1].split('### 5.')[0];
    expect(spend).toContain('video.request_budget');
    expect(spend).toMatch(/configured services/);
    expect(spend).toMatch(/cannot verify prices or balances/);
    expect(spend).toMatch(/user.s authorization once/);
    const stops = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8').split('## When to stop and ask')[1].split('## Changing a video')[0];
    expect(stops).toMatch(/paid image or video.*authorization/i);
    expect(modelText.some(row => /host shows.*price|available credits|credits_per_second|music_capabilities|separation_capabilities|music_status|separation_status/.test(row.text))).toBe(false);
    expect(spend).toMatch(/configured model may incur separate costs/);
    expect(spend).toMatch(/never describe the work as free/);
  });

  it('routes presenter videos and selling formats to their on-demand guidance', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const writing = guide.split('## 2. Material')[0];
    expect(writing).toContain('(@skill/video-craft/references/presenter.md)');
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    expect(craft).toContain('(references/presenter.md)');

    const presenter = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/presenter.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(presenter).toMatch(/not claim experience/);
    // A presenter and the product travel as references on every clip, which the built-in
    // H3 route accepts several of, unlike a first frame paired with references.
    expect(presenter).toMatch(/Pass references rather than a first frame/);
    expect(videoModelSpec('minimax', 'MiniMax-H3-Lite')?.images).toBeGreaterThanOrEqual(2);
    expect(presenter).toMatch(/offer to add a small visible label/);

    const commerce = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/ecommerce.md'), 'utf8')
      .replace(/\s+/g, ' ');
    const formats = commerce.split('## Common formats')[1]?.split('## Where it runs')[0] ?? '';
    expect(formats).toContain('(presenter.md)');
    expect(formats).toContain('(@skill/stage-decide)');
    expect(formats).toMatch(/a generated scene can show use, not a test result/);
    const placements = commerce.split('## Where it runs')[1]?.split('## Product continuity')[0] ?? '';
    expect(placements).toMatch(/Amazon listing video: no prices/);
  });

  it('routes music montages to guidance whose beat check the shipped scripts run', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(guide.split('## 2. Material')[0]).toContain('(@skill/video-craft/references/music-cut.md)');
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    expect(craft).toContain('(references/music-cut.md)');
    const music = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/music-cut.md'), 'utf8').replace(/\s+/g, ' ');
    expect(music).toMatch(/Never add up a fixed beat length/);
    // The delivery checks the beat itself when told the video is cut to it (2026-11-13: the
    // runs that skipped their own check, or ran it and shipped anyway, all drifted off it).
    expect(music).toMatch(/Deliver with `video\.ship` and `"cut_to_beat": true`/);
    expect(music).toMatch(/Keep that beat timing when reviewing a duration warning/);
    expect(music).toMatch(/With an older tool that blocks on `expect_duration_sec`, use the music stretch's length/);
    const ship = fs.readFileSync(path.join(pcRoot, 'src/main/model/core-agent/video-timeline-tool.ts'), 'utf8');
    expect(ship).toMatch(/cut_to_beat: \{ type: 'boolean'/);
    const analyze = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/scripts/analyze_media.js'), 'utf8');
    expect(analyze).toMatch(/new Set\(\[[^\]]*'beats'/);
    expect(music).toContain('--fps');
    expect(analyze).toContain("'--fps'");
  });

  it('routes clips from long recordings to guidance whose framing the shipped scripts accept', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(guide.split('## 2. Material')[0]).toContain('(@skill/stage-decide/references/clips.md)');
    const decide = fs.readFileSync(path.join(packageDir, 'skills/stage-decide/SKILL.md'), 'utf8');
    expect(decide).toContain('(references/clips.md)');

    const clips = fs.readFileSync(path.join(packageDir, 'skills/stage-decide/references/clips.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(clips).toMatch(/Never write a time you did not read there/);
    expect(clips).toMatch(/rank all the candidates against each other/);
    expect(clips).toMatch(/Fewer clips than asked for is a fine answer/);
    expect(clips).toMatch(/If the line answers a question, start on the question/);
    expect(clips).toMatch(/says only what the clip says/);
    // The framing it describes is what the shipped scripts parse.
    const edit = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/scripts/edit_video.js'), 'utf8');
    const analyze = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/scripts/analyze_media.js'), 'utf8');
    expect(clips).toContain('--plan');
    expect(edit).toContain("'--plan'");
    expect(clips).toContain('--regions');
    expect(analyze).toContain("'--regions'");
    expect(analyze).toMatch(/new Set\(\[[^\]]*'activity'/);
  });

  it('routes explainers and tutorials to guidance whose sourcing tools the Agent can load', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(guide.split('## 2. Material')[0]).toContain('(@skill/video-craft/references/explainer.md)');
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    expect(craft).toContain('(references/explainer.md)');
    const edit = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/SKILL.md'), 'utf8');
    expect(edit).toContain('(@skill/video-craft/references/explainer.md)');

    const explainer = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/explainer.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(explainer).toMatch(/State only what a source says/);
    expect(explainer).toMatch(/A claim you cannot source stays off screen/);
    expect(explainer).toMatch(/compute bar heights, positions and labels from it/);
    // Owner decision 27.55: private details stay as recorded; the reply says where they show.
    expect(explainer).toMatch(/stay as recorded: the user hides them/);
    // The guidance sends the Agent to the web tools; a named Agent may load that group
    // on demand even though its persisted tool list does not name it.
    expect(explainer).toContain('`web_search`');
    expect(AGENT_FALLBACK_TOOL_GROUP_IDS).toContain('web');
    expect(toolNamesForGroups(['web'])).toEqual(expect.arrayContaining(['web_search', 'web_fetch']));
  });

  it('plans a visual demonstration for long procedural explainers and carries it from sample to full video', () => {
    const explainer = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/explainer.md'), 'utf8');
    const plan = (explainer.split('## Plan')[1]?.split('## Show it')[0] ?? '').replace(/\s+/g, ' ');
    expect(plan).toMatch(/long procedural explainer[^.]*key step[^.]*scene or beat[^.]*object[^.]*action[^.]*result/i);
    expect(plan).toMatch(/labeled[^.]*illustration[^.]*source/i);
    expect(plan).toMatch(/draw[^.]*object[^.]*short labels[^.]*visible change/i);
    expect(plan).toMatch(/one complete step[^.]*same example[^.]*representative sample[^.]*full video/i);
    const show = (explainer.split('## Show it')[1]?.split('## Tutorials from a screen recording')[0] ?? '').replace(/\s+/g, ' ');
    expect(show).toMatch(/existing continuous take[^.]*narration track/i);
    expect(show).toMatch(/narration track.*timeline\.md\).*across.*scenes/i);
    expect(show).toMatch(/align[^.]*visuals and captions[^.]*measured speech timing/i);
    const review = (explainer.split('## Review before delivery')[1] ?? '').replace(/\s+/g, ' ');
    expect(review).toMatch(/repairing a still-frame warning[^.]*demonstrated action[^.]*result/i);
  });

  it('routes commentary recaps to guidance whose assembly the edit scripts accept', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(guide.split('## 2. Material')[0]).toContain('(@skill/video-craft/references/commentary.md)');
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    expect(craft).toContain('(references/commentary.md)');

    const commentary = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/commentary.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(commentary).toMatch(/ask whether they hold the rights or a licence/);
    expect(commentary).toMatch(/Facts come only from the episodes supplied/);
    expect(commentary).toMatch(/over about 2 minutes shows the narration for review before it is voiced/);
    expect(commentary).toMatch(/never let the picture run on into the next scene/);
    expect(commentary).toMatch(/before adding narration[^.]*`render\/pre-narration\.mp4`/);
    const editGuide = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    expect(editGuide).toMatch(/narration-only recap revision[^.]*pre-narration cut[^.]*original dialogue/i);
    expect(editGuide).toMatch(/reuse unchanged voice files at their existing offsets[^.]*replace only the changed/i);
    // Every flag the assembly names is one the shipped scripts parse.
    const edit = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/scripts/edit_video.js'), 'utf8');
    for (const flag of ['--audio-segments', '--on-existing-audio', '--duck']) {
      expect(commentary).toContain(flag);
      expect(edit).toContain(`'${flag}'`);
    }
    const analyze = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/scripts/analyze_media.js'), 'utf8');
    expect(commentary).toContain('`analyze_media --op phrases`');
    expect(analyze).toMatch(/new Set\(\[[^\]]*'phrases'/);
  });

  it('numbers the craft sections without gaps, as the generation guide cites them', () => {
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    const numbers = [...craft.matchAll(/^## (\d+)\. /gm)].map((match) => Number(match[1]));
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    const titles = new Map([...craft.matchAll(/^## (\d+)\. (.+)$/gm)].map((match) => [match[1], match[2]]));
    const generation = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/generation.md'), 'utf8');
    const cited = /`video-craft` §(\d+) and §(\d+)/.exec(generation);
    expect(cited).not.toBeNull();
    expect(titles.get(cited![1])).toMatch(/^Shot & camera language/);
    expect(titles.get(cited![2])).toMatch(/^Generation-prompt writing/);
  });

  it('routes sales creative to the private commerce owner before timeline authoring', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const material = guide.split('## 2. Material')[1]?.split('## 3. Make')[0] ?? '';
    const writing = guide.split('## 2. Material')[0];
    expect(writing).toContain('(@skill/video-craft)');
    expect(writing).toContain('(@skill/video-craft/references/ecommerce.md)');
    expect(material).toMatch(/above|creative guidance/i);
    expect(fs.existsSync(path.join(packageDir, 'skills/video-craft/references/ecommerce.md'))).toBe(true);
    // A plain cut must still have its existing direct route; the sales handoff
    // does not impose a commerce workflow on every edit.
    const commerce = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/ecommerce.md'), 'utf8');
    expect(commerce).toContain('A one-step edit still goes directly to `stage-edit`');
  });

  it('routes short films to their story guidance and surfaces recurring-subject preparation before pricing', () => {
    // The Commander selects on the description alone, so a story request must find the Agent there.
    expect(agent.description_zh).toMatch(/剧情短片/);
    expect(agent.description_en).toMatch(/short films/);
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const writing = guide.split('## 2. Material')[0];
    expect(writing).toContain('(@skill/video-craft/references/short-film.md)');
    const craft = fs.readFileSync(path.join(packageDir, 'skills/video-craft/SKILL.md'), 'utf8');
    expect(craft).toContain('(references/short-film.md)');
    // The character method once lived in a Skill this package no longer ships.
    expect(craft).not.toMatch(/consistency skill/i);
    // A generated shot can reach quoting using only the main guide.
    const material = guide.split('## 2. Material')[1]?.split('## Material fallback')[0] ?? '';
    const quote = material.indexOf('`video.request_budget`');
    expect(quote).toBeGreaterThan(0);
    const preparation = material.slice(0, quote).replace(/\s+/g, ' ');
    expect(preparation).toMatch(/(?:write|record) [^.]*`cast\.md`[^.]*before checking service availability/);
    expect(preparation).toMatch(/look line (?:word for word|verbatim) in `prompt`[^.]*matching key image in `reference_image_paths`/);
    expect(preparation).toContain('(@skill/video-craft/references/short-film.md)');
  });

  it('routes a video to recreate to its reference guidance before any script is written', () => {
    // The Commander selects on the description alone, so "recreate this video" must find the Agent there.
    expect(agent.description_zh).toMatch(/参考视频.*复刻/);
    expect(agent.description_en).toMatch(/recreating a reference video/);
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const brief = guide.split('## 1. Brief')[1].split('## 2. Material')[0];
    expect(brief).toContain('(@skill/design-system-importer)');
    expect(agent.skill_list).toContain('design-system-importer');
    const importer = fs.readFileSync(path.join(packageDir, 'skills/design-system-importer/SKILL.md'), 'utf8');
    expect(importer).toContain('(@skill/video-craft/references/reference-recreation.md)');
    expect(fs.existsSync(path.join(packageDir, 'skills/video-craft/references/reference-recreation.md'))).toBe(true);
  });

  it('keeps supplied music provenance and reference style without claiming hosted audio generation', () => {
    const audio = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/audio.md'), 'utf8').replace(/\s+/g, ' ');
    const music = audio.split('## Music')[1]?.split('## Narration')[0] ?? '';
    expect(music).toMatch(/licensed track the user supplies/);
    expect(music).toMatch(/source and license/);
    expect(music).toContain('generate_speech');
    expect(music).not.toMatch(/music_capabilities|action.*music|credits|task receipt/);
    const recreation = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/reference-recreation.md'), 'utf8').replace(/\s+/g, ' ');
    expect(recreation).toContain('audio.bpm');
    expect(recreation).toMatch(/take the audio's style, not its detail/);
  });

  it('keeps the story guidance within what the built-in service and the timeline accept', () => {
    const story = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/short-film.md'), 'utf8')
      .replace(/\s+/g, ' ');
    // The built-in service refuses an opening frame sent with reference images, so the
    // guidance has to offer them apart rather than as one call.
    expect(videoFrameSupport('minimax', 'MiniMax-H3-Lite').withReferences).toBe(false);
    expect(story).toContain('reference images or a first frame, not both');
    expect(story).toContain('`first_frame`');

    // Speech stays on the clip's own sound; the caption comes from narration text with
    // no voice asset, which the timeline must accept as written.
    expect(story).toContain('"audio": "keep"');
    expect(story).toMatch(/`narration\.text` to the line with no `asset`/);
    const dialogue = {
      schema_version: 3, id: 'main', label: 'Rain delivery',
      canvas: { width: 1080, height: 1920, fps: 30, language: 'zh-CN' },
      scenes: [{
        id: 'door',
        clips: [{ id: 'door-talk', asset: 'door-talk', in: 0, dur: 4, audio: 'keep' }],
        narration: { text: '药放门口了，您记得吃。' },
      }],
      captions: { enabled: true },
    };
    const accepted = parseVideoManifest(dialogue);
    expect(accepted.issues).toEqual([]);
    expect(accepted.manifest?.scenes[0].narration?.asset).toBeUndefined();
    // Look-alike: a caption with no words is refused, so the oracle is not accepting everything.
    const empty = { ...dialogue, scenes: [{ ...dialogue.scenes[0], narration: { text: ' ' } }] };
    expect(parseVideoManifest(empty).issues).not.toEqual([]);
  });

  it('keeps music and printed words out of generated clips when a service always returns sound', () => {
    // MiniMax H3 cannot make a silent clip; a live 2026-11-12 H3 Lite take printed its
    // spoken line onto the picture. Music and captions belong to the timeline.
    expect(videoModelSpec('minimax', 'MiniMax-H3-Lite')?.silent).toBe(false);
    expect(videoModelSpec('doubao', 'doubao-seedance-2-5-260628')?.silent).toBe(true);
    const generation = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/generation.md'), 'utf8')
      .replace(/\s+/g, ' ');
    const prompting = generation.split('## Writing the prompt')[1]?.split('## Judging')[0] ?? '';
    expect(prompting).toMatch(/always return sound/);
    expect(prompting).toContain('"No music"');
    expect(prompting).toContain('"No on-screen text or subtitles"');

    // A recurring person is carried by the same words in every prompt and shot, and a
    // spoken line names its speaker and language around the quoted words.
    const story = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/short-film.md'), 'utf8')
      .replace(/\s+/g, ' ');
    expect(story).toMatch(/look line word for word into every prompt/);
    expect(story).toMatch(/says in Mandarin Chinese: "[^"]+"/);
    // The cast sheet comes before the budget check, the step every plan takes (2026-11-14: 0/3 plans
    // wrote it when it was only "before the first generation", 3/3 after), and the guide
    // shows a shot with the look lines pasted in.
    expect(story).toContain('Write `cast.md` in the production before you check service availability with `video.request_budget`');
    expect(story).toMatch(/hard cut: 30 岁左右的外卖小哥，瘦高，黄色雨衣，黑色头盔/);
  });

  it('keeps the old ad recipe from overriding source-aware commercial direction', () => {
    const ads = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/ads.md'), 'utf8');
    const source = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/product-source.md'), 'utf8');
    const timeline = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/timeline.md'), 'utf8');
    expect(ads).toContain('(@skill/video-craft)');
    expect(ads).toContain('(@skill/video-craft/references/ecommerce.md)');
    expect(ads).not.toContain('**Show it working.**');
    expect(ads).not.toContain('Large empty areas read as unfinished');
    expect(source).not.toContain('at least ~40% of the frame');
    expect(timeline).not.toContain('Something on screen should move or change at least every 2 seconds');
    expect(timeline).toContain('Preserve requested framing and intentional negative space');
  });

  it('owns final script fact review after timing edits in the on-demand commerce reference', () => {
    const commerce = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/ecommerce.md'), 'utf8');
    const review = (commerce.split('## Candidate inspection')[1] ?? '').replace(/\s+/g, ' ');
    expect(review).toMatch(/last timing revision.*final narration/i);
    expect(review).toMatch(/timing.*revis|revis.*timing/i);
    expect(review).toMatch(/narration.*captions.*actions/i);
    expect(review).toMatch(/conditional shooting idea.*definite consumer promise/i);
    expect(review).toMatch(/compare.*supplied material/i);
    expect(review).toMatch(/claim that outpaces.*source/i);
    expect(review).toMatch(/without.*extra approval stage/i);
    // The commercial review stays out of the general role and timing tool.
    expect(agent.workflow).not.toContain('conditional production notes');
    const timing = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/script-timing.md'), 'utf8');
    expect(timing).not.toContain('conditional production notes');
  });

  it('owns flexible timed writing and final-text reconciliation in the private timing reference', () => {
    const timing = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/script-timing.md'), 'utf8').replace(/\s+/g, ' ');
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    expect(timing).toMatch(/before drafting.*main message/i);
    expect(timing).toMatch(/visual.*spoken.*together/i);
    expect(timing).toMatch(/time.*flexible|flexible.*time/i);
    expect(timing).toMatch(/final.*spoken lines.*times.*estimated input/i);
    expect(timing).toMatch(/apply.*edits.*delivered script/i);
    expect(timing).toMatch(/advisory.*not.*export gate/i);
    expect(guide).toMatch(/script-timing\.md.*before drafting/i);
    expect(agent.workflow).not.toContain('timing_review');
  });

  it('distinguishes operation success from advisory visual findings without a new approval stop', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(guide).toContain('`ok` means the operation succeeded');
    expect(guide).toContain('`visual_review`');
    expect(guide).toContain('advisory');
    expect(guide).not.toContain('If it says `needs_work`, fix that too before rendering');
  });

  // Live runs on 2026-11-17–19 sent videos cut with ffmpeg to video.check or video.sheet 20 times:
  // the workflow said to fix what both show before every delivery.
  it('sends a video made with ffmpeg alone to delivery, and keeps the page checks for a page timeline', () => {
    const workflow = String(agent.workflow).split('### 5. Check and deliver')[1]?.split('### 6.')[0] ?? '';
    expect(workflow).toContain('For a page timeline, follow the `video-studio` review, then render. A video made only with `edit_video` or ffmpeg has no timeline to check: deliver it with `video.ship`.');
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const route = guide.split('## Production routes')[1]?.split('## 1. Brief')[0] ?? '';
    const direct = route.split(/^- \*\*Page render\*\*/m)[0];
    expect(direct).toMatch(/\bffmpeg\b[^\n]*`video\.ship`/i);
    expect(direct).not.toContain('`video.check`');
    const check = guide.split('## 4. Check')[1]?.split('## 5. Deliver')[0] ?? '';
    expect(check).toMatch(/page timeline.*mixed edit/i);
    expect(check).toContain('Run `video.check`');
    const editing = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/SKILL.md'), 'utf8');
    expect(editing).toMatch(/separate positions[^.]*`\.ass`[^.]*`burnsubs`/i);
  });

  it('keeps dependent stills and shots behind their reference images', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/generation.md'), 'utf8');
    const calling = guide.split('## Calling')[1]?.split('## Writing the prompt')[0] ?? '';
    expect(calling).toMatch(/external calls are authorized.*independent stills.*distinct output paths.*references ready/);
    expect(calling).toMatch(/Check each still before submitting any image or shot that uses it as a reference/);
  });

  it('plans the available footage per shot and keeps fallback material tied to the request', () => {
    const skill = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const material = skill.split('## 2. Material')[1]?.split('## Material fallback')[0] ?? '';
    expect(material).toMatch(/For each product shot, decide whether the available footage shows the required scene or action/);
    expect(material).toMatch(/Reuse suitable real footage/);
    const fallback = skill.split('## Material fallback')[1]?.split('## 3. Make')[0] ?? '';
    expect(fallback).toMatch(/including free stock, only when it satisfies the requested shots or the user has accepted a specific alternative/);
    expect(fallback).toMatch(/Static-image zooms cannot silently replace required product motion/);
  });

  it('keeps production modes, storyboard review and external billing authorization separate', () => {
    const entry = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(entry).toMatch(/Quick[^.]*check only[^.]*operation/i);
    expect(entry).toMatch(/Smart[^.]*review[^.]*once[^.]*before[^.]*production/i);
    expect(entry).toMatch(/Director[^.]*each stage[^.]*whole[^.]*before[^.]*board/i);
    expect(entry).toMatch(/up to 60 seconds and 15 shots, or a change to a video already approved or delivered, needs no confirmation/i);
    expect(entry).toContain('user_review:true');
    expect(entry).toContain('confirmed_in_chat:true');
    expect(entry).toContain('A paid image or video attempt lacks');
    expect(entry).not.toContain('Do not present a plan, a preview or a draft for approval on the way');
    expect(agent.workflow).not.toContain('Do not present a plan or preview for approval unless the user asked');
  });

  // 2026-11-18: an eight-minute edit was made whole without a check, rejected, and its rework ran out
  // of credits; the opening "work straight through" sentence outweighed the 2-minute exception later on.
  it('ships a representative part first for a video over about 2 minutes, made or edited, and keeps short ones straight through', () => {
    const skill = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const finished = skill.split('## Finished video')[1]?.split('## Production routes')[0] ?? '';
    expect(finished).toContain('A local edit to a long video does not repeat sample review. A finished video over about 2 minutes is the exception, whether you make it or edit the user\'s footage: first finish one representative part of 30 to 60 seconds with everything the whole will have (look, captions, music, inserted pictures, pace), ship it, say in one line how the rest follows, and make the whole once the user agrees. If it must follow a script you write word for word, show that script first instead. A script the user gave is theirs: make it as written, without showing it back.');
    const stop = skill.split('## When to stop and ask')[1]?.split('## Changing a video')[0] ?? '';
    expect(stop).toContain('- A finished video would run over about 2 minutes: ship its representative part first, or the script you wrote for it when it must follow that script word for word (Finished video above). Never stop to show the user a script they gave.');
    // 2026-11-24: a talk to camera with a few misheard words stopped three turns asking for the script.
    expect(stop).toContain('- You need something only the user has. The words spoken in a recording are not that: caption them from the transcript, which is not inventing them, and name in your reply any you were unsure of.');
    expect(fs.readFileSync(path.join(packageDir, 'skills/stage-edit/references/transcript-and-screen-grounded-editing.md'), 'utf8').replace(/\s+/g, ' '))
      .toContain('With neither, correct what the sentence around a word makes plain (浇透 heard as 交透) and keep the rest as heard; do not stop to ask the user for a script.');
    expect(stop).not.toContain('Rework would be expensive');
    const workflow = JSON.parse(fs.readFileSync(path.join(packageDir, 'agent.json'), 'utf8')).workflow;
    expect(workflow).toContain('A finished video over about 2 minutes first ships a representative 30 to 60 second part for the user to approve, as `video-studio` describes, or the script you wrote for it when it must follow that script word for word; a script the user gave is made as written, not shown back.');
  });

  it('retains the editable sample and extends its approved direction in the same production', () => {
    const skill = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const finished = skill.split('## Finished video')[1]?.split('## Production routes')[0] ?? '';
    expect(finished).toMatch(/before shipping the representative part[^.]*editable production/i);
    expect(finished).toMatch(/once the user agrees[^.]*reopen[^.]*same production[^.]*extend/i);
    expect(finished).toMatch(/preserve[^.]*approved[^.]*unless the user changes/i);
    expect(finished).toMatch(/check[^.]*completed file[^.]*approved part[^.]*remaining/i);
    const direct = fs.readFileSync(path.join(packageDir, 'skills/stage-edit/SKILL.md'), 'utf8');
    const continuation = direct.split('## Long-video sample continuation')[1]?.split('\n## ')[0] ?? '';
    expect(continuation).toMatch(/before shipping[^.]*`edit-recipe\.md`/i);
    for (const property of ['source', 'inserted assets', 'time ranges', 'caption', 'mix settings']) {
      expect(continuation).toContain(property);
    }
    expect(continuation).toMatch(/only work already done/i);
    expect(continuation).toMatch(/read the saved recipe[^.]*verify[^.]*extend/i);
    expect(continuation).toMatch(/older sample[^.]*no recipe[^.]*recover/i);
  });

  it('prefers an editable timeline for complex long-video cutaways without changing simple edits or approval', () => {
    const skill = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const routes = skill.split('## Production routes')[1]?.split('\n## ')[0] ?? '';
    expect(routes).toMatch(/long[^.]*multiple[^.]*timed[^.]*pictures[^.]*prefer[^.]*timeline/i);
    expect(routes).toMatch(/simple[^.]*direct edit/i);
    const finished = skill.split('## Finished video')[1]?.split('## Production routes')[0] ?? '';
    expect(finished).toMatch(/before asking for sample approval[^.]*already requested[^.]*effects/i);
    expect(finished).toMatch(/do not ask[^.]*again/i);
  });

  it('checks the representative exported sample against spoken cutaways and caption layout before approval, within existing rework limits', () => {
    const skill = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const finished = skill.split('## Finished video')[1]?.split('## Production routes')[0] ?? '';
    expect(finished).toMatch(/before asking for sample approval[^.]*delivered frames/i);
    expect(finished).toMatch(/cutaways[^.]*spoken[^.]*caption[^.]*safe[^.]*pace/i);
    expect(finished).toMatch(/if[^.]*frames[^.]*miss[^.]*extract[^.]*only[^.]*missing/i);
    expect(finished).toMatch(/existing rework limit/i);
    expect(finished).not.toMatch(/(?:at least|minimum)\s+\d+\s+(?:cutaways|cuts|shots)/i);
  });

  it('reuses suitable licensed material before requesting a music source or permission on either production route', () => {
    const audio = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/audio.md'), 'utf8').replace(/\s+/g, ' ');
    const music = audio.split('## Music')[1]?.split('## Narration')[0] ?? '';
    expect(music).toMatch(/ordinary[^.]*non-ad[^.]*(?:reuse|start with)[^.]*suitable licensed track/i);
    expect(music).toMatch(/no suitable track[^.]*ask for a source or permission[^.]*supported configured option/i);
    expect(music).toMatch(/short ads[^.]*bed[^.]*licensed track the user supplies/i);
    expect(music).toMatch(/short voice-over[^.]*configured speech service[^.]*user's spending authority/i);
    expect(music).toMatch(/name its source and license[^.]*assets\.json/i);
    expect(music).not.toMatch(/stock\.(?:search|import)|music_capabilities|credits_per_second/);
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const routes = guide.split('## Production routes')[1]?.split('\n## ')[0] ?? '';
    expect(routes).toMatch(/(?:both|either) route[^.]*audio\.md/i);
  });

  // 2026-11-17: a request to cut the user's uploaded footage arrived with a task brief whose
  // sources list was empty. VideoStudio wrote the script, recorded narration and tested the edit on
  // synthetic footage for 40 tool calls before saying the footage never arrived.
  it('asks for the user\'s footage before any other work when none arrived', () => {
    const material = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8').split('## 2. Material')[1]?.split('## Material fallback')[0] ?? '';
    expect(material).toContain("When the request works on the user's own footage, such as a video they say they uploaded to cut, adapt or subtitle, and no video came with it (a task brief whose `sources` list is empty brings none), ask for it before doing anything else: say in one sentence that the footage did not arrive and ask them to add it again. Do not write the script, record narration or test the edit on stand-in footage while you wait.");
  });

  // Owner decision (27.55, 2026-11-14): private details in a recording are the user's to hide.
  // The explainer guide still said to blur them; on 2026-11-20 three of four tutorials blurred
  // the wrong place or nothing, and the reply said the notification was hidden.
  it('leaves private details in a recording to the user, and names in the reply only what the delivered frames show', () => {
    const explainer = fs.readFileSync(path.join(packageDir, 'skills/video-craft/references/explainer.md'), 'utf8').replace(/\s+/g, ' ');
    expect(explainer).toContain('Private details in a recording, such as a phone number or a name in a notification, stay as recorded: the user hides them. Say in your reply where they show, by time, and do not blur or cut them yourself.');
    for (const { file, text } of modelText.filter((item) => item.file.endsWith('.md'))) expect(text, file).not.toMatch(/boxblur|Blur tokens/);
    const deliver = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8').split('## 5. Deliver')[1]?.split('## When to stop')[0] ?? '';
    expect(deliver).toContain('Compare those frames with the current request before replying. Name in the reply only changes the delivered frames show; a change you cannot see there did not reach the video.');
    expect(deliver).toMatch(/pass the user's requested length if known for either path/);
    expect(deliver).toMatch(/decide whether to keep or recut an off-target version/);
    expect(deliver).toContain('- the video link, as `reply_link` from delivery;');
  });

  it('passes the quality validator with no extreme red flags', () => {
    const report = validateAgentSpec({ agentJson: agent });
    expect(report.violations.filter((violation) => violation.level === 'EXTREME')).toEqual([]);
  });

  it('declares the contract this App speaks, and an App version that exists', () => {
    expect(agent.video_studio_contract).toBe(VIDEO_STUDIO_TOOL_CONTRACT);
    const appVersion = JSON.parse(fs.readFileSync(path.join(pcRoot, 'package.json'), 'utf8')).version as string;
    expect(compareVersions(agent.min_app_version, appVersion)).toBeLessThanOrEqual(0);
  });

  it('asks for only what a seller has to say', () => {
    expect(agent.inputs.map((input: { id: string }) => input.id)).toEqual(['topic']);
  });

  it('declares exactly the skills it ships', () => {
    const shipped = fs.readdirSync(path.join(packageDir, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(packageDir, 'skills', entry.name, 'SKILL.md')))
      .map((entry) => entry.name);
    expect([...agent.skill_list].sort()).toEqual([...shipped].sort());
  });

  it('links only to references that exist', () => {
    const broken = skillFiles.flatMap((file) => {
      const links = [...fs.readFileSync(file, 'utf8').matchAll(/\]\((references\/[^)#\s]+)/g)].map((match) => match[1]);
      return links.filter((link) => !fs.existsSync(path.join(path.dirname(file), link)))
        .map((link) => `${path.relative(packageDir, file)} -> ${link}`);
    });
    expect(broken).toEqual([]);
  });

  it('ships the animation library a page refers to', () => {
    const vendor = fs.readFileSync(path.join(packageDir, 'skills', 'video-studio', 'assets', 'vendor', 'gsap.min.js'), 'utf8');
    for (const api of ['timeline', 'totalTime', 'totalDuration', 'timeScale']) expect(vendor).toContain(api);
    const timeline = fs.readFileSync(path.join(packageDir, 'skills', 'video-studio', 'references', 'timeline.md'), 'utf8');
    expect(timeline).toContain('assets/vendor/gsap.min.js');
  });

  it('ships the screen demo helper with every step its reference shows', () => {
    const helper = fs.readFileSync(path.join(packageDir, 'skills', 'video-studio', 'assets', 'vendor', 'screen-demo.js'), 'utf8');
    const interfaceGuide = fs.readFileSync(path.join(packageDir, 'skills', 'video-studio', 'references', 'interface.md'), 'utf8');
    expect(interfaceGuide).toContain('./assets/vendor/screen-demo.js');
    const start = interfaceGuide.indexOf("ScreenDemo('[data-scene-id");
    const example = interfaceGuide.slice(start, interfaceGuide.indexOf('```', start));
    const steps = [...example.matchAll(/^\s*\.([a-z]+)\(/gm)].map((match) => match[1]);
    expect(steps.length).toBeGreaterThan(3);
    for (const step of steps) expect(helper).toContain(`Demo.prototype.${step} = function`);
    // A page renders offline and frame by frame: no network, no clock.
    expect(helper).not.toMatch(/\bfetch\(|XMLHttpRequest|https?:\/\/(?!www\.w3\.org)|setTimeout|setInterval|Date\.now|requestAnimationFrame/);
    const productSource = fs.readFileSync(path.join(packageDir, 'skills', 'video-craft', 'references', 'product-source.md'), 'utf8');
    expect(productSource).toContain('`screen-demo.js`');
  });

  it('routes realistic 3D materials before scripting, with local-only fallback and a final pixel review', () => {
    const read = (file: string) => fs.readFileSync(path.join(packageDir, 'skills/video-studio', file), 'utf8');
    const skill = read('SKILL.md');
    const materials = skill.split('## 2. Material')[1].split('## 3. Make')[0];
    expect(materials).toContain('](references/blender.md)');
    expect(materials).toContain('3D model');
    const guide = read('references/blender.md');
    const plan = guide.split('## Steps')[0];
    expect(plan).toMatch(/stock\.search[^#]*hdri[^#]*texture/i);
    expect(plan).toMatch(/offline/i);
    expect(plan).toMatch(/procedural/i);
    expect(guide).toContain('kit.contact(');
    expect(guide).toContain('review.png');
    expect(skill.split('## 5. Deliver')[1]).toMatch(/3D[^.]*contact[^.]*background/i);
  });

  it('draws an open request by default, and says in one place what is generated instead', () => {
    const read = (file: string) => fs.readFileSync(path.join(packageDir, 'skills/video-studio', file), 'utf8');
    const materials = read('SKILL.md').split('## 2. Material')[1].split('## Material fallback')[0].replace(/\s+/g, ' ');
    const rule = materials.split('Draw by default.')[1].split('Stock never stands in')[0];
    expect(rule).toContain('need:"graphics"');
    for (const generated of [/user asks for them/, /picks a video model/, /lifelike or filmed/, /acting out a story/, /real product in use/]) expect(rule).toMatch(generated);
    expect(read('references/direction.md')).toContain('`motion` only where [Material](../SKILL.md#2-material)');
  });

  it('limits Blender preview and render repairs for a shot to a first check plus two repairs, as delivery is', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/blender.md'), 'utf8');
    const steps = guide.split('## Steps')[1].split('## Visual review')[0];
    expect(steps).toMatch(/repairs for a shot[^.]*first\s+check\s+plus\s+at\s+most\s+two\s+repairs[^.]*still\s+fails[^.]*kept/i);
    // An open-ended "until it is right" loop would contradict the limit.
    expect(steps).not.toMatch(/\buntil the framing/i);
  });

  it('guides 3D scenes with the three.js release it ships, mapped the way the page check resolves it', async () => {
    const { extractModuleScriptRefs, parseHtmlStructure } = await import('../../../src/main/features/video_studio_html_check');
    const kit = path.join(packageDir, 'skills/video-studio/assets/vendor/three');
    const record = JSON.parse(fs.readFileSync(path.join(kit, 'orkas-vendor.json'), 'utf8'));
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/three.md'), 'utf8');
    const skill = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    expect(skill.split('## 3. Make')[1].split('## 4.')[0]).toContain('](references/three.md)');
    // The model writes code for the release the guide names, so it must be the one shipped.
    expect(guide).toContain(`three.js r${record.revision} (${record.version})`);
    const html = /```html\n([\s\S]*?)\n```/.exec(guide)![1];
    const structure = parseHtmlStructure(html);
    const importmap = structure.tags.find((tag) => tag.tagName === 'script' && tag.attrs.type === 'importmap');
    expect(JSON.parse(importmap!.rawText!).imports).toEqual(record.importmap);
    const modules = extractModuleScriptRefs(structure);
    expect(modules.unresolved).toEqual([]);
    expect(modules.importmapErrors).toEqual([]);
    for (const { ref } of modules.refs) {
      expect(fs.existsSync(path.join(kit, ref.replace('./assets/vendor/three/', ''))), ref).toBe(true);
    }
    // Every addon the guide lists is in the kit.
    const addons = guide.split('Addons under `three/addons/`:')[1].split('Nothing else')[0];
    const named = [...addons.matchAll(/`([\w/.]+\.js)`/g)].map((match) => match[1]);
    const passes = [...addons.split('`postprocessing/`')[1].matchAll(/`(\w+)`/g)].map((match) => `postprocessing/${match[1]}.js`);
    expect(named.length + passes.length).toBeGreaterThan(10);
    for (const file of [...named, ...passes]) expect(record.files[`addons/${file}`], file).toBeTruthy();
    const manifest = parseVideoManifest({
      schema_version: 3,
      id: 'main',
      label: 'Turn',
      canvas: { width: 1080, height: 1920, fps: 30 },
      scenes: [{ id: 'turn', duration: 3, text: { headline: { value: 'Made to last' } } }],
    }).manifest!;
    expect(compileVideoPage({ html, manifest, product: null, baseHref: 'file:///example/videos/main/' }).issues).toEqual([]);
  });

  it('teaches a page where restyling one scene leaves every other scene as rendered', () => {
    const reference = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/timeline.md'), 'utf8');
    const blocks = [...reference.matchAll(/```(json|html)\n([\s\S]*?)\n```/g)];
    const examples = blocks.filter((block) => block[1] === 'json').map((block) => JSON.parse(block[2]));
    const manifest = parseVideoManifest(examples.find((value) => value.schema_version === 4)).manifest!;
    const product = examples.find((value) => Array.isArray(value.facts));
    const page = blocks.find((block) => block[1] === 'html')![2];
    const compile = (html: string) => {
      const compiled = compileVideoPage({ html, manifest, product, baseHref: 'file:///example/videos/main/' });
      expect(compiled.issues).toEqual([]);
      return compiled;
    };
    const before = compile(page);
    // One edit per scene, to the size of words only that scene shows.
    const edits = { hook: ['font-size: 72px', 'font-size: 80px'], price: ['font-size: 120px', 'font-size: 96px'] };
    expect(Object.keys(edits)).toEqual(manifest.scenes.map((scene) => scene.id));
    for (const [id, [from, to]] of Object.entries(edits)) {
      expect(page.split(from)).toHaveLength(2);
      const after = compile(page.replace(from, to));
      expect(after.shared).toBe(before.shared);
      const changed = Object.keys(before.scenes)
        .filter((scene) => JSON.stringify(after.scenes[scene]) !== JSON.stringify(before.scenes[scene]));
      expect(changed).toEqual([id]);
      // A style element reaches the whole page, so one inside a scene must name that scene:
      // otherwise it also restyles scenes whose finished pictures are kept.
      const own = [...before.scenes[id].subtree.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('');
      let depth = 0;
      let outer = '';
      for (const char of own) {
        if (char === '}') depth -= 1;
        if (depth === 0) outer += char;
        if (char === '{') depth += 1;
      }
      const selectors = outer.split(/[{}]+/).map((selector) => selector.trim()).filter(Boolean);
      expect(selectors.length).toBeGreaterThan(0);
      for (const selector of selectors.flatMap((list) => list.split(','))) {
        expect(selector.trim().startsWith(`[data-scene-id="${id}"]`), selector).toBe(true);
      }
    }
  });

  it('ends source discovery when the supplied files resolve and searches only for gaps', () => {
    const start = agent.workflow.split('### 2. Brief')[0];
    expect(start).toMatch(/probe user references[^.]*then exact [^.]*paths/i);
    expect(start).toMatch(/(?:do not|never) list (?:folders|directories)[^.]*all inputs resolve/i);
    expect(start).toMatch(/(?:gaps|missing inputs)[^.]*`assets\.json` before targeted search/i);
    expect(start).toMatch(/`video\.status` only if [^.]*production [^.]*unclear/i);
  });

  it('keeps unrelated saved changes when the user chooses the current canvas for a local edit', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/SKILL.md'), 'utf8');
    const edit = guide.split(/\n\s*\n/).find(p => /explicit[^.]*local edit[^.]*current canvas/i.test(p)) ?? '';
    expect(edit).toMatch(/(?:keep|preserve)[^.]*else[^.]*saved/i);
    expect(edit).toMatch(/(?:do not|don't) ask[^.]*confirm[^.]*just because[^.]*earlier chat/i);
    expect(edit).toMatch(/standing requirements[^.]*locks[^.]*approvals/i);
  });

  it('takes original page motion from an internal design through to frame review without another stop', () => {
    const guide = (file: string) => fs.readFileSync(path.join(packageDir, 'skills', file), 'utf8').replace(/\s+/g, ' ');
    const root = guide('video-studio/SKILL.md');
    const make = root.split('## 3. Make')[1].split('## 4. Check')[0];
    const check = root.split('## 4. Check')[1].split('## 5. Deliver')[0];
    // Read the file linked from Make, not a design guide that the author never encounters.
    const link = make.match(/\]\((references\/motion-design\.md)\)/);
    expect(link, 'page authoring must reach the motion brief').toBeTruthy();
    const design = guide('video-studio/' + link![1]);
    // The production tree and format guide were both leading with the manifest and HTML.
    expect(root).toMatch(/videos\/main\/SPEC\.md.*?videos\/main\/manifest\.json.*?videos\/main\/index\.html/);
    const format = guide('video-studio/references/timeline.md').split('## manifest.json')[0];
    expect(format).toMatch(/original .*?motion.*?SPEC\.md.*?manifest\.json.*?index\.html/i);
    expect(make).toMatch(/after .*?(?:approval|review|confirmation).*?before .*?page.*?SPEC\.md/i);
    expect(make).toMatch(/(?:original|custom).*?motion/i);
    expect(make).toMatch(/(?:skip|omit|no .*?needed).*?(?:trim|caption|cut)/i);
    expect(design).toMatch(/(?:internal|private).*?(?:no|without).*?(?:approval|confirmation)/i);
    expect(design).toMatch(/(?:size|dimensions).*?scale.*?(?:duration|timing).*?easing/i);
    expect(design).toMatch(/(?:phrase|word).*?(?:contact|trigger).*?response/i);
    expect(design).toMatch(/(?:revise|update).*?affected.*?lock/i);
    expect(check).toMatch(/SPEC\.md.*?(?:frames|times)/i);
    expect(check).toMatch(/Direct cuts.*?video\.ship/);
    expect(check).toContain('SRT or VTT');
    expect(check).toContain('12 `times`');
    expect(check).toMatch(/`source_path`.*`reference\.inspect`.*original reference.*replacement footage/i);
    expect(check).toMatch(/checks before `video\.render` and `video\.ship`/i);
    expect(root).toMatch(/a generated shot is still wrong after 2 retries/i);
    expect(root).toMatch(/existing rework limit/i);
    expect(check).toMatch(/advisory/i);
    for (const source of [root, guide('frontend-design/SKILL.md'), guide('design-system-importer/SKILL.md')]) {
      expect(source).not.toMatch(/do not write a design document|straight into .*?CSS/i);
    }
    expect(agent.workflow).not.toContain('SPEC.md');
  });

  it('demonstrates distinct motion and check times within one spoken line before page authoring', () => {
    const read = (file: string) => fs.readFileSync(path.join(packageDir, 'skills/video-studio', file), 'utf8');
    const make = read('SKILL.md').split('## 3. Make')[1].split('## 4. Check')[0];
    expect(make).toMatch(/SPEC\.md[^\n]*scale[^\n]*easing[^\n]*(?:phrase|word|beat)/i);
    // A walkthrough author may open the interface guide directly, skipping the general brief.
    expect(make).toContain('references/interface.md');
    const design = read('references/interface.md').split('### Seekable interface actions')[0];
    expect(design).toMatch(/SPEC\.md[\s\S]*?one line per (?:visible )?(?:change|action)/i);
    // The example teaches by timing visible states. It must not supply an animation implementation.
    const example = design.match(/```text\n([\s\S]+?)\n```/)?.[1] ?? '';
    const times = [...example.matchAll(/^(\d+\.\d+)s\s+(.+)$/gm)];
    const at = (action: RegExp) => Number(times.find(([, , text]) => action.test(text))?.[1]);
    expect(at(/move|travel/i)).toBeLessThan(at(/contact/i));
    expect(at(/contact/i)).toBeLessThan(at(/open|expand/i));
    expect(at(/open|expand/i)).toBeLessThan(at(/highlight/i));
    expect(example).not.toMatch(/function |=>|gsap\./);
  });

  it('replays the installed pointer and typing example at arbitrary preview times', () => {
    const guide = fs.readFileSync(path.join(packageDir, 'skills/video-studio/references/interface.md'), 'utf8');
    const code = guide.split('### Seekable interface actions')[1]?.split('```js')[1]?.split('```')[0];
    expect(code).toBeTruthy();
    // Use the actual snippet. A contact frame must also work before any earlier frame has played.
    const sample = runInNewContext(code + '\n({pointerAt, typedAt})', {}, { timeout: 500 });
    const pointer = (t: number) => sample.pointerAt(t, 1, 2, [10, 30], [70, 50]);
    expect(pointer(2)).toMatchObject({ x: 70, y: 50, pressed: true, reached: true });
    expect(pointer(1.5)).toMatchObject({ x: 40, y: 40, pressed: false, reached: false });
    expect(pointer(0)).toMatchObject({ x: 10, y: 30, reached: false });
    expect(pointer(3)).toMatchObject({ x: 70, y: 50, pressed: false, reached: true });
    const typed = (t: number) => sample.typedAt(t, 2, 4, '查找📁表');
    expect([4, 2, 3.5, 1, 3].map(typed)).toEqual(['查找📁表', '', '查找📁', '', '查找']);
  });

  it('connects a page-built walkthrough from the brief to the spoken cues and final-file review', () => {
    const guide = (file: string) => fs.readFileSync(path.join(packageDir, 'skills', file), 'utf8').replace(/\s+/g, ' ');
    const studio = guide('video-studio/SKILL.md');
    const direction = guide('video-studio/references/direction.md').split('### Interface walkthroughs')[1]?.split('## Framing')[0] ?? '';
    const interfaceGuide = guide('video-studio/references/interface.md');
    const plan = guide('video-craft/references/explainer.md').split('## Plan')[1].split('## Show it')[0];
    const source = guide('video-craft/references/product-source.md').split('## What the page is for')[0];
    expect(studio.split('## 3. Make')[0]).toContain('references/direction.md#interface-walkthroughs');
    expect(direction).toMatch(/group[^.]*task[^.]*narration/i);
    expect(direction).toMatch(/(?:revision|edit).*affected cues.*joins/i);
    expect(direction).toMatch(/`start`.*`action`.*`end`.*`accept`/);
    expect(plan).toMatch(/same (?:screen|interface).*spoken cue/i);
    expect(source).toMatch(/source code.*(?:icons|logo).*controls/i);
    expect(interfaceGuide).toMatch(/manifest\.json.*(?:shot|scene) ID.*(?:cue|timing)/i);
    expect(interfaceGuide).toMatch(/(?:previous|prior|preceding).*state.*(?:scroll|selection)/i);
    expect(interfaceGuide).toMatch(/(?:pointer|cursor).*target.*same coordinate/i);
    expect(interfaceGuide).toMatch(/result on its spoken cue.*comparison when named/i);
    expect(interfaceGuide).toMatch(/(?:source|recording) already shows both.*without altering/i);
    const check = studio.split('## 4. Check')[1].split('## 5. Deliver')[0];
    expect(check).toMatch(/video\.sheet.*`times`.*(?:press|contact).*response/i);
    expect(check).toMatch(/(?:early|premature).*phone size/i);
    expect(studio.split('## 5. Deliver')[1]).toMatch(/(?:walkthrough|interface).*export.*(?:cue|moment)/i);
  });

  it('names only operations the tool has', () => {
    const ops = new Set(toolOps());
    const unknown = modelText.flatMap(({ file, text }) => (
      [...text.matchAll(/\b(?:video|reference|product|speech)\.[a-z_]+\b/g)]
        .map((match) => match[0])
        .filter((name) => !ops.has(name) && !/^(?:video|product)\.(?:json|mp4|html|md)$/.test(name))
        .map((name) => `${file}: ${name}`)
    ));
    expect(unknown).toEqual([]);
  });

  it('holds no instruction from the retired plan and gate flow', () => {
    const retired = /composition\.[a-z_]+\b|production\.(?:status|edit|approve_plan|approve_generation|segment_qa)|stage-(?:plan|assemble|compose|generate|consistency)|gate-control|video-router|composition-design-review|plan\.json|composition-manifest|production_plan_path|production_segment_id|narration_segment_index|approve_(?:plan|draft|generation)|\bGate [A-D]\b/;
    const stale = modelText.filter(({ text }) => retired.test(text)).map(({ file, text }) => `${file}: ${retired.exec(text)?.[0]}`);
    expect(stale).toEqual([]);
  });
});
