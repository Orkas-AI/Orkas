# Reference-led reconstruction

Load when a video follows a reference. Reuse existing evidence for unchanged
source bytes.

Before proposing reference-derived visuals, obtain source frames through
`video_studio` `reference.inspect` and inspect its attached color sheet. Retain
the returned source identity and sample times with observations. Binary file
text, probe metadata, and rejected extraction commands are not visual evidence.
If inspection fails, try any other supported way to open the source. If none works,
ask before planning, as the `video-studio` brief says.
Name the observed blocker, such as a sign-in prompt, and say what you could not see.
Suggest signing in only if the user controls that page. Otherwise request a file.
Use an original alternative only with permission.
If the frames are omitted because the current model cannot receive images, the
reference's look is unknown: work from the measured rhythm (cuts, BPM, moving
shots) and the product page's words, do not describe the reference's look, and
say so in your reply.
The first pass returns one still per detected shot, a `shot end` still for each
shot in `shots.moving`, the cut times and the soundtrack tempo (`audio.bpm`).
Use those as the edit-rhythm evidence. Request neighboring times only when a
motion or transition stays unclear.

## Signature elements

First list what a viewer would name as the reference's look: hero image or subject, display typeface style, recurring
layout devices (masthead, numbered roster, page furniture), palette and grounds,
edit rhythm, and the animation of each moving shot named from its first and end
stills (build-up, typing, camera pull-back, zoom wipe). Note each in
`reference-notes.md` in the production, with one of these treatments:

- `reuse`: the reference is the target brand's own material (its name, logo or
  product is the subject) or the user supplied it as theirs; extract stills from
  the frozen copy. Reuse needs no separate license check: name it in your reply
  so the user can object.
- `recreate`: rebuild type and layout devices in HTML/CSS with an installed font
  of the same style, vendored into `assets/`; for an image you cannot reuse,
  offer an original generated replacement with its cost, or a graphic stand-in.
- `drop`: only what the user excluded or what contradicts the request.

For a style guide, treat features the user names to keep or change as
instructions and separate them from your assumptions. Name what you kept
or changed in one line of your reply and explain any omissions.

Understand the dimensions that actually constrain this job:

- **Content and persuasion:** subject/product, audience, hook, demonstration or
  proof, information order, payoff and CTA. Separate observed facts from inferred
  creative intent; a reference's offer, testimonial, demonstrated capability or UI
  is not evidence about the target product. Borrow visual organization without
  asserting those features: take target facts and screens from the target's own
  page or supplied material ([product-source.md](product-source.md)); label only
  an interface drawn without such a source as illustrative.
- **Visual design:** framing, hierarchy, composition, typography, palette,
  product placement, backgrounds and text-safe areas.
- **Movement and timing:** shot boundaries, subject/camera movement, transitions,
  beat lengths, reading time and emphasis. Sample around meaningful changes;
  inspect neighboring frames to locate boundaries instead of inventing timestamps.
- **Audio and text:** take the audio's style, not its detail: music or none, its
  genre, energy and rough tempo; voice-over or none; captions and on-screen words
  as observed. Transcribe when wording or speech timing drives the local edit. A silent
  reference has no transcript to recover.

Keep concise observations in `reference-notes.md` with input identity, source
times/frame evidence, unknowns, preserve/change decisions and intended target
scenes. Cover applicable dimensions, marking absent ones
as absent; do not manufacture dialogue, product facts or motion from one frame.

## Edit

For style alone, keep the target's own sequence and pacing. For a remake
or rhythm match, use the measured reference timing unless the user specifies
another duration. Fit the beats to that duration before placing captions.
Find the source frames that show each intended action or result. In the
same notes map each retained beat to its output interval, the target clip's
measured in and out points or a drawn action, and the visible change.

Separate source time from output time. For example, if a result appears
at 9s in the recording and belongs at 4s in the edit, start that selection
at 9s and place it at 4s. Joining adjacent ranges in order restores the
original take. Keep a continuous take when it already shows the progression.
Otherwise trim and join the selections or set their starts and durations
in the timeline. Combine beats for limited footage, speech or reading time.
Changing a label can carry a title beat but cannot show a missing action.

Use direct edit for cuts and ordinary subtitles. Use page render for a
designed composition such as split screen, moving labels or a graphic end
card. Place the selected footage in that layout and keep its text legible.
Time the overlays and sound to the resulting cut.

Keep exact user assets and product facts where fidelity matters; generate only
the missing visual work. Reuse accessible references and completed media. A single
video-model request can contain several visual beats; reference shot boundaries
do not each require a paid generation. Preserve prior outputs on revision and
change only affected copy, tracks, scenes or inputs. Text embedded by a video
model is not an editable HTML/subtitle layer; disclose that distinction before
promising a cheap local text replacement.

## Review

Use the existing export review and delivery comparison. Check the actual
picture changes, timing and layout against what the user asked to match.
If only the captions change where the picture should change, recut that
section. Restore missing design elements in the composition. A confirmed
miss of a requested feature takes priority over polish. Repair within the
remaining allowance and verify the changed export. A motion score alone
does not justify changing a deliberate hold or a style-only edit.
