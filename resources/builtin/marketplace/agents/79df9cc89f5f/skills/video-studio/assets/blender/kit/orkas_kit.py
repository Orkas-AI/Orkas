# SPDX-License-Identifier: GPL-2.0-or-later
"""Orkas Blender kit: build a 3D shot in seconds and render it for VideoStudio.

A scene script lives at <production>/blender/<shot>.py and starts like this:

    import os, sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "kit"))
    import orkas_kit as kit

    kit.begin(seconds=4)
    ...build the shot...
    kit.finish()

It runs from the production folder with the command blender.prepare returns:

    <command> blender/<shot>.py -- --stills 0,2,4    small previews to look at
    <command> blender/<shot>.py -- --render          the clip, media/blender/<shot>.mp4

Times are seconds on the shot. Paths are relative to the production folder.
Colours are "#rrggbb" strings, as on a web page.
"""

import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

import bpy
from mathutils import Vector

KIT_VERSION = "10"

_state = {}


class KitError(Exception):
    pass


def _fail(message):
    print("orkas_kit error: " + message, file=sys.stderr, flush=True)
    raise KitError(message)


def _say(**fields):
    print("ORKAS_BLENDER " + json.dumps(fields, ensure_ascii=False), flush=True)


# ── setup ────────────────────────────────────────────────────────────────


def _args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(prog="orkas_kit", add_help=False)
    parser.add_argument("--stills", default=None)
    parser.add_argument("--render", action="store_true")
    parser.add_argument("--review-assets", action="store_true")
    parser.add_argument("--scale", type=int, default=None)
    parser.add_argument("--engine", choices=["eevee", "cycles"], default=None)
    parser.add_argument("--samples", type=int, default=None)
    parser.add_argument("--out", default=None)
    parser.add_argument("--no-blend", action="store_true")
    parser.add_argument("--no-optimize", action="store_true")
    try:
        ns, unknown = parser.parse_known_args(argv)
    except SystemExit:
        _fail("could not read the options after --. Use --stills 0,1.5 or --render.")
    if unknown:
        _fail("unknown option %s after --. Use --stills 0,1.5 or --render." % unknown[0])
    if bool(ns.stills) == bool(ns.render):
        _fail("pass either --stills <seconds,...> to preview or --render to make the clip.")
    if ns.scale is not None and not 10 <= ns.scale <= 100:
        _fail("--scale is a percentage from 10 to 100.")
    return ns


