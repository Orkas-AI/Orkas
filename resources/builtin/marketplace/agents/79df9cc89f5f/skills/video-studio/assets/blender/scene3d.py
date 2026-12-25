# SPDX-License-Identifier: GPL-2.0-or-later
"""A staged full shot. The model placement helper remains for loose objects."""

import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import sys
import time

import bpy
from mathutils import Vector
from bpy_extras.object_utils import world_to_camera_view


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(file):
    h = hashlib.sha256()
    with file.open("rb") as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(data)
    return h.hexdigest()


script = Path(__file__).resolve()
job = script.stem
require(re.fullmatch(r"s3-[0-9a-f]{28}", job), "Stage the shot in the production first.")
root = script.parents[1]
folder = root / "videos" / job
recipe = folder / "scene3d.json"
library = root / "blender" / "kit" / "orkas_kit.py"
fingerprint = "__RECIPE_DIGEST__"
require(recipe.resolve() == recipe and digest(recipe) == fingerprint, "Restage the approved shot.")
spec = json.loads(recipe.read_text(encoding="utf8"))
require(library.resolve() == library and digest(library) == spec["kit"], "Prepare the matching Blender kit first.")
loader = importlib.util.spec_from_file_location("orkas_kit", library)
kit = importlib.util.module_from_spec(loader)
sys.dont_write_bytecode = True
loader.loader.exec_module(kit)
frames, fps = spec["frames"], spec["fps"]
width, height = spec["size"]
scene = kit.begin(frames / fps, fps=fps, size=(width, height), world=spec["background"],
                  engine="cycles", look="exact")
kit._track_asset(recipe)
rig = kit.empty("Shot motion")
scene.view_settings.exposure = 0


def xyz(a):
    return (a[0], -a[2], a[1])


def key(obj, name, value, frame):
    setattr(obj, name, value)
    obj.keyframe_insert(data_path=name, frame=frame)


def shift_actions(offset):
    # glTF key 0 is the first image. The kit numbers PNGs from one.
    for action in bpy.data.actions:
        if hasattr(action, "layers") and len(action.layers):
            curves = (curve for layer in action.layers for strip in layer.strips
                      for bag in strip.channelbags for curve in bag.fcurves)
        else:
            curves = getattr(action, "fcurves", [])
        for curve in curves:
            for k in curve.keyframe_points:
                k.co.x += offset
                k.handle_left.x += offset
                k.handle_right.x += offset
            curve.update()


def import_shot():
    source = folder / "assets" / "models" / "shot.glb"
    require(source.resolve() == source and digest(source) == spec["sha256"], "The staged GLB changed.")
    kit._track_asset(source)
    before = set(scene.objects)
    result = bpy.ops.import_scene.gltf(filepath=str(source))
    require("FINISHED" in result, "The GLB could not be loaded.")
    new = set(scene.objects) - before
    # No recentering, normalization or camera stripping. Keep the hierarchy in
    # glTF's world coordinates after Blender's own Y-up to Z-up conversion.
    for obj in new:
        if obj.parent is None:
            obj.parent = rig
        if obj.type == "CAMERA" and spec["camera"] == "asset":
            scene.camera = obj
    shift_actions(1 - spec["startFrame"])
    for mat in bpy.data.materials:
        if not mat.node_tree:
            continue
        for node in mat.node_tree.nodes:
            if node.type != "BSDF_PRINCIPLED":
                continue
            for field, socket in [("roughness", "Roughness"), ("metal", "Metallic"), ("color", "Base Color")]:
                if field in spec and not node.inputs[socket].is_linked:
                    node.inputs[socket].default_value = kit._linear(spec[field]) if field == "color" else spec[field]


def build_part(part):
    x, y, z = part["size"]
    kind = part["kind"]
    if kind == "ball":
        bpy.ops.mesh.primitive_uv_sphere_add(segments=36, ring_count=24)
    elif kind == "box":
        bpy.ops.mesh.primitive_cube_add()
    elif kind == "cylinder":
        bpy.ops.mesh.primitive_cylinder_add(vertices=80, radius=x, depth=y)
    else:
        bpy.ops.mesh.primitive_torus_add(major_radius=x, minor_radius=y, major_segments=64, minor_segments=12)
    obj = bpy.context.object
    obj.parent = rig
    obj.location = xyz(part["at"])
    if kind in ("ball", "box"):
        obj.scale = (x, z, y)
    if kind == "handle":
        obj.rotation_euler.x = math.pi / 2
    obj.rotation_euler.y = -math.radians(part["tilt"])
    if kind in ("ball", "handle", "ring"):
        for face in obj.data.polygons:
            face.use_smooth = True
    jelly = part["jelly"]
    mat = kit.material(part["color"], metallic=spec.get("metal", part["metal"]),
                       roughness=spec.get("roughness", part["rough"]), coat=0.38,
                       transmission=0.28 if jelly else 0, ior=1.34)
    if jelly:
        node = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
        kit._input(node, ("Subsurface Weight",), 0.22)
        kit._input(node, ("Subsurface Scale",), 0.12)
    obj.data.materials.append(mat)


