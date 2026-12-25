# Static parts with Sculta

Use this for missing rigid shapes you can specify, such as a housing with cutouts, a knob, or a section for an explainer. Respect supplied models, approved shots and real product references. Label an illustrative design as such. Do not invent specifications or process an existing scene through Sculta. Keep its cameras, rig, animation and materials in the original renderer.

Write one UTF-8 Sculta-Pipe file directly in the production folder, e.g. `dial/item.sculta`. Name each visible part. Coordinates are Z up with solids centred on their origin. Use explicit units. Leave the assembly near the origin for the studio camera.

```sculta
units("mm")
body = box(120,80,24) | bevel(vertical,8,4)
  | cut(cyl(8,40))
  | mat("aluminium", color=(0.56,0.62,0.68), metallic=0.7, roughness=0.32)
dial = cyl(22,10,64) | move(0,0,17)
  | mat("orange", color=(0.98,0.33,0.08), roughness=0.26)
```

Run from the working directory with the current production and video ID.

```bash
"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" video-studio sculta -- --input dial/item.sculta --video main
```

The first use downloads a verified Sculta runtime from npm. The source stays local. When network use is excluded add `--offline` for cached use only. Add `--drawing` for a dimensioned SVG. On a modeling error check the reported line, reduce complexity or split the assembly. If unavailable, reuse existing local assets or build the missing geometry in the chosen renderer where feasible. Preserve prior work.

- The receipt gives production-relative paths for the editable `source`, complete `glb`, inspection `png` and optional `svg`. Check dimensions and appearance. Use the SVG only for a suitable diagram with verified dimensions. Keep video titles editable. A PNG checks the object only. Render the intended pose for [Director framing](direction.md#framing).
- For a [planned shot](three.md#planned-shots), put the returned `model` ID in `scene3d.model`. The GLB is Y up in metres. Fit camera distance to the actual dimensions. For this example try `"distance":0.3,"pitch":32` in 16:9. For part motion use the named nodes in a custom Three.js page or [Blender](blender.md) scene. Set lighting, animation and effects there.
- Reuse the same ID across shots. To revise geometry edit a working copy of the source and run again. Bind the new ID only to affected unlocked shots through the normal board revision. Keep the prior files.
