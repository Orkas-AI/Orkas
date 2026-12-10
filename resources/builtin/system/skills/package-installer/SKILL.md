---
name: package-installer
description: "Install and manage repository CLIs, tooling suites, and explicitly requested whole external packages."
category: "general"
---

# Package Installer

Install a repository as an external package when the user requests its CLI,
its full tool suite, or whole-repository package management. For an unresolved
repository install, follow the routing rule in `skill-creator`.
The project is cloned
verbatim into the per-user packages directory — never edit, normalize, or
reorganize its files.

Run the Orkas CLI command below through the command execution tool; Orkas
handles this runner form directly on Windows:

```text
"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/orkas-pkg.cjs" <command> [args]
```

Commands: `install <git-url> [--name <name>] [--consent-deps] [--require-cli]`,
`consent-deps <name>`, `update <name>`, `remove <name>`, `list`,
`info <name>`.
Every command prints a JSON result; non-zero exit prints `{ok:false,error}`.

## Install flow

1. Run `install <git-url> --require-cli` for a CLI or a CLI-based suite. Omit
   `--require-cli` only for an explicitly requested whole external package.
   Use `--name <name>` when the user, marketplace
   prompt, or install request explicitly gives a package name, or when the repo
   basename is not a valid package name (the error message will say so).
   Never pass `--consent-deps` on the first attempt — dependency installs need
   the user's explicit approval first.
2. Read the JSON result:
   - `package_cli_required` → the repository was left uninstalled. Use the custom Skill path for the user's Skill request.
   - `deps_pending_consent` non-empty → the package is installed but its
     dependencies are not. Show the user the exact commands listed there
     and ask for approval; after they agree, run `consent-deps <name>`.
     If they decline, leave it as is — skills that need no deps still work.
   - `error` mentioning "not installable" → tell the user the project has
     neither skills (SKILL.md) nor CLI entry points and is not supported
     (agent-driven-only projects cannot be installed).
3. Report what was installed, from the result fields:
   - `skill_roots` non-empty → its skills become available in new turns.
   - `shims` non-empty → those commands are directly callable from the host
     shell/PATH in the next turn (e.g. `hyperframes --help`). On Windows the
     installer creates `.cmd` shims for CLI entries.

## Author a usage skill for CLI-only installs

When the install result is `kind: "cli"` (empty `skill_roots`, non-empty
`bin_entries`), author a companion usage skill so future turns get curated
instructions instead of a bare command list. Do this automatically right after
a successful CLI install — the user already approved installing it. Skip for
`kind: "skill"` and `kind: "both"` (they already ship their own SKILL.md).

1. Once the result lists the CLI in `shims`, run its main binary with `--help` (and one level of
   subcommand help if cheap). Cap output; if `--help` blocks or is empty, keep
   the skill minimal and point the reader at `<bin> --help`.
2. Write the skill via stdin (the file lands outside the package tree):

   ```bash
   "$ORKAS_NODE" "$ORKAS_PC_DIR/bin/orkas-pkg.cjs" skill-write <name> <<'SKILL'
   ---
   name: <human name>
   description: <one line: what it does + when to use it>
   ---

   # <name>

   When to use, the common commands (from --help, with real examples), and any
   gotchas (e.g. a one-time setup command). End with an "External dependencies"
   line naming the package's binaries.
   SKILL
   ```

   Frontmatter is ONLY `name` + `description`; everything else is body prose.
3. Re-running `skill-write <name>` overwrites the companion (use it to fix or
   refresh after an `update`).

## Updates and removal

- `update <name>` pulls the latest version. Previously authorized dependency
  installs may rerun. If the receipt lists commands under `deps_pending_consent`,
  present those commands for approval before continuing.
- `remove <name>` deletes the package and its shims.
- `list` shows installed packages with kind, enabled state, and commit.

## Rules

- Ask before installing anything the user did not explicitly request.
- Do not start OAuth/login flows that require the user to paste a verification
  code back into chat later (for example `gcloud auth login --no-launch-browser`).
  Chat messages are not stdin for background processes. Use `interactive_cli` with `action:"start"`
  for commands that genuinely need live user input, use an auth flow with a
  browser callback that completes on its own, or stop and tell the user the
  one-time terminal/app authorization step.
- Never run `npm install` / `pip install` yourself inside a package — the
  CLI owns dependency installs and the consent record.
- Do not modify files under the packages directory; treat it as read-only.
- Public GitHub repos install without git (the CLI downloads a tarball when git
  is absent). Git is only needed for private repos and non-GitHub git URLs; if
  the CLI reports git is required for such a source, relay that to the user.
