# SPDX-License-Identifier: GPL-2.0-or-later
"""Author the bundled studio.blend with the oldest supported Blender (4.2).

Run once when editing the asset pack: blender -b --factory-startup -Y -P
build_studio_library.py -- path/to/studio.blend. Production opens the saved
datablocks directly; it does not run this file.
"""
from pathlib import Path
import sys

import bpy
from mathutils import Vector


def mark(block, description):
    block.asset_mark()
    block.asset_data.description = description
    return block


def finish(name, colour, roughness, **values):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = colour
    shader.inputs["Roughness"].default_value = roughness
    for key, value in values.items():
        shader.inputs[key].default_value = value
    mat.diffuse_color = colour
    return mat


def strip_rig(name, strips):
    rig = bpy.data.collections.new(name)
    for label, at, aim, colour, watts, width, height in strips:
        light = bpy.data.lights.new(label, "AREA")
        light.color, light.energy = colour, watts
        light.shape, light.size, light.size_y = "RECTANGLE", width, height
        lamp = bpy.data.objects.new(label, light)
        lamp.location = at
        lamp.rotation_euler = (Vector(aim) - lamp.location).to_track_quat("-Z", "Y").to_euler()
        rig.objects.link(lamp)
    return mark(rig, "Editable area lights aimed at a tabletop subject at the origin.")


gel = finish("Translucent Gel", (0.84, 0.096, 0.035, 1), 0.20,
             **{"Transmission Weight": 0.48, "Subsurface Weight": 0.24,
                "Subsurface Scale": 0.12, "IOR": 1.38, "Coat Weight": 0.35, "Coat Roughness": 0.14})
mark(gel, "Tinted translucent gel with subsurface scattering and a wet clear coat.")
metal = finish("Brushed Aluminum", (0.67, 0.72, 0.78, 1), 0.28,
               **{"Metallic": 1.0, "Anisotropic": 0.46})
mark(metal, "Satin aluminum with directional highlights. Orient the tangent along the brush.")
glass = finish("Clear Glass", (0.985, 0.996, 1.0, 1), 0.035,
               **{"Transmission Weight": 1.0, "IOR": 1.50})
mark(glass, "Low-roughness clear glass for a closed mesh at true scale.")
neon = strip_rig("Neon Strip Rig", [
    ("Cyan strip", (-3, 1.8, 2), (0, 0, .5), (.12, .67, 1), 440, .45, 3.5),
    ("Rose strip", (2.8, 1, 2.6), (0, 0, .5), (1, .13, .35), 520, .55, 3),
    ("Front softbox", (0, -3.5, 4), (0, 0, .45), (1, .88, .78), 440, 3, 2),
])
soft = strip_rig("Tabletop Softboxes", [
    ("Window key", (-2.5, -2.2, 4), (0, 0, .5), (1, .94, .86), 630, 3, 3.5),
    ("Edge strip", (2, 1.6, 2.7), (0, 0, .6), (.77, .87, 1), 370, .6, 3),
])
target = Path(sys.argv[sys.argv.index("--") + 1]).resolve()
bpy.data.libraries.write(str(target), {gel, metal, glass, neon, soft}, fake_user=True, compress=True)
