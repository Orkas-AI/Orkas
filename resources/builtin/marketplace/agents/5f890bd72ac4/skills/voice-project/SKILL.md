---
name: voice-project
ownerAgent: 5f890bd72ac4
description_zh: 制作可继续修改的配音、转写与音频处理项目；支持裁剪、降噪、去空白、基础人声增强及混音。
description_en: Produce revisable narration, transcription, audio cleanup, vocal enhancement, silence edits and mixes.
---

# Voice Project

Choose only the route needed for the current audio deliverable:

- Text narration, multi-role scripts or a spoken-segment revision: read [narration.md](references/narration.md).
- Recording transcription, local cuts, loop seam repair, cleanup or mixing: read [local-audio.md](references/local-audio.md).
- Timed file overlays or music transitions: read [timeline-mixing.md](references/timeline-mixing.md).
- Word-timed transcription or transcript-index cuts: read [word-editing.md](references/word-editing.md).
- Video audio extraction, format conversion, export specifications or music ducking: read [media-delivery.md](references/media-delivery.md).
- Noise reduction, silence editing or basic vocal enhancement: read [audio-processing.md](references/audio-processing.md).
- All routes use [project-format.md](references/project-format.md) when creating or changing project files.

Use the host-bound command template for `scripts/audio.js` with the argument order `audio -- <operation> "<absolute-request.json>"`; for example, `audio -- render "<absolute-request.json>"`. The host supplies Node, FFmpeg/FFprobe and Whisper/model paths. `audio -- preflight` needs no request file and reports bundled capability availability only; it does not install anything. Missing binaries/models require an application repair/update. Never install packages, download models, or replace bundled components during a task.

Write request JSON with workspace file tools before invoking the script. Set `project` to the saved revision's absolute JSON file path (not its directory) from its write receipt, which can differ from the requested filename. Use the request file's actual path from its write receipt in the host command template. Run one operation per command and quote the absolute request path. Prepare media separately; keep loops and computed paths out of the invocation command because unresolved targets require approval.

Keep one topic-named project directory in the current workspace. Copy supplied media into its `sources/` directory with the existing scoped file/shell tools, using the confirmed path of the selected source. A task-relative `search_files` result (`read_path`) is relative to the task directory: copy from there or use the verified absolute local path. For attachments or shared media, use the scoped tool's resolved local source path. Preserve originals. Paths inside the saved project are relative to the project directory; no external paths or symlink escapes. Run project mutations sequentially.

Narration uses configured TTS. Editing, cleanup and transcription use local components. Background music and effects are supplied files. Voice cloning/design, generated music, source separation, sung songs, generated sound effects, diarization and professional restoration are outside this package's declared capability. Do not silently approximate one of those requests as a supported operation.

Exports retain prior candidates and include a receipt of objective checks. Local file results return project-relative `files` and matching `absolute_files`. Use the actual absolute paths for workspace tools and publication. Publish only requested user-facing outputs through the existing file-publication surface. Link audio for playback using the host's file/media result; do not describe generated speech or transcription as personally listened to when no listening evidence exists.
