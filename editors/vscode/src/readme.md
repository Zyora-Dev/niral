# Niral DI

A coding agent in your sidebar, running on a model you choose.

DI reads your project, edits it, and checks its own work — compiling what it
writes, running your tests, and saying what it could not verify. Every change
to your files asks first.

It works in **any project**, whether or not it uses Niral: JavaScript,
TypeScript, Python, Go, or whatever you already have open. The engine is
bundled, so there is nothing else to install.

## Getting started

1. Install the extension.
2. Run **Niral DI: Configure provider** from the Command Palette.
3. Open the Niral icon in the activity bar and ask something.

You supply the model and the key. There is no default model, nothing is
substituted for you, and no account is required. OpenAI, Claude, Azure OpenAI
and custom endpoints are all supported; the key goes to VS Code's secret
storage, never to settings or to your project.

## What it does

**Reads and writes** — creates directories and files, edits part of a file
without rewriting it, moves, deletes, and searches your project by meaning
rather than exact text.

**Verifies** — compiles what it writes, reads language-server diagnostics,
runs your tests, and scans for security mistakes: credentials in source, SQL
built by joining strings, markup written from untrusted values.

**Finds context** — Git history and uncommitted changes, a public web page, a
public GitHub repository without cloning it, and a read-only helper for
research questions.

**Runs things** — one command at a time, and development servers that it
starts in the background and can stop again.

## Approval

Every change asks before it happens, inline in the chat with the exact command
or path. Allow once, allow for the session, or deny.

**Deleting and moving always ask**, whatever you allowed before.

Commands never reach a shell: the command line is tokenised and the program
spawned directly, so there is no chaining, redirection or substitution —
`npm install && rm -rf .` is refused rather than run. Paths outside the
workspace are unreachable, by the file tools and by commands alike. Git is
read-only: DI can read history and diffs but cannot commit, push or discard.

DI can stop only the servers it started itself. One you are running in your
own terminal is yours.

These are guardrails against ordinary mistakes, not a sandbox. DI runs with
your own account's permissions, and a model's output is not evidence that the
work is correct — read what it changed.

## Language support

The extension is also the language server for Niral and NiralScript.

### `.niral` single-file components

- **Syntax highlighting** across every block, including embedded highlighting inside
  `<server>` (JavaScript, Python, Ruby, Go), `<script>`, `<style>` and `{ expressions }`.
- **Diagnostics, completions and hover** from the built-in language server — runes
  (`$state`, `$props`, `$derived`), server ambients (`load`, `publish`, `live`,
  `enqueue`, `sql`, `session`, `user`) and routing.
- **Snippets** for component scaffolds, `load` and RPC exports, form actions,
  `{#if}` / `{#for}` / `{#await}`, `<head>`, static and streaming script modes.
- Bracket matching, auto-closing pairs and comment toggling tuned for the format.

### `.nrs` NiralScript files

- Highlighting and compiler diagnostics from the standalone NiralScript compiler.
- **Hover** on declared annotations and signatures.
- **Go to Definition** for local and imported names, classes, members and type
  aliases — including imported generic classes and aliases. Unsaved edits to an
  imported file refresh the diagnostics of files that depend on it.
- Member completions on a receiver, plus keyword and top-level completions.
- Snippets for `state`, `derive`, `input`, functions, classes, interfaces, generic
  type aliases and `contract<Type>(value)`.

### Commands

| Command | What it does |
| --- | --- |
| **Niral DI: Open chat** | Opens the DI sidebar. |
| **Niral DI: Configure provider** | Chooses a provider and model, and stores the key. |
| **Niral DI: Clear conversation** | Forgets the current thread. |
| **Niral: Restart Language Server** | Relaunches `niral lsp`. |
| **Niral: Show Language Server Output** | Opens the **Niral** output channel. |
| **Niral: Open Documentation** | Opens [niral.site](https://niral.site). |

A status bar item shows whether the server is running; click it for the log.

## Requirements

**For DI:** nothing beyond the extension. The engine is bundled, and a
provider is configured on first use.

**For language support:** the `niral` CLI from your project. Highlighting and
snippets work without it; diagnostics, completions, hover and Go to Definition
need it.

- **Node.js 22+** — Niral is Node standard library, end to end.
- The CLI, which comes with your project:

```sh
npx create-niral my-app
cd my-app
niral dev
```

Open any `.niral` file and IntelliSense works immediately. The extension finds the
CLI in `node_modules`, in a sibling checkout, or at the project root. If yours lives
somewhere else, point **`niral.serverPath`** at its `bin/niral.js`.

Highlighting and snippets never depend on the CLI — only diagnostics, completions,
hover and Go to Definition do.

## Settings

### DI

| Setting | Default | Purpose |
| --- | --- | --- |
| `niral.di.protocol` | — | `chat-completions`, `responses` or `anthropic`. |
| `niral.di.baseURL` | — | Your provider's API base. |
| `niral.di.model` | — | The exact model or deployment name. |
| `niral.di.auth` | — | `bearer`, `api-key`, `x-api-key` or `none`. |
| `niral.di.apiVersion` | `""` | Azure OpenAI API version, when the provider needs one. |
| `niral.di.maxOutputTokens` | `16384` | Room for a multi-file change in one reply. |
| `niral.di.autoApproveReads` | `true` | Reading and searching run without asking; every write still asks. |
| `niral.di.autoApproveSafeCommands` | `true` | Reviewed commands such as `npm install` and `git status` run directly, inside the workspace only. |

**Niral DI: Configure provider** sets the first four for you. The API key is
never stored here: it goes to VS Code's secret storage.

### Language server

| Setting | Default | Purpose |
| --- | --- | --- |
| `niral.serverPath` | `""` | Path to `bin/niral.js`. Empty means auto-detect. |
| `niral.niralscriptStrictTypes` | `false` | Require narrowing `unknown` and nullable values in standalone `.nrs` checking, matching `nrs check --strict`. |
| `niral.niralscriptGlobals` | `[]` | Explicit host globals for standalone `.nrs` checking — the same contract as `nrs --global`. |
| `niral.showStatusBar` | `true` | Show the status bar item for Niral files. |

Standalone NiralScript has no implicit host globals; add names to
`niral.niralscriptGlobals` only when your host actually supplies them.

## Notes and limits

- Hover reports declared annotations and signatures, not general inferred types.
- Symbol navigation needs a parseable program. An unfinished receiver such as
  `counter.` still recovers member completions; otherwise you get keyword completions.
- Completions cover top-level names rather than every local lexical scope.
- NiralScript imports must be explicit relative `.nrs` paths to existing, non-private
  files inside the project, without symlinks.
- The language server runs your project's own `niral` CLI, so it stays off until the
  workspace is trusted.

## Also available

DI is the same engine wherever you run it:

- **Terminal** — `npm install -g niral-di`, then `niral-di chat` in any project.
  [Documentation](https://niral.site/docs/niral-di).
- **Browser** — [Niral Studio](https://niral.site/studio) runs it in a local
  workspace with an editor, terminals and a live preview.

Every Niral project also scaffolds an `AGENTS.md`, so other agents follow the
framework's conventions instead of guessing.

## Links

- **Docs** — https://niral.site
- **GitHub** — https://github.com/Zyora-Dev/niral
- **Issues** — https://github.com/Zyora-Dev/niral/issues
- **Changelog** — [CHANGELOG.md](https://github.com/Zyora-Dev/niral/blob/HEAD/CHANGELOG.md)

---

Built by ZyoraLabs. The framework is MIT; the NiralScript compiler is Apache-2.0
with a Runtime Library Exception. Zero dependencies, forever.
