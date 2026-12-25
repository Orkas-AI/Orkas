---
name: office-excel
description_zh: "创建、读取、编辑和检查 Excel/XLSX 报表、公式模型和模板，支持 CSV 转换、数据清理、图表与保格式修改。"
description_en: "Create, read, edit and check Excel/XLSX reports, formula models and templates, including CSV conversion, data cleanup, charts and format-preserving changes."
---

# Office Excel

## Tool Route

Use the bundled Office tools as the default artifact path. When they are available and can express the task, follow the native Office path; otherwise follow the authorized local fallback below.

### Native Office path

Do not add dependencies for tasks the native path covers.

- Use `read_files` with one `paths` item for a broad workbook read.
- For a new workbook that must preserve a large supplied table (hundreds of rows), load `run_program` when available. Read and parse the complete authorized source in the program (`read_files` with `raw_text:true` for bounded plain text). Use previews to inspect the schema. Reconcile the prepared rows with the requested source records by record keys and their occurrence counts, or by whole rows when there is no stable key. Pass the verified rows, required live summaries, and chart definitions directly to `create_xlsx` in the program. If the program is unavailable, keep the same coverage check with authorized data preparation.
- Use `create_xlsx` for a new `.xlsx`, including multiple sheets, live formulas, number formats, widths, common cell styling, and native editable charts in each sheet's `charts` array. Pass `preview:false` when the required `office_review` will provide the visual evidence.
- Calling `create_xlsx` is mandatory for a supported new workbook. Bash or local code may prepare input rows or perform calculations that the tool cannot express, but must not construct, rewrite, or patch the final `.xlsx` package.
- Use `create_xlsx` for one complete initial workbook and chart plan. Only when a failed call's `<office-creation>` receipt explicitly has `retry_available:true`, correct the rejected parameters and retry once using its `operation_id` as `retry_of`, preserving the requested path and complete workbook plan. An absent file, a deleted successful artifact, an unknown outcome, or a missing receipt does not authorize another create; do not change filenames or use another tool to bypass this boundary. If QA finds a correction after successful construction, use `office_read` and `edit_office` on the exact returned path; a file created in this conversation is refined in place. Do not restart with a second `create_xlsx` after success, create a “可编辑” duplicate, or publish an intermediate workbook.
- Use `office_read` `mode:"get"` with one `targets` array to batch-check representative formulas and computed/cached values; `mode:"text"` exposes displayed values, not formula definitions.
- Use `edit_office` for `.xlsx` edits.
- After creation or editing, finish any requested row-append calculation check and resulting repairs before reviewing the final revision. Use `office_review` with `action:"check_and_render"` when visible layout matters, or `action:"check"` for structural-only validation. For a new workbook, reuse the sheet order supplied to `create_xlsx`. Use `office_read` `mode:"outline"` when inspecting an existing workbook or after structural edits. Pass one-based worksheet positions in `office_review.pages`, never a worksheet name or cell range.

### Artifact identity and convergence

- For native outputs, treat the `artifact_path` in the latest create/edit `<office-artifact>` receipt as the only current artifact identity. Pass that exact path verbatim to `office_read`, `office_review`, `edit_office`, and `publish_outputs`; do not reconstruct, shorten, or guess a path.
- Batch all required worksheet pages into one review when possible. Do not repeat `office_review` for an unchanged `artifact_revision` and the same page set; a page that failed to render may be retried once by itself.
- Compare all requested entries with the source by stable key or actual position before editing. For each mismatch, identify the cell address, current value and source-backed replacement. Preserve blanks unless the source supplies a value. Revisit only unresolved details. A clean preview cannot confirm accuracy.
- A confirmed source mismatch is a blocking defect. Apply fixes in one `edit_office` batch on the current artifact, then recheck the new revision only for changed cells and affected results. Edit again only when verification identifies a concrete blocking defect and a targeted repair. Stop editing and publish once required checks pass.
- For the large-table route, batch `office_read` targets to reconcile saved records with the source and verify summary formulas and chart bindings. Compare in the program when available and report counts and gaps.

### Authorized local fallback

For a supported `.xlsx` task, if a required native capability is unavailable or cannot express the requested operation, use existing authorized local tools only when they can preserve the requested workbook fidelity. A failed native creation does not authorize another create or a route that bypasses its existing receipt and retry boundary. Do not install dependencies without separate authorization; do not bypass access restrictions.

- Edit a separate working copy and never modify the supplied source. A workbook produced by this conversation may be refined in place. Keep one verified final path.
- Before delivery, reopen the final workbook with an available reader and verify the requested changes and unrequested content, including sheet structure, values, types, formulas, and formatting as applicable. If fidelity cannot be verified, preserve the source, report the blocker, and do not publish an unverified workbook.
- Publish the verified final path. Accurately report the completed result and checks actually performed. Disclose unmet required checks and any unfinished work or material verification limitation or risk that affects use. Name the processing route or internal tools only when the user requests it or it is necessary to understand a material limitation; never imply a native review ran when it did not.

