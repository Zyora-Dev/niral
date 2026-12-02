# Niral DI

A coding agent for your terminal, driven by a model you choose.

DI reads your project, edits it, and checks its own work — compiling what it
writes, running your tests, and reporting what it could not verify. Every
change to your files asks first.

Zero dependencies. Node.js 20.3 or newer. Works in any project, whether or not it
uses the [Niral](https://niral.site) framework.

```sh
npm install -g niral-di
niral-di setup
niral-di chat
```

## Choosing a provider

`niral-di setup` walks through it: pick OpenAI, Claude, Azure OpenAI or a
custom endpoint, give the exact model name, and name the environment variable
holding your key. The key itself is never stored in configuration, never passed
as an argument, and never written to your project.

```sh
niral-di setup --protocol responses \
  --base-url https://your-provider.example/v1 \
  --model YOUR_EXACT_MODEL \
  --auth bearer --key-env NIRAL_DI_API_KEY
```

There is no default model and nothing is substituted for you. `niral-di status`
reports the saved configuration and whether a credential is available, without
printing it.

## Using it

```sh
niral-di chat                        # a conversation, kept per project
niral-di chat --new                  # start fresh
niral-di chat --read-only            # inspection only, no file changes
niral-di ask "Explain the routes"    # one request
niral-di ask "Explain X" --no-tools  # prompt only, nothing read
```

Replies stream as they arrive. Conversations are kept per project, so closing
the terminal does not discard one; `--new` starts another and `/clear` forgets
the current one.

## What it can do

**Files** — create directories and files, edit part of a file without
rewriting it, move, delete, and search the project by meaning rather than exact
text.

**Verification** — compile `.niral`, `.jsx` and `.tsx`, typecheck `.nrs`, parse
`.js` and `.ts`, read language-server diagnostics, run the project's tests, and
review configuration for secrets and session problems.

**Context** — read failing requests from a running dev server, inspect Git
history and uncommitted changes, fetch a public web page, read a public GitHub
repository without cloning it, and hand a research question to a bounded
read-only helper.

**Commands** — run one program at a time in your project.

## Approval

Every tool call needs your approval in the terminal. Only `y` approves; Enter
denies. There is no auto-approve flag.

Commands never reach a shell interpreter: the command line is tokenised and the
program spawned directly, so there is no chaining, redirection, globbing or
substitution. Routine installs and read-only commands are recognised as such;
everything else, and anything destructive, is reported with the reason it
stopped.

Git is read-only to DI. It can read status, diffs and history, but cannot
stage, commit, push, stash or discard — when asked to commit, it drafts the
message for you to use.

## What it will not do

Paths outside the project, dot paths, and conventional data, dependency, build,
backup and secret paths are unreachable, as are symlinks and binary files.
Edits require the hash from the latest read, so a file that changed since DI
read it is never overwritten. Originals are backed up outside the project
before any write or delete.

These are guardrails for ordinary mistakes, not a sandbox. DI runs with your
own account's permissions. Secrets sitting in ordinary source can still be
disclosed through a read you approve, and a model's output is not evidence that
the work is correct — DI is instructed to say what it did not verify, and you
should read what it changed.

## Niral projects

In a project using the Niral framework, DI also runs `niral test` and
`niral doctor`, and its component checks use the project's own compiler.
Outside one, those tools are simply absent; everything else works the same.

## As a library

```js
import { runAgent, createProvider } from "niral-di";
import { createTools } from "niral-di/tools";

const provider = createProvider({
  protocol: "chat-completions",
  baseURL: "https://your-provider.example/v1",
  model: "your-model",
  auth: "bearer",
  apiKey: process.env.YOUR_KEY,
});

const result = await runAgent({
  provider,
  prompt: "Summarise this project's routes",
  tools: createTools({ root: process.cwd(), home: "/tmp/di-home", readOnly: true }),
  authorize: async (call) => confirmSomehow(call),
});
```

A host supplies the approval function. It must return exactly `true` to allow a
call; anything else denies it. Tool schemas are not permissions.

## Also available

- [Niral Studio](https://niral.site/studio) — the same DI inside a local
  browser workspace, with an editor, terminals and a live preview.
- The Niral VS Code extension — DI as a chat sidebar.
- [Documentation](https://niral.site/di)

MIT licensed. Built by [ZyoraLabs](https://niral.site).
