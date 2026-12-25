# Local file inputs

## Choose where the file belongs

- Use a task attachment when the file is needed only in the current
  conversation.
- Use **Library** when a supported source should be reusable across later
  tasks.
- Use a Project Library when the supported source belongs to one ongoing
  Project.

Files and tasks stay on the current device in the open-source edition.
To reuse a supported file in other conversations, add it to the global or
Project Library and let Library processing finish.
Commercial cloud sync is described under [Sync and cloud data](settings-data-and-safety.md#sync-and-cloud-data-commercial-edition-only).

Saving a reply opens a location picker whose title names the Project or global
Library. Its destination line repeats that Library before the selected folder;
check both parts before confirming the save.

When **Add to Library** is used on a file produced inside a Project task,
Orkas saves it to that Project's Library. The same action in a task outside a
Project saves it to the global Library. The success message identifies the
destination. A processing indicator can remain while the file is indexed; if
the app closes during that work, reopening the Project Library resumes the
interrupted indexing instead of leaving it permanently in progress.

The current file picker and its visible error are authoritative when a format
is not listed below or the account/build differs.

## Supported input boundary

Task attachments accept text and code files, PDF, modern Word/Excel/PowerPoint,
legacy Excel (.xls), common images, video, audio, 3D models, and ZIP. Library accepts
text and code files, PDF, modern Word/Excel/PowerPoint, legacy Excel (.xls),
and common images. Project Library also accepts common video files.

Select a local video with the task's attachment picker to attach up to **2 GiB**.
For a video pasted or dragged from a browser without a local file, the limit is
**200 MiB**. If a large video fails to attach, save it to a local file and use the picker.

Legacy Excel input supports reading cell data and a content preview. It does
not run macros or recalculate formulas; save updated formula results in Excel
before importing when current calculations matter.

When a reply is already running, a completed task attachment can remain on the
new message while that message waits in the task's send queue. An attachment
that is still uploading must finish before the message can be sent or queued.

In a desktop task, attach a 3D model (.blend, .glb, .gltf, .obj, .fbx, .stl, .ply, .usd, .usda, .usdc or .usdz) up to **200 MiB**. For a model with textures or separate .bin or .mtl files, keep its folder structure in a model ZIP up to **200 MiB**. Models and large model ZIPs are handled by exact local path. Use a local importer that supports the format. For a desktop VideoStudio shot the Blender preparation tool installs or reuses its local scene kit. If a model bundle is rejected, try a single GLB with embedded textures or a smaller unencrypted ZIP.

Ordinary ZIP attachments have an **8 MiB** limit. Orkas can list and read supported files inside a ZIP without installing packages or running scripts.
To create an Agent, ask **Commander** to use the instructions or configuration in the ZIP.
If the archive is encrypted, damaged, too large or unsupported, attach the relevant files separately.

To import a Skill ZIP, attach it in **Commander** and explicitly ask Orkas to import that Skill. Library or Project Library does not accept ZIPs.
Other archive formats are not accepted through these entry points.

## Choose the working folder

Use the **Workspace** chip in a task composer to choose the folder where Orkas
and the selected Agent may work. **Default** uses Orkas's managed workspace;
**Pick folder...** selects a user folder, and **Open folder...** reveals the
current one. A Project keeps its own Workspace choice across Project tasks.
Choose only a folder that the task should be able to read or change; the active
tool-permission mode still applies. Attaching a file does not change the
Workspace.

## Add a supported file

1. Open the target task, **Library**, or Project Library.
2. Choose its visible add/attach action.
3. Select only the source files needed for the task.
4. Wait for the item to finish importing or indexing before relying on it.
5. In a task composer, click a completed attachment chip to preview it before
   sending, or use its remove control if it is the wrong file.
6. In the task, state what Orkas should do with the file.

If a file is rejected, keep the source unchanged, convert or extract it outside
Orkas into a supported format, and retry with the converted file.

## Ask about selection in desktop document previews

Availability depends on the installed build: the existing non-audio/video preview must expose **Ask about selection**. This includes PDF, Word (`.docx/.docm`), Excel (`.xlsx/.xlsm` and legacy `.xls` data previews), PowerPoint (`.pptx/.pptm`), Markdown, text/code, CSV/TSV, HTML and supported browser images. This does not add a preview/parser for opaque files or legacy Word/PowerPoint formats.
1. Open the file from its source task. Choose **Ask about selection** to draw directly on the original document, without opening another page viewer or a right-hand panel.
2. After entering **Ask about selection**, drag from text to select words in supported text/code and Markdown reading previews; start in a margin, between lines or on an image to draw a screenshot rectangle. The starting point locks the gesture; a click creates no question. There is no text/screenshot switch. Embedded Office, PDF, tables, HTML and images currently keep screenshot selection. Enter the question beside the selection and **Submit**. Use **Cancel** to remove the current selection; there is no reselection control. For several questions, choose **Add to batch** after each, then **Submit all** in the bottom toolbar. Click a numbered marker to edit or delete its question. This never edits the original file.
3. File editing and questions are mutually exclusive. Switching to file editing asks before discarding an unsaved question and keeps questions already added to the batch. Switching to questions asks before discarding unsaved file changes; it never saves them automatically. The viewer retains its scroll, zoom and layout. Escape hides the input without clearing it; choose **Ask about selection** again to resume. Closing with an unsaved edit offers **Continue editing** or **Discard and exit**; discarding clears only the current edit and keeps questions already added to the batch. Submission returns directly to the original task even if another task is active; one batch owns one user message.
4. Read individual results in that task. Question and answer references reopen the original viewer with a validated highlight, not a replacement page-image interface or an answer stream in the preview.
5. Manually retry only failed items. Successful items and the batch message are not repeated; unknown acceptance or execution is checked before continuation, never blindly replayed.

Each batch permits **20 items**, each question **1–1000 Unicode characters**, without truncation. Parsing guards reject files above **25 MiB** or **250 pages**; these guards are not maximum-capacity performance certification.
Encrypted, damaged or otherwise unpreviewable files, including legacy `.doc/.ppt`, need a supported unlocked copy. Office layout questions require the installed layout engine; not every content-only fallback has the same region capability. Legacy `.xls` keeps its original scriptless data preview and uses image-only evidence.
Native captures use only a visible selected area in the existing preview, including Excel floating objects that the viewer actually paints; a whole worksheet need not fit a 1920-pixel raster. Selected captures remain limited to 1920 pixels per dimension and 4 million pixels, with bounded DOM/parser guards, not maximum-capacity certification. Text selections also retain a bounded image of their surrounding selection rectangle for the existing evidence/reference flow; keep the whole selection visible when saving. Their exact quoted text is checked against the current file preview, rather than inferred from every word inside that rectangle. This neither executes macros nor adds missing charts/codecs. HTML and images are image-only input, without OCR or page-script-supplied text; image capability is required. Other previews may add available selected text. References restore the saved viewport/image transform where applicable and verify source plus selected pixels. Dynamic frames, changed resources/layout/preview mode or an unavailable engine can prevent an exact reference; never substitute a nearby highlight.
New model file input is only the selected image, available region text and question. Existing task context still participates; existing model and document permissions apply to each item and manual retry.
While this file has unfinished work, prepare the next draft but do not send another batch. Other files/source tasks keep independent drafts; accepted items leave the unsent batch.
Saved drafts and batch records survive restart without automatic replay. Lost source access or uncertain results must be resolved in the original task, never by redirecting to another task.
Sending locks a local copy of the selected file version before accepting the batch. Queued items, continuation, manual retry and historical references use that version even if the original is later changed or deleted. The batch shares one copy; replies and cancellation do not delete it while the task history needs it. Deleting the task removes its copies. These local copies are not cloud-synced and remain subject to current account/project access. Older batches can be protected only while their matching original is still available. Snapshot storage is bounded to 2 GiB and 256 versions per account; if preparation fails, keep the draft and free space or remove unneeded tasks before sending again.
Word still uses installed fonts. Missing local copies, inaccessible projects or changed fonts, linked resources and rendering can prevent exact historical highlights; restore access or reselect rather than trusting nearby text. These are desktop controls, not saved/web-app permissions to document drafts or conversations.
