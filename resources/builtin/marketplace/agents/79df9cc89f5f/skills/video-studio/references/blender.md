# 3D shots with Blender

Blender renders a shot as a finished video clip with real light: glass and liquid
that bend light, brushed or polished metal, coated plastic, soft shadows, depth of
field. Use it for a product hero shot that has to look photographed. For stylised
3D, a logo spin or anything with words on it, [three.js](three.md) in the page is
faster and edits more easily; a Blender clip is pixels, so put words over it in
the page, not into the render.

It takes time. The first `blender.prepare` on a computer downloads Blender (350 to
400 MB) and shows its progress; say in one sentence that this happens once.
EEVEE renders a 1080p frame in about 1.5 seconds on a fast recent Mac, so a 5 s shot
at 30 fps takes about 4 minutes. Cycles takes about twice as long, and far longer with
smoke or clouds (see Render time); use it only when EEVEE cannot show what the shot
needs, such as light through thick glass.

## Choose native assets before designing the shot

Run `blender.prepare`, then run its `catalog_command` from the production directory. On a kit with this catalog but an older tool, use the returned Blender command followed by `blender/kit/native_assets.py --`. Read the actual source, kind and name. Filter with `--kind materials`, `--query gel`, or `--source orkas:studio.blend`; page with `--offset`. A user's own library goes under `media/` with its textures. The catalog lists project files first, then the studio pack and this Blender version's installed Essentials.

For each new Blender shot, use suitable existing models, materials, light rigs, actions or node groups. Preserve supplied whole-shot cameras and animation. Choose a custom Blender scene before saving the board if a planned template cannot take the chosen asset. Reuse the same bindings for framing and final render. For a new custom script include `--review-assets` after `--` on previews and renders. It requires a bound asset or the specific missing fit as `kit.finish(custom_asset_reason="...")`. Build missing elements to the brief. Respect explicit requests for custom work and existing shot locks.

For a missing rigid product or assembly, use [Sculta](sculta.md) where its geometry fits. Import the resulting GLB once per scene, then apply the chosen native assets as usual.

Use exact catalog entries with `kit.asset(source, kind, name)` after `kit.begin`. It returns an editable Blender datablock. Paint the intended mesh with a material, link a collection under the scene, link an object to a collection, assign a compatible action to its animation data or a world to the scene. Assign a node group to its modifier or group node and connect the used sockets. Adjust scale, exposure, material values and timing to fit this shot.

```python
gel = kit.asset("orkas:studio.blend", "materials", "Translucent Gel")
kit.paint(body_mesh, gel)
rig = kit.asset("orkas:studio.blend", "collections", "Neon Strip Rig")
bpy.context.scene.collection.children.link(rig)
```

For a Director framing reference, query each selected library once with `--source <source> --pin` and pass its returned `sha256` to `kit.asset(..., sha256=...)` in the shared scene. A changed approved library stops the run. Pack external dependencies into the approved library first.

Check the effect in a rendered pose. Adjust the source shader's inputs and the rig's lamp power, colour and placement. If you replace the entire shader or switch off the whole rig, remove that selection. `kit.finish` verifies scene connections and rejects disconnected source shaders and statically disabled light rigs. It prints sources and digests and saves them in `orkas_native_assets`. A connected group still needs a visual check. Stage loose image files beside the library or pack them. The shipped pack contains three Orkas materials and two area-light rigs. Installed Blender Essentials vary by Blender version.

## Choose materials before writing the shot

For a realistic shot, preserve the user's model and its finishes. Reuse suitable
local files. For each missing element run Poly Haven `stock.search` first, even
when the brief only describes the look. Use `hdri` for sky, daylight or outdoor
reflections and `texture` for visible grain, stone or other patterned surfaces.
A reflective product on a wooden table outdoors needs both. Match the preview
to the brief, then `stock.import` the picks in the same `production_dir` as
`blender.prepare`. Use each returned `use` line. Check that visible skies have the
right horizon, weather and surroundings. For visible clouds in daylight try
"partly cloudy sky" or "puresky". If the previews show only night or sunrise,
search again for the missing feature. A panorama supplies no physical ground
for shadows.

Use procedural substitutes only for missing elements when offline, external assets
are ruled out or no usable match is available. Respect a request for original
procedural work. If real photography is required, disclose any gap before
substituting. A plain studio backdrop needs no outdoor scenery.

## Steps

