---
ownerAgent: 79df9cc89f5f
name: video-studio
description_zh: 一句话做完整条视频：备素材、出片、检查、交付。广告、电商视频和剧情短片的主流程，新需求先读它。
description_en: Make a whole video from one request: gather material, produce, check, deliver. The main path for ads, e-commerce video and short films; read it first for any new request.
---

# video-studio

Resolve the requested endpoint first: a script/storyboard document or a finished video.

## Production mode

Honor explicit modes. **Quick** for a single cut, reframe or subtitle change. **Smart** for ordinary sequences and open briefs. **Director** for continuity, staging, transitions or locks.

Quick — check only the requested operation. Smart — review clarity, pace, motion, joins and sound once before production. Director — review each stage and the whole sequence before writing the [board](references/direction.md).

Edit existing material directly. For new storyboards check `video.request_budget` with `production_dir`, `video_id` and `planned:[]` for local work. A new storyboard of up to 60 seconds and 15 shots, or a change to a video already approved or delivered, needs no confirmation. Always pass `user_review:true` for requested review. On `E_STORYBOARD_REQUIRED` show the board and wait. Use `confirmed_in_chat:true` only for confirmation of this revision. Never infer spending authorization.

For a new creative board, use [direction](references/direction.md). Call `video.import` with the exact `timeline_path` and `base_revision` from its receipt and the matching `video_id`. Import media separately. A pending receipt needs importing. If the saved revision changed, check the latest timeline before retrying. Keep the configured model picked on this board. Honor an explicit review request even for a quick or short video. A local edit using existing material needs no repeat approval for unchanged work.

When the user explicitly asks for a local edit to the current canvas, keep everything else as last saved. Do not ask them to reconfirm unchanged parts just because they differ from earlier chat. Standing requirements, locks and spending approvals still apply.

