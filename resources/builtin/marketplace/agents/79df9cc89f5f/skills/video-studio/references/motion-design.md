# Design the motion before coding

Keep `SPEC.md` internal. Continue without another approval. Work from the actual assets, reference and current plan. Respect the brief and approved choices. For a revision, reuse the current design and update only affected beats, respecting locks. If an older production lacks a note, cover just the requested change.

Plan what the viewer sees at each beat.

- **Frame.** Set canvas, focal layers, pixel sizes and positions, palette, fonts, type sizes and caption space. For each view choose target, scale, path and reading hold. Calculate small detail sizes at output resolution. Lay out the hold first. Give facts read together distinct space, or reveal them in sequence if crowded. Keep labels legible across background changes through placement, color or a local backing.
- **Motion.** Animate relative to the settled layout. If motion would overwrite a positioning transform, anchor the parent and animate the child. Keep deliberate overlaps clear of facts being read. Give recurring moves start and end values, duration and easing. For an interface, include the control's response to a press, how content enters and how text builds. Decide what stays still and which reveals would spoil a later beat.
- **Timed actions.** Under each shot or scene ID, write one line per visible change, in whole-video seconds. Split compound narration at the spoken phrases or words. Within supplied sentence boundaries estimate finer cues if needed. Separate approach, contact, response and subsequent results. Indicate overlaps and reading holds. For each risky transition identify a frame that could expose a miss or a premature result and what should be visible then.

Before coding, fill in missing dimensions and split combined actions so the note describes each key frame. Build the scene, refine coordinates from actual layout, then animate.

For a reconstructed screen, plan which layers move together, including any scrolling viewport, content and pointer. Use [interface motion](interface.md) for a worked example, framing, time conversion and contact checks.
