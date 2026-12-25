# Cutting to music

Read when the picture is cut to a music track: a montage of clips or photos for
a shop, an event, a trip or a product (卡点, 混剪, 音乐快剪).

## The music

- Use the user's licensed track as
  [audio guidance](@skill/video-studio/references/audio.md) describes. A track
  the user did not supply needs the rights for where it will be posted; ask
  once if that is unclear.
- Run `analyze_media --op beats --input <music> --fps <the video's frame rate>`.
  It returns each beat's time, frame and strength, and bar starts as a guess
  (`confidence: "low"`). When `steady` is false there is no beat to cut on:
  cut on phrases and strong moments instead, or hold shots longer.
- Choose the stretch of music to use: start at a strong bar and end on a bar
  line, with a short fade under the last shot. The video lasts as long as that
  stretch.

## Where the cuts go

- Let the music's energy set how often you cut, read from the beat strengths:
  a shot per strong beat where it is loud, longer holds where it drops. Cutting
  on every beat from start to finish looks automatic; at a fast tempo cut on
  every second or fourth beat.
- Cut on the beat, change a layout or a look on the bar, and put transitions
  where a phrase changes. Save the hero shot (the product, the full room, the
  peak moment) for the strongest beat.
- A move into a hit starts before it; the hit itself is a hard cut. Words on
  screen stay up for at least a beat.
- Photos get a bar each, or a slow push on a calm stretch. Clips play muted
  and the track owns the sound (`mix --on-existing-audio replace`).
- Speed ramps and freezes on a hit work only when used sparingly.

## Frames

For photos and clips, pass the selected times in seconds, including music
in and out, at the output fps. For example, after choosing the cuts run
`analyze_media --op beats --boundaries '[0,1.875,3.75,5.625,7.5]' --fps 30`.
Use `summary.frames` in order for the holds or trims (here 56, 57, 56, 56).
Never add up a fixed beat length. For `trim --duration` and page durations
use each count divided by fps. Keep the track at the same in point and
check the joined length against `summary.total_frames`.

For motion alone, animate the photos on the existing timeline in
`index.html` ([timeline.md](@skill/video-studio/references/timeline.md)).
If using FFmpeg, pass the original cut points including in and out to
`--boundaries` at the same fps. Use each shot’s own `summary.frames` count
for `zoompan` duration and `-frames:v`. A fixed count shifts later cuts.

## Check

- Deliver with `video.ship` and `"cut_to_beat": true`. It checks every cut of
  the delivered file against the beats and names any more than a frame off;
  repair those. The music determines the exact cut length (14.4 seconds for
  six 4-beat shots at 100 BPM). Keep that beat timing when reviewing a duration
  warning. With an older tool that blocks on `expect_duration_sec`, use the
  music stretch's length in that field. Never speed up or slow down the
  finished cut to reach a round number.
- Bar starts are a guess and you cannot listen: do not claim a cut lands on
  the "one" unless the bar guess and the music's changes agree.
- Never stretch or shift the music to hide a sync problem.