if spec.get("model"):
    import_shot()
else:
    for part in spec["parts"]:
        build_part(part)

if spec["camera"] == "studio":
    lens = bpy.data.cameras.new("Studio")
    lens.sensor_fit = "VERTICAL"
    lens.lens = lens.sensor_height / (2 * math.tan(math.radians(spec["fov"]) / 2))
    lens.clip_start, lens.clip_end = 0.01, 2000
    scene.camera = kit._link(bpy.data.objects.new("Studio", lens))
require(scene.camera is not None, "Choose the camera in this GLB or switch to the studio camera.")
for i, pose in enumerate(spec["poses"], 1):
    key(rig, "location", xyz(pose["at"]), i)
    key(rig, "rotation_euler", (0, 0, math.radians(pose["yaw"])), i)
    x, y, z = pose["stretch"]
    key(rig, "scale", (x, z, y), i)
    if spec["camera"] == "studio":
        pitch, angle = math.radians(spec["pitch"]), math.radians(pose["azimuth"])
        r = pose["distance"] * math.cos(pitch)
        at = (r * math.sin(angle), -r * math.cos(angle), pose["distance"] * math.sin(pitch))
        key(scene.camera, "location", at, i)
        key(scene.camera, "rotation_euler", (math.pi/2 - pitch, 0, angle), i)

for i, light in enumerate(spec["lights"]):
    kit._area("Studio %d" % i, xyz(light["at"]), (0, 0, 0), light["power"] * spec["light"] * 3.4,
              2.5, light["color"])
if spec["physics"] != "none":
    bpy.ops.mesh.primitive_plane_add(size=120, location=(0, 0, spec["floor"]))
    bpy.context.object.data.materials.append(kit.material(spec["background"], roughness=0.34))

if spec["physics"] == "liquid":
    # Continuous isosurface, driven by the same pre-sampled parcel trajectories.
    fluid = bpy.data.metaballs.new("Liquid")
    fluid.resolution = 0.06
    fluid.render_resolution = 0.035
    kit._link(bpy.data.objects.new("Liquid", fluid))
    fluid.materials.append(kit.material(spec.get("color", "#55deff"), transmission=0.5, ior=1.333, roughness=0.08))
    for i, parcels in enumerate(spec["parcels"], 1):
        for j, point in enumerate(parcels):
            elem = fluid.elements.new() if i == 1 else fluid.elements[j]
            key(elem, "co", xyz(point), i)
            key(elem, "radius", max(0.002, point[3]*1.75), i)


def snapshot(name, data):
    target = folder / name
    temp = target.with_suffix(".tmp-" + os.urandom(8).hex())
    with temp.open("x", encoding="utf8") as stream:
        json.dump(data, stream, allow_nan=False)
    temp.replace(target)


def probe():
    # The same named GLB nodes can be projected by the Three.js page.
    rows = []
    selected = sorted((o for o in scene.objects if o.type == "MESH" and o.parent),
                      key=lambda obj: obj.name)[:32]
    for frame in sorted({1, frames // 2 + 1, frames}):
        scene.frame_set(frame)
        points = {}
        for obj in selected:
            q = world_to_camera_view(scene, scene.camera, obj.matrix_world.translation)
            points[obj.name] = [q.x * width, (1 - q.y) * height]
        rows.append({"frame": frame-1, "points": points})
    snapshot("projection.json", {"recipe": fingerprint, "rows": rows})
    scene.frame_set(1)


args = kit._state["args"]
require(not args.out and not args.no_blend and not args.samples and not args.engine and not args.scale,
        "Set render quality on the board. Keep the staged output paths.")
require(not args.stills or args.stills == "0", "Use --stills 0 to time one frame.")
args.scale = 100
probe()
started = time.monotonic()
kit.finish(samples=spec["samples"], optimize_static=False)
if args.stills:
    estimate = {"recipe": fingerprint, "seconds": round((time.monotonic()-started)*frames, 1),
                "frames": frames, "pixels": width*height*frames}
    snapshot("estimate.json", estimate)
    kit._say(estimate=estimate)
