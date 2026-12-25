# SPDX-License-Identifier: GPL-2.0-or-later
"""Browse native .blend assets without importing, or append one named datablock."""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import bpy


KINDS = ("materials", "collections", "objects", "node_groups", "actions", "worlds")
ESSENTIAL_DIRS = ("nodes", "geometry_nodes")


def roots(production):
    datafiles = bpy.utils.system_resource("DATAFILES", path="assets")
    return {"project": Path(production).resolve(), "orkas": Path(__file__).resolve().parent,
            **({"essentials": Path(datafiles).resolve()} if datafiles else {})}


def resolve(production, source):
    prefix, _, relative = source.partition(":")
    base = roots(production).get(prefix)
    parts = relative.split("/")
    if (not base or not relative or any(p in ("", ".", "..") for p in parts)
            or "\\" in relative or ":" in relative or not relative.lower().endswith(".blend")
            or (prefix == "project" and parts[0] != "media")
            or (prefix == "orkas" and relative != "studio.blend")
            or (prefix == "essentials" and parts[0] not in ESSENTIAL_DIRS)):
        raise ValueError("Invalid Blender asset source: " + source)
    file = (base / relative).resolve()
    boundary = base / "media" if prefix == "project" else base
    if not file.is_relative_to(boundary) or not file.is_file():
        raise ValueError("Unavailable Blender asset source: " + source)
    return file


def sources(production):
    for prefix, base in roots(production).items():
        if prefix == "orkas":
            files = [base / "studio.blend"]
        else:
            folders = ("media",) if prefix == "project" else ESSENTIAL_DIRS
            files = sorted(file for folder in folders for file in (base / folder).rglob("*.blend"))
        for file in files:
            yield prefix + ":" + file.relative_to(base).as_posix()


def catalog(production, kind=None, query="", source=None):
    rows, warnings = [], []
    for key in ([source] if source else sources(production)):
        try:
            file = resolve(production, key)
            # Regular project files often have useful named parts without Asset Browser marks.
            with bpy.data.libraries.load(str(file), assets_only=not key.startswith("project:")) as (data, _):
                for group in ((kind,) if kind else KINDS):
                    for name in sorted(getattr(data, group), key=str.casefold):
                        if all(word in name.casefold() for word in query.casefold().split()):
                            rows.append(dict(source=key, kind=group, name=name))
        except (OSError, RuntimeError, ValueError) as exc:
            if source:
                raise
            warnings.append({"source": key, "error": str(exc)})
    return rows, warnings


def fingerprint(file):
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def append(file, source, kind, name):
    if kind not in KINDS or not name:
        raise ValueError("Choose a listed Blender asset kind and name.")
    with bpy.data.libraries.load(str(file), link=False, assets_only=not source.startswith("project:")) as (data, dest):
        if name not in getattr(data, kind):
            raise ValueError(f"Blender asset not found: {source} / {kind} / {name}")
        setattr(dest, kind, [name])
    block = getattr(dest, kind)[0]
    if block is None:
        raise ValueError(f"Blender could not append {source} / {kind} / {name}")
    return block


def external_files(block, production):
    # Appended materials can refer to editable images next to the source blend.
    # Track these bytes too, so swapping a map cannot reuse yesterday's frames.
    dependencies = {}
    for item, owners in bpy.data.user_map().items():
        for owner in owners:
            dependencies.setdefault(owner, []).append(item)
    pending, seen = [block], set()
    allowed = roots(production)
    boundaries = [allowed["project"] / "media", *(p for k, p in allowed.items() if k != "project")]
    while pending:
        item = pending.pop()
        if item in seen:
            continue
        seen.add(item)
        if item.library:
            raise ValueError(f"Pack or make linked data local in the source .blend: {item.name}")
        if isinstance(item, bpy.types.Image) and item.source not in ("GENERATED", "VIEWER") and not item.packed_files:
            file = Path(bpy.path.abspath(item.filepath, library=item.library)).resolve()
            if item.source != "FILE" or not file.is_file() or not any(file.is_relative_to(base) for base in boundaries):
                raise ValueError(f"Pack the image in its .blend or stage its file beside the library: {item.name}")
            item.pack()
            yield file
        pending.extend(dependencies.get(item, ()))


def surface_nodes(material):
    """Follow the active material outputs back to the editable shader nodes."""
    tree = material.node_tree
    if not tree:
        return set()
    pending = [n for n in tree.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output]
    reached = set(pending)
    while pending:
        for socket in pending.pop().inputs:
            for link in socket.links:
                node = link.from_node
                if node not in reached:
                    reached.add(node)
                    pending.append(node)
    return {n for n in reached if n.type not in ("OUTPUT_MATERIAL", "REROUTE", "FRAME")}


def retains_shader(material, original):
    active = {n.as_pointer() for n in surface_nodes(material)}
    for node in original:
        try:
            if node.as_pointer() in active:
                return True
        except ReferenceError:
            continue
    return False


def renderable_lamp(collection):
    if collection.hide_render and not collection.animation_data:
        return False
    for obj in collection.objects:
        if obj.type == "LIGHT" and (not obj.hide_render or obj.animation_data):
            if obj.data.energy > 0 or obj.data.animation_data or obj.data.node_tree:
                return True
    return any(renderable_lamp(child) for child in collection.children)


def bindings(scene, selections, libraries, shaders):
    # user_map includes datablock dependencies such as action -> animated object,
    # material -> mesh -> object and nested groups. Ignore detached datablocks,
    # Asset Browser marks and fake users, all of which survive an append.
    owners = bpy.data.user_map()
    active = {scene, scene.collection, *scene.objects, *scene.collection.children_recursive}
    if scene.world:
        active.add(scene.world)
    for key, block in selections.items():
        pending, seen = [block], set()
        while pending:
            item = pending.pop()
            if item in active:
                break
            if item not in seen:
                seen.add(item)
                pending.extend(owners.get(item, ()))
        else:
            raise ValueError(f"Blender asset not used by this scene: {key[0]} / {key[2]}")
        if key in shaders and not retains_shader(block, shaders[key]):
            raise ValueError(f"No source shader remains connected in {key[2]}. Adjust the existing shader inputs, "
                             "or use a separate custom material and remove this selection.")
        if key[1] == "collections":
            kinds = {obj.type for obj in block.all_objects}
            if "LIGHT" in kinds and kinds <= {"LIGHT", "EMPTY"} and not renderable_lamp(block):
                raise ValueError(f"Selected rig {key[2]} has no renderable light. Adjust active lamp power or "
                                 "placement, or remove the unused selection.")
    return [dict(source=source, kind=kind, name=name, datablock=block.name, sha256=libraries[source])
            for (source, kind, name), block in selections.items()]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--kind", choices=KINDS)
    parser.add_argument("--query", default="")
    parser.add_argument("--source")
    parser.add_argument("--pin", action="store_true", help="Include the SHA-256 of one named source.")
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--limit", type=int, default=64)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    if args.offset < 0 or not 1 <= args.limit <= 256:
        parser.error("Use a nonnegative offset and a limit of 1..256.")
    production = Path(__file__).resolve().parents[2]
    if args.pin and not args.source:
        parser.error("--pin needs one --source from the catalog.")
    rows, warnings = catalog(production, args.kind, args.query, args.source)
    result = dict(total=len(rows), offset=args.offset, assets=rows[args.offset:args.offset + args.limit], warnings=warnings)
    if args.pin:
        result["sha256"] = fingerprint(resolve(production, args.source))
    print("ORKAS_ASSETS " + json.dumps(result, ensure_ascii=True), flush=True)
