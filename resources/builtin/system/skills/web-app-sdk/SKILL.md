---
name: web-app-sdk
description: "Build, change or debug local apps and publishable web apps, using the matching browser, common data or host contract. Not product help or System Skill editing; grants no execution authority."
---

# Application development

Use the creation task's selected type or the original app's type when editing.
Omit `create_artifact.appType` to inherit that platform binding. In ordinary
conversations, new apps default to local; use web only when the user requests it.
Editing retains the original type. Converting requires a new app identity.

When editing an existing app, inspect its source and `orkas-app.json` first.
Changes to only presentation (titles, text or styles) that preserve existing
SDK calls, data definitions and capabilities do not need the API references or starter.
For new apps, or before choosing or changing SDK APIs, data definitions or capabilities,
read [the common data contract](references/common.md), then the matching references:

- Local: [local guidance](references/local.md), [API contract](references/api.json),
  [starter page](assets/starter/index.html) and
  [declaration](assets/starter/orkas-app.json). Local host JSON/files retain their
  200 MiB ceiling.
- Web: [web guidance](references/web.md), [API contract](references/web-api.json),
  [starter page](assets/web/index.html) and [declaration](assets/web/orkas-app.json).
  Apply this contract during generation, preview, unpublished desktop use and online use.

Build through `create_artifact` with a complete top-level index.html and relative
bundled paths. Include `orkas-app.json` in that same call, declaring every SDK
capability the app uses and, for data, its definition: a local app without it gets
no SDK, and a web app without it gets no data access. Read generated schemas for exact arguments and supported methods;
model tools are not application APIs. Do not invent unavailable interfaces.

For data that must survive reopening, prefer the matching SDK. Use `data` for
records and desktop `storage` for simple key-value state. Browser-only UI
preferences may use `localStorage`.

Verify visible actions, empty/error states, cancellation, close/reopen and isolation.
Previews use temporary data and cannot prove formal or online persistence.
Preserve the existing save-new/update-original workflow. Publishing requires an
explicit user action through My Apps; saving or updating locally does not publish.
Use fixtures for engineering checks; paid generation needs separate spending authority.