def _linear(value):
    """'#rrggbb' or (r, g, b) in 0..1 sRGB to linear RGBA."""
    if isinstance(value, str):
        text = value.strip().lstrip("#")
        if len(text) == 3:
            text = "".join(c * 2 for c in text)
        if len(text) != 6:
            _fail("colour %r is not #rrggbb." % value)
        rgb = [int(text[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    else:
        rgb = [float(c) for c in value][:3]

    def to_linear(c):
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return (to_linear(rgb[0]), to_linear(rgb[1]), to_linear(rgb[2]), 1.0)


def _link(obj):
    bpy.context.scene.collection.objects.link(obj)
    return obj


def begin(seconds, fps=30, size=(1920, 1080), world="#101114", engine="eevee", look="filmic"):
    """Start an empty shot of `seconds` at `fps` and `size`.

    look "filmic" (AgX) handles bright light gracefully; "exact" (Standard) keeps
    brand and interface colours as written.
    """
    script = os.path.abspath(sys._getframe(1).f_code.co_filename)
    blender_dir = os.path.dirname(script)
    if os.path.basename(blender_dir) != "blender":
        _fail("put the scene script in the production's blender/ folder, like blender/hero.py.")
    if engine not in ("eevee", "cycles"):
        _fail("engine is eevee or cycles.")
    production = os.path.dirname(blender_dir)
    args = _args()
    if seconds <= 0 or seconds > 120:
        _fail("seconds must be more than 0 and at most 120; split a longer shot.")
    width, height = int(size[0]), int(size[1])
    if width % 2 or height % 2:
        _fail("width and height must be even numbers.")

    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for blocks in (bpy.data.meshes, bpy.data.lights, bpy.data.cameras, bpy.data.materials, bpy.data.curves):
        for block in list(blocks):
            if block.users == 0:
                blocks.remove(block)

    scene = bpy.context.scene
    for prop in ("orkas_native_assets", "orkas_custom_asset_reason"):
        if prop in scene:
            del scene[prop]
    scene.render.fps = int(fps)
    scene.render.fps_base = 1.0
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.frame_start = 1
    scene.frame_end = max(1, int(round(seconds * fps)))
    try:
        scene.view_settings.view_transform = "AgX" if look == "filmic" else "Standard"
    except TypeError:
        pass
    scene.view_settings.look = "None"

    if scene.world is None:
        scene.world = bpy.data.worlds.new("World")
    _world(scene.world, world, 1.0)

    _state.clear()
    _state.update(
        scene=scene, args=args, script=script, production=production,
        stem=os.path.splitext(os.path.basename(script))[0], engine=engine, world=world,
    )
    return scene


def _world(world, colour, strength):
    try:
        world.use_nodes = True
    except AttributeError:
        pass
    background = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if background is None:
        background = world.node_tree.nodes.new("ShaderNodeBackground")
        output = next((n for n in world.node_tree.nodes if n.type == "OUTPUT_WORLD"), None)
        if output is None:
            output = world.node_tree.nodes.new("ShaderNodeOutputWorld")
        world.node_tree.links.new(background.outputs[0], output.inputs[0])
    background.inputs[0].default_value = _linear(colour)
    background.inputs[1].default_value = strength


def _scene():
    if not _state:
        _fail("call kit.begin(seconds=...) first.")
    return _state["scene"]


def frame(t):
    """The frame number at `t` seconds."""
    scene = _scene()
    return scene.frame_start + int(round(float(t) * scene.render.fps))


def path(relative):
    """An absolute path for a file given relative to the production folder."""
    _scene()
    if os.path.isabs(relative):
        return relative
    return os.path.normpath(os.path.join(_state["production"], relative))


# ── animation ────────────────────────────────────────────────────────────


_INTERPOLATION = {"smooth": "BEZIER", "linear": "LINEAR", "hold": "CONSTANT"}


def key(target, prop, points, ease="smooth"):
    """Keyframe target.prop at (seconds, value) points.

    prop may name a nested property such as "data.energy" or "data.lens".
    ease is smooth (eases in and out), linear or hold.
    """
    if ease not in _INTERPOLATION:
        _fail("ease is smooth, linear or hold.")
    owner = target
    parts = prop.split(".")
    for part in parts[:-1]:
        owner = getattr(owner, part)
    name = parts[-1]
    edit = bpy.context.preferences.edit
    previous = edit.keyframe_new_interpolation_type
    edit.keyframe_new_interpolation_type = _INTERPOLATION[ease]
    try:
        for t, value in points:
            setattr(owner, name, value)
            owner.keyframe_insert(data_path=name, frame=frame(t))
    finally:
        edit.keyframe_new_interpolation_type = previous
    return target


def turntable(obj, turns=1.0, start=0.0, end=None, ease="linear"):
    """Spin obj about its vertical axis `turns` times between start and end."""
    scene = _scene()
    end = (scene.frame_end - scene.frame_start) / scene.render.fps if end is None else end
    z0 = obj.rotation_euler[2]
    return key(obj, "rotation_euler", [
        (start, (obj.rotation_euler[0], obj.rotation_euler[1], z0)),
        (end, (obj.rotation_euler[0], obj.rotation_euler[1], z0 + 2 * math.pi * turns)),
    ], ease)


def empty(name="Pivot", at=(0, 0, 0)):
    obj = bpy.data.objects.new(name, None)
    obj.location = at
    return _link(obj)


def camera(at=(0, -6, 1.6), look_at=(0, 0, 0.6), lens=50, fstop=None):
    """A camera at `at` aimed at `look_at`. fstop sets depth of field focused on look_at."""
    data = bpy.data.cameras.new("Camera")
    data.lens = lens
    data.clip_end = 1000
    cam = _link(bpy.data.objects.new("Camera", data))
    cam.location = at
    target = empty("CameraTarget", look_at)
    aim = cam.constraints.new("TRACK_TO")
    aim.target = target
    aim.track_axis = "TRACK_NEGATIVE_Z"
    aim.up_axis = "UP_Y"
    if fstop:
        data.dof.use_dof = True
        data.dof.focus_object = target
        data.dof.aperture_fstop = fstop
    _scene().camera = cam
    return cam


def target(cam):
    """The empty a camera made by kit.camera looks at; move it to pan."""
    return cam.constraints[0].target


def orbit(cam, degrees=40, start=0.0, end=None, ease="smooth"):
    """Swing cam around what it looks at by `degrees` between start and end."""
    scene = _scene()
    end = (scene.frame_end - scene.frame_start) / scene.render.fps if end is None else end
    pivot = empty("Orbit", target(cam).location.copy())
    cam.parent = pivot
    cam.location = cam.location - pivot.location
    return key(pivot, "rotation_euler", [(start, (0, 0, 0)), (end, (0, 0, math.radians(degrees)))], ease)


# ── light and stage ──────────────────────────────────────────────────────


_STYLES = {
    #           key W, fill W, rim W, world strength
    "soft": (900, 380, 650, 0.35),
    "dramatic": (1300, 90, 900, 0.08),
    "bright": (700, 600, 450, 0.9),
}


def _area(name, at, aim, watts, size, colour="#ffffff"):
    data = bpy.data.lights.new(name, "AREA")
    data.energy = watts
    data.size = size
    data.color = _linear(colour)[:3]
    light = _link(bpy.data.objects.new(name, data))
    light.location = at
    direction = Vector(aim) - Vector(at)
    light.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    return light


def _cyclorama(colour, width=24.0, depth=14.0, back=4.0, radius=2.5, height=10.0, segments=18):
    profile = [(-depth, 0.0), (back, 0.0)]
    for i in range(1, segments + 1):
        a = (math.pi / 2) * i / segments
        profile.append((back + radius * math.sin(a), radius * (1 - math.cos(a))))
    profile.append((back + radius, height))
    verts = [(x, y, z) for x in (-width / 2, width / 2) for (y, z) in profile]
    n = len(profile)
    faces = [(i, i + 1, n + i + 1, n + i) for i in range(n - 1)]
    mesh = bpy.data.meshes.new("Backdrop")
    mesh.from_pydata(verts, [], faces)
    for poly in mesh.polygons:
        poly.use_smooth = True
    obj = _link(bpy.data.objects.new("Backdrop", mesh))
    obj.data.materials.append(material(colour, roughness=0.85, name="Backdrop"))
    return obj


def studio(style="soft", backdrop="#e8e5df", height=0.6, distance=4.5):
    """Three-point studio light around the origin and a seamless backdrop.

    style is soft, dramatic or bright. backdrop None leaves the world colour; a sky from
    kit.sky stays either way.
    height is where the lights aim, near the middle of the subject.
    """
    if style not in _STYLES:
        _fail("style is soft, dramatic or bright.")
    key_w, fill_w, rim_w, world_strength = _STYLES[style]
    aim = (0, 0, height)
    d = distance
    lights = {
        "key": _area("Key", (-0.7 * d, -0.75 * d, 0.9 * d), aim, key_w, 3.0, "#fff4e8"),
        "fill": _area("Fill", (0.9 * d, -0.55 * d, 0.45 * d), aim, fill_w, 4.0, "#eef4ff"),
        "rim": _area("Rim", (0.25 * d, 0.95 * d, 0.85 * d), aim, rim_w, 2.0),
    }
    scene = _scene()
    if backdrop:
        lights["backdrop"] = _cyclorama(backdrop)
        # A sky from kit.sky keeps lighting the shot.
        if not any(n.type == "TEX_ENVIRONMENT" for n in scene.world.node_tree.nodes):
            _world(scene.world, backdrop, world_strength)
    return lights


def sky(file, strength=1.0, turn=0, show=True):
    """Light the shot with a sky image (.hdr or .exr), such as a Poly Haven sky from stock.import.

    turn rotates it by that many degrees, to move the sun. show=False keeps the world colour
    behind the subject while the sky still lights it and shows in reflections.
    """
    scene = _scene()
    source = _track_asset(path(file))
    if os.path.splitext(source)[1].lower() not in (".hdr", ".exr"):
        _fail("kit.sky reads a .hdr or .exr sky image, not %s." % file)
    if not os.path.isfile(source):
        _fail("no file at %s." % file)
    world = scene.world
    try:
        world.use_nodes = True
    except AttributeError:
        pass
    nodes, links = world.node_tree.nodes, world.node_tree.links
    old = next((n for n in nodes if n.type == "BACKGROUND" and not n.inputs[0].is_linked), None)
    behind = tuple(old.inputs[0].default_value) if old else _linear(_state["world"])
    nodes.clear()
    coords = nodes.new("ShaderNodeTexCoord")
    mapping = nodes.new("ShaderNodeMapping")
    mapping.inputs["Rotation"].default_value[2] = math.radians(float(turn))
    image = nodes.new("ShaderNodeTexEnvironment")
    image.image = bpy.data.images.load(source, check_existing=True)
    light = nodes.new("ShaderNodeBackground")
    light.inputs[1].default_value = float(strength)
    output = nodes.new("ShaderNodeOutputWorld")
    links.new(coords.outputs["Generated"], mapping.inputs["Vector"])
    links.new(mapping.outputs["Vector"], image.inputs["Vector"])
    links.new(image.outputs["Color"], light.inputs["Color"])
    if show:
        links.new(light.outputs[0], output.inputs["Surface"])
    else:
        backdrop = nodes.new("ShaderNodeBackground")
        backdrop.inputs[0].default_value = behind
        ray = nodes.new("ShaderNodeLightPath")
        mix = nodes.new("ShaderNodeMixShader")
        links.new(ray.outputs["Is Camera Ray"], mix.inputs[0])
        links.new(light.outputs[0], mix.inputs[1])
        links.new(backdrop.outputs[0], mix.inputs[2])
        links.new(mix.outputs[0], output.inputs["Surface"])
    _state["sky_visible"] = bool(show)
    return image.image


# ── materials ────────────────────────────────────────────────────────────


def _input(bsdf, names, value):
    for name in names:
        socket = bsdf.inputs.get(name)
        if socket is not None:
            socket.default_value = value
            return
    _fail("this Blender has no %s input on the Principled BSDF." % names[0])


def material(colour="#ffffff", metallic=0.0, roughness=0.4, transmission=0.0, ior=1.45,
             coat=0.0, emission=None, strength=1.0, name="Material"):
    """A Principled BSDF material."""
    mat = bpy.data.materials.new(name)
    try:
        mat.use_nodes = True
    except AttributeError:
        pass
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    _input(bsdf, ("Base Color",), _linear(colour))
    _input(bsdf, ("Metallic",), float(metallic))
    _input(bsdf, ("Roughness",), float(roughness))
    _input(bsdf, ("IOR",), float(ior))
    if transmission:
        _input(bsdf, ("Transmission Weight", "Transmission"), float(transmission))
        for attr, value in (("use_raytrace_refraction", True), ("surface_render_method", "DITHERED")):
            try:
                setattr(mat, attr, value)
            except (AttributeError, TypeError):
                pass
    if coat:
        _input(bsdf, ("Coat Weight", "Clearcoat"), float(coat))
    if emission:
        _input(bsdf, ("Emission Color", "Emission"), _linear(emission))
        _input(bsdf, ("Emission Strength",), float(strength))
    return mat


def metal(colour="#c9ccd1", roughness=0.25, name="Metal"):
    return material(colour, metallic=1.0, roughness=roughness, name=name)


def glass(colour="#ffffff", roughness=0.02, ior=1.45, name="Glass"):
    return material(colour, roughness=roughness, transmission=1.0, ior=ior, name=name)


# What a texture image is for, by the last word of its name that says so, as in
# rock_diff_2k.jpg or Bricks_Color.png. Normal, AO and packed maps are not read.
_MAP_WORDS = {
    "color": ("diff", "diffuse", "albedo", "basecolor", "color", "colour", "col"),
    "roughness": ("rough", "roughness"),
    "height": ("disp", "displacement", "height"),
    "metallic": ("metal", "metallic", "metalness"),
    "alpha": ("mask", "opacity", "alpha"),
    None: ("nor", "normal", "normalgl", "normaldx", "nrm", "gl", "dx", "ao", "arm", "occlusion",
           "ambientocclusion", "bump", "spec", "specular", "ior", "anisotropy", "gloss", "glossiness"),
}
_IMAGE_TYPES = (".jpg", ".jpeg", ".png", ".tif", ".tiff", ".exr")


def _map_role(name):
    words = [w for w in re.split(r"[^a-z0-9]+", os.path.splitext(name.lower())[0]) if w]
    for word in reversed(words):
        if re.fullmatch(r"\d+k|jpg|jpeg|png|exr|tif|tiff", word):
            continue
        for role, names in _MAP_WORDS.items():
            if word in names:
                return role or "skip"
    return None


def _track_asset(file):
    # Track files actually used by this shot, never the whole production or its outputs.
    _state.setdefault("inputs", set()).add(os.fspath(file))
    return file


def asset(source, kind, name, sha256=None):
    """Append and reuse a named editable asset from the prepared native catalog."""
    _scene()
    native = _state.get("native_module")
    if native is None:
        file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "native_assets.py")
        spec = importlib.util.spec_from_file_location("orkas_native_assets", _track_asset(file))
        native = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(native)
        _state["native_module"] = native
    key = (source, kind, name)
    selections = _state.setdefault("native_selections", {})
    libraries = _state.setdefault("native_libraries", {})
    file = native.resolve(_state["production"], source)
    if source not in libraries:
        libraries[source] = native.fingerprint(file)
        _state.setdefault("native_hashes", {})[os.fspath(file)] = libraries[source]
    if sha256 is not None and sha256 != libraries[source]:
        raise ValueError("The approved Blender asset library changed: " + source)
    if key not in selections:
        block = native.append(file, source, kind, name)
        if kind == "materials":
            nodes = native.surface_nodes(block)
            if nodes:
                _state.setdefault("source_shaders", {})[key] = list(nodes)
        _track_asset(file)
        for dependency in native.external_files(block, _state["production"]):
            _track_asset(dependency)
        selections[key] = block
    return selections[key]


def _texture_maps(folder):
    record = os.path.join(folder, "polyhaven.json")
    if os.path.isfile(record):
        with open(_track_asset(record), encoding="utf-8") as handle:
            data = json.load(handle)
        maps = {role: os.path.join(folder, name) for role, name in (data.get("maps") or {}).items()
                if role != "sky" and isinstance(name, str) and os.path.isfile(os.path.join(folder, name))}
        return maps, data.get("size_m")
    maps = {}
    for name in sorted(os.listdir(folder)):
        if name.lower().endswith(_IMAGE_TYPES):
            role = _map_role(name)
            if role and role != "skip" and role not in maps:
                maps[role] = os.path.join(folder, name)
    return maps, None


def surface(folder, size=None, name=None):
    """A material from a folder of texture images, such as a Poly Haven texture from stock.import.

    It repeats every `size` metres (a number, or (width, height); default the texture's real
    size, else 1) along the object's own axes, so the object needs no UV map. Apply an
    object's scale before painting it, or the texture stretches with it.
    """
    source = path(folder)
    if not os.path.isdir(source):
        _fail("no folder at %s." % folder)
    maps, real = _texture_maps(source)
    if "color" not in maps:
        _fail("%s has no colour image (a name ending in _diff, _color or _albedo)." % folder)
    size = size or real or 1.0
    width, height = (float(size), float(size)) if isinstance(size, (int, float)) else (float(size[0]), float(size[1]))
    if width <= 0 or height <= 0:
        _fail("size is in metres and more than 0.")
    mat = bpy.data.materials.new(name or os.path.basename(os.path.normpath(source)))
    try:
        mat.use_nodes = True
    except AttributeError:
        pass
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    coords = nodes.new("ShaderNodeTexCoord")
    mapping = nodes.new("ShaderNodeMapping")
    mapping.inputs["Scale"].default_value = (1.0 / width, 1.0 / height, 1.0 / width)
    links.new(coords.outputs["Object"], mapping.inputs["Vector"])

    def image(role, colour):
        node = nodes.new("ShaderNodeTexImage")
        node.image = bpy.data.images.load(_track_asset(maps[role]), check_existing=True)
        node.image.colorspace_settings.name = "sRGB" if colour else "Non-Color"
        node.projection = "BOX"
        node.projection_blend = 0.2
        links.new(mapping.outputs["Vector"], node.inputs["Vector"])
        return node.outputs["Color"]

    links.new(image("color", True), bsdf.inputs["Base Color"])
    if "roughness" in maps:
        links.new(image("roughness", False), bsdf.inputs["Roughness"])
    if "metallic" in maps:
        links.new(image("metallic", False), bsdf.inputs["Metallic"])
    if "alpha" in maps:
        links.new(image("alpha", False), bsdf.inputs["Alpha"])
    if "height" in maps:
        bump = nodes.new("ShaderNodeBump")
        bump.inputs["Distance"].default_value = 0.02 * min(width, height)
        links.new(image("height", False), bump.inputs["Height"])
        links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    return mat


def paint(obj, mat):
    """Give obj, and every mesh or curve under it, the material."""
    for item in [obj] + list(obj.children_recursive):
        if item.type in ("MESH", "CURVE", "FONT", "SURFACE", "META"):
            item.data.materials.clear()
            item.data.materials.append(mat)
    return obj


# ── objects ──────────────────────────────────────────────────────────────


def _bounds(objects, update=True):
    if update:
        bpy.context.view_layer.update()
    points = []
    for obj in objects:
        if obj.type in ("MESH", "CURVE", "FONT", "SURFACE", "META"):
            points.extend(obj.matrix_world @ Vector(corner) for corner in obj.bound_box)
    if not points:
        _fail("the imported file has no visible geometry.")
    lo = Vector((min(p.x for p in points), min(p.y for p in points), min(p.z for p in points)))
    hi = Vector((max(p.x for p in points), max(p.y for p in points), max(p.z for p in points)))
    return lo, hi


def _gather(name, new_objects, size, at, stand, rotate=(0, 0, 0)):
    bpy.context.view_layer.update()
    holder = empty(name)
    for obj in new_objects:
        if obj.parent is None or obj.parent not in new_objects:
            world = obj.matrix_world.copy()
            obj.parent = holder
            obj.matrix_world = world
    holder.rotation_euler = tuple(math.radians(float(a)) for a in rotate)
    lo, hi = _bounds(new_objects)
    extent = max(hi - lo)
    if size:
        holder.scale = (size / extent,) * 3
        bpy.context.view_layer.update()
        lo, hi = _bounds(new_objects)
    centre = (lo + hi) / 2
    offset = Vector(at) - Vector((centre.x, centre.y, lo.z if stand else centre.z))
    holder.location = holder.location + offset
    return holder


def _append_blend(source):
    # Appended, not opened: the file's own scene, camera and settings stay out of the shot.
    with bpy.data.libraries.load(source, link=False) as (found, wanted):
        wanted.objects = list(found.objects)
    for obj in wanted.objects:
        if obj is not None:
            bpy.context.scene.collection.objects.link(obj)


_IMPORTERS = {
    ".blend": _append_blend,
    ".glb": lambda p: bpy.ops.import_scene.gltf(filepath=p),
    ".gltf": lambda p: bpy.ops.import_scene.gltf(filepath=p),
    ".obj": lambda p: bpy.ops.wm.obj_import(filepath=p),
    ".fbx": lambda p: bpy.ops.import_scene.fbx(filepath=p),
    ".stl": lambda p: bpy.ops.wm.stl_import(filepath=p),
    ".ply": lambda p: bpy.ops.wm.ply_import(filepath=p),
    ".usd": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".usda": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".usdc": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".usdz": lambda p: bpy.ops.wm.usd_import(filepath=p),
}


def model(file, size=None, at=(0, 0, 0), stand=True, rotate=(0, 0, 0)):
    """Import a .blend/.glb/.gltf/.obj/.fbx/.stl/.ply/.usd(z) model under one empty.

    size scales its largest side to that many metres; stand puts its base at `at`;
    rotate turns it by (x, y, z) degrees first, for a model that lies down or faces away.
    The file's own cameras and lights are left out. Texture images it names but that are
    not beside it are listed as missing_textures.
    """
    source = _track_asset(path(file))
    ext = os.path.splitext(source)[1].lower()
    if ext not in _IMPORTERS:
        _fail("kit.model reads %s, not %s." % (", ".join(sorted(_IMPORTERS)), ext or file))
    if not os.path.isfile(source):
        _fail("no file at %s." % file)
    before = set(bpy.data.objects)
    images_before = set(bpy.data.images)
    _IMPORTERS[ext](source)
    new_objects = []
    for obj in [obj for obj in bpy.data.objects if obj not in before]:
        if obj.type in ("CAMERA", "LIGHT"):
            bpy.data.objects.remove(obj, do_unlink=True)
        elif obj.users_scene:
            new_objects.append(obj)
    missing = sorted({
        os.path.basename(bpy.path.abspath(image.filepath)) for image in bpy.data.images
        if image not in images_before and image.source == "FILE" and image.packed_file is None
        and image.filepath and not os.path.isfile(bpy.path.abspath(image.filepath))
    })
    if missing:
        _say(model=file, missing_textures=missing[:12])
    return _gather("Model", new_objects, size, at, stand, rotate)


def svg(file, size=1.0, depth=0.08, bevel=0.006, at=(0, 0, 0), stand=True, mat=None):
    """Extrude an SVG logo into a solid `size` metres wide, standing up facing the camera."""
    source = _track_asset(path(file))
    if not os.path.isfile(source):
        _fail("no file at %s." % file)
    before = set(bpy.data.objects)
    bpy.ops.import_curve.svg(filepath=source)
    curves = [obj for obj in bpy.data.objects if obj not in before and obj.type == "CURVE"]
    if not curves:
        _fail("%s has no shapes Blender can read." % file)
    lo, hi = _bounds(curves)  # updates the view layer first
    extent = max(hi.x - lo.x, hi.y - lo.y) or 1.0
    factor = size / extent
    for obj in curves:
        local = factor * max(obj.matrix_world.to_scale())
        obj.data.extrude = depth / 2 / local
        obj.data.bevel_depth = bevel / local
        obj.data.fill_mode = "BOTH"
    holder = empty("Logo")
    for obj in curves:
        world = obj.matrix_world.copy()
        obj.parent = holder
        obj.matrix_world = world
    holder.scale = (factor,) * 3
    holder.rotation_euler = (math.radians(90), 0, 0)
    bpy.context.view_layer.update()
    lo, hi = _bounds(curves)
    centre = (lo + hi) / 2
    holder.location = Vector(at) - Vector((centre.x, centre.y, lo.z if stand else centre.z))
    if mat is not None:
        paint(holder, mat)
    return holder


_CJK_FONTS = {
    "darwin": ["/System/Library/Fonts/STHeiti Medium.ttc", "/System/Library/Fonts/Hiragino Sans GB.ttc",
               "/System/Library/Fonts/Supplemental/Arial Unicode.ttf", "/Library/Fonts/Arial Unicode.ttf"],
    "win32": ["C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf",
              "C:/Windows/Fonts/YuGothB.ttc", "C:/Windows/Fonts/malgunbd.ttf"],
    "linux": ["/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
              "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"],
}


def text(body, size=0.5, depth=0.08, bevel=0.006, font=None, at=(0, 0, 0), mat=None):
    """Solid 3D words standing up facing the camera, centred on `at`.

    font is a .ttf/.otf/.ttc path; without one, words outside Latin use a system CJK font.
    """
    curve = bpy.data.curves.new("Text", "FONT")
    curve.body = body
    curve.size = size
    curve.extrude = depth / 2
    curve.bevel_depth = bevel
    curve.align_x = "CENTER"
    curve.align_y = "CENTER"
    chosen = path(font) if font else None
    if chosen is None and any(ord(ch) > 0x2E7F for ch in body):
        platform = "win32" if sys.platform.startswith("win") else "darwin" if sys.platform == "darwin" else "linux"
        chosen = next((f for f in _CJK_FONTS[platform] if os.path.isfile(f)), None)
        if chosen is None:
            _fail("no system font here has these characters; pass font= a .ttf/.otf/.ttc that does.")
    if chosen:
        try:
            curve.font = bpy.data.fonts.load(_track_asset(chosen), check_existing=True)
        except RuntimeError:
            _fail("Blender cannot read the font %s." % (font or chosen))
    obj = _link(bpy.data.objects.new("Text", curve))
    obj.location = at
    obj.rotation_euler = (math.radians(90), 0, 0)
    if mat is not None:
        paint(obj, mat)
    return obj


# ── render ───────────────────────────────────────────────────────────────


def _cycles_gpu(scene):
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except KeyError:
        return "CPU"
    for kind in ("METAL", "OPTIX", "CUDA", "HIP", "ONEAPI"):
        try:
            prefs.compute_device_type = kind
        except TypeError:
            continue
        prefs.get_devices()
        if any(device.type == kind for device in prefs.devices):
            for device in prefs.devices:
                device.use = device.type == kind
            scene.cycles.device = "GPU"
            return kind
    scene.cycles.device = "CPU"
    return "CPU"


def _reflections(scene):
    """EEVEE reflects and refracts what is off screen through a sphere probe.

    Without one, glass and clear-coated surfaces show blocky patches where screen
    tracing falls back to the world colour (seen on Blender 5.3.1, 2026-12-11).
    """
    if any(obj.type == "LIGHT_PROBE" for obj in scene.objects):
        return
    aim = scene.camera.constraints[0].target if scene.camera.constraints and \
        getattr(scene.camera.constraints[0], "target", None) else None
    data = bpy.data.lightprobes.new("Reflections", "SPHERE")
    data.influence_distance = 12.0
    probe = _link(bpy.data.objects.new("Reflections", data))
    bpy.context.view_layer.update()
    at = aim.matrix_world.translation.copy() if aim else Vector((0, 0, 1))
    # A probe on or under the floor captures the inside of the floor.
    at.z = max(at.z, 0.5)
    probe.location = at


def _engine(scene, engine, preview, samples):
    if engine == "eevee":
        for name in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
            try:
                scene.render.engine = name
                break
            except TypeError:
                continue
        else:
            _fail("this Blender has no EEVEE engine.")
        scene.eevee.taa_render_samples = samples or (16 if preview else 64)
        _reflections(scene)
        for attr in ("use_raytracing", "use_shadows"):
            if hasattr(scene.eevee, attr):
                setattr(scene.eevee, attr, True)
        return "EEVEE"
    scene.render.engine = "CYCLES"
    # With denoising, 32 samples looks like 128 on glass and metal; volumes look the same at 8.
    # Stills use the same count, so a full-size still times a frame of the clip.
    scene.cycles.samples = samples or 32
    scene.cycles.use_denoising = True
    scene.render.use_persistent_data = True
    scene.cycles.seed = 0
    scene.cycles.use_animated_seed = False
    return "CYCLES " + _cycles_gpu(scene)


# ── render preflight ─────────────────────────────────────────────────────


@contextmanager
def _static_subdivision(scene, enabled):
    """Evaluate costly, independent subdivision once. Keep the editable source
    mesh and modifier for saving, including when rendering raises an error."""
    swaps, report = [], []
    remaining_faces = 2000000
    started = time.monotonic()
    try:
        for obj in list(scene.objects) if enabled else ():
            if obj.type != "MESH" or obj.hide_render:
                continue
            mesh = obj.data
            corners, faces = len(mesh.loops), len(mesh.polygons)
            for mod in obj.modifiers:
                if not mod.show_render:
                    continue
                # Estimate common multipliers without evaluating the stack.
                if mod.type == "ARRAY" and mod.fit_type == "FIXED_COUNT":
                    corners *= mod.count
                    faces *= mod.count
                    if faces < 100000:
                        continue
                elif mod.type in ("SUBSURF", "MULTIRES") and mod.render_levels:
                    # First level makes one quad per face corner, then four per quad.
                    faces = corners * 4 ** (mod.render_levels - 1)
                    corners = faces * 4
                    if faces < 100000 and mod.render_levels < 4:
                        continue
                else:
                    continue
                entry = dict(object=obj.name, modifier=mod.type, faces=faces, status="kept")
                report.append(entry)
                if (mod.type != "SUBSURF" or faces > remaining_faces
                        or len(obj.modifiers) != 1 or mesh.users != 1
                        or obj.library or mesh.library or obj.override_library or obj.mode != "OBJECT"
                        or obj.animation_data or mesh.animation_data or mesh.shape_keys
                        or not mod.show_viewport or not obj.visible_get() or scene.render.use_simplify
                        or getattr(mod, "use_adaptive_subdivision", False)
                        or getattr(getattr(obj, "cycles", None), "use_adaptive_subdivision", False)):
                    continue
                levels = mod.levels
                try:
                    mod.levels = mod.render_levels
                    graph = bpy.context.evaluated_depsgraph_get()
                    cached = bpy.data.meshes.new_from_object(
                        obj.evaluated_get(graph), preserve_all_data_layers=True, depsgraph=graph)
                    if len(cached.polygons) != faces:
                        bpy.data.meshes.remove(cached)
                        continue
                except RuntimeError as error:
                    entry["error"] = str(error)[:160]
                    continue
                finally:
                    mod.levels = levels
                swaps.append((obj, mesh, mod, cached))
                mod.show_viewport = mod.show_render = False
                obj.data = cached
                remaining_faces -= faces
                entry["status"] = "cached"
        if report:
            _say(subdivision=report[:24], subdivision_seconds=round(time.monotonic() - started, 2))
        yield
    finally:
        for obj, mesh, mod, cached in reversed(swaps):
            obj.data = mesh
            mod.show_viewport = mod.show_render = True
            bpy.data.meshes.remove(cached)


def contact(subject, support, tolerance=0.001):
    """Assert vertical contact on a flat support, including model children.
    Stills show warnings. A render requires the declared bounds to meet."""
    if subject is None or support is None or tolerance < 0:
        _fail("kit.contact needs two objects and a non-negative tolerance in metres.")
    _state.setdefault("contacts", []).append((subject, support, float(tolerance)))


def _check_contacts(scene):
    if not _state.get("contacts"):
        return
    graph = bpy.context.evaluated_depsgraph_get()

    def bounds(root):
        return _bounds([obj.evaluated_get(graph) for obj in [root, *root.children_recursive]
                        if not obj.hide_render], update=False)

    for subject, support, tolerance in _state["contacts"]:
        if subject.hide_render:
            continue
        low, high = bounds(subject)
        base, top = bounds(support)
        gap = low.z - top.z
        if support.hide_render or any(high[i] <= base[i] or low[i] >= top[i] for i in (0, 1)):
            issue = "unsupported"
        elif abs(gap) > tolerance:
            issue = "floating" if gap > 0 else "penetration"
        else:
            continue
        _state["warnings"].append(_contact_issue(scene, subject, support, issue, gap))


def _contact_issue(scene, subject, support, issue, gap):
    warning = dict(issue=issue, frame=scene.frame_current, subject=subject.name, support=support.name)
    if issue != "unsupported":
        warning.update(gap_m=round(gap, 6), move_z_m=round(-gap, 6))
    return warning


def _review_hints(scene):
    """Advisory only. Intent is unknown without a contact declaration.
    Bound both the pair scan and the view probes to small product scenes."""
    hints = _state["hints"]
    if len(scene.objects) > 64 or len(hints) >= 24:
        return
    graph = bpy.context.evaluated_depsgraph_get()
    cam = scene.camera.evaluated_get(graph)
    if _state.get("sky_visible") and not scene.render.film_transparent and cam.data.type == "PERSP":
        # A sky panorama can look like a stretched reflection below the horizon.
        # Probe actual camera rays so a floor hiding that part needs no warning.
        corners = cam.data.view_frame(scene=scene)
        rotation = cam.matrix_world.to_quaternion()
        origin = cam.matrix_world.translation
        below = visible = 0
        for u in (0.1, 0.5, 0.9):
            a = corners[0].lerp(corners[1], u)
            b = corners[3].lerp(corners[2], u)
            for v in (0.1, 0.5, 0.9):
                ray = rotation @ a.lerp(b, v).normalized()
                if not scene.ray_cast(graph, origin, ray, distance=cam.data.clip_end)[0]:
                    visible += 1
                    below += int(ray.z < 0)
        if not visible or below >= 2:
            hints.append(dict(issue="check_below_horizon" if visible else "check_sky_occlusion",
                              frame=scene.frame_current, world_rays=visible, below_horizon=below))

    if _state.get("contacts"):
        return
    # Allow adjacent planks with bevelled edges. Count one contact per height.
    seen = set()
    meshes = [o.evaluated_get(graph) for o in scene.objects
              if o.type == "MESH" and not o.hide_render and o.visible_get()]
    boxes = [(o, *_bounds([o], update=False)) for o in meshes if len(o.data.vertices)]
    for support, base, top in boxes:
        size = top - base
        if (len(support.original.data.polygons) not in (1, 6) or min(size.x, size.y) <= 3 * size.z
                or any(m.type not in ("BEVEL", "WEIGHTED_NORMAL") for m in support.modifiers)
                or abs(support.matrix_world.to_quaternion().to_matrix()[2][2]) < 0.9999):
            continue
        for subject, low, high in boxes:
            gap = low.z - top.z
            key = (subject, round(top.z, 4))
            if (subject == support or key in seen or not 0.001 < abs(gap) <= (high.z - low.z) * 0.1
                    or max(size.x, size.y) < max(high.x - low.x, high.y - low.y)
                    or any(min(high[i], top[i]) - max(low[i], base[i]) < (high[i] - low[i]) * 0.25
                           for i in (0, 1))):
                continue
            seen.add(key)
            issue = "floating" if gap > 0 else "penetration"
            hints.append(_contact_issue(scene, subject, support, issue, gap))
            if len(hints) >= 24:
                return


def _review_sheet(ffmpeg, clip, count):
    """Decode the delivered pixels, including on a resumed render."""
    folder = path("blender/previews/" + _state["stem"])
    os.makedirs(folder, exist_ok=True)
    target = os.path.join(folder, "review.png")
    if os.path.isfile(target):
        os.remove(target)
    picks = sorted({0, count // 2, count - 1})
    select = "+".join("eq(n,%d)" % frame_index for frame_index in picks)
    filters = ("select='%s',scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease,"
               "tile=%dx1" % (select, len(picks)))
    result = subprocess.run([ffmpeg, "-v", "error", "-i", clip, "-vf", filters, "-frames:v", "1", "-y", target],
                            capture_output=True, text=True)
    if result.returncode or not os.path.isfile(target):
        _state["warnings"].append(dict(issue="review_unavailable", detail=result.stderr[-240:]))
        return None
    return _rel(target)


def _save_frame(scene, target):
    partial = target + ".part.png"
    bpy.ops.render.render(write_still=False)
    bpy.data.images["Render Result"].save_render(filepath=partial, scene=scene)
    os.replace(partial, target)


def _rel(absolute):
    return os.path.relpath(absolute, _state["production"]).replace(os.sep, "/")


def _stills(scene, args):
    try:
        times = [float(t) for t in args.stills.split(",") if t.strip()]
    except ValueError:
        _fail("--stills takes seconds separated by commas, like 0,1.5,3.")
    if not times or len(times) > 12:
        _fail("--stills takes 1 to 12 times.")
    folder = os.path.join(_state["production"], "blender", "previews", _state["stem"])
    os.makedirs(folder, exist_ok=True)
    for old in os.listdir(folder):
        if old.endswith(".png"):
            os.remove(os.path.join(folder, old))
    scene.render.resolution_percentage = args.scale or 50
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    started = time.time()
    written = []
    for t in times:
        number = min(max(frame(t), scene.frame_start), scene.frame_end)
        scene.frame_set(number)
        _check_contacts(scene)
        _review_hints(scene)
        target = os.path.join(folder, "t%.2f.png" % t)
        _save_frame(scene, target)
        written.append(_rel(target))
    _say(stills=written, seconds=round(time.time() - started, 1))


def _content(file):
    content = hashlib.sha256()
    with open(file, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            content.update(chunk)
    return content


def _signature(scene, args, engine):
    digest = hashlib.sha256()
    for file in (_state["script"], os.path.abspath(__file__), *sorted(_state.get("inputs", ()))):
        content = _content(file)
        approved = _state.get("native_hashes", {}).get(os.fspath(file))
        if approved and approved != content.hexdigest():
            raise ValueError("A Blender library changed while building the shot. Run the scene again: " + str(file))
        digest.update(os.fsencode(file) + b"\0" + content.digest())
    digest.update(json.dumps([scene.render.resolution_x, scene.render.resolution_y, scene.render.fps,
                              scene.frame_start, scene.frame_end, engine, args.samples, args.scale, args.no_optimize,
                              bpy.app.version_string]).encode())
    return digest.hexdigest()[:10]


def _read_record(file):
    """A small JSON record, or {} when it is missing or unreadable."""
    try:
        with open(file, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_record(file, data):
    """Replace a small JSON record in one step, so a stop never leaves half of one."""
    partial = file + ".part"
    with open(partial, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(partial, file)


def _drop_frames(frames_root):
    """Delete this shot's frame folders once its clip is encoded. Only a real folder named
    <shot>-<signature> directly inside the production's blender/frames goes, never a link."""
    inside = os.path.normcase(os.path.join(os.path.realpath(_state["production"]), "blender", "frames"))
    for name in os.listdir(frames_root) if os.path.isdir(frames_root) else ():
        folder = os.path.join(frames_root, name)
        stem, _, suffix = name.rpartition("-")
        if (stem == _state["stem"] and re.fullmatch(r"[0-9a-f]{10}", suffix) and not os.path.islink(folder)
                and os.path.isdir(folder) and os.path.normcase(os.path.dirname(os.path.realpath(folder))) == inside):
            shutil.rmtree(folder, ignore_errors=True)


def _render(scene, args, engine):
    out = args.out or "media/blender/%s.mp4" % _state["stem"]
    if os.path.isabs(out) or not out.lower().endswith(".mp4"):
        _fail("--out is an .mp4 path inside the production folder.")
    out_abs = path(out)
    if not out_abs.startswith(os.path.join(_state["production"], "")):
        _fail("--out is an .mp4 path inside the production folder.")
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        _fail("ffmpeg is not on PATH, so the frames cannot be joined into a clip.")

    frames_root = os.path.join(_state["production"], "blender", "frames")
    signature = _signature(scene, args, engine)
    folder = os.path.join(frames_root, "%s-%s" % (_state["stem"], signature))
    record = os.path.join(_state["production"], "blender", _state["stem"] + ".render.json")
    scene.render.resolution_percentage = args.scale or 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.color_depth = "8"

    numbers = list(range(scene.frame_start, scene.frame_end + 1))
    done = _read_record(record)
    # An intact clip of this exact shot needs nothing. Otherwise render what the kept frames lack.
    finished = (done.get("signature") == signature and done.get("clip") == _rel(out_abs)
                and os.path.isfile(out_abs) and done.get("sha256") == _content(out_abs).hexdigest())
    if not finished:
        os.makedirs(folder, exist_ok=True)
    todo = [] if finished else [n for n in numbers if not os.path.isfile(os.path.join(folder, "%05d.png" % n))]
    started = time.time()
    samples = {numbers[0], numbers[len(numbers) // 2], numbers[-1]}
    for index, number in enumerate(todo):
        scene.frame_set(number)
        if number in samples:
            _review_hints(scene)
        _save_frame(scene, os.path.join(folder, "%05d.png" % number))
        if index == 0:
            each = time.time() - started
            _say(first_frame_seconds=round(each, 2), frames_left=len(todo) - 1,
                 estimate_minutes=round(each * (len(todo) - 1) / 60, 1))
        elif (index + 1) % 30 == 0:
            _say(frames_done=len(numbers) - len(todo) + index + 1, frames=len(numbers))

    if not finished:
        os.makedirs(os.path.dirname(out_abs), exist_ok=True)
        partial = out_abs + ".part.mp4"
        encoded = subprocess.run([
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-framerate", str(scene.render.fps), "-start_number", str(scene.frame_start),
            "-i", os.path.join(folder, "%05d.png"), "-frames:v", str(len(numbers)),
            "-c:v", "libx264", "-preset", "medium", "-crf", "14", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", partial,
        ], capture_output=True, text=True)
        if encoded.returncode != 0:
            _fail("ffmpeg could not join the frames: " + (encoded.stderr or "").strip()[-400:])
        os.replace(partial, out_abs)
        # Frames stay until the clip and its record are written, so a stopped render continues.
        _write_record(record, dict(signature=signature, clip=_rel(out_abs), sha256=_content(out_abs).hexdigest()))

    review = _review_sheet(ffmpeg, out_abs, len(numbers))
    _drop_frames(frames_root)
    return dict(review=review, clip=_rel(out_abs), frames=len(numbers), rendered=len(todo), fps=scene.render.fps,
                size=[scene.render.resolution_x * scene.render.resolution_percentage // 100,
                      scene.render.resolution_y * scene.render.resolution_percentage // 100],
                seconds=round(time.time() - started, 1))


_REPAIR_ADVICE = ("Add move_z_m to the subject's world Z (negative lowers it), check horizontal overlap "
                  "and sky visibility, then preview again.")
# The delivery limit in video-timeline-tool.ts: a first check plus at most two repairs (1216-S8-2).
_REPAIR_LIMIT = ("This shot reached the repair limit for this run: a first check plus two repairs. "
                 "Do not change or render it again in this run; report what still fails, what you kept, "
                 "and what the user can choose.")
_REFUSALS_PER_RUN = 3


def _refused_render_advice():
    """Count this shot's refused renders per model run, beside its render record."""
    token = os.environ.get("ORKAS_RUN_TOKEN", "")
    if not token:
        # A manual or test run has no run token, so it keeps the open repair advice.
        return _REPAIR_ADVICE
    file = os.path.join(_state["production"], "blender", _state["stem"] + ".refused.json")
    run = hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]
    seen = _read_record(file)
    count = seen.get("count") if seen.get("run") == run else 0
    count = (count if type(count) is int and count > 0 else 0) + 1
    try:
        _write_record(file, dict(run=run, count=count))
    except OSError:
        pass
    return _REPAIR_ADVICE if count < _REFUSALS_PER_RUN else _REPAIR_LIMIT


def finish(samples=None, optimize_static=True, expect_sky=False, custom_asset_reason=None):
    """Render what the command asked for: --stills previews or the --render clip."""
    scene = _scene()
    args = _state["args"]
    if scene.camera is None:
        _fail("the shot has no camera; add one with kit.camera(...).")
    if _state.get("native_selections"):
        used_assets = _state["native_module"].bindings(scene, _state["native_selections"],
                                                       _state["native_libraries"], _state.get("source_shaders", {}))
        scene["orkas_native_assets"] = json.dumps(used_assets, ensure_ascii=True)
        _say(native_assets=used_assets)
    elif args.review_assets:
        reason = custom_asset_reason.strip() if isinstance(custom_asset_reason, str) else ""
        if not reason:
            _fail("Bind a suitable catalog asset or pass the specific missing fit as custom_asset_reason to kit.finish.")
        scene["orkas_custom_asset_reason"] = reason
        _say(custom_asset_reason=reason)
    engine = args.engine or _state["engine"]
    used = _engine(scene, engine, bool(args.stills), args.samples or samples)
    _say(engine=used, blender=bpy.app.version_string, kit=KIT_VERSION)
    _state["warnings"], _state["hints"] = [], []
    if expect_sky and (not _state.get("sky_visible") or scene.render.film_transparent):
        _state["warnings"].append(dict(issue="sky_not_visible"))
    with _static_subdivision(scene, optimize_static and not args.no_optimize):
        if args.stills:
            _stills(scene, args)
        else:
            # Test only contacts and sky settings the author explicitly asserted.
            # A bad frame must not leave a partial render or pass via cached PNGs.
            if _state.get("contacts"):
                for number in sorted({scene.frame_start, (scene.frame_start + scene.frame_end + 1) // 2, scene.frame_end}):
                    scene.frame_set(number)
                    _check_contacts(scene)
            if _state["warnings"]:
                _say(review_warnings=_state["warnings"][:24])
                _fail("Declared contact or sky check failed. " + _refused_render_advice())
            result = _render(scene, args, used)
    if _state["warnings"]:
        _say(review_warnings=_state["warnings"][:24])
    if _state["hints"]:
        _say(review_hints=_state["hints"])
    if args.render:
        blend = None
        if not args.no_blend:
            blend_abs = os.path.join(_state["production"], "blender", _state["stem"] + ".blend")
            bpy.ops.wm.save_as_mainfile(filepath=blend_abs, copy=True)
            blend = _rel(blend_abs)
        _say(blend=blend, **result)