For a [planned shot](three.md#planned-shots) with a staged script, use the returned script after preparation. Keep the original GLB hierarchy, animated camera and frame offset. Reserve `kit.model` for placing a loose object. Follow the steps below for custom scenes.

1. Call `video_studio` with `op: "blender.prepare"` and the `production_dir`. It
   copies the scene kit to `blender/kit/` and returns `command`. When it refuses,
   do what its message says.
2. Write the shot as `blender/<shot>.py` in the production folder.
3. For a pending Director board, [preview one pose](direction.md#framing) and return to the board. For production checks run `cd "<production_dir>" && <command> blender/<shot>.py -- --stills 0,2.5`
   in the shell (in PowerShell, `;` instead of `&&`), then read the PNGs in
   `blender/previews/<shot>/` with `read_files`. Fix the script and preview again
   to get the framing, light, materials and contacts right (see Visual review).
   Preview and render repairs for a shot follow the same limit as delivery: a first
   check plus at most two repairs, then report what still fails and what was kept.
4. Render it with `-- --render`. After the first frame it prints an estimate of
   the minutes left; tell the user when that is more than a few. It writes
   `media/blender/<shot>.mp4` and `blender/<shot>.blend`. Run it again after a stop
   and it continues from the frames it has.
5. Inspect the decoded clip as below. For a timeline, add it to `assets.json`, as
   `{ "id": "bottle-3d", "kind": "video", "label": "3D 产品", "path": "media/blender/bottle.mp4", "origin": "edited" }`,
   and use it as a scene clip like any other video.

## Visual review

- For flat supports declare the intended contacts, e.g. `kit.contact(cup, tabletop)`
  and `kit.contact(leg, floor)` for each foot. Build a ground plane where feet
  are visible. Keep all intended floating objects out of those checks. If the sky
  must show through `kit.sky`, call `kit.finish(expect_sky=True)`.
- Stills show `review_warnings`. For floating or penetration add `move_z_m`
  to the whole subject's world Z (negative moves down). Check horizontal overlap
  for missing support. Preview again before rendering. The render checks these
  declarations at start, middle and end. Use visual inspection for curved or
  angled surfaces where flat bounds do not apply.
- In small shots `review_hints` also flags possible gaps over simple slabs and
  sky visibility problems. For `check_below_horizon`, look for a blurred or mirrored
  strip below a sky panorama. Lower the camera, tilt up, or add real terrain if
  needed. These hints are estimates. Keep intentional separation and framing.
- Read the render's `blender/previews/<shot>/review.png` with `read_files`.
  It samples the beginning, middle and end of the encoded clip. If unavailable,
  extract those frames with ffmpeg. Zoom in on contact points, including far legs,
  and inspect the closest approach during motion for clipping. Compare background,
  horizon, reflections and occlusions to the brief. A sky used as light may be
  hidden by the camera angle. If the requested weather or scenery is missing,
  reframe or change the panorama. Fix geometry, light or framing
  and check the changed clip again. For a later composite, check the final export too.

## A shot

```python
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "kit"))
import orkas_kit as kit

kit.begin(seconds=4, fps=30, size=(1080, 1920))   # the video's own size and fps
kit.studio("soft", backdrop="#e8e5df")
bottle = kit.model("media/models/bottle.glb", size=1.2)
kit.turntable(bottle, turns=0.5)
logo = kit.svg("media/logo.svg", size=0.5, at=(0, -0.8, 0), mat=kit.metal("#d4af37"))
cam = kit.camera(at=(0, -5, 1.4), look_at=(0, 0, 0.6), lens=60, fstop=2.8)
kit.orbit(cam, degrees=25)
kit.finish()
```

Lengths are metres and times are seconds. Anything the kit does not cover is
plain `bpy`.

- `kit.begin(seconds, fps, size, world="#101114", look="filmic")` starts an empty
  shot. `look="exact"` keeps brand colours as written; "filmic" handles bright light.
- `kit.studio(style, backdrop)`: three lights and a seamless backdrop. Style is
  `soft`, `dramatic` or `bright`; `backdrop=None` leaves the world colour.
- `kit.model(file, size=None, at=(0, 0, 0), rotate=(0, 0, 0))` imports a model (see A
  model the user gave), scales its longest side to `size` and stands it on the floor.
- `kit.sky(file)` and `kit.surface(folder)` light and texture the shot with Poly Haven
  skies and textures (see below).
- `kit.svg(file, size=1.0, at=..., mat=...)` extrudes a logo; `kit.text(body, size=0.5, at=..., mat=...)`
  makes solid words, with a system font for Chinese, Japanese and Korean.
- `kit.material(colour, metallic=0, roughness=0.4, transmission=0, coat=0, emission=None, strength=1)`,
  `kit.metal(colour)` and `kit.glass()` make materials; pass the options by name. `kit.paint(obj, mat)` applies one.
- `kit.turntable(obj, turns)`, `kit.orbit(cam, degrees)` and
  `kit.key(obj, "location", [(0, (0, 0, 2)), (1.2, (0, 0, 0))], ease="smooth")` move
  things. `kit.camera(at, look_at, lens, fstop)` aims at `look_at` and, with `fstop`,
  focuses there; `kit.target(cam)` is that point, to key a pan.
- `kit.finish()` comes last and renders what the command asked for.

## A model the user gave

Use the user's own model of their product rather than building it from shapes.

1. Copy it with the shell from the attached file's `path` into `media/models/`
   (`video.import` skips models), in a folder of its own when it comes with other
   files: a `.gltf` has a `.bin` and images, an `.obj` has a `.mtl` and images, and
   any model may have a `textures/` folder. Keep companion files together in one
   ZIP with relative paths. Extract only model data and assets inside a fresh
   folder, rejecting escaping paths and links. Never run bundled scripts.
2. Blender reads `.blend`, `.glb`, `.gltf`, `.obj`, `.fbx`, `.stl`, `.ply`, `.usd`,
   `.usda`, `.usdc` and `.usdz`. For anything else (`.max`, `.c4d`, `.ma`, `.skp`, `.dae`, `.3ds`, or CAD
   files such as `.step`), ask the user to export `.glb` or `.fbx` with its textures
   from the program that made it.
3. `kit.model("media/models/chair/chair.glb", size=0.9)`: `size` is the longest side in
   metres; give its real size when other things share the shot. Preview it first. A
   model lying on its back or facing away takes `rotate=(90, 0, 0)` or
   `rotate=(0, 0, 180)`.
4. A `.blend` comes in without its scene or render settings, and no model brings its
   own cameras or lights: light it with `kit.studio` or `kit.sky`. It keeps its own
   materials; `kit.paint(model, mat)` replaces them.
5. When the run prints `missing_textures`, those parts render plain or pink. Find the
   images among what the user sent and copy them where the model expects them, beside
   it or in a `textures/` folder next to it, or ask the user for them.
6. A model downloaded from a site such as Sketchfab may need credit under its
   licence; ask where it came from, and give the credit in your reply.

## Skies and textures from Poly Haven

Poly Haven's free skies and surface textures, made from photographs, make a shot look
real.

- `stock.search` with `kind: "hdri"` finds skies that light the shot ("sunset",
  "overcast", "studio", "forest"); `kind: "texture"` finds surfaces ("wood floor",
  "concrete", "marble"). Choose from the numbered preview sheet.
- `stock.import` downloads chosen ids into `media/polyhaven/` and gives each a `use`
  line for the scene script. A sky comes at 4k; ask for `resolution: "8k"` when it
  shows behind the subject. A texture comes at 2k; 4k for a close-up.
- `kit.sky(file, strength=1, turn=0, show=True)` lights the shot with the sky and shows
  it behind. `turn` (degrees) moves the sun: preview and turn until the light falls
  where the shot needs it. `show=False` keeps the world colour behind the subject while
  the sky still lights it and shows in reflections, for a product on plain colour.
- `kit.surface(folder, size=None)` makes a material from a texture folder; `kit.paint`
  puts it on. It repeats at the texture's real size, so planks come out the right
  width; `size` (metres) changes that. It needs no UV map, but an object scaled after
  it was made stretches it: make it at its size, as `primitive_plane_add(size=6)`. It
  also reads a folder the user gave, by image names ending in `_diff` or `_color`,
  `_rough`, `_disp` or `_height`, and `_metal`.
- Poly Haven asks that people are told where its files came from: in your reply, say
  the sky or texture comes from Poly Haven.

## Render time

Allow several minutes for a complex model, including the first preview. If a command
returns a running session, wait for that exact session before starting another.
Use `kit.finish()` for previews and renders. It caches heavy static subdivision
once per run, then restores the editable mesh before saving. Count
`subdivision_seconds` once, outside the per-frame estimate. For a costly first
frame, time a second frame too. Review the face estimates for expensive arrays,
multiresolution and subdivision marked `kept` before a long run.
Leave animated or dependent geometry live. To compare with the original, use
`--no-optimize` on the same stills.

Smoke, cloud, fog and fire made with a volume material take most of a Cycles render.
In one 20 s shot, 18 cloud volumes took 87% of every frame, and the render took 78 minutes.

- Use volumes only near the camera's path; put distant clouds and haze in the
  background, as the world colour or a `kit.sky` image.
- Cycles renders 32 samples with denoising. With smoke or clouds, `--samples 8` looks
  the same and takes half the time; glass and liquid turn blotchy below 16.
- Before a Cycles render, time one full-size frame with
  `--stills <t> --scale 100 --engine cycles` (and the same `--samples`); multiply frame time by frame count and add setup once. Over about 15 minutes, first render
  `--render --engine eevee --scale 50`, which takes a few minutes, and check the
  movement in it (EEVEE draws volumes flatter). Show it to the user with the Cycles
  time, then start the Cycles render.

## When it goes wrong

- A failed script prints a Python error and exits non-zero; fix the line it names.
- Blender quitting with `ArithmeticError: Non-zero scale values required` (exit code
  134) means a smoke, fire or cloud object was shrunk almost to nothing; Cycles cannot
  take that. To hide any object for part of a shot, key `hide_render`, as
  `kit.key(obj, "hide_render", [(0, True), (1.2, False)], ease="hold")`; do not
  scale it down.
- Add `--engine cycles` when the stills show what EEVEE cannot draw, or when
  `blender.prepare` says EEVEE does not work on this computer. `--scale 50` renders
  at half size for a quick look.
- A clip is opaque. To have Blender objects over other footage, render the whole
  composite in Blender, or make that shot with three.js.
- If `video_studio` has no `blender.prepare` op, this Orkas does not have Blender
  support yet; make the shot with three.js or HTML.
