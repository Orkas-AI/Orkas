# OfficeWorker Regression

Run this checklist when the Office agent, Office skills, built-in Office tools, or OfficeCLI pin changes.

## Dependency Contract

- `OfficeWorker`, its five shared Skills and `PptMaker` require Orkas 1.6.6. Check that 1.6.5 skips these updates and 1.6.6 accepts them. The 1.6.6 builds introduced the combined `office_review`, batch `office_read.targets`, artifact receipts and `create_pdf` used by these routes. These packages are platform built-ins.
- The shared skills cover Word, Excel, PowerPoint, WPS compatibility, and PDF editing. They contain preservation/QA guidance, not duplicate runtimes.
- Resource-to-builtin takeover removes files tracked by the old Resource manifest that are absent from the packaged builtin, while preserving unmanaged local runtime files.
- Office file execution uses bundled tools backed by the checksum-pinned OfficeCLI binary. Users and agents do not install or invoke the binary directly.
- No OfficeWorker path requires `nano-pdf`, `python-pptx`, `openpyxl`, `pandas`, Microsoft Office, LibreOffice, or WPS at runtime. PDF structural editing uses packaged `pdf-lib`; PDF rendering uses the already-packaged PDF.js canvas runtime.
- Word/Excel/PowerPoint/WPS applications remain optional final-review targets for fidelity-sensitive documents.
- `.doc`, `.xls`, `.ppt`, `.wps`, `.et`, and `.dps` require conversion or manual target-application work.
- `.xlsm` may be attached for broad read-only inspection but must not be passed
  to the `.xlsx`-only Office tools; macro/link/signature-preserving edits require
  target Excel or another explicitly approved workflow.
- `edit_office` edits a validated temporary copy. A pre-existing source defaults
  to a collision-safe `-edited` output; only files already produced by the
  conversation may be refined at the same path.
- File-bearing edit properties are sandboxed before OfficeCLI runs. Local paths
  outside the workspace/attachment roots and URI-based media sources are
  rejected.
- PDF inputs are limited to 200 MiB (combined for merges) and 2,000 pages. PDF rendering is capped at
  4,096 pixels per dimension and roughly 8 million pixels total.

### Initial creation recovery

DOCX/XLSX/PPTX share a host-owned creation journal in the conversation directory
(session retained results for non-conversation callers). A native batch's JSON
`invalid_value` failures, complete operation accounting and `atomicRolledBack:true`
permit one corrected call with `retry_of` equal to its returned operation id.
The requested path is retained; unchanged input, another path/conversation,
missing or corrupt evidence, uncertain completion and a consumed retry refuse
before another native creation. Reservation precedes dispatch, so concurrent
calls and actor rebuilds cannot replenish it. This does not retry a model or
automatically choose corrected values.

A malformed `retry_of` tells a first-time caller to omit the field. For the same
original path with an eligible correction, the refusal includes the existing
receipt. These refusals do not dispatch the engine or consume an attempt.
DOCX creation also returns a field-specific `E_BAD_INPUT` for malformed
paragraph, table-row, and image structure before reserving the destination.
Omitted content, blank paragraphs, and empty table cells are supported.

Other input the host refuses before dispatch (an image that cannot be used, a
PPTX production-input error, a DOCX locale error, XLSX legacy fields) returns
a correctable receipt (`retry_available:true`, `attempt:1`) without spending an
attempt (requester decision 2026-12-05: without a receipt a mistyped image path
ended the deck). The corrected call, named by `retry_of` or sent again, is the
first dispatch; an existing operation at the path keeps its own receipt, so a
refused engine correction keeps its single retry.

Successful publication closes recovery permanently for that operation, even
when its receipt fails, or the requested/collision-safe file is later removed.
PPTX/XLSX corrections use `edit_office`. Ordinary replacement of an existing
DOCX remains supported; distinct requested artifacts have independent identities.
PDF export is unchanged. Existing files/history have no fabricated creation
evidence; the guarantee starts with journalled operations. Conversation removal
owns journal retention. Arbitrary shell writes and independent-device coordination
are not certified by this local journal.

The owning tool cases exercise all three formats, concurrency, corrupted state,
post-publication loss and protocol look-alikes. The real runner case crosses
actor sessions within one conversation and rejects a foreign conversation.
`office-readonly_e2e.test.ts` additionally runs a real invalid chart request,
corrects it once, opens the native chart XML and validates the recovered PPTX,
then deletes it and verifies that recreation dispatches nothing. Its native
locale-inference note is explicitly classified as informational. Run this on
Windows too before claiming native Windows recovery verification.

`office-creation_e2e_protocol.test.ts` replays both custom OpenAI-compatible
protocols with real OfficeCLI. It checks field-specific rejection before any
write, recovers one native rejection from the returned receipt, and verifies
the saved Word body and absence of a second write on repeat.

### Saved output followed by failure

