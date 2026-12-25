# Interface motion

## Design the interaction

For original interface motion, start the [motion design](motion-design.md) in `SPEC.md` with the window dimensions, reading targets and camera scales. Write one line per visible change under each shot. A sentence range alone cannot tell you whether the pointer arrives before the control responds. Give each action its own time, target and change, and mark the frames to inspect. Plan which layers move together.

One possible design for the line “Select the venue to see the available times” in a booking demo follows. Choose the values for your own content and layout.

```text
Venue list · 1280 × 720 panel · 22 px labels · inset detail above captions
3.10s  Frame the second row at 1.55× over 0.65 s, ease in and out. Hold to 6.20.
3.30s  Move the pointer tip to the venue name over 0.55 s. Details still hidden at 3.80.
3.85s  Contact. Compress the selected row to 98% for 0.08 s and release.
3.96s  Open details below the row, height 0 → 128 px in 0.32 s, ease out.
4.60s  Highlight the first available slot on “available”. At 4.85 the label and time are readable.
```

## Build and check

For a walkthrough, read the current `manifest.json` by scene ID alongside `SPEC.md` and the matching revision’s `execution.json` when present. Use the saved action and camera cues. Subtract the scene start from each absolute speech time for its paused timeline. A scene can hold multiple beats of one operation. For several timed phrases inside a scene, use page captions on that timeline with built-in captions disabled to avoid doubling. Keep a continuous narration track on the original clock.

Keep one interface mounted through the interaction. Animate its actual controls, content and scroll position. Carry the previous end state through a required cut, including the selection, scroll offset, data and camera. Make that start reproducible on a direct seek. Keep the same table and row order when attention moves between values. Reveal a new result on its spoken cue, then the comparison when named. If the source already shows both, guide attention in that order without altering the source.

An interface on screen, recorded, captured or built in the page, is shown
working, not displayed: a pointer travels to a control and presses it, text
types in, a list scrolls, the screen changes state with each step. Write that
motion for the moment; these are examples, not a set to choose from.

Draw an interface built in the page at the app's own sizes and proportions,
the whole window at 70–90% of the frame width, so it looks like the real
product. Keep its type at the app's size against the window; do not enlarge it
to the type floor. The whole window shows where things are; a part of it is read
when the view moves in on it. Build the window inside one box marked
`data-orkas-interface`, so the scene's timeline can move and scale the view.
`video.check` treats what is inside that box as part of the screen, like a
screenshot's own words, and does not flag its type size.

Put the pointer and target in the same coordinate system. Measure the laid-out control before a move, never a hidden zero-size section. Account for scroll and zoom once. Animate the pointer tip to the control and trigger its response on contact. Use seekable timeline values so a jump to a preview frame shows the same state as playback.

When the view moves:

- Establish the window once. For a detail, start just before the action and frame the working area with its labels and result. Aim for about three quarters of the usable width for a field or table. Pan across distant details if fitting them together makes the words too small. Hide unrelated chrome by framing. Check the actual size after scaling.
- Between nearby targets, pan at the same scale or scroll the content. Pull back when a change of context needs it.
- Show a dialog whole and use at most two cues at once. Cut on the click that opens another screen if a cut is needed.
- Hold the framing while the interface acts. Keep captions in a quiet, stable area outside the action, with just enough backing for contrast.

Allow about 0.8–1.2 s for a move in. Choose the scale for readability and the pace for speech and response. Let the viewer read a settled result without a looping drift.

### Seekable interface actions

For each planned action, identify the changing property and the visible response before rendering. A fade alone cannot show a drag, a press or typing. For example, sample the pointer and text from the same scene clock on every seek (times in seconds, end after start).

```js
function pointerAt(t, start, contact, from, to) {
  const u = Math.max(0, Math.min(1, (t - start) / (contact - start)));
  const mix = i => from[i] + (to[i] - from[i]) * u * u * (3 - 2 * u);
  return { x: mix(0), y: mix(1), pressed: t >= contact && t < contact + 0.12, reached: t >= contact };
}
function typedAt(t, start, end, text) {
  const chars = Array.from(text);
  const u = Math.max(0, Math.min(1, (t - start) / (end - start)));
  return chars.slice(0, Math.floor(u * chars.length)).join('');
}
```

Bind the tip to `x,y`, depress the button while `pressed`, and show the response only once `reached`. During a drag, carry the file at a fixed offset from the tip until release, then show it attached. Write `typedAt` to the field's text node. Drive the scene from a paused GSAP timeline, for example `tl.to({set sec(t){draw(t)},get sec(){return 0}}, {sec:duration,duration,ease:"none"}, 0)` with `draw(0)` for the initial frame.

## Screenshots only

- `./assets/vendor/screen-demo.js`, loaded after GSAP, shows a step done on a
  screenshot: a pointer or finger that taps, text typed into a field, the view
  moving in on a part, a ring or spotlight on it. Put the scene's screenshots in
  one box with explicit geometry; it frames them as a browser or phone
  (`ScreenDemo(box, tl, { frame: 'none' })` for no frame). A scene's screenshots
  are its clips in order, so the next screen cuts in where the tap leads to it.

  ```html
  <div class="demo" style="position: absolute; left: 120px; top: 420px; width: 840px; height: 1300px">
    <img data-clip="pick" alt=""><img data-clip="slots" alt="">
  </div>
  ```

  ```js
  window.__timelines.book = gsap.timeline({ paused: true });
  ScreenDemo('[data-scene-id="book"] .demo', window.__timelines.book)
    .tap(0.38, 0.42, 0.8)                         // x, y on the screenshot, at 0.8 s
    .type([0.06, 0.12, 0.88, 0.05], '老街', 1.4)  // the field's [x, y, width, height], typed from 1.4 s
    .tap(0.5, 0.88, 2.6)                          // just before the clip "slots" starts
    .zoom([0.04, 0.12, 0.92, 0.3], 3.0)           // move in on the result; zoom(null, t) moves back out
    .mark([0.04, 0.12, 0.92, 0.1], 3.4);          // ring it; { spot: true } dims the rest, { until: t } ends it
  ```

  Positions are fractions of the screenshot, or its own pixels. Read them off
  the screenshot and check them in the `video.check` previews. The view moves in
  on each tap or typing as it happens and back out when nothing happens for a
  moment; `zoom` sets it yourself, and `{ follow: false }` keeps it still.

  It reaches only into screenshots. An interface built in the page moves by
  the scene's own timeline ([Making a scene feel alive](timeline.md#making-a-scene-feel-alive)).