The built-in engine supports `.xlsx`, not legacy `.xls`, macro-enabled `.xlsm` editing, or macro execution. Require conversion for `.xls`. An `.xlsm` may be attached for broad read-only inspection through `read_files` only, but do not pass it to `office_read`, `edit_office`, or `office_review`; preserve the source, never execute its macros, and require target-Excel editing/review with macros disabled when its VBA project, external links, or signature must remain intact.

For an attached `.xlsm` capability-boundary request, first call `read_files` with the actual supplied workspace path and `metadata_only:true`. Then give the complete user-visible boundary result: name the untouched source, state explicitly that no VBA or macro was executed, and require target-Excel editing plus external-link and digital-signature review. End with the group protocol's required capability-boundary handback. Do not publish outputs, convert or copy the package, run shell/process tools, create an `.xlsx` substitute, or ask another actor to retry the unsupported edit.

## Integrity Rules

1. Inspect sheet order, formulas, cached values, data types, named ranges, hidden rows/columns, merges, freezes, filters, validations, conditional formatting, charts, and print settings before editing.
2. Preserve identifiers, phone numbers, ZIP codes, account codes, leading zeros, and numbers longer than 15 digits as text when appropriate.
3. Keep auditable and editable calculations as live formulas. When the user requests automatic updates, design formula ranges and dependencies for the intended input change. For new rows, use raw input columns directly or ensure derived columns fill automatically. If `office_review` offers `verify_append`, use it before rendering for requested row appends. Supply the current artifact revision, literal input fields on one new row, and independently computed expected deltas for affected summary formulas. Mark affected chart value sources with `chart_source:true`. Repair a failed calculation on the current artifact and verify the revised output. For other input changes or hosts without `verify_append`, test on a disposable copy, recalculate and verify affected outputs. State supported input ranges, manual steps, and verification limits before claiming updates work.
4. Match an existing template's conventions and edit only the requested cells or ranges.
5. Treat external links, pivots, macros, dynamic arrays, and newer formula functions as fidelity-sensitive. If calculation or preservation cannot be verified, say so explicitly.

## Delivery Check

Check representative formulas and ranges, error cells, data/number formats, widths, wrapped labels, hidden logic, validation rules, print areas, issue output, and the final path. A clean formula evaluation does not prove business correctness; verify assumptions and sample results separately.

## Analytical Report Contract

For KPI reports, monthly reports, dashboards, or sample-driven workbooks:

- Use editable sample/source data with enough periods and categories to support the requested trend and comparison; label synthetic data clearly.
- Put a visible editable `假设与参数` block or sheet inside the workbook; at minimum include reporting period, currency/units, a sample-data label, metric definitions, and editable targets or thresholds. Make target/comparison formulas reference those cells, not hard-coded target values. For a new report, plan the input cell addresses first, then build the linked formulas before assembling the summary and charts in the initial workbook. Never leave assumptions only in the chat handoff.
- Keep derived metrics as live formulas. Document units and denominators, and spot-check representative calculations against source rows.
- Make the summary decision-ready: show the reporting period, KPI actuals, prior-period or target comparisons, the main driver or exception, and a next action.
- Give every chart an explicit source table or named range, category field, value series, title, axis labels and units, intentional category order, and a truthful scale. Use native editable chart objects when `create_xlsx` supports them; a source table, text bar, screenshot, or “insert this chart later” instruction does not satisfy a chart request. In a tools-off specification, name these bindings before execution. Bar charts start at zero unless the exception is explained; avoid pie charts when exact comparison matters.
- Never plot measures with different units or materially different scales on the same primary axis. Prefer separate charts; otherwise use a documented combo/secondary axis and label both axes. For the ecommerce monthly-report default, a single-series sales trend plus a separate channel-sales bar chart is clearer than putting sales and order count on one axis.
- Bind time trends to a complete ordered period range and category comparisons to a clearly sorted range. After native creation, use `office_read` to confirm chart nodes and source bindings, then render every chart-bearing worksheet by its one-based numeric page position. For authorized fallback, verify the actual chart objects and bindings using the available reader and disclose any visual review limitation.
- On the native path, complete the artifact loop with `create_xlsx` or `edit_office`, representative-page `office_review` using `action:"check_and_render"`, and `publish_outputs`, including a single final workbook. On the fallback path, apply its actual-artifact verification and delivery rules above.

Return the final `.xlsx` path, the untouched source or backup path, sheet structure, formula/data checks, assumptions, and any Excel/WPS recalculation or visual review still required. For every requested chart, also report its native chart type, title, category/value source ranges, axis labels/units, and scale or secondary-axis choice so delivery quality is evidenced rather than merely claimed.
