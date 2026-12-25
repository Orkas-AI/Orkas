# Explainers and tutorials

Read when the video teaches: how something works, why something happens, a
data story, a how-to, or a walkthrough of software from the user's screen
recording or a reconstructed interface (讲解, 科普, 教程, 操作演示). When the subject is the user's own
product, start with [product-source.md](product-source.md); this adds the
teaching. Story, pacing and caption basics are in video-craft §2, §3 and §6.

## Facts (`facts.md`)

- The user's material comes first. For anything beyond it, look it up: load
  the `web` tools and use `web_search` and `web_fetch`. Prefer primary
  sources: official documentation, standards, papers, the maker's own page.
- Record each claim in `facts.md` with its source link and whether the source
  is primary or secondary, as you find it: a later turn or change reads that
  file instead of searching again. On a fast-moving topic, note the source's date and
  say so when it is old.
- State only what a source says. Do not turn "40 minutes down to 2" into "20×
  faster", and do not round a range into one number. An example number you
  made up is marked as an example on screen.
- Keep each number attached to its original subject, period and comparison
  in `facts.md`, speech and graphics. A group total gives no per-group figures.
  “Twelve hires across three teams” leaves the split unknown. Use one shared
  label for the total and avoid assigning counts or icons to individual teams
  unless the source says how many each received.
- Work out every number in a worked example with code, not from memory, and
  check each step's logic before it is animated.
- A claim you cannot source stays off screen and is named in the reply.

## Plan (`plan.md`)

- For each scene write what the viewer must understand by its end, in one
  line, and under it the scene's one main move, read off its line as "Making a
  scene feel alive" in [timeline](@skill/video-studio/references/timeline.md)
  says: who or what moves, from where to where, on which words. The script,
  the picture and the review all serve these lines. A scene whose parts only
  fade in and then wait reads as a slide. When a revision adds an interface or
  rearranges a scene, rewrite its move line before changing the page.
- For a software walkthrough, keep the same screen across related steps. Treat each spoken cue as a beat of the main action. Use the [interface plan](@skill/video-studio/references/direction.md#interface-walkthroughs) in the existing board or plan so the action, its result and the next starting state agree.
- Carry one worked example through the whole video: one real input taken
  through every step to the result. Start in a situation the viewer knows,
  bring the idea in as the answer, and come back to that situation at the end.
- Choose the shape of each beat before its picture: a misconception turned
  over, before and after, steps, a number that lands, a screenshot with the
  detail circled. Vary independent illustrations. Preserve the working surface during a continuous demonstration.
- For a long procedural explainer or a shorter how-to, map each key step to a scene or beat that
  shows the object, the action and its result. Use supplied screens or footage
  where they show the step. With written material alone, use a labeled
  illustration grounded in the source. Draw the object the viewer works on,
  attach short labels to the parts they act on, and show a visible change
  caused by the action. Each thing and person in a step should be
  recognizable with its labels covered: draw its outline and the details that
  identify it in life, large enough to carry the scene, and make the action
  happen to it. A box with a name in it, or a form whose meaning lives in its
  field names, is text rather than a picture: keep rows of fields for what the
  viewer must read or check, and take only palette, type and frame from a
  design preset, not its cards. For example, a returned parcel is the box with
  its shipping label going back into a courier's van, not a card titled
  "Return". Carry the changed object into the next step. In the motion design,
  pair each spoken cue with the state before and after it. Compare those
  states in the preview with the labels covered. Moving the label alone
  leaves the step unexplained.
- Budget the scenes against the requested running time before recording.
  If a sample is required, show one complete step from the same example
  in the representative sample, then continue it in the full video. Reconcile the full scene total with the brief and measured
  speech before rendering. Use a shortfall for the missing demonstration
  or a worked example, never a silent tail or stretched audio.
- Take misconceptions from real questions people ask (the user's FAQ, forums
  found with `web_search`), not invented ones.

## Show it

- Build the pictures in the page render: diagrams, charts, labels and motion
  made from the user's material. An explainer needs no generated image or
  clip; generate one only when the user asks for real footage or a particular
  shot, or a diagram cannot show the thing.
- When the user's own talk names a person, a place, an event or a work,
  match it to relevant supplied or licensed imagery in the right period.
  Cut to it when named, then return to the speaker. Label new illustrations
  and keep the source attribution.
- Write the narration as one short phrase per thing on screen. For a long
  procedural explainer with an existing continuous take, reuse it as a
  [narration track](@skill/video-studio/references/timeline.md) across its scenes.
  For new voice lines, follow the [audio guide](@skill/video-studio/references/audio.md).
  Align the visuals and captions to measured speech timing. Reveal each part
  as the voice names it so the picture explains the step as it happens.
- Grow one diagram from the simplest true picture and change it rather than
  cutting to a new one: a bar becomes an axis, a box splits into its parts.
- A label sits on the part it names and arrives with it. The narration does
  not read the on-screen words aloud.
- Charts: keep the numbers in one data file and compute bar heights, positions
  and labels from it, with the same rounding everywhere. Bars start at zero;
  units are shown; a cut axis is said on screen; no 3D or second axis.
  Highlight the series that matters and grey the rest, and let the title state
  the point. Put the source on screen. For the look, see the data-led example
  in [worked compositions](@skill/frontend-design/references/worked-compositions.md).

## Tutorials from a screen recording

One thing every screen tutorial gets right:

- Cut by steps, not by length: never keep just the first part of the
  recording to reach the target. Cut the waits and spinners, and end on the
  screen that shows it worked, even when that comes near the end of the
  recording.

- Look at frames of the raw recording first: the right window, no pop-ups or
  notifications, nothing private. Private details in a recording, such as a
  phone number or a name in a notification, stay as recorded: the user hides
  them. Say in your reply where they show, by time, and do not blur or cut
  them yourself.
- Make an action map (`steps.md`) from the transcript and frames: time, the
  action, its target, and how to treat it (real time, sped up, cut or zoomed).
  Each section is one real step with a short imperative title ("打开设置").
- Narrate what the step is for and what it changes, not where the cursor goes.
- Speed up long repetitive input, label it as sped up and mute it; show the
  result at real speed.
- Move the view and cut as "Making a scene feel alive" in
  [timeline](@skill/video-studio/references/timeline.md) says for any
  interface on screen. Place the recording in the page render and move it with
  the page's animation, so every move shares one easing.
- Find a zoom target on an extracted frame with a coordinate grid over it
  (the bundled ffmpeg's `drawgrid`); a position guessed from the picture alone
  is often far off.
- Show a cue just before the action. Check a frame at the size the video will
  be watched: phone size for an upright video, full screen for a wide one.

## Review before delivery

- Before rendering, write three to five questions from the plan's
  understanding lines. After rendering, answer them from the delivered video
  alone (its transcript and frames). A question you cannot answer marks the
  scene to fix.
- Look at the preview frames as a stranger would: anything you would have to
  explain is a fix. Then cover the words: the pictures should still carry the
  idea; where only boxes, lines and empty panels remain, draw the thing they
  stand for. Check the sheet at phone size.
- When repairing a still-frame warning on a procedural scene, improve the
  demonstrated action and its visible result first. Tie the motion to that
  change in the scene and verify it in the existing preview review.
- Read the final narration against `facts.md`, line by line.
