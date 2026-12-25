# Timeline and page

For original page motion, after the plan is saved and any required confirmation given, write these files in order with file tools.

1. `SPEC.md` — save the [motion design](motion-design.md) for this piece. For walkthroughs, start with the [interface example](interface.md).
2. `manifest.json` — complete the planned shots in the saved cut.
3. `index.html` — implement the planned frames and transitions.

Save the [direction](direction.md) receipt with `video.import` to create `videos/<video_id>/manifest.json`. For unplanned local work write it as below. For V4 templates copy the cut and referenced assets to the new video, leaving originals intact.

Read the saved `manifest.json` before each edit. Patch it in place. Preserve IDs, `storyboard`, unrelated fields and locked shots. Restore any locked shot changed or removed. Keep external authorization separate from the editable timeline.

For [local edits](../SKILL.md#changing-a-video), identify the smallest requested change inside the saved value before patching it. A line can contain both wording and independent facts. Quoted new wording replaces the wording alone. Carry the other parts and their separators forward verbatim, even in one slot. Replace the whole value only when asked for an exact whole line or to keep only the supplied text. Compare old and new values for unintended deletions.

Run `video.check` with `production_dir` and `video_id`. It checks the local timeline and reports invalid fields. Fix named errors and recheck before generating or rendering. Use `video.request_budget` for storyboard and configured visual-service preflight.

Import media separately by name or path. Use returned IDs. Scene `design` can include `action`, `camera`, `subject`, `need` (`motion`, `graphics`, `still` or `edit`), `carry`, `join`, `scene3d` (local 3D) and `pending`. Preserve board fields like `purpose`, `start`, `end` and `accept` unless changes are requested.

For an older cut keep its existing format when editing locally. Use a numbered direction receipt to adopt the reviewed cut.

Keep user restrictions and locked shots across revisions. A request to keep video generation off still permits local assembly and rendering.

## manifest.json

```json
{
  "schema_version": 4,
  "id": "main",
  "label": "Lamp ad, night reading",
  "canvas": { "platform": "tiktok", "width": 1080, "height": 1920, "fps": 30, "language": "zh-CN" },
  "scenes": [
    {
      "id": "hook",
      "design": { "need": "still", "action": "Show the lamp" },
      "clips": [{ "id": "hook-shot", "asset": "lamp-photo", "in": 0, "dur": 3.2 }],
      "text": { "headline": { "value": "孩子写作业总说眼睛累？" } },
      "narration": { "text": "孩子写作业总说眼睛累？", "asset": "voice-hook" }
    },
    {
      "id": "price",
      "duration": 3,
      "text": { "amount": { "fact_id": "price" }, "cta": { "value": "点击下方购买" } }
    }
  ],
  "tracks": [{ "kind": "music", "asset": "bed", "volume": 0.3, "fade_out": 1, "duck": true }],
  "captions": { "enabled": true }
}
```

- `scenes` order is playback order. Start times and total length are worked out from it; never store them.
- A scene with `clips` takes its length from them. A scene without needs `duration`. Not both.
- `clips` play one after another. Add `"at": 2` to play a clip alongside them from 2s into the scene, for split screen or picture in picture; it does not add length.
- `asset` is an id from `assets.json`. `in` and `dur` are seconds of the source.
- `"audio": "keep"` uses the clip's own sound, with optional `volume`. The default is silent.
- `text` fills the page's `data-slot` elements of that scene. `{ "fact_id": "price" }` reads from `product.json`, so a price changes in one place. Use it for prices and specs.
- Give independently editable content separate slots. Keep existing bindings when revising.
- `narration.text` drives captions when `captions.enabled` is true. `narration.asset` is its audio; it must fit inside the scene.
- `tracks` start at 0s: `music`, `sfx`, or `narration`. For one take covering several scenes from the start, add `{ "kind": "narration", "asset": "voice-all", "volume": 1 }`, using the real asset id. `duck` lowers music under speech. `music` repeats to the end of the video, and so does an `sfx` at least half as long as the video. A shorter `sfx` plays once.
- Use even numbers for width and height. 9:16 is 1080×1920, 1:1 is 1080×1080, 16:9 is 1920×1080. Total limit 600s.

Before checking the assembled cut, match each generated `shot` to its saved scene ID. For pending media, replace `duration` with `clips` of the same total length. Set each clip's `asset` to the selected result's `asset_id`. Verify the range against the actual video. Preserve existing edits and locks. If the file is missing, too short or the choice of take is unclear, leave the shot pending until resolved.

For page graphics keep `duration` and implement that section in `index.html`. Clear `design.pending` only on completed shots, then run `video.check`. On `SHOT_PENDING` finish the named scene by scene ID and recheck. The pending photo below becomes the first scene above.

```json
{"id":"hook","duration":3.2,"design":{"need":"still","action":"Show the lamp","pending":true}}
```

## assets.json

```json
{ "assets": [
  { "id": "lamp-photo", "kind": "image", "label": "商品图", "path": "media/lamp.jpg", "origin": "upload" },
  { "id": "voice-hook", "kind": "audio", "label": "开场配音", "path": "voice/hook.mp3", "origin": "generated" },
  { "id": "bed", "kind": "audio", "label": "背景音乐", "path": "music/bed.wav", "origin": "generated" }
] }
```

`video.import`, `generate_video`, `generate_image` and `generate_speech` add their own rows and return the `asset_id`, so the file may already exist: read it, then add to it. Add a row yourself for anything else you use, including output from `edit_video`. Paths are relative to the production folder. Length and hash are read from the file, so do not write them. `origin` is `upload`, `page`, `generated` or `edited`.

For a product image, inspect the source and record `"subject": [left, top, right, bottom]`: the visible product bounds as fractions of the source width and height, for example `[0.55, 0.05, 0.95, 0.95]`. Use those bounds when composing the scene; `video.check` also uses them to find words on the product.

An image can be a clip too: it holds still for `dur`; move it with the page's motion.

## product.json

```json
{ "name": "护眼台灯", "images": ["lamp-photo"], "facts": [
  { "id": "price", "text": "¥199", "source": "user" },
  { "id": "wireless", "text": "底座带无线充", "source": "page" }
] }
```

`source` is `user`, `page`, or `unverified` for anything you could not confirm.

## index.html

Only plain full-frame clips can omit the page. Graphics need a page even without words.

```html
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<script src="./assets/vendor/gsap.min.js"></script>
<style>
  html, body { width: 1080px; height: 1920px; margin: 0; overflow: hidden; background: #111; color: #fff; }
  main { position: relative; width: 100%; height: 100%; overflow: hidden; }
  section { position: absolute; inset: 0; }
</style>
</head>
<body>
<main data-composition-id="main">
  <section data-scene-id="hook">
    <style>
      [data-scene-id="hook"] {
        h1 { position: absolute; left: 80px; top: 180px; width: 920px; margin: 0; font-size: 72px; }
        .picture { position: absolute; left: 80px; top: 520px; width: 920px; height: 1040px; object-fit: contain; }
      }
    </style>
    <img class="picture" data-clip="hook-shot" alt="">
    <h1 data-slot="headline"></h1>
  </section>
  <section data-scene-id="price">
    <style>
      [data-scene-id="price"] {
        .price { position: absolute; left: 80px; top: 300px; font-size: 120px; }
        .cta { position: absolute; left: 80px; top: 510px; font-size: 56px; }
      }
    </style>
    <div class="price" data-slot="amount"></div>
    <div class="cta" data-slot="cta"></div>
  </section>
</main>
<script>
  window.__timelines = {};
  // ORKAS-SCENE-MOTION-BEGIN:hook
  window.__timelines.hook = gsap.timeline({ paused: true })
    .from('[data-scene-id="hook"] h1', { y: 40, duration: 0.5, ease: 'power2.out' }, 0);
  // ORKAS-SCENE-MOTION-END:hook
  // ORKAS-SCENE-MOTION-BEGIN:price
  window.__timelines.price = gsap.timeline({ paused: true })
    .from('[data-scene-id="price"] .price', { scale: 0.8, opacity: 0, duration: 0.4, ease: 'back.out(2)' }, 0.2);
  // ORKAS-SCENE-MOTION-END:price
</script>
</body>
</html>
```

The rules behind it:

- These examples form one timeline: `clips[].asset` names a row in
  `assets.json`; `<img data-clip="hook-shot">` names that scene's clip `id`,
  not the asset id or file path. The host supplies its image source; omit `src`.
  Ledger paths start at the production directory; page resources such as GSAP
  start at `videos/main`. Use the actual supplied/generated files for these
  example rows; adding a row does not create the file.
- One `<section data-scene-id>` per scene. Only the current scene is shown; hiding and showing is done for you.
- **Each scene has its own paused timeline, `window.__timelines[<scene id>]`, with time starting at 0 for that scene.** This is what lets scenes be reordered without re-rendering. A timeline under any other name is refused. A scene with no motion needs none, but a motionless scene reads as a slide.
- Keep each scene's motion between its `ORKAS-SCENE-MOTION` comments and its styles in a `<style>` inside its section, wrapped in its `[data-scene-id]` as above. Changing either re-renders only that scene. Without that wrapper the styles also reach other scenes, whose finished pictures are not redrawn. Leave in the page's `<style>` and shared script only what scenes share: a change there re-renders every scene.
- There are no transitions across scenes: a cut is a hard cut, the norm in short ads. Animate entrances and exits inside a scene if you want a softer change.
- Put no words directly in the page that belong to `text`. Every `data-slot` in a scene needs a value in that scene's `text`, and every `text` key needs its `data-slot`.
- `<img data-clip="id">` places a clip yourself. A clip you do not place fills the frame behind the content. Never use `<video>` or `<audio>`: they are refused, because they do not render frame-accurately.
- Keep local files inside the video folder, for example `./assets/logo.png`, and reference them relatively. `product.capture` saves there: into `videos/main` unless you pass `video_dir`, with its paths relative to that folder. Nothing remote: no web fonts, CDNs or remote images.
- `./assets/vendor/gsap.min.js` is provided; just reference it.
- Style captions with `.orkas-caption` if the default does not suit.

## Frame 0

The first frame is the thumbnail, and a viewer decides on it. The opening scene's headline must be fully visible at time 0. Entrances that start from `opacity: 0` belong on secondary elements or later in the scene.

## Filling the frame

For original dimensions and local crop/resize/padding, follow
[image-preparation.md](image-preparation.md) before placing a prepared image.

Before styling a scene, locate the visible subject and the original labels, logos or details the viewer needs to see. Choose framing for the requested shot: the complete product, a specific detail, or the original composition. Preserve requested framing and intentional negative space; a close-up can omit parts outside its purpose.

Compose around that content, then place copy and motion where they leave it clear. An enlarged image box still scales the source padding under `object-fit: contain`; judge the product itself. When reframing is allowed and padding prevents the intended view, prepare a crop from verified source-pixel bounds before fitting it into the scene. Keep the original and inspect the prepared asset for clipped labels or parts. A crop chosen for one detail is not a complete-product view. Set size, position and motion origin from that prepared content and the shot's purpose. For moving footage, inspect relevant frames before choosing the crop and copy area: a subject position at one time does not describe its whole path. Keep every word, captions included, off the product. Verify the actual scene frames after changing the layout.

A cinematic letterbox (电影黑边) keeps the picture as wide as the frame, with black bars only above and below: fill the band between the bars with `object-fit: cover`. `object-fit: contain` in that band shrinks a picture taller than the band and leaves bars at its sides as well.

A page screenshot holds words, so a crop must not cut them in half. Capture just the part you want with `product.capture` `selectors` or `clips`, and show it whole on a card rather than cropped to fill.

Keep text readable with a small backing or a gradient behind the text alone. A dark layer over the whole picture hides the product. `video.check` tells you when a scene is nearly all one flat colour.

## Making a scene feel alive

Choose motion for the scene's purpose: reveal a detail, follow an action, build a
comparison or direct attention. Read the purpose off the scene's line:

- the line says what someone does (search, pick, upload, send): that action
  happens on screen as it is said;
- the line points at one thing (this row, that total): when its words sit
  under the type floor (42px on a 1080px short side), the view moves in until
  they reach it; when they already do, it is marked;
- the line says something changes (it rises, turns negative, fills in): it
  changes on screen as it is said;
- otherwise hold still while the viewer reads.

Give each scene one main move and let the rest support it. One main move carries
one point, about 4 to 8 seconds in an explainer; when a scene's line makes
several points or runs longer, give each point its own scene or beat with its
own move. When a revision adds an interface or rearranges a scene, choose its
main move again from the line before editing the page. A deliberate hold can
give the viewer time to inspect or read. Do not add movement just to change
pixels; judge the actual result when `video.check` reports a static or mostly
empty scene. Those findings are advisory and do not determine whether the
sequence communicates its point.

For a walkthrough or screenshot, see [interface motion](interface.md).
