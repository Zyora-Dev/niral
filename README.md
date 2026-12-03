<div align="center">

# Niral

**A full-stack framework, a coding agent, and a browser workspace. No dependencies.**

Written from scratch at [ZyoraLabs](https://zyoralabs.com) — not a fork, not a wrapper.

[Docs](https://niral.site) · [Benchmarks](bench/) · [VS Code extension](https://marketplace.visualstudio.com/items?itemName=ZyoraLabs.niral-di)

[![Sponsor](https://img.shields.io/github/sponsors/Zyora-Dev?label=Sponsor&logo=GitHub&color=f2b544)](https://github.com/sponsors/Zyora-Dev)

</div>

---

## Three things

| | What it is | Install |
| --- | --- | --- |
| **Niral** | Compiler-first full-stack framework. Components, routing, SSR, auth, jobs, realtime. | `npx create-niral my-app` |
| **Niral DI** | A coding agent that runs on your own model and key. 21 tools, every change asks first. | `npm i -g niral-di` |
| **Niral Studio** | The same agent in a local browser workspace, with an editor, terminals and a live preview. | `npx niral-studio` |

Each works on its own. DI works in any project, Niral or not.

---

## Niral — the framework

One file holds a feature: server code, client code, markup and scoped styles.

```html
<server>
export async function load() {
  return { posts: await sql`select id, title from posts limit 10` }
}
</server>

<script>
  let { posts } = $props
</script>

<ul>
  {#for post of posts key post.id}
    <li><a href="/post/{post.id}">{post.title}</a></li>
  {/for}
</ul>

<style>
  li { padding: 8px 0 }
</style>
```

The `<server>` block never reaches the browser. Exported functions become RPCs
callable by name from client code.

### Secrets can't reach the browser, and can't be forgotten

Client code that touches `process.env` is a compile error, not a warning —
the build fails rather than shipping your keys to every visitor.

Because of that boundary, every secret an app uses is named somewhere the
compiler can see. `niral doctor` reads them out of your source and tells you
which are missing, before you deploy instead of after:

```text
✗ 3 required environment variables not set
    SESSION_SECRET, SMTP_PASSWORD, STRIPE_SECRET_KEY — set them before starting
```

Names only, never values. Nothing is declared by hand.

### Measured, not marketed

Each framework serves the same 1000-row page from its own production server,
with dynamic SSR on every request — no prerendering, no caching. 100
connections for 10 seconds after a warmup. [Run it yourself](bench/e2e/).

| framework | req/s | p50 | p99 | cold start | build | memory |
|-----------|------:|----:|----:|-----------:|------:|-------:|
| **niral** | **4,722** | **20 ms** | **40 ms** | **108 ms** | **0.1 s** | **196 MB** |
| solidstart 1 | 3,696 | 22 ms | 67 ms | 118 ms | 2.8 s | 489 MB |
| astro 5 | 1,175 | 83 ms | 117 ms | 145 ms | 0.8 s | 238 MB |
| sveltekit 2 (svelte 5) | 1,130 | 85 ms | 172 ms | 118 ms | 1.5 s | 236 MB |
| next 16 (react 19) | 650 | 147 ms | 308 ms | 221 ms | 2.0 s | 557 MB |

No errors or non-2xx responses from any framework. Hydration ties Svelte at
6.6 ms / 1000 rows, 29.7 KB of JS.

*Measured 3 December 2026 on an Apple M5, 10 cores, 16 GB, Node 26.13.0.
Four runs agreed within 3%. These are not competitive claims: they are what
the compiler-first approach costs, published so you can check it.*

```sh
npx create-niral my-app
cd my-app && npm run dev
```

---

## Niral DI — the agent

A coding agent in your terminal or your editor, running on a model you choose.
There is no default model, no account, and no middleman: you supply the key.

```sh
npm install -g niral-di
niral-di setup
niral-di chat
```

**It reads, writes and verifies.** Creates files and directories, edits part of
a file without rewriting it, searches by meaning, compiles what it writes, runs
your tests, and reports what it could not verify.

**It asks first.** Every change to your files waits for you. Deleting and moving
always ask, whatever you allowed before.

**It cannot wander off.** File access and commands are confined to the
workspace. Commands never reach a shell, so there is no chaining or
redirection — `npm install && rm -rf .` is refused rather than run. Git is
read-only: DI can read history and diffs, but cannot commit, push or discard.

**It scans for the mistakes that ship.** Credentials written into source, SQL
built by joining strings, markup written from untrusted values, weak randomness
for secrets. Pattern matching, not proof — a clean result is not a secure
project.

Also in [VS Code](https://marketplace.visualstudio.com/items?itemName=ZyoraLabs.niral-di)
and in Studio. [Full documentation](https://niral.site/docs/niral-di).

---

## Niral Studio — the workspace

The same agent in a local browser workspace: file tree, editor, terminals, Git,
and a live preview. Nothing is uploaded; it runs on your machine.

```sh
npx niral-studio
```

---

## Why it is built this way

**Compiler, not runtime.** The work happens once, at build time.

**Zero dependencies.** `niral` and `niral-di` both ship with none. No supply
chain, no audits, no upstream breakage — every line that runs is a line you can
read.

**Honest measurement.** Every benchmark here is reproducible. We would rather
you check.

---

## Repository layout

```
bin/niral.js        the CLI — create · dev · check · test · build · start · deploy · doctor
src/compiler/       parser, codegen (DOM + string-SSR), rewriter
src/runtime/        signals, DOM ops, hydration, router, i18n, rpc client
src/server/         dev + prod servers, sessions, auth, jobs, live, ai, rag, migrate
src/di/             the agent, vendored from packages/niral-di
packages/niral-di/  the agent engine — the source everything else consumes
studio/             the browser workspace
editors/vscode/     the VS Code extension
apps/docs/          the documentation site, itself a Niral app
bench/              reproducible benchmarks vs Next.js, SvelteKit, SolidStart, Astro
tests/              the test suite — npm test
```

Documentation: [niral.site](https://niral.site) ·
[Getting started](https://niral.site/docs/getting-started) ·
[CLI reference](https://niral.site/docs/cli) ·
[DI](https://niral.site/docs/niral-di)

MIT licensed. NiralScript is Apache-2.0.

---

<div align="center">

Niral is free and MIT licensed. If it saves you time, you can
[sponsor its development](https://github.com/sponsors/Zyora-Dev).

நிரல் — "program" in Tamil · Built in India · [ZyoraLabs](https://zyoralabs.com)

</div>
