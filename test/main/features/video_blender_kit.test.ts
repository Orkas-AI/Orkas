/**
 * The Blender scene kit with a real Blender: a scene script that uses each kind of thing the
 * guide teaches (studio, primitives, an SVG logo, an imported model, 3D text, a turntable and
 * a camera move) previews as stills, renders a clip ffmpeg can read, resumes without
 * re-rendering, and fails loudly on a script error; a Poly Haven style sky and texture folder light
 * and paint a shot, and a user's .blend model comes in turned and standing without its own camera
 * and lights. Opt in with the Blender to use:
 *   ORKAS_TEST_BLENDER=/Applications/Blender.app/Contents/MacOS/Blender node scripts/run-tests.mjs run test/main/features/video_blender_kit.test.ts
 */
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { blenderKitSources, provideBlenderKit } from '../../../src/main/features/video_blender';
import { bundledFfmpegPaths } from '../../../src/main/util/bundled-runtime';

const BLENDER = process.env.ORKAS_TEST_BLENDER || '';

it('resumes only unchanged shot inputs and keeps frames for other shots with the same prefix', () => {
  const kit = path.resolve(__dirname, '../../../resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/assets/blender/kit');
  const python = process.env.ORKAS_TEST_PYTHON || path.resolve(__dirname, '../../../../venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  // Exercise the actual kit's import, cache and cleanup boundaries without a GPU or Blender.
  const result = spawnSync(python, ['-B', '-c', `
from pathlib import Path
import json, sys, tempfile
from types import SimpleNamespace as NS
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
sys.modules["bpy"] = NS(app=NS(version_string="test"), data=NS(objects=[], images=[]))
sys.modules["mathutils"] = NS(Vector=tuple)
import orkas_kit as kit

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    model, script = root / "box.obj", root / "hero.py"
    script.write_bytes(b"shot")
    scene = NS(render=NS(resolution_x=16, resolution_y=16, fps=12, image_settings=NS()),
               frame_start=1, frame_end=1, frame_set=lambda _: None)
    args = NS(out=None, samples=1, scale=100, no_optimize=False)
    kit._IMPORTERS[".obj"] = lambda _: None
    kit._gather = kit._review_sheet = kit._review_hints = lambda *a: None
    kit._say = lambda **kw: None
    kit._save_frame = lambda scene, target: Path(target).write_bytes(model.read_bytes())
    def encode(cmd, **kwargs):
        Path(cmd[-1]).touch()
        return NS(returncode=0)
    def render(content):
        model.write_bytes(content)
        kit._state.clear()
        kit._state.update(scene=scene, script=str(script), production=tmp, stem="hero")
        kit.model("box.obj")
        return kit._render(scene, args, "test")["rendered"]
    sibling = root / "blender/frames/hero-detail-0123456789/00001.png"
    sibling.parent.mkdir(parents=True)
    sibling.touch()
    with patch.object(kit.shutil, "which", return_value="ffmpeg"), patch.object(kit.subprocess, "run", encode):
        print(json.dumps([render(b"aaa"), render(b"aaa"), render(b"bbb"), sibling.exists()]))
`, kit], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([1, 0, 1, true]);
});

const KIT_DIR = path.resolve(__dirname, '../../../resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/assets/blender/kit');
const PYTHON = process.env.ORKAS_TEST_PYTHON || path.resolve(__dirname, '../../../../venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

// The real kit's render path without Blender: frames and the clip are files whose bytes say what
// went into them, so a re-encode, a stale clip or a lost frame shows in the result.
const RENDER_STAND_IN = `
from pathlib import Path
import hashlib, json, sys
from types import SimpleNamespace as NS
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
sys.modules["bpy"] = NS(app=NS(version_string="test"), data=NS(objects=[], images=[]))
sys.modules["mathutils"] = NS(Vector=tuple)
import orkas_kit as kit

root = Path(sys.argv[2])
script, clip = root / "blender" / "hero.py", root / "media" / "blender" / "hero.mp4"
record, frames = root / "blender" / "hero.render.json", root / "blender" / "frames"
script.parent.mkdir(parents=True, exist_ok=True)
script.write_bytes(b"shot")
scene = NS(render=NS(resolution_x=16, resolution_y=16, fps=12, image_settings=NS()),
           frame_start=1, frame_end=3, frame_set=lambda _: None)
kit._review_sheet = kit._review_hints = lambda *a: None
kit._say = lambda **kw: None
save = kit._save_frame = lambda scene, target: Path(target).write_bytes(script.read_bytes() + Path(target).name.encode())
encoded = []
def encode(cmd, **kwargs):
    folder = Path(cmd[cmd.index("-i") + 1]).parent
    Path(cmd[-1]).write_bytes(b"|".join(p.read_bytes() for p in sorted(folder.glob("*.png"))))
    encoded.append(folder.name)
    return NS(returncode=0, stderr="")
encoder = encode
def render(out=None):
    kit._state.clear()
    kit._state.update(scene=scene, script=str(script), production=str(root), stem="hero")
    with patch.object(kit.shutil, "which", return_value="ffmpeg"), \\
            patch.object(kit.subprocess, "run", lambda *a, **k: encoder(*a, **k)):
        return kit._render(scene, NS(out=out, samples=1, scale=100, no_optimize=False), "test")["rendered"]
def folders():
    return sorted(p.name for p in frames.iterdir()) if frames.is_dir() else []
def pngs():
    return [len(list(p.glob("*.png"))) for p in sorted(frames.glob("hero-*")) if p.name.count("-") == 1]
def saved():
    return json.loads(record.read_text()) if record.is_file() else None
`;

function renderStandIn(scenario: string): any {
  const production = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-blender-record-'));
  try {
    const result = spawnSync(PYTHON, ['-B', '-c', RENDER_STAND_IN + scenario, KIT_DIR, production], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(production, { recursive: true, force: true });
  }
}

describe('a finished Blender clip keeps a record instead of its frames', () => {
  it('deletes the shot frames after the encode, records the clip and skips an identical render', () => {
    const out = renderStandIn(`
stale = frames / "hero-abcdef0123"
stale.mkdir(parents=True)
(stale / "00001.png").touch()
sibling = frames / "hero-detail-0123456789"
sibling.mkdir()
(sibling / "00001.png").touch()
first = render()
after_first, record_first = folders(), saved()
before, mtime = clip.read_bytes(), clip.stat().st_mtime_ns
second = render()
print(json.dumps(dict(first=first, second=second, after_first=after_first, after_second=folders(),
    record=record_first, clip_sha=hashlib.sha256(clip.read_bytes()).hexdigest(),
    unchanged=clip.read_bytes() == before and clip.stat().st_mtime_ns == mtime, encodes=len(encoded))))
`);
    expect(out).toMatchObject({ first: 3, second: 0, unchanged: true, encodes: 1 });
    // Only this shot's frames go, the old signature's included; another shot's stay.
    expect(out.after_first).toEqual(['hero-detail-0123456789']);
    expect(out.after_second).toEqual(['hero-detail-0123456789']);
    expect(out.record).toMatchObject({ clip: 'media/blender/hero.mp4', sha256: out.clip_sha });
    expect(out.record.signature).toMatch(/^[0-9a-f]{10}$/);
  });

  it('renders again when the shot, its clip, its record or the output changes', () => {
    const out = renderStandIn(`
results = dict(first=render())
script.write_bytes(b"changed shot")
results["script"] = render()
clip.write_bytes(b"edited elsewhere")
results["clip_changed"] = render()
clip.unlink()
results["clip_missing"] = render()
record.write_text("{not json")
results["record_corrupt"] = render()
record.write_text(json.dumps(["not", "a", "record"]))
results["record_wrong_shape"] = render()
record.unlink()
results["record_missing"] = render()
results["other_out"] = render("media/blender/hero-wide.mp4")
results["same_out"] = render("media/blender/hero-wide.mp4")
results["frames_left"] = folders()
print(json.dumps(results))
`);
    expect(out).toEqual({
      first: 3, script: 3, clip_changed: 3, clip_missing: 3, record_corrupt: 3, record_wrong_shape: 3,
      record_missing: 3, other_out: 3, same_out: 0, frames_left: [],
    });
  });

  it('keeps the frames of a stopped render or failed encode and continues from them', () => {
    const out = renderStandIn(`
class Stopped(Exception):
    pass
written = []
def stop_after_one(scene, target):
    if written:
        raise Stopped()
    written.append(target)
    save(scene, target)
kit._save_frame = stop_after_one
try:
    render()
except Stopped:
    pass
stopped = dict(pngs=pngs(), record=saved())
kit._save_frame = save
resumed = render()
done = dict(folders=folders(), record=saved())
script.write_bytes(b"next take")
encoder = lambda cmd, **kwargs: NS(returncode=1, stderr="no space left")
try:
    render()
    failed = "rendered"
except kit.KitError as error:
    failed = dict(pngs=pngs(), record=saved())
encoder = encode
retried = render()
print(json.dumps(dict(stopped=stopped, resumed=resumed, done=done, failed=failed, retried=retried,
    after_retry=folders(), final=saved(), clip=clip.read_bytes().decode())))
`);
    expect(out.stopped).toEqual({ pngs: [1], record: null });
    expect(out.resumed).toBe(2);
    expect(out.done.folders).toEqual([]);
    expect(out.done.record).not.toBeNull();
    // A failed encode keeps every frame and the last finished take's record.
    expect(out.failed).toEqual({ pngs: [3], record: out.done.record });
    expect(out.retried).toBe(0);
    expect(out.after_retry).toEqual([]);
    expect(out.final.signature).not.toBe(out.done.record.signature);
    expect(out.clip).toBe('next take00001.png|next take00002.png|next take00003.png');
  });

  it.skipIf(process.platform === 'win32')('never deletes through a link out of the production\'s blender/frames', () => {
    const out = renderStandIn(`
import os, shutil, tempfile
outside = [Path(tempfile.mkdtemp()), Path(tempfile.mkdtemp())]
try:
    for place in outside:
        (place / "keep.txt").write_text("user file")
    render()
    shot = "hero-" + saved()["signature"]
    clip.unlink()
    os.symlink(outside[0], frames / shot)
    linked_shot = render()
    shutil.rmtree(frames)
    clip.unlink()
    os.symlink(outside[1], frames)
    linked_root = render()
    print(json.dumps(dict(linked_shot=linked_shot, linked_root=linked_root,
        kept=[sorted(p.relative_to(place).as_posix() for p in place.rglob("*")) for place in outside])))
finally:
    for place in outside:
        shutil.rmtree(place, ignore_errors=True)
`);
    expect(out.linked_shot).toBe(3);
    expect(out.linked_root).toBe(3);
    expect(out.kept[0]).toEqual(['00001.png', '00002.png', '00003.png', 'keep.txt']);
    expect(out.kept[1]).toEqual(expect.arrayContaining(['keep.txt', expect.stringMatching(/^hero-[0-9a-f]{10}\/00003\.png$/)]));
  });
});

// One `--render` of a shot whose declared contact misses on every checked frame, as a turntable
// with an uneven base can, in its own process like each Blender run. Prints the kit's error.
const REFUSED_RENDER = `
from pathlib import Path
import json, sys
from types import SimpleNamespace as NS
sys.path.insert(0, sys.argv[1])
sys.modules["bpy"] = NS(app=NS(version_string="test"), data=NS(objects=[], images=[]))
sys.modules["mathutils"] = NS(Vector=tuple)
import orkas_kit as kit

root, stem = Path(sys.argv[2]), sys.argv[3]
(root / "blender").mkdir(exist_ok=True)
scene = NS(camera=object(), frame_start=1, frame_end=12, frame_set=lambda _: None, render=NS(film_transparent=False))
args = NS(stills=None, render=True, review_assets=False, engine=None, samples=None, no_optimize=True,
          no_blend=True, out=None, scale=None)
kit._state.update(scene=scene, args=args, script=str(root / "blender" / (stem + ".py")), production=str(root),
                  stem=stem, engine="eevee", world="#101114")
kit._say = lambda **kw: None
kit._engine = lambda *a: "TEST"
kit._check_contacts = lambda scene: kit._state["warnings"].append(dict(issue="floating", move_z_m=-0.05))
kit._render = lambda *a: sys.exit("rendered past a failed check")
kit.contact(NS(name="cup"), NS(name="table"))
try:
    kit.finish(optimize_static=False)
    print(json.dumps(None))
except kit.KitError as error:
    print(json.dumps(str(error)))
`;

describe('refused Blender renders follow the repair limit', () => {
  const OPEN = "Declared contact or sky check failed. Add move_z_m to the subject's world Z (negative lowers it), "
    + 'check horizontal overlap and sky visibility, then preview again.';
  let production = '';
  beforeAll(() => { production = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-blender-refused-')); });
  afterAll(() => { if (production) fs.rmSync(production, { recursive: true, force: true }); });

  function refuse(token: string | null, stem = 'hero'): string {
    const env = { ...process.env };
    delete env.ORKAS_RUN_TOKEN;
    if (token !== null) env.ORKAS_RUN_TOKEN = token;
    const result = spawnSync(PYTHON, ['-B', '-c', REFUSED_RENDER, KIT_DIR, production, stem], { encoding: 'utf8', env });
    expect(result.status, result.stderr).toBe(0);
    const message = JSON.parse(result.stdout);
    expect(message).toMatch(/^Declared contact or sky check failed\. /);
    return message;
  }
  function expectStop(message: string) {
    expect(message).not.toMatch(/preview again/i);
    expect(message).toMatch(/repair limit/i);
    expect(message).toMatch(/first check plus two repairs/i);
    expect(message).toMatch(/not change or render it again in this run/i);
    expect(message).toMatch(/what still fails/i);
    expect(message).toMatch(/what you kept/i);
  }

  it('keeps the repair advice for a first check and two repairs, then stops for the rest of the run', () => {
    const run = 'run-1f6c';
    expect(refuse(run)).toBe(OPEN);
    expect(refuse(run)).toBe(OPEN);
    expectStop(refuse(run));
    expectStop(refuse(run));
    // Each shot has its own limit, and a new run starts again at one.
    expect(refuse(run, 'detail')).toBe(OPEN);
    expect(refuse('run-77a0')).toBe(OPEN);
    expect(refuse('run-77a0')).toBe(OPEN);
    expectStop(refuse('run-77a0'));
  });

  it('keeps the open repair advice for a manual run without a run token', () => {
    for (let attempt = 0; attempt < 4; attempt += 1) expect(refuse(null)).toBe(OPEN);
    expect(refuse('')).toBe(OPEN);
  });
});

const SCENE = `import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "kit"))
import orkas_kit as kit
import bpy

kit.begin(seconds=0.5, fps=12, size=(320, 180))
kit.studio("soft")
bpy.ops.mesh.primitive_cube_add(size=0.6, location=(0, 0, 0.3))
cube = bpy.context.object
kit.paint(cube, kit.material("#1f6feb", roughness=0.3, coat=1.0))
kit.turntable(cube, turns=0.25)
kit.svg("media/mark.svg", size=0.5, at=(-1, 0, 0), mat=kit.metal("#cccccc"))
kit.model("media/box.obj", size=0.4, at=(1, 0, 0))
kit.text("Orkas 3D", size=0.2, at=(0, -0.5, 1.0))
cam = kit.camera(at=(0, -5, 1.5), look_at=(0, 0, 0.4), lens=40)
kit.orbit(cam, degrees=15)
kit.finish()
`;

const MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M10 10 H90 V90 H10 Z M30 30 V70 H70 V30 Z" fill="#000"/></svg>';
const BOX = ['v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0', 'v 0 0 1', 'v 1 0 1', 'v 1 1 1', 'v 0 1 1',
  'f 1 2 3 4', 'f 5 8 7 6', 'f 1 5 6 2', 'f 2 6 7 3', 'f 3 7 8 4', 'f 4 8 5 1'].join('\n');

// Writes what a user or a Poly Haven import would bring: texture images named by role, and a
// .blend holding a tall cylinder, its own camera and light, and a texture image that is not there.
const MAKE_INPUTS = `import bpy, os, sys
root = sys.argv[sys.argv.index("--") + 1]
os.makedirs(os.path.join(root, "media", "oak"), exist_ok=True)
for role, shade in (("diff", 0.6), ("rough", 0.5), ("nor_gl", 0.5), ("disp", 0.3)):
    image = bpy.data.images.new("oak_" + role, 8, 8)
    image.pixels = [shade, shade * 0.8, shade * 0.6, 1.0] * 64
    image.filepath_raw = os.path.join(root, "media", "oak", "oak_%s_1k.png" % role)
    image.file_format = "PNG"
    image.save()
os.makedirs(os.path.join(root, "media", "plain"), exist_ok=True)
image = bpy.data.images.new("plain", 8, 8)
image.filepath_raw = os.path.join(root, "media", "plain", "plain_rough_1k.png")
image.file_format = "PNG"
image.save()
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cylinder_add(radius=0.2, depth=2.0)
body = bpy.context.object
mat = bpy.data.materials.new("Label")
mat.use_nodes = True
node = mat.node_tree.nodes.new("ShaderNodeTexImage")
node.image = bpy.data.images.new("label", 4, 4)
node.image.filepath = "//textures/label_color.png"
node.image.source = "FILE"
body.data.materials.append(mat)
bpy.ops.object.camera_add(location=(0, -5, 0))
bpy.ops.object.light_add(type="SUN", location=(0, 0, 5))
os.makedirs(os.path.join(root, "media", "models"), exist_ok=True)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(root, "media", "models", "bottle.blend"))
`;

const LOOK = `import os, sys, math
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "kit"))
import orkas_kit as kit
import bpy

kit.begin(seconds=0.5, fps=12, size=(320, 180), world="#202020")
kit.sky("media/sky/test_sky_1k.hdr", strength=1.5, turn=30, show=False)
kit.studio("soft")  # after the sky, still lit by it
oak = kit.surface("media/oak", size=(2, 1))
bpy.ops.mesh.primitive_plane_add(size=4)
kit.paint(bpy.context.object, oak)
bottle = kit.model("media/models/bottle.blend", size=1.0, rotate=(90, 0, 0))
kit.camera(at=(0, -4, 1), look_at=(0, 0, 0.2), lens=35)
bpy.context.view_layer.update()
world = bpy.context.scene.world.node_tree.nodes
mapping = next(n for n in world if n.type == "MAPPING")
tree = oak.node_tree
bsdf = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
def fed(socket):
    node = socket.links[0].from_node
    if node.type == "BUMP":
        node = node.inputs["Height"].links[0].from_node
    return [os.path.basename(node.image.filepath), node.image.colorspace_settings.name]
corners = [o.matrix_world @ __import__("mathutils").Vector(c) for o in bottle.children for c in o.bound_box]
kit._say(
    world=sorted({n.type for n in world}),
    sky_turn=round(math.degrees(mapping.inputs["Rotation"].default_value[2])),
    sky_strength=next(n for n in world if n.type == "BACKGROUND" and n.inputs[0].is_linked).inputs[1].default_value,
    maps={name: fed(bsdf.inputs[name]) for name in ("Base Color", "Roughness", "Normal") if bsdf.inputs[name].is_linked},
    repeat=[round(v, 3) for v in next(n for n in tree.nodes if n.type == "MAPPING").inputs["Scale"].default_value],
    loaded=sorted(os.path.basename(i.filepath) for i in bpy.data.images if i.filepath.endswith(".png") and "oak" in i.filepath),
    cameras=len([o for o in bpy.data.objects if o.type == "CAMERA"]),
    lights=len([o for o in bpy.data.objects if o.type == "LIGHT"]),
    stands=[round(min(v.z for v in corners), 3), round(max(v.z for v in corners), 3)],
    lies_along_y=round(max(v.y for v in corners) - min(v.y for v in corners), 3),
)
kit.finish()
`;

/** A 4×2 Radiance sky: blue above, brighter below. */
function radiance(): Buffer {
  const head = Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 4\n', 'latin1');
  const pixels = Buffer.from([...Array(4).fill([64, 96, 160, 128]).flat(), ...Array(4).fill([200, 190, 170, 129]).flat()]);
  return Buffer.concat([head, pixels]);
}

describe.runIf(!!BLENDER)('the Blender scene kit in a real Blender', () => {
  let production = '';
  let env: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    production = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-blender-kit-'));
    await provideBlenderKit(production, blenderKitSources());
    fs.mkdirSync(path.join(production, 'media'), { recursive: true });
    fs.writeFileSync(path.join(production, 'media', 'mark.svg'), MARK);
    fs.writeFileSync(path.join(production, 'media', 'box.obj'), BOX);
    fs.writeFileSync(path.join(production, 'blender', 'hero.py'), SCENE);
    // The shell Orkas gives the model has the bundled ffmpeg on PATH; so does this test.
    const { ffmpeg } = bundledFfmpegPaths();
    if (!ffmpeg) throw new Error('bundled ffmpeg is missing; run the vendor step first');
    env = { ...process.env, PATH: `${path.dirname(ffmpeg)}${path.delimiter}${process.env.PATH || ''}` };
  });
  afterAll(() => { if (production) fs.rmSync(production, { recursive: true, force: true }); });

  function run(script: string, ...args: string[]) {
    const done = spawnSync(BLENDER, ['-b', '--factory-startup', '-Y', '--python-exit-code', '1', '-P', script, '--', ...args],
      { cwd: production, env, encoding: 'utf8', timeout: 300_000 });
    const said = done.stdout.split('\n').filter((l) => l.startsWith('ORKAS_BLENDER ')).map((l) => JSON.parse(l.slice('ORKAS_BLENDER '.length)));
    return { code: done.status, said: Object.assign({}, ...said) as Record<string, any>, stderr: done.stderr };
  }

  it('previews the scene as stills at half size', () => {
    const out = run('blender/hero.py', '--stills', '0,0.25');
    expect(out.code, out.stderr).toBe(0);
    expect(out.said).toMatchObject({ kit: '10', stills: ['blender/previews/hero/t0.00.png', 'blender/previews/hero/t0.25.png'] });
    expect(out.said.engine).toMatch(/^EEVEE|^CYCLES/);
    const png = fs.readFileSync(path.join(production, 'blender', 'previews', 'hero', 't0.25.png'));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([160, 90]);
  }, 300_000);

  it('renders a clip, keeps the .blend and a render record instead of the frames, and does not render it again', () => {
    const first = run('blender/hero.py', '--render');
    expect(first.code, first.stderr).toBe(0);
    expect(first.said).toMatchObject({ clip: 'media/blender/hero.mp4', frames: 6, rendered: 6, fps: 12, size: [320, 180], blend: 'blender/hero.blend' });
    const { ffprobe } = bundledFfmpegPaths();
    const clip = path.join(production, 'media', 'blender', 'hero.mp4');
    const probe = JSON.parse(spawnSync(ffprobe!, ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', clip], { encoding: 'utf8' }).stdout);
    expect(probe.streams[0]).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', width: 320, height: 180, nb_read_frames: '6', r_frame_rate: '12/1' });
    expect(fs.statSync(path.join(production, 'blender', 'hero.blend')).size).toBeGreaterThan(10_000);
    const frames = path.join(production, 'blender', 'frames');
    expect(fs.existsSync(frames) ? fs.readdirSync(frames).filter((n) => n.startsWith('hero-')) : []).toEqual([]);
    const record = JSON.parse(fs.readFileSync(path.join(production, 'blender', 'hero.render.json'), 'utf8'));
    expect(record).toMatchObject({ clip: 'media/blender/hero.mp4', sha256: crypto.createHash('sha256').update(fs.readFileSync(clip)).digest('hex') });

    expect(first.said.review).toBe('blender/previews/hero/review.png');
    const sheet = fs.readFileSync(path.join(production, first.said.review));
    expect([sheet.readUInt32BE(16), sheet.readUInt32BE(20)]).toEqual([960, 180]);
    const bytes = fs.readFileSync(clip);
    const again = run('blender/hero.py', '--render');
    expect(again.code, again.stderr).toBe(0);
    expect(again.said).toMatchObject({ clip: 'media/blender/hero.mp4', frames: 6, rendered: 0, review: 'blender/previews/hero/review.png' });
    expect(fs.readFileSync(clip).equals(bytes)).toBe(true);
  }, 600_000);

  it('continues a stopped render from the frames it kept', () => {
    // Stop the real kit after two frames, as a quit or crash would, then run it again.
    fs.writeFileSync(path.join(production, 'blender', 'stop.py'), SCENE.replace('kit.finish()', `
if os.environ.get("ORKAS_TEST_STOP_AFTER"):
    save, written = kit._save_frame, []
    def stop(scene, target):
        if len(written) == int(os.environ["ORKAS_TEST_STOP_AFTER"]):
            raise RuntimeError("stopped for the test")
        written.append(target)
        save(scene, target)
    kit._save_frame = stop
kit.finish()`));
    const stopped = spawnSync(BLENDER, ['-b', '--factory-startup', '-Y', '--python-exit-code', '1', '-P', 'blender/stop.py', '--', '--render'],
      { cwd: production, env: { ...env, ORKAS_TEST_STOP_AFTER: '2' }, encoding: 'utf8', timeout: 300_000 });
    expect(stopped.status).not.toBe(0);
    const frames = path.join(production, 'blender', 'frames');
    const kept = fs.readdirSync(frames).filter((n) => n.startsWith('stop-'));
    expect(kept).toHaveLength(1);
    expect(fs.readdirSync(path.join(frames, kept[0])).filter((n) => n.endsWith('.png'))).toHaveLength(2);
    expect(fs.existsSync(path.join(production, 'blender', 'stop.render.json'))).toBe(false);
    const resumed = run('blender/stop.py', '--render');
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.said).toMatchObject({ clip: 'media/blender/stop.mp4', frames: 6, rendered: 4 });
    expect(fs.readdirSync(frames).filter((n) => n.startsWith('stop-'))).toEqual([]);
  }, 600_000);

  it('lights with a sky, paints a texture folder by role, and brings in a .blend model turned and standing', () => {
    fs.mkdirSync(path.join(production, 'media', 'sky'), { recursive: true });
    fs.writeFileSync(path.join(production, 'media', 'sky', 'test_sky_1k.hdr'), radiance());
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-blender-inputs-'));
    try {
      fs.writeFileSync(path.join(tools, 'make_inputs.py'), MAKE_INPUTS);
      const made = spawnSync(BLENDER, ['-b', '--factory-startup', '--python-exit-code', '1', '-P', path.join(tools, 'make_inputs.py'), '--', production],
        { encoding: 'utf8', timeout: 300_000 });
      expect(made.status, made.stderr).toBe(0);
    } finally {
      fs.rmSync(tools, { recursive: true, force: true });
    }
    fs.writeFileSync(path.join(production, 'blender', 'look.py'), LOOK);
    const out = run('blender/look.py', '--stills', '0');
    expect(out.code, out.stderr).toBe(0);
    expect(out.said).toMatchObject({
      world: expect.arrayContaining(['TEX_ENVIRONMENT', 'LIGHT_PATH', 'MIX_SHADER']),
      sky_turn: 30,
      sky_strength: 1.5,
      // Colour reads as colour, the rest as data; the normal map is not read, the height map bumps.
      maps: { 'Base Color': ['oak_diff_1k.png', 'sRGB'], Roughness: ['oak_rough_1k.png', 'Non-Color'], Normal: ['oak_disp_1k.png', 'Non-Color'] },
      loaded: ['oak_diff_1k.png', 'oak_disp_1k.png', 'oak_rough_1k.png'],
      repeat: [0.5, 1, 0.5],
      model: 'media/models/bottle.blend',
      missing_textures: ['label_color.png'],
      // The kit's camera and studio lights only, none of the file's.
      cameras: 1,
      lights: 3,
      stands: [0, 0.2],
      lies_along_y: 1,
      stills: ['blender/previews/look/t0.00.png'],
    });

    fs.writeFileSync(path.join(production, 'blender', 'plain.py'), LOOK.replace('kit.surface("media/oak", size=(2, 1))', 'kit.surface("media/plain")'));
    const plain = run('blender/plain.py', '--stills', '0');
    expect(plain.code).not.toBe(0);
    expect(plain.stderr).toContain('media/plain has no colour image');
  }, 300_000);

  it('reuses static render subdivision while preserving editable geometry and dynamic stacks', () => {
    const scene = SCENE.split('kit.turntable')[0] + `
kit.camera()
pivot = kit.empty()
kit.turntable(pivot)
cube.parent = pivot
cube.name = "Static"
def subdivide(obj):
    mod = obj.modifiers.new("Round", "SUBSURF")
    mod.levels = 1
    mod.render_levels = 5
subdivide(cube)
def copy_body(name):
    other = cube.copy()
    other.data = cube.data.copy()
    other.name = name
    bpy.context.scene.collection.objects.link(other)
    return other
moving = copy_body("Driven")
moving.modifiers[0].keyframe_insert("render_levels", frame=1)
stack = copy_body("Stack")
stack.modifiers.new("Bend", "SIMPLE_DEFORM")
keyed = copy_body("Morph")
keyed.shape_key_add(name="Basis")
# A large array followed by subdivision is diagnosed but left live.
array = copy_body("Repeated")
array.modifiers.clear()
array.location.x = 1000
array.modifiers.new("Array", "ARRAY").count = 24
sub = array.modifiers.new("Subsurf", "SUBSURF")
sub.render_levels = 5
def measure(scene):
    kit._say(render_faces=len(cube.data.polygons), dynamic=[len(o.data.polygons) for o in (moving, stack, keyed)])
bpy.app.handlers.render_pre.append(measure)
kit.finish()
kit._say(restored=[len(cube.data.polygons), cube.modifiers[0].levels, cube.modifiers[0].show_render])
`;
    for (const enabled of [true, false]) {
      fs.writeFileSync(path.join(production, 'blender', 'subdiv.py'),
        enabled ? scene : scene.replace('kit.finish()', 'kit.finish(optimize_static=False)'));
      const out = run('blender/subdiv.py', '--stills', '0,0.25');
      expect(out.code, out.stderr).toBe(0);
      expect(out.said).toMatchObject({ render_faces: enabled ? 6144 : 6, dynamic: [6, 6, 6], restored: [6, 1, true] });
      if (enabled) expect(out.said.subdivision).toEqual(expect.arrayContaining([
        expect.objectContaining({ object: 'Static', status: 'cached' }),
        expect.objectContaining({ object: 'Driven', status: 'kept' }),
        expect.objectContaining({ object: 'Stack', status: 'kept' }),
        expect.objectContaining({ object: 'Repeated', faces: 147456, status: 'kept' }),
        expect.objectContaining({ object: 'Morph', status: 'kept' }),
      ]));
    }
  }, 300_000);

  it('reports gaps, penetration and missing supports at the right times without flagging a grounded object', () => {
    const scene = SCENE.split('kit.turntable')[0] + `
kit.camera()
bpy.ops.mesh.primitive_plane_add(size=2)
floor = bpy.context.object
kit.contact(cube, floor)
kit.key(cube, "location", [(0, (0,0,.3)), (.25, (0,0,.35)), (5/12, (0,0,.28))])
kit.finish(expect_sky=True)
`;
    fs.writeFileSync(path.join(production, 'blender', 'contacts.py'), scene);
    const out = run('blender/contacts.py', '--render');
    // A declared contact is an assertion. No final clip is produced on a miss.
    expect(out.code).not.toBe(0);
    expect(fs.existsSync(path.join(production, 'media/blender/contacts.mp4'))).toBe(false);
    expect(out.said.review_warnings).toEqual([
      expect.objectContaining({ issue: 'sky_not_visible' }),
      expect.objectContaining({ issue: 'floating', frame: 4, gap_m: 0.05, move_z_m: -0.05 }),
      expect.objectContaining({ issue: 'penetration', frame: 6, gap_m: -0.02, move_z_m: 0.02 }),
    ]);
    expect(out.stderr).toContain('then preview again');
    // In a model run the kit counts the shot's refusals by the run token; the third stops repairs.
    const refused = [1, 2, 3].map(() => spawnSync(BLENDER, ['-b', '--factory-startup', '-Y', '--python-exit-code', '1', '-P', 'blender/contacts.py', '--', '--render'],
      { cwd: production, env: { ...env, ORKAS_RUN_TOKEN: 'kit-test-run' }, encoding: 'utf8', timeout: 300_000 }));
    expect(refused.map((r) => r.status === 0)).toEqual([false, false, false]);
    expect(refused.map((r) => /then preview again/.test(r.stderr))).toEqual([true, true, false]);
    expect(refused[2].stderr).toMatch(/repair limit for this run/);
    expect(fs.existsSync(path.join(production, 'media/blender/contacts.mp4'))).toBe(false);
    fs.writeFileSync(path.join(production, 'blender', 'contacts.py'),
      scene.replace('kit.contact(cube, floor)', 'floor.location.x = 5\nkit.contact(cube, floor)').replace('expect_sky=True', ''));
    const off = run('blender/contacts.py', '--stills', '0');
    expect(off.code, off.stderr).toBe(0);
    expect(off.said.review_warnings).toEqual([expect.objectContaining({ issue: 'unsupported', frame: 1 })]);
    const fixed = scene.replace('.35)', '.3)').replace('.28)', '.3)').replace('expect_sky=True', '');
    fs.writeFileSync(path.join(production, 'blender', 'contacts.py'), fixed);
    const ok = run('blender/contacts.py', '--render');
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.said.review_warnings).toBeUndefined();
    expect(ok.said.rendered).toBe(6);
  }, 300_000);

  it('flags undeclared gaps, intersections and exposed sky below the horizon without blocking intentional motion', () => {
    fs.mkdirSync(path.join(production, 'media', 'sky'), { recursive: true });
    fs.writeFileSync(path.join(production, 'media', 'sky', 'outside.hdr'), radiance());
    const scene = SCENE.split('kit.studio')[0] + `
kit.sky("media/sky/outside.hdr")
kit.camera(at=(0, -4, 1), look_at=(0, 0, .3))
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, -.05))
table=bpy.context.object
table.dimensions=(3, .7, .1)
table.location.y = .36
table.modifiers.new('Soft edges', 'BEVEL').width = .01
other = table.copy()
bpy.context.scene.collection.objects.link(other)
other.location.y = -.36
bpy.ops.mesh.primitive_cube_add(size=.6, location=(0, 0, .3))
kit.key(bpy.context.object, "location", [(0, (0,0,.3)), (.25, (0,0,.35)), (5/12, (0,0,.28))])
kit.finish()
`;
    fs.writeFileSync(path.join(production, 'blender', 'outside.py'), scene);
    const out = run('blender/outside.py', '--render');
    expect(out.code, out.stderr).toBe(0);
    expect(out.said.rendered).toBe(6);
    expect(out.said.review_hints).toEqual(expect.arrayContaining([
      expect.objectContaining({ issue: 'check_below_horizon', frame: 1 }),
      expect.objectContaining({ issue: 'floating', frame: 4, move_z_m: -0.05 }),
      expect.objectContaining({ issue: 'penetration', frame: 6, move_z_m: 0.02 }),
    ]));
    expect(out.said.review_hints.filter((h: any) => h.subject).map((h: any) => h.frame)).toEqual([4, 6]);
    fs.writeFileSync(path.join(production, 'blender', 'outside.py'), scene.replace('outside.hdr")', 'outside.hdr", show=False)'));
    const hidden = run('blender/outside.py', '--stills', '0');
    expect(hidden.code, hidden.stderr).toBe(0);
    expect(hidden.said.review_hints).toBeUndefined();
  }, 300_000);

  it('fails with the error when the scene script is wrong', () => {
    fs.writeFileSync(path.join(production, 'blender', 'broken.py'), SCENE.replace('kit.studio("soft")', 'kit.studio("neon")'));
    const out = run('blender/broken.py', '--stills', '0');
    expect(out.code).not.toBe(0);
    expect(out.stderr + JSON.stringify(out.said)).toMatch(/neon|style/);
    const outside = path.join(production, 'scenes', 'hero.py');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, SCENE.replace('"kit"))', '"..", "blender", "kit"))'));
    const misplaced = run(outside, '--stills', '0');
    expect(misplaced.code).not.toBe(0);
    expect(misplaced.stderr).toContain("put the scene script in the production's blender/ folder");
  }, 300_000);
});
