import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
import { blenderKitSources, provideBlenderKit } from '../../../src/main/features/video_blender';

const blender = process.env.ORKAS_TEST_BLENDER;
describe.skipIf(!blender)('native Blender assets in a prepared production', () => {
  let root: string;
  const run = (args: string[]) => spawnSync(blender!, ['-b', '--factory-startup', '-Y', '--python-exit-code', '1', ...args],
    { cwd: root, encoding: 'utf8', timeout: 100_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  const script = (name: string, code: string, ...args: string[]) => {
    const file = path.join(root, 'blender', name + '.py');
    fs.writeFileSync(file, code);
    return run(['-P', file, '--', ...args]);
  };
  const expectOk = (r: ReturnType<typeof run>) => expect(r.status, r.stderr + r.stdout).toBe(0);
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-native-assets-'));
    await provideBlenderKit(root, blenderKitSources());
    fs.mkdirSync(path.join(root, 'media'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const start = `from pathlib import Path
import bpy, json, sys
sys.path.insert(0, str(Path(__file__).parent / "kit"))
import orkas_kit as k
scene = k.begin(.1, fps=10, size=(64,64))
k.camera()
`;
  it('lists actual installed assets and distinguishes same-named project assets from the supplied library', () => {
    const fixture = script('make', `from pathlib import Path
import bpy
mat=bpy.data.materials.new("Translucent Gel")
bpy.data.libraries.write(str(Path.cwd() / "media" / "user.blend"),{mat})`);
    expectOk(fixture);
    const listed = run(['-P','blender/kit/native_assets.py','--','--kind','materials','--query','gel']);
    expectOk(listed);
    const result = JSON.parse(listed.stdout.split(/\r?\n/).find(line => line.startsWith('ORKAS_ASSETS '))!.slice(13));
    expect(result.assets).toEqual(expect.arrayContaining([
      { source:'project:media/user.blend', kind:'materials', name:'Translucent Gel' },
      { source:'orkas:studio.blend', kind:'materials', name:'Translucent Gel' },
    ]));
    expect(result.assets[0].source).toBe('project:media/user.blend');
    const pinned = run(['-P','blender/kit/native_assets.py','--','--source','orkas:studio.blend','--pin']);
    expectOk(pinned);
    expect(pinned.stdout).toMatch(/"sha256": "[a-f0-9]{64}"/);
  });
  it('saves editable material and light collection bindings, and refuses a selected but unused asset', () => {
    const build = script('shot', start + `
mat=k.asset("orkas:studio.blend","materials","Translucent Gel")
assert k.asset("orkas:studio.blend","materials","Translucent Gel") == mat
bpy.ops.mesh.primitive_uv_sphere_add()
bpy.context.object.name="Hero"
k.paint(bpy.context.object,mat)
rig=k.asset("orkas:studio.blend","collections","Neon Strip Rig")
scene.collection.children.link(rig)
k.finish(samples=1)
bpy.ops.wm.save_as_mainfile(filepath=str(Path.cwd() / "shot.blend"))
`, '--stills','0','--review-assets');
    expectOk(build);
    const inspect = run(['shot.blend','--python-expr', `import bpy,json
s=bpy.context.scene
assert bpy.data.objects["Hero"].data.materials[0].name=="Translucent Gel"
assert any(o.type=="LIGHT" for o in s.collection.children["Neon Strip Rig"].objects)
assert {a["name"] for a in json.loads(s["orkas_native_assets"])}=={"Neon Strip Rig","Translucent Gel"}`]);
    expectOk(inspect);
    const orphan = script('unused', start + `k.asset("orkas:studio.blend","materials","Translucent Gel")
k.finish(samples=1)`, '--stills','0');
    expect(orphan.status).not.toBe(0);
    expect(orphan.stdout + orphan.stderr).toContain('not used by this scene');
  });
  it('rejects an unavailable datablock and a path outside the production', () => {
    const result = script('reject', start + `
for source, name, reason in [("orkas:studio.blend","Missing","not found"),("project:media/../../outside.blend","X","source")]:
    try: k.asset(source,"materials",name)
    except ValueError as exc: assert reason in str(exc), str(exc)
    else: raise AssertionError(source)
try: k.asset("orkas:studio.blend", "materials", "Translucent Gel", sha256="0"*64)
except ValueError as exc: assert "approved" in str(exc)
else: raise AssertionError("Changed approved library accepted")
`, '--stills','0');
    expectOk(result);
  });
  it('requires a binding decision for new custom shots and records a deliberate custom-only finish', () => {
    const missing = script('review', start + 'k.finish()', '--stills','0','--review-assets');
    expect(missing.status).not.toBe(0);
    expect(missing.stderr + missing.stdout).toContain('custom_asset_reason');
    const reason = 'The user supplied the entire animated shot with baked materials and lights.';
    const custom = script('custom', start + `k.finish(samples=1,custom_asset_reason="${reason}")
assert scene["orkas_custom_asset_reason"]=="${reason}"`, '--stills','0','--review-assets');
    expectOk(custom);
  });
  it('does not credit a permanently disabled lighting rig and permits a rig keyed on later', () => {
    const rig = start + `
rig=k.asset("orkas:studio.blend","collections","Neon Strip Rig")
scene.collection.children.link(rig)
for lamp in list(rig.all_objects): lamp.hide_render=True
`;
    const disabled = script('disabled',rig + 'k.finish(samples=1)', '--stills','0','--review-assets');
    expect(disabled.status).not.toBe(0);
    expect(disabled.stderr + disabled.stdout).toContain('no renderable light');
    const animated = script('animated',rig + `
lamp=next(iter(rig.objects))
lamp.keyframe_insert(data_path="hide_render",frame=1)
lamp.hide_render=False
lamp.keyframe_insert(data_path="hide_render",frame=2)
scene.frame_end=2
scene.frame_set(1)
k.finish(samples=1)`, '--stills','0','--review-assets');
    expectOk(animated);
  });
  it('does not count a material whose entire source shader has been replaced or disconnected', () => {
    const replaced = script('shader',start + `
mat=k.asset("orkas:studio.blend","materials","Translucent Gel")
bpy.ops.mesh.primitive_cube_add()
k.paint(bpy.context.object,mat)
tree=mat.node_tree
output=next(n for n in tree.nodes if n.type=="OUTPUT_MATERIAL")
new=tree.nodes.new("ShaderNodeBsdfDiffuse")
tree.links.new(new.outputs[0],output.inputs["Surface"])
k.finish(samples=1)`, '--stills','0','--review-assets');
    expect(replaced.status).not.toBe(0);
    expect(replaced.stderr + replaced.stdout).toContain('source shader');
  });
  it('binds an installed Essentials group to real geometry and invalidates frames on a project library edit', () => {
    const check = script('edit', start + `
import native_assets
choices, _ = native_assets.catalog(Path.cwd(), "node_groups", "Smooth by Angle")
entry = next(a for a in choices if a["source"].startswith("essentials:"))
group = k.asset(**entry)
bpy.ops.mesh.primitive_cube_add()
obj = bpy.context.object
obj.modifiers.new("Angle smoothing", "NODES").node_group = group
lib = Path.cwd() / "media" / "change.blend"
def write(roughness):
    b = bpy.data.materials.new("Finish")
    b.roughness = roughness
    bpy.data.libraries.write(str(lib), {b}, fake_user=True)
    bpy.data.materials.remove(b)
write(.2)
mat = k.asset("project:media/change.blend","materials","Finish")
k.paint(obj,mat)
def signature():
    return k._signature(scene,k._state["args"],"eevee")
original = signature()
assert signature() == original
assert lib.resolve() in [Path(p).resolve() for p in k._state["inputs"]]
write(.8)
try: signature()
except ValueError as exc: assert "changed while building" in str(exc)
else: raise AssertionError("mixed scene and source revisions")
assert native_assets.fingerprint(lib) != k._state["native_libraries"]["project:media/change.blend"]
k.finish(samples=1)
assert {a["kind"] for a in json.loads(scene["orkas_native_assets"])} == {"node_groups","materials"}
`, '--stills','0');
    expectOk(check);
  });
  it('packs a project material texture, tracks its bytes and reopens without the external image', () => {
    const make = script('make_map', `from pathlib import Path
import bpy
media=Path.cwd() / "media"
im=bpy.data.images.new("Paint map", 8, 8)
im.filepath_raw=str(media / "paint.png")
im.file_format="PNG"
im.save()
mat=bpy.data.materials.new("Mapped")
mat.use_nodes=True
tex=mat.node_tree.nodes.new("ShaderNodeTexImage")
tex.image=bpy.data.images.load(im.filepath_raw)
shader=mat.node_tree.nodes.get("Principled BSDF")
mat.node_tree.links.new(tex.outputs["Color"],shader.inputs["Base Color"])
bpy.data.libraries.write(str(media / "maps.blend"),{mat},path_remap="RELATIVE_ALL")`);
    expectOk(make);
    const use = script('use_map', start + `
mat=k.asset("project:media/maps.blend","materials","Mapped")
bpy.ops.mesh.primitive_cube_add()
k.paint(bpy.context.object,mat)
im=next(n.image for n in mat.node_tree.nodes if n.type=="TEX_IMAGE")
assert im.packed_file
assert (Path.cwd()/"media/paint.png").resolve() in [Path(p).resolve() for p in k._state["inputs"]]
bpy.ops.wm.save_as_mainfile(filepath=str(Path.cwd()/"packed.blend"))
`, '--stills','0');
    expectOk(use);
    fs.renameSync(path.join(root,'media','paint.png'),path.join(root,'media','relocated.png'));
    expectOk(run(['packed.blend','--python-expr', 'import bpy; assert next(n.image for n in bpy.data.materials["Mapped"].node_tree.nodes if n.type=="TEX_IMAGE").packed_file.size > 0']));
  });
});
