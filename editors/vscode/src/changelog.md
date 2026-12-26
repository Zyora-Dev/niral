# Changelog

## 0.3.1

- Engine updated to niral-di 0.3.1.
- Fixed a hang: a `.niral` file with a stray `<` or `{` could freeze DI while
  it checked the file. It now reports the error.
- The checker knows `cache`, `search`, `storage` and `limit`, rather than
  reporting them as unknown names.
- NiralScript checks understand `switch` and `enum`.

## 0.3.0

- Engine updated to niral-di 0.3.0, which adds four tools.
- `http_request` calls a public API. The credential is named rather than
  carried: give it the name of an environment variable and the model never
  sees the token.
- `query_database` reads the project's SQLite. Read-only twice over, so a
  query cannot change anything.
- `read_image` hands an image to the model rather than its filename.
- `read_pdf` extracts text, and says so when a scan has none.

## 0.2.0

- Engine updated to niral-di 0.2.0.
- A compile error in a `.niral` file now comes with a repair, worked out from
  the error and verified by recompiling before it is offered. Most of what the
  compiler rejects is a missing closer, and the error already says which
  construct was left open.
- `defineTool` for anyone building on the engine directly: one declaration
  generates both a tool's schema and its validator, so the two cannot drift.

## 0.1.1

- A provider error now says what was rejected. Azure returning
  `DeploymentNotFound` reads as that, rather than "check endpoint, model,
  authentication and quota".
- The model picker can forget a remembered name, so a typo does not stay in
  the list. Entering a new model starts from an empty box.

## 0.1.0

Niral DI: a coding agent in the sidebar, running on a model you choose.

- **Chat panel** with streaming replies, conversation threads, attachments and
  slash commands. Replies render as written: links, headings and lists.
- **Nineteen tools** — read, search, create, edit, move and delete files;
  compile and typecheck; read diagnostics; run tests; inspect Git history;
  fetch a public page; read a public GitHub repository; and a read-only
  research helper.
- **Security scanning** finds credentials written into source, SQL built by
  joining strings, markup written from untrusted values, data executed as
  code, weak randomness for secrets, and database calls with no visible
  authorization.
- **Development servers** start in the background and stop again, instead of
  hanging until a timeout. DI stops only the servers it started.
- **Approval inline in the chat**, with the exact command or path. Allow once,
  allow for the session, or deny. Deleting and moving always ask.
- Commands and file access are confined to the workspace. Git is read-only.
- Works in any project; the engine is bundled, so nothing else is needed.

## 0.2.0

- Snippets for `.niral` and `.nrs` — component scaffolds, `load`, RPCs, runes,
  `{#if}` / `{#for}` / `{#await}`, `state` / `derive` / `input`, classes and contracts.
- Status bar item reporting language server state, with a **Niral** output channel
  carrying the server log. Replaces the warning popup that fired when the CLI
  was missing.
- Commands: **Niral: Restart Language Server**, **Niral: Show Language Server Output**
  and **Niral: Open Documentation**.
- Highlighting, snippets and language configuration now work even when the `niral`
  CLI can't be found; only diagnostics, completions, hover and Go to Definition
  need it.
- Changing any `niral.*` setting restarts the server instead of requiring a window
  reload.
- Declared workspace trust and virtual workspace support, so the server no longer
  spawns in an untrusted workspace.
- The extension activates on `.niral` / `.nrs` files rather than at startup.
- File icons for both languages, and a refreshed marketplace icon.

## 0.1.1

- NiralScript (`.nrs`) highlighting, compiler diagnostics, declared-signature hover,
  keyword and top-level completions, and Go to Definition for local and imported
  names, classes, members and type aliases.
- `niral.niralscriptGlobals` and `niral.niralscriptStrictTypes` settings.

## 0.1.0

- Initial release: `.niral` syntax highlighting with embedded JavaScript, Python,
  Ruby, Go and CSS, plus diagnostics, completions and hover from `niral lsp`.