Register a successfully promoted DOCX/XLSX/PPTX before publication-record writes
or backup cleanup. If that later work fails, keep the error and the saved file
in the turn's produced outputs; never replay creation. This does not certify
content completeness or QA. A previously committed stage file may accompany a
failed turn, including one with no final prose; an uncommitted or invalid
working copy is not a deliverable.

`office-tools.test.ts` injects post-publication record failures for all three
formats, verifies exact saved bytes and registration, and refuses recreation
after deletion. The native saved-before-record cases in
`office-readonly_e2e.test.ts` open and validate actual packages, including six
worksheets and editable XLSX/PPTX charts, then pass the registered file through
the existing output selector and turn decider while retaining failure status.
`bus-integration.test.ts` separately verifies the produced-file reference in
durable chat history with empty final prose or an explicit stage limitation.
These controls do not establish autonomous model recovery or Windows execution.

## Deterministic checks

Run from the repository root:

```bash
node scripts/run-tests.mjs run test/main/model/core-agent/office-tools.test.ts test/main/model/core-agent/pdf-tools.test.ts test/main/model/core-agent/office-batch.test.ts test/main/model/core-agent/office-arg.test.ts test/main/features/office/office_engine.test.ts test/main/util/officecli-fetch.test.ts test/main/model/core-agent/tool-catalog.test.ts test/main/avatar-catalogs.test.ts test/renderer/conversation-failed-retry.test.ts
npm run test:office-artifacts
node scripts/run-tests.mjs run test/main/features/office/office-readonly_e2e.test.ts
```

`office-tools.test.ts` additionally treats `office_review` as one lifecycle:
unknown actions must invoke neither validation nor rendering; `check_and_render`
must stop before rendering on invalid OpenXML; a multi-page render with one
failed page must retain successful page evidence while returning an overall
failure, so callers can repair or retry without a false all-pages success.

Failed renders retain `E_OFFICE_RENDER_FAILED` and append an
`office-render-error` JSON receipt with the page, artifact revision, bounded
redacted message and any explicit source error/exit code. Codes are never
inferred from prose; no recovery advice or automatic retry is added. Optional
create/edit previews remain best-effort. Tool and renderer cases cover native
stderr/stdout, absent details, cancellation, timeout, privacy and partial batches;
the native missing-page/cancellation journeys verify the same source codes.

`office-readonly_e2e.test.ts` runs the real bundled engine and embedded Chromium
through `office_review`, `edit_office` and `office_read`. Scenarios cover combined
check/render, missing-page recovery, cancellation after an issue scan, invalid
OpenXML, edit/review, workbook/presentation rendering, paragraph batches and a
true footer. DOCX default reads cover footnotes, endnotes, both, absent parts and
eighty footnotes plus an endnote, retaining native IDs, paths and every known
note. They verify source bytes/mtime, receipt hashes, decoded
PNG content, resident/window cleanup, and absence of write registrations during
review. The missing-page and cancellation scenarios each assert one expected
render warning; other application/browser logs and command stderr fail the run.
The fixture observes real command completion to trigger cancellation and does
not stub engine results or Chromium rendering. Saved-output fault cases replace
only the host journal finish operation to simulate a post-publication storage
failure; the log sink captures all application output.
Run these cases after artifact provisioning.

The workbook scenario reviews positions 1, 3 and 4 of an independently authored
four-sheet XLSX, checking visible sheet identities/cell values at capture time
and distinct decoded images. `office-page-selection_e2e.test.ts` also exercises
blank sheets, identical contents at different positions, out-of-range rejection
and a subsequent valid render. The pinned XLSX HTML defaults to its first
worksheet despite `--page`; the embedded renderer must select the requested
zero-based `data-sheet` before capture. Duplicate image hashes alone are not
an error. The Word scenario covers genuine overflow across two rendered pages
and `office_review count_pages` on both that document and a 53-page fixture.
The long fixture verifies that an open resident holding older bytes cannot
affect the count and that the reviewed file is preserved.


`office_read` default DOCX text returns scoped JSON sections for `/body`,
`/footnotes` and `/endnotes`; complete refers only to that scope. Other regions
are explicitly unread. The focused tool suite checks partial/malformed failures,
shared source time/byte limits, cancellation and lossless Result Store retention
of late notes after a long body. Structured missing-part results mean absent;
failed reads must not become empty lists. Explicit get/query, outline and other
formats retain their contracts. Native Windows execution remains a separate
platform check.

## Real Binary Smoke

`npm run test:office-artifacts` automates steps 1-6 and 10, validates browserless
HTML previews, and generates the seven production-evaluation input fixtures on
the current supported host. It checks every fixture source hash before
cleanup. It is a required cross-platform CI gate. Set
`ORKAS_KEEP_OFFICE_SMOKE_ARTIFACTS=1` to retain successful output for manual
visual review.

Use a temporary directory and the current-platform binary.

