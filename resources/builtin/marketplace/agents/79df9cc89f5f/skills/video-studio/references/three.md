# 3D scenes with three.js

three.js r181 (0.181.2) is provided at `./assets/vendor/three/`. Map it with an
import map and draw each 3D scene from the time the renderer gives you. Use it
when depth itself carries the point: a product or object turned in light, a logo
extruded from its SVG, a camera moving through a built space. Words stay in the
page as HTML over the canvas, so slots, captions and Chinese text work as usual.
For glass, metal or soft shadows that should look photographed, use the
[planned preview and refinement](#planned-shots) path below.

```html
<head>
<script src="./assets/vendor/gsap.min.js"></script>
<script type="importmap">{"imports":{"three":"./assets/vendor/three/three.module.min.js","three/addons/":"./assets/vendor/three/addons/"}}</script>
<style>.gl { position: absolute; inset: 0; width: 100%; height: 100%; }</style>
</head>
<body>
<main data-composition-id="main">
  <section data-scene-id="turn">
    <canvas class="gl"></canvas>
    <h1 data-slot="headline"></h1>
  </section>
</main>
<script>window.__timelines = {}; window.__sceneFrames = {};</script>
<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// ORKAS-SCENE-MOTION-BEGIN:turn
{
  const canvas = document.querySelector('[data-scene-id="turn"] .gl');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(1);
  renderer.setSize(1080, 1920, false);
  renderer.toneMapping = THREE.NeutralToneMapping;
  const scene = new THREE.Scene();
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment()).texture;
  const camera = new THREE.PerspectiveCamera(35, 1080 / 1920, 0.1, 100);
  camera.position.set(0, 0.4, 6);
  const bottle = new THREE.Group();
  scene.add(bottle);
  const loaded = new GLTFLoader().loadAsync('./assets/models/bottle.glb')
    .then((gltf) => bottle.add(gltf.scene));
  window.__timelines.turn = gsap.timeline({ paused: true })
    .from(camera.position, { z: 9, duration: 1.2, ease: 'power2.out' }, 0);
  window.__sceneFrames.turn = async (t) => {
    await loaded;
    bottle.rotation.y = t * 0.8;
    renderer.render(scene, camera);
  };
}
// ORKAS-SCENE-MOTION-END:turn
</script>
</body>
```

- `window.__sceneFrames[<scene id>]` is called for every frame with the scene's
  own seconds, after its timeline has been set to that time; render there. It may
  be `async`, and the frame waits for it. A function under any other name is refused.
- Everything on screen comes from `t`: no clock, `requestAnimationFrame` loop,
  physics step or unseeded random. An animated model plays with `mixer.setTime(t)`.
  The scene's GSAP timeline can tween three.js values directly, as above.
- Load files from the video folder with a literal path such as
  `'./assets/models/bottle.glb'`, so changing the file re-renders the scene. Prefer
  one `.glb`. Draco and KTX2 compressed files cannot be decoded here; meshopt can.
- An object has one parent: to show a loaded model in two scenes, add
  `gltf.scene.clone()` to each (`SkeletonUtils.clone` for a rigged model).
- Each renderer is one WebGL context, and a page keeps at most 16. For more than a
  few 3D scenes, make one renderer outside the scene markers and move
  `renderer.domElement` into the current scene's section in its frame function.
- Addons under `three/addons/`: `loaders/GLTFLoader.js`, `libs/meshopt_decoder.module.js`,
  `loaders/HDRLoader.js`, `loaders/SVGLoader.js`, `environments/RoomEnvironment.js`,
  `objects/Sky.js`, `geometries/RoundedBoxGeometry.js`, `utils/BufferGeometryUtils.js`,
  `utils/SkeletonUtils.js`, and `postprocessing/` `EffectComposer`, `RenderPass`,
  `OutputPass`, `UnrealBloomPass`, `BokehPass`, `SMAAPass`, `FXAAPass`. Nothing else
  is there, and nothing remote loads.
- A video keeps the three.js copy it was made with in `assets/vendor/three/`; its
  version is in `orkas-vendor.json` there. To move an older video to this release,
  delete that folder and check its 3D scenes again.
- `E_WEBGL_UNAVAILABLE` means this computer cannot draw WebGL. Keep any prior
  take and report the gap. For an ordinary graphic without a prescribed 3D
  renderer, HTML, CSS, SVG or 2D canvas may meet the brief.

## Planned shots

Use the [director script](direction.md#choose-the-next-action) in the same production for reusable 3D shots. For Blender or hybrid refinement, consult the [native catalog](blender.md#choose-native-assets-before-designing-the-shot) before choosing the template. Use a custom Blender scene for native bindings, simulations or rigs beyond these controls. Keep approved whole-shot GLBs, the material research and visual review.

For missing hard-surface parts, build a [Sculta](sculta.md) assembly once before planning. Reuse its model ID with the studio camera. For an exploded view, animate the named parts in a custom page or Blender scene.

Add one `scene3d` object to a shot in `op:"plan"`. For example, use `{"id":"hero","action":"Turn the label into the light","frames":96,"scene3d":{"model":"soda","camera":"asset","style":"realistic","samples":16}}`. Settings live in the saved scene's `design.scene3d`. Keep lettering, sound and captions on the edit. Do not mix a local shot with a source clip, still or generation estimate.

Trace each reviewed action and lighting cue to a supported control or actual animation in the chosen implementation. Free text in a shot brief does not drive `scene3d`. For a hybrid, apply the [motion check](../SKILL.md#4-check) to the decoded Three.js take before Blender refinement. Compare staging, timing and contact at the same moments in the refined take. Judge final shading and effects in that take, never from a proxy or frame zero alone.

- Use a self-contained GLB 2.0 at `videos/<video>/assets/models/soda.glb` with one scene and at most one animation. Use an ID without an extension. Use a new ID when replacing the model. Select `camera:"asset"` for its single perspective camera. Keep uncompressed embedded resources. Alternatively use `primitive` set to `box`, `sphere`, `cup`, `can` or `crab`.
- Record an explicit `engine` of `three`, `blender` or `hybrid` when directed. Auto uses Three.js by default, hybrid for `style:"realistic"` and Blender for `physics` set to `bounce`, `jelly` or `liquid`. These are floor contact, elastic squash and droplets. Use native simulation for full fluid or deformable meshes.
- Use metres, Y up, `at` and `velocity` as triples, `yaw` in degrees and `spin` in degrees per second. The default studio camera takes vertical `fov`, `pitch`, `azimuth`, `distance`, `orbit` in degrees per second and `dolly` in metres per second. Match `long_edge` to the edit. Adjust `light`, `roughness`, `metal` and Cycles `samples` as needed. For a continuous action use the same subject, `join:"action"`, and omit inherited camera and motion values. The next sample follows the prior end without duplicating a frame.

For Director review use [single-frame staging](direction.md#framing) first. After the plan check, run these requests with the current board revision, e.g. `{"op":"stage3d","base":"<revision>","shot":"hero"}`. Reuse verified `takes`. Follow `next` until ready.

1. **three** — use the returned `video_id` for the usual page checks and `video.render`. Keep its default output at `preview`. Inspect the decoded result.
2. **blender** — call `blender.prepare` as in [Blender](blender.md#steps). From the production folder run its returned command with the staged `script` followed by `-- --stills 0`. Inspect the first image and restage for the measured time estimate. Allow for frame storage and the editable blend. After a good preview run the same command with `-- --render`. Resume an interruption with that unchanged command. Inspect the resulting `final` clip.
3. After each successful render add its exact relative output path as a video in [assets.json](timeline.md#assetsjson), using a fresh stable ID and origin `page` or `edited`. Run `{"op":"take3d","base":"<revision>","shot":"hero","key":"<stage key>","engine":"three","asset":"plate01"}` for that engine. Review the returned local comparison page beside the board. Stage again. A hybrid needs a verified Three.js take first.
4. **ready** — use the `selected` take as the sole silent base clip in its matching scene, from zero for the saved duration. Keep overlays and sound separate. To switch an existing plate, compare via `sync` and pass that digest in `{"op":"use3d","base":"<revision>","shot":"hero","key":"<stage key>","engine":"blender","manifest":"<digest>"}`. It writes the selected clip into [manifest.json](timeline.md). Run `video.check` afterwards. For a following generated shot pass the clean take ID as `asset` to `handoff`. Recheck the cut, render and ship the main video. Package its current version as usual.

Use the returned `preferred` choice on revision. Caption changes reuse the registered take. A restored board can select its former take again. Keep the local `cut3d.json` beside the delivered revision for comparison. For failed checks, preserve the preview and the prior movie, explain the issue and fix only that shot.
