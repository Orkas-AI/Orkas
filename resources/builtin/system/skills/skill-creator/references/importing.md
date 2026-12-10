# Importing an existing Skill

Read this file for a URL, local directory, ZIP, attachment, pasted existing SKILL.md, or any source-backed restoration. Always read the relevant source contents before authoring; a filename plus a short request is not enough. Importing is minimum-invasive restoration, not scratch authoring.

## Route before importing

- For an install request with a supported public Skill URL and no settled route, use the native importer where available. Use preview for a read-only request. For a local Git repository with unclear contents, inspect the supplied source first. If the native importer is unavailable, inspect the source in the bound editor before choosing a route.
- Import independently usable Skills as custom Skills. In a repository with both Skills and a CLI, use the custom route for an explicitly selected independent Skill; use `package-installer` for a requested CLI tool or whole external package. A Skill that requires that repository's CLI belongs with the CLI. Ask a focused question only if either outcome is plausible and the user's choice is unresolved.
- A failed or unavailable import is not evidence that a project should be installed as an external package. Report the failure and use the applicable source or compatibility recovery.

## Native import in Commander

When `import_skill_package` is available:

1. Pass the exact public GitHub, SKILL.md or ZIP URL from the current user message as `source_url`, or the authorized directory/ZIP as `source_path`. Use `management.skills` if the importer is dormant. Use the exact source and follow the tool's recovery guidance.
2. Use the native importer's preview for multiple Skills. Recommend a small relevant selection; use all only when the user explicitly requests it. Import selected keys in bounded batches; for all, continue through the returned cursor. Keep the original source and directory layout instead of staging or flattening a replacement tree. The host validates each Skill independently and preserves successful siblings.
3. Do not re-emit unchanged package files or pass them through model output.
4. Report rejected siblings with their reason. Successful siblings remain installed. Handle runtime compatibility only when needed for use. Keep the source files and features if the user requests an adaptation.
5. After success, use only a small metadata edit when category/routing clearly needs correction. Do not rewrite source files for review alone.
6. If no SKILL.md exists, explain that the source is not an existing Skill package. Convert it from scratch only when the user separately asked for that outcome.

## Bound editor modes

### Manual creation from materials

If files besides `SKILL.md` are present, inspect the file tree and read the likely source docs first. Treat imported docs, references, scripts, or examples as sufficient context when they reveal the intended capability. Do **not** ask the user whether the imported document should be used as a reference or merged into the skill. Ask 1–3 key questions only when no usable source exists and the capability cannot be inferred.

This is scratch authoring, so follow `authoring.md` after understanding the material.

### URL import

1. Follow the routing decision above. If the repository has multiple independent Skills, list them and ask which to import before any writes to their definitions. The initial URL draft is a placeholder.
2. Fetch every SKILL.md, script, configuration, reference, and asset required to restore behavior. State any source file that cannot be fetched.
3. One source SKILL.md becomes one Skill. For multiple source files, emit one `<skill>` container per source skill, make the first source skill become the current import draft, and keep siblings separate. Do not merge multiple source skills into one Orkas skill.
4. If the page contains no clear SKILL.md, do not invent a Skill unless the user explicitly asked to convert the page into one.

### Directory or attachment fallback

Use this only when the native Commander importer is unavailable and files have already been copied into the draft.

1. Inventory the tree with the available search/list operation; do not ask where the supplied files are.
2. Read every visible SKILL.md first, then the scripts/config/references needed for each Skill.
3. Keep multiple source Skills separate. The directory containing each SKILL.md is its root unless the source documents another root.
4. Perform the final resource audit below and use `file-deletion.md` for proposed cleanup.

## Preservation rules

- Existing SKILL.md is canonical. Preserve body wording, section order, examples, relative links, and references.
- Do not force imported Skills into the scratch template, shorten a long body, change script languages, refactor implementation, move files, or drop features merely for style.
- If a source root has both a package-level SKILL.md and nested Skills, import the top-level file only when it is actually invokable rather than package documentation.
- If source Skills share runtime files, copy what each needs rather than making one Skill call another.
- Preserve scripts, references, assets, examples, prompts, templates, and tests that support runtime or model understanding.
- Preserve directory layout and filenames. Make only necessary Orkas compatibility changes.
- Rewrite bundled-script calls to the standard Skill Runner. JS/MJS/TS entry scripts expose the required default function while preserving useful direct-CLI behavior behind a main-module guard; subprocess languages keep argv/stdout/exit-code behavior.
- Keep configuration only when the body/scripts read it, it is a user-editable runtime template, or it documents required environment.
- Preserve the full source feature set unless the user explicitly requested a subset.

## Imported metadata

Read `metadata.md` and normalize only the opening YAML block:

- Keep `name` and `description` in SKILL.md.
- Preserve a single source description unless empty/unusable. When localized source descriptions exist, use the current UI language as portable `description`; preserve both through metadata tags only when the user explicitly requested multilingual support.
- Move Orkas-only category/routing data to metadata tags and drop source marketplace/install bookkeeping from frontmatter.
- Remove other frontmatter keys unless the source runtime explicitly requires them and no safer location exists.

After changing frontmatter, reread SKILL.md and verify the first YAML block contains only `name` and `description`. Outside that block, keep imported body content verbatim except necessary command/tool compatibility changes.

## Final resource audit

Inventory the full Skill tree and classify every non-SKILL.md file:

- `keep-runtime`: read or executed by the body/scripts.
- `keep-reference`: useful concise documentation, example, prompt, template, asset, test, or domain knowledge.
- `delete-unneeded`: unrelated to being invoked by the model.

Evidence, not filename alone, determines the result. Typical unneeded items are marketplace/install metadata, `.git`/`.github`, dependency trees, virtual environments, caches, build/coverage output, logs, release/contribution docs, copied workspace notes, prompt drafts, and one-off evaluation output. Source marketplace metadata remains unneeded even when faithfully copied.

Do not use source/current identity as cleanup proof. Do not say “no cleanup needed” until every file has a reason. Keep an uncertain file only when it plausibly provides domain knowledge, a template, example, test, or required asset, and state why. Deletions follow `file-deletion.md`; never claim the directory is clean while a proposed deletion is still pending.

## Completion report

Tell the user which Skill(s) were installed, what each does, what meaningful files were preserved or minimally adapted, and any missing source/risk. Distinguish installation, discoverability and tested execution; installing Skills does not migrate plugin connectors, hooks, commands or agents. Do **not** show a source URL or path by default unless requested or needed to diagnose failure.
