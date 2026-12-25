# Generating shots and images

## Before spending

After saving the cut, call `video.request_budget` with the planned external calls before dispatch:

```json
{ "op": "video.request_budget", "production_dir": "lamp-ad", "video_id": "main",
  "planned": [{ "kind": "video", "shot": "glow", "count": 1, "duration": 8, "ratio": "9:16", "reference_images": 1, "generate_audio": false }] }
```

A response with `requires_user_decision` creates an app offer. Say which calls are planned and wait. The user can submit that offer or confirm it in a short, explicit reply. For the reply, use `price_answer:"confirm"` or `price_answer:"decline"` for the same video. A storyboard approval is a separate decision. The user's provider bills directly and the fee remains unknown. With unavailable services or declined spending, use [Material fallback](../SKILL.md#material-fallback) to decide whether existing material meets the request or an alternative needs the user's decision.

## Calling

Keep the same shot IDs, count, duration, aspect and other generation controls through the offer and the requests. When using references, count the images and videos in the plan. Pass `production_dir` on every `generate_video` and `generate_image`. Up to 4 can run at once, so request independent shots together. Once the planned external calls are authorized, group independent stills with distinct output paths and all references ready. Check each still before submitting any image or shot that uses it as a reference.

```json
{ "prompt": "...", "output_path": "lamp-ad/shots/glow.mp4", "production_dir": "lamp-ad",
  "shot": "glow", "label": "灯光特写", "ratio": "9:16", "duration": 8,
  "reference_image_paths": ["lamp-ad/media/lamp.jpg"], "generate_audio": false }
```

Each result returns the real length, frames to inspect, and an `asset_id` in `assets.json`. Use the shot’s stable ID and leave resolution to the configured service unless the user selected one. Apply the result in the current `videos/<video_id>/manifest.json`: replace the pending scene with a clip using the returned asset and its measured duration. Keep wanted source sound with `"audio":"keep"`. Run `video.check` on the saved cut.

Reuse an existing completed file when the tool returns it. An interrupted or unclear request may already have been billed: retain its local request record, check `video.status` and the service account, and do not dispatch another request automatically. A different prompt or output path is not permission for another paid attempt. Only a confirmed undispatched failure can be repaired under the unchanged authorization; an explicit new paid attempt needs the user's authorization for that attempt.

## Writing the prompt

Describe what a camera would see, not how it should feel. Subject, action, camera move, light, setting. One action per shot. See `video-craft` §9 and §10.

Ask for `"generate_audio": false` unless the shot's own sound matters; some services always return sound and refuse it. Whenever a clip has sound, name what should be heard and write "No music". Music, voice and captions are added later, so also write "No on-screen text or subtitles": a service may print a spoken line onto the picture.

## Judging

Look at the frames that come back. Each shot gets at most 2 retries; change something specific each time. Still wrong: stop generating that shot and follow [Material fallback](../SKILL.md#material-fallback); real material is usable only when it meets the shot's purpose or an accepted alternative. A failed attempt may already have been billed; keep its request state and available outputs, and do not retry without a reason and the required authority.