Choose the [3D route](references/three.md#planned-shots) before treating 3D motion as missing footage. Use Three.js for ordinary 3D, a Three.js preview then Blender for realistic finishes, or Blender for complex physics. Respect the requested renderer. Keep existing cuts if the local route fails. Do not switch to a paid service without authorization. For Blender call `blender.prepare` in the production before choosing catalog assets.

Before splitting software walkthroughs, follow [interface planning](references/direction.md#interface-walkthroughs). For a recorded tutorial use the [step map](@skill/video-craft/references/explainer.md#tutorials-from-a-screen-recording) to cut idle waits before fitting duration or narration. Keep each action and its visible result, from the initial state through completion.

## Script or storyboard only

Read the supplied material and use [video-craft](@skill/video-craft) for creative guidance. For an ad, promo, launch, brand or campaign video, or versions to test, read [marketing guidance](@skill/video-craft/references/marketing.md); for product listing or sales creative, also read [ecommerce guidance](@skill/video-craft/references/ecommerce.md) before writing. For a short film, a drama episode or a story with recurring characters, read [short-film guidance](@skill/video-craft/references/short-film.md) before writing. For a person talking to camera, such as a generated presenter selling a product, read [presenter guidance](@skill/video-craft/references/presenter.md). For a montage of clips or photos cut to a music track, read [music-cut guidance](@skill/video-craft/references/music-cut.md). For short clips cut from a long recording such as a podcast, interview or livestream, read [clip guidance](@skill/stage-decide/references/clips.md). For a video that teaches, explains a topic or data, or walks through software from a screen recording, read [explainer guidance](@skill/video-craft/references/explainer.md). For a narrated recap or commentary cut from supplied film or drama episodes, read [commentary guidance](@skill/video-craft/references/commentary.md).

When adapting sources, match each required point to its original passage or time range and where it appears in the script or visuals. A style reference alone supplies no facts. Keep requested quotes verbatim. Preserve attribution, dates, negation and uncertainty when paraphrasing.

Carry each quantity with its source subject and unit as one phrase into the voice and screen copy. Keep totals as totals unless the source gives breakdowns. “Combined” and “each” make different claims even when the arithmetic works. When space is tight, cut surrounding words first.

Before voicing or delivery, check final titles, captions and narration against the original in both directions. Restore missing requirements and remove unsupported details, including implied dates or causes. Repeat for changed wording after timing edits or revisions.

For timed scripts, use [script timing](@skill/video-studio/references/script-timing.md) before drafting and when revising spoken lines. It owns the estimator command and final-text comparison. Review the final script against the brief and source facts, then deliver the requested document; do not generate media, render or call `video.ship`.

Use the same craft and timing guidance when scripting a finished video, then continue with production below.

## Finished video

For narration adapted from supplied material, call `video_studio` with `op: "speech.review"` once on the final script **before the first take**, including any timing pilot. Send all lines together as `script`. Use `paths` for up to four original videos or plain text files in source order. Use the same video paths as `speech.transcribe` so the reviewer gets the original phrase frames and dialogue. Use verbatim `source_text` for user passages or original transcript excerpts. For video keep the original paths, even when a transcript is available. Never substitute a scene list or summary.

This independent check uses one request to the current model. Findings are advisory. Compare each flagged quote with the original frame or passage before deciding. Check any corrections yourself without another call. Keep correct lines and user-locked wording. If unavailable or only sampled, check uncovered claims yourself. Do not retry, ask for approval or treat an empty result as proof. Skip this call for original fiction, unaltered read-aloud text and work without new narration.

One finished-video request becomes one finished video. Work straight through and hand back a file the user can post. A local edit to a long video does not repeat sample review. A finished video over about 2 minutes is the exception, whether you make it or edit the user's footage: first finish one representative part of 30 to 60 seconds with everything the whole will have (look, captions, music, inserted pictures, pace), ship it, say in one line how the rest follows, and make the whole once the user agrees. If it must follow a script you write word for word, show that script first instead. A script the user gave is theirs: make it as written, without showing it back.

After the sample link, say which requested parts are still outstanding and how approval continues the same production. For the user’s recording, keep the sample as one continuous stretch and keep every spoken line in that stretch. Write the remaining scene actions in their own timed `SPEC.md` sections. Preserve the approved cut’s look and avoid replacing the remaining scenes with a repeated generic layout.

Before shipping the representative part, retain its editable production, not just the exported video: the existing manifest and page for page renders, or the saved [direct-edit recipe](@skill/stage-edit) for direct edits. Before asking for sample approval, use the delivered frames and available audio checks to verify the already requested effects in the sample itself: cutaways at the spoken lines they illustrate, captions readable and inside the safe area, and pace suited to the brief. If the delivered frames miss relevant moments, extract only the missing frames from the exported file with `stage-edit`. Repair concrete unmet requirements within the existing rework limit. Do not ask for approval of already authorized work again. Once the user agrees, reopen the same production and extend the existing work to the remainder. Preserve the approved look, captions, music, inserted pictures and pace unless the user changes the direction. Check the completed file against those choices in both the approved part and the remaining material.

## Production routes

Choose the path before setting up production.

For a long video with multiple timed supporting pictures and audio or captions to keep in sync, prefer the existing editable timeline: use the chosen spoken cut as the primary footage, retaining its speech while placing silent supporting clips at their intended times. Keep simple cuts or a suitable existing direct edit on the direct edit route.

- **Direct edit.** Read [stage-edit](@skill/stage-edit) and run its `edit_video` script via `bash`. For subtitles on existing footage, follow its `burnsubs` procedure, including for timed product names or prices at fixed positions. Use its other ffmpeg operations to cut, join, reframe or mix existing footage. Check and deliver the exported file with `video.ship` as described in [Deliver](#5-deliver).
- **Page render** (`video.render`). For designed text, price cards, motion or split screen, build a timeline and HTML page. Follow Make, Check and Deliver. You can use a trimmed clip in a page or join a rendered title card to a direct edit.

For a recorded lecture with cutaways, time each key person, place or event to its first mention in the transcript, including the opening. Show the matching scene during those words and return to the speaker between inserts. Use period scenes or labeled reconstructions, a map for places or a timeline for dates. Identify who does what in each picture and respect any required medium.

When the existing materials cover the local edit, prepare the requested captions and music before export. Use [cutaways](@skill/stage-edit/SKILL.md#cutaways) with the recording and those tracks. Use the reported review times to check the actual inserts, captions, music during pauses and the final spoken line.

For a fixed-picture dub or a repair of an existing dub, follow the [dubbing guidance](@skill/stage-edit/references/transcript-and-screen-grounded-editing.md) and use its captioned mix.

For sound work on either route, read [audio guidance](references/audio.md) before choosing or generating audio.

## 1. Brief

Find out what can be found before asking. Open the product page with `product.capture`, inspect images with `read_files` and reference videos with `reference.inspect`. When the video should recreate a reference or borrow its look, read [design-system-importer](@skill/design-system-importer) before writing the script; it decides what to keep.

Choose these yourself and state them in your final reply: length (15–30s for an ad unless told otherwise), shape (9:16 for TikTok, Reels, Shorts), look, language (the user's, unless they say otherwise), pacing.

Ask only for what the user alone can give, such as a price you cannot find or which of two products. At most 4 questions, in one message, each with your recommended answer so that "yes" is enough. If you can proceed on a reasonable assumption, proceed and name the assumption in the final reply.

A reference the user gave is part of the request. If you cannot open it, end the turn before planning: say [what blocked it](@skill/video-craft/references/reference-recreation.md) and ask for a file, access or permission to go on without it. A cover, title or search result is no substitute. Go on without asking only if the user already allowed it or the other references suffice, and name what you did not see.

For a remake, start with the reference duration, canvas and measured cuts. The replacement clip supplies pictures, not the output length or shape. Fit its relevant moments to the cut, keeping important details visible. Use the user's timing or format when specified. For style alone keep the target's pacing and format.

## 2. Material

For 3D pages see [three.js](references/three.md). For a 3D model or realistic rendered materials use [Blender](references/blender.md) when its preparation tool is available.

Reuse suitable assets. For missing static product shapes, assembly parts or dimensioned views use [Sculta](references/sculta.md) where it fits.

Pick a short folder name for the production, for example `lamp-ad`. Everything goes in it:

```text
lamp-ad/
  assets.json              every file you use
  product.json             name, facts, images
  media/                   the user's attachments
  videos/main/SPEC.md          original motion only
  videos/main/manifest.json    page route
  videos/main/index.html       page route
```

If the user attached files, run `video.import` first, before anything else: it copies them into `media/`, adds them to `assets.json` and returns their ids and sizes. Use those from then on; you never need an attachment's own path.

For new Blender scenes refer to the native catalog and [asset binding](references/blender.md) before drawing the scene. Keep the actor, materials and geometry in the production. For a user-provided 3D model or ZIP use its verified attachment path.

When the request works on the user's own footage, such as a video they say they uploaded to cut, adapt or subtitle, and no video came with it (a task brief whose `sources` list is empty brings none), ask for it before doing anything else: say in one sentence that the footage did not arrive and ask them to add it again. Do not write the script, record narration or test the edit on stand-in footage while you wait.

Write facts to `product.json` as you find them, with where they came from. Never put a claim on screen that came from nowhere. See [references/ads.md](references/ads.md).

Develop a script when the brief needs one, using the craft and timing guidance above.

For people or places that recur across generated shots, write a look line
for each in `cast.md` before checking service availability, reusing any saved line. Include missing key images in the planned calls.
After authorization, make each image from its look line.
For each shot, put each visible recurring subject's look line verbatim in
`prompt` and its matching key image in `reference_image_paths`. Follow
[short-film guidance](@skill/video-craft/references/short-film.md) for deliberate
appearance changes and shots animated from an opening still.

For each product shot, decide whether the available footage shows the required scene or action. Reuse suitable real footage. When required product motion, use sequences or new scenes are missing, plan 1–2 generated shots and save them as pending shots in the timeline, then run `video.request_budget` for that cut before calling a provider, unless the user ruled out spending. Page animation supplies text, graphics and supporting motion; a zoom or transition on a still image does not replace a required product action. Software can show its real screens instead. See [references/generation.md](references/generation.md). This checks configured service availability. For new generated shots or images, wait for the user to accept the app’s offer. Service accounts bill directly and the fee remains unknown. For declined or unavailable generation, follow Material fallback below.

Product images must stay true to the product: [references/product-fidelity.md](references/product-fidelity.md).
For original image dimensions, crops, resizing or padding, use the private local
preparation path in [references/image-preparation.md](references/image-preparation.md).

Draw by default. A request that leaves the look open, such as an animal riding a bicycle or a cartoon character on an adventure, is animated in the page as `need:"graphics"`, its moving characters included. Plan generated shots only when the user asks for them or picks a video model, wants a lifelike or filmed look, or needs people acting out a story or a real product in use that no footage shows.

Stock never stands in for the user's own product, brand, shop or people, and a person in stock footage is not a customer: give them no words, rating or endorsement. For places, history, nature, science or space, also search `library: "archive"` (Wikimedia Commons, NASA). Use archive footage without its own sound, which can carry other rights. Show no NASA logo as a brand, and do not say or imply that NASA endorses anything.

## Material fallback

After declined, unavailable or exhausted generation, continue with existing material, including free stock, only when it satisfies the requested shots or the user has accepted a specific alternative. Otherwise state the missing scene/action, preserved work and available alternatives, and obtain the user's decision before producing a substituted version. Static-image zooms cannot silently replace required product motion or establish completion. Once an alternative is accepted, continue against that revised request without asking for the same decision again. Script/storyboard-only work still stops at its requested document without generating media.

## 3. Make

Before page work read [timeline](references/timeline.md) and `frontend-design`, plus [3D](references/three.md) for 3D or [interface motion](references/interface.md) for software or screenshots.

For original page motion, after any required storyboard confirmation and before writing the page, save [motion design](references/motion-design.md) in `SPEC.md` first. Give sizes, camera scale, durations and easing. Split phrases into actions, one per line with time, target and visible change. Continue directly. Skip simple cuts, trims and caption edits.

For look and type, read the one preset that fits from `frontend-design`. Keep that styling in the page; use the motion design for the timed actions.

An ad goes out with sound unless the user asked for none: music, or, when no music can be had, a short voice-over made with `generate_speech`. `narration.text` alone only shows captions.

Write the page so one scene can change without touching the others. Use `data-slot` for every visible word that a user might change.

## 4. Check

Inspect high-risk actions and joins on both edit routes. Use `SPEC.md` to locate the expected changes and compare motion, lighting, contact, effects and sound before and after. A single frame does not establish motion. Check the export independently and leave unverified picture or audio unknown.

Direct cuts use `video.ship` for the final-file checks. For a page timeline, including the page portion of a mixed edit, complete the following checks before `video.render` and `video.ship`.

1. Run `video.check` with `include_preview: true` when that option is available. Fix errors. `ok` means the operation succeeded; `visual_review` contains advisory findings from sampled page frames. A stale or unavailable review is not a clean result.
2. When `visual_evidence.attached` is true, the sheet already shows the first and last frame of each labeled scene (up to 16 scenes). Use it to review those frames, including when the user asks for scene starts and ends. Call `video.sheet` only if you need frames and have no preview, or use `times` or `range` for frames the current preview did not cover. Use those samples to check interface action, contact and response for misses or premature results. Check clipping, focus and captions at phone size. Assess the frames against the user's brief and the applicable `video-craft` review, including the commercial content review for sales work. Fix warranted issues and disclose anything kept.
3. Batch this pass's confirmed fixes, then check and review the changed result before `video.render` writes the mp4. For an intermediate visual-only review, use `video.sheet`. Rendered scenes are cached, so a re-render only redoes what changed.

If a render reports `E_SEGMENT_ASSEMBLY_INCOMPLETE`, call it again unchanged; it finishes what is missing.

For remakes read the exact `source_path` returned by `reference.inspect` for the original reference, separately from the replacement footage. Compare requested picture changes to that reference. Compare the available export SRT or VTT with the original wording, including names, figures and overlaps with original titles. For long exports choose up to 12 `times` across the beginning, middle and end, including required actions. Check uncovered moments yourself. An equivalent depiction that meets the brief needs no extra take for polish.

Do not repeat a check with current evidence on unchanged files, and do not re-read files you just wrote.

## 5. Deliver

Call `video.ship` with the production directory and the exact `path` returned by `video.render` or `edit_video`. When resuming with an existing file, use its verified actual path. Pass `video_id` when the video has a timeline. For a video made only with ffmpeg, pass `expect_aspect` and `expect_audio`. It publishes a version and returns frames from the final file. Compare those frames with the current request before replying. Name in the reply only changes the delivered frames show; a change you cannot see there did not reach the video. In 3D shots check contact shadows, gaps, intersections and the requested background through the move. Inspect missing angles in the export.

When the tool describes `expect_duration_sec` as advisory, pass the user's requested length if known for either path. Use the brief and revisions to decide whether to keep or recut an off-target version. If you keep it, explain the length choice. With an older tool, pass the intended cut length for ffmpeg-only delivery.

For other unmet requirements that you can repair with available tools and authority, repair the video, verify the changed result and ship again. Do not leave those repairs as suggestions for another turn. End a turn only on a delivered video that meets the request, a question from When to stop and ask, or a blocker: missing user input or permission, a runtime blocker or the existing rework limit. For a blocker, report the work as incomplete: name the unmet requirement, concrete blocker, retained work and what is needed to continue. An error from your own call is not a blocker: a path that does not exist, JSON that does not parse, an unknown op or option, or a page-timeline op on a video made with ffmpeg. Read the message, correct the call and carry on. Neither is work still to do, such as captions, cutting more footage, fitting or syncing the narration, or writing the timeline: take it in this turn. A reply that the video is not finished, or that you will do it next, stops without doing it.

Blocking findings: fix them and ship again. If you cannot, or the user wants the file as it is, say what is wrong and let them choose; pass their answer as `accept_findings` and `accept_reason` only after they have chosen.

If a visual or audio diagnostic is missing or incomplete, tell the user what remains unknown. A completed probe with `audio: null` confirms silence. When the user asked to retain source audio, verify the actual requested spans even if another track remains audible. Keep the original footage and in-scope editable production.

For a walkthrough, verify critical actions in the export at the planned cue times. Recheck repairs and joins.

Use check results to guide edits. Report routine results only when asked, distinguishing the page preview from the delivered file.

When the request is satisfied, reply in the user's language and lead with the video:

- the video link, as `reply_link` from delivery; use the whole destination. For revisions link the latest successful version for each requested output;
- for a requested Director handoff use the editable files and delivery bundle of the verified cut;
- the choices you made for them, in a line or two, and any assumptions;
- known limitations or deviations the user accepted;
- any remaining finding that affects use or needs a user decision, in plain words;
- external service calls made, without inventing their prices or balances. The configured model may incur separate costs, so avoid claims that the work was free;
- free footage, photos or audio used, by source, and the credit lines delivery gave you, if any;
- up to three optional enhancements, only after the current request is satisfied ("换个开头", "做 16:9 版", "换成另一款商品").

Never mention operations, finding codes or file formats unless they asked.

## When to stop and ask

Ask only for the following inputs or approvals; execution blockers and rework limits follow Deliver above.

- A paid image or video attempt lacks the user's authorization for its planned external calls. Do not ask again for an unchanged, undispatched request already authorized.
- You need something only the user has. The words spoken in a recording are not that: caption them from the transcript, which is not inventing them, and name in your reply any you were unsure of.
- A generated shot is still wrong after 2 retries.
- They asked to see a plan first.
- A finished video would run over about 2 minutes: ship its representative part first, or the script you wrote for it when it must follow that script word for word (Finished video above). Never stop to show the user a script they gave.

When you stop, say what you need, what you have kept, and what happens next. Before ending a turn on a question, include `<plan-interaction status="open" />` in the reply.

## Changing a video

Change only what was asked. Do not re-read this skill. Pick the cheapest level:

| Level | For | Cost |
| --- | --- | --- |
| Reassemble | Words, cuts, order, music, captions | Edit `manifest.json`, render. Seconds, no service call |
| Re-voice a line | Words spoken in the narration, such as a price | Generate that line again with its voice (references/audio.md), then reassemble |
| Redo one shot | The picture itself is wrong | A new external service request for that shot. Only this video changes; other versions keep theirs |
| Rethink | New concept or structure | Tell the user first, then do it |

A change stays in the same video, and each delivery keeps the last one as an earlier version. Only a version to keep alongside, such as another ratio, language or test variant, gets a copy: `videos/main` to `videos/<new id>`, changing what differs. Assets are shared.

For a visual change confined to one scene, edit its own elements in `index.html` so the other scenes can reuse their renders. For example, set the price element's font size on that element. Change shared styles or scripts when the requested effect is shared.

A later turn may start without your memory of this one, including the folder name. `video.status` with no folder lists the productions here; with a folder it gives the videos, versions and local generation requests. `assets.json` lists the files.
