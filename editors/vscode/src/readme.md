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

Syntax highlighting, diagnostics and completions for `.niral` and `.nrs` files
are a separate extension, **Niral**, so you can install either on its own.
This one is the agent.

## Requirements

Nothing beyond the extension. The agent engine is bundled, and a provider is
configured on first use.

**Node.js 22 or newer** must be on your PATH: DI runs its verification and
commands through it.

## Settings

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

## Also available

DI is the same engine wherever you run it:

- **Terminal** — `npm install -g niral-di`, then `niral-di chat` in any project.
  [Documentation](https://niral.site/docs/niral-di).
- **Browser** — [Niral Studio](https://niral.site/studio) runs it in a local
  workspace with an editor, terminals and a live preview.
- **Niral language support** — the companion extension for `.niral` and `.nrs`
  files: highlighting, diagnostics, completions, hover and snippets.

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