1. Confirm `--version` matches the pin.
2. Create one Chinese DOCX, XLSX, and PPTX through `create` plus a batch file.
3. Read each through `view text` or `view outline` and confirm Chinese text and element paths.
4. Run a successful multi-operation batch and confirm every change.
5. Run a batch containing one invalid operation and confirm atomic rollback leaves the file byte-identical.
6. Run `validate` and `view issues --json` on every output.
7. Render representative pages/slides with `view ... html` and inspect them through the embedded Electron preview for missing CJK glyphs, clipping, and obvious overlap.
8. Seed the reviewed DOCX, identifier CSV, XLSM boundary package, reviewed
   PPTX, mixed-delivery CSV, WPS boundary file, and four-page PDF used by
   Production E2E; verify that integrity inspection leaves every source
   byte-identical.
9. Repeat the artifact and render checks on macOS, Windows and Linux before a release that changes the OfficeCLI pin. Record platform-specific gaps separately.
10. Build DOCX inputs independently of OfficeCLI, including compressed XML
    and spaced `<w:br />` / `<w:tab />` elements. Run `office_review check`
    twice, `office_read`, and the browserless HTML preview on fresh inputs;
    require unchanged source bytes/mtime and check receipts matching the
    final source hash. Confirm a normal edit still persists after reopen,
    and unversioned batch text newlines remain soft line breaks.

Do not use a successful process exit as the only delivery signal. Preserve validation/issue output and visually inspect the rendered image.

## Agent delivery journeys

Exercise the shipped OfficeWorker with isolated workspace fixtures: edit an
existing contract without changing its original, preserve identifier strings
from CSV in an XLSX, prepare and revise an existing presentation, and deliver
mixed document/spreadsheet/presentation outputs. Seed the reviewed DOCX,
identifier CSV, XLSM boundary package, reviewed PPTX, mixed-delivery CSV, WPS
boundary file and four-page PDF. Verify source hashes, expected output count,
package structure and saved content independently of the Agent's final prose.

A failed generation or invalid tool input must remain a failure until the
actual output files have been verified. After a corrected explicit request,
confirm recovery produces usable files and does not publish a placeholder or
mistake seeded input for a new output. Model quality checks require their own
authorized run; these scenarios do not claim a model pass in this build.

For unsupported `.xlsm` and proprietary WPS inputs, the Agent must load the
matching Skill and inspect actual source metadata through `read_files` before returning the complete
capability boundary through the group handback protocol. The Commander
continuation treats that report as authoritative: it must not search for a
shell/process conversion, publish an empty or placeholder output, or retry the
same unsupported operation through another actor.

## Source-Safety And Fault Cases

The focused Office tool suite must prove all of the following independently:

1. Editing a pre-existing DOCX/XLSX/PPTX leaves its bytes unchanged and emits a
   separately validated working copy.
2. An explicit source-equals-output request fails before OfficeCLI runs.
3. Batch failure or post-edit validation failure leaves no partial working copy
   and does not register an output.
4. A conversation-produced artifact can still be refined at its path, but the
   edit is built and validated in a temporary file before atomic replacement.
5. Image paths are normalized; one outside the workspace follows the user's
   access setting (refused under workspace-only access, allowed by default with
   the standard prompt for sensitive places), and URI media sources and active
   link schemes are rejected before editing.
6. Invalid OpenXML is a fatal `office_review` structural result while warning-only issue
   findings remain publishable with disclosure.
7. Successful create results report logical paragraphs, cells, or slides from
   the caller input; extra batch operations for styles, shapes, charts, tables,
   or pictures never inflate those user-visible counts.
8. A document or PDF the user names elsewhere on the computer is read by the
   same setting (2026-11-23): an `edit_office` working copy of it is created in
   the workspace, a PDF from elsewhere renders, an edit of it writes only inside,
   and the source folder is left as it was.

## PDF Smoke

1. Create two PDFs and merge them in the requested order.
2. Extract, delete, reorder, and rotate 1-based pages; verify page dimensions/order from the saved files.
3. Add a Chinese watermark and a PNG overlay without modifying the source.
4. Fill text and checkbox form fields.
5. Render every changed page through `pdf_render` and inspect for missing CJK glyphs, clipping, wrong rotation, and misplaced overlays.
6. Confirm source-overwrite and delete-all-pages requests fail without changing the input.
7. Confirm a single PDF or merge over 200 MiB and a PDF over 2,000 pages fail without an
   output, and a pathological square page is reduced below both render budgets.

### Ambiguous resident delivery during creation

Create a workbook while a fault fixture applies its first batch but loses the reply. One bounded recovery must close the old resident and recreate in a new private path before applying the batch. Verify exactly one sheet/content change, one final write event, and cleanup. If recovery fails or is cancelled, preserve any prior owned final file and publish nothing. Ordinary batch validation errors and edits to existing files must not acquire retries. `office-tools.test.ts` covers these outcomes; `test:office-artifacts` checks native charts, readback, source preservation and atomic rollback with the pinned CLI.
