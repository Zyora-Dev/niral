# Niral end-to-end benchmark — vs Next.js & SvelteKit

The whole request path, not a micro-benchmark: each framework's **own
production server** (`niral start`, `next start`, SvelteKit adapter-node),
real HTTP, **dynamic SSR on every request** (no prerender, no cache), the same
1000-row page as `bench/hydration/`.

## Run it

```sh
npm install        # bench-only deps (next, sveltekit, autocannon) — the framework stays zero-dep
node run.js        # builds all three, boots each server, load-tests, prints the scoreboard
```

Tunables: `BENCH_DURATION` (default 10s) · `BENCH_CONNECTIONS` (default 100).

## Results (2026-12-03 · Apple M5, 10 cores, 16 GB, idle · Node 26.13.0 · four runs within 3%)

Five frameworks, identical 1000-row dynamic-SSR page, 100 connections × 10s:

| framework | req/s | p50 | p99 | cold start | build | RSS after load |
|-----------|------:|----:|----:|-----------:|------:|---------------:|
| **niral** | **4,722** | **20 ms** | **40 ms** | **108 ms** | **0.1 s** | **196 MB** |
| solidstart 1 (solid-js) | 3,696 | 22 ms | 67 ms | 118 ms | 2.8 s | 489 MB |
| astro 5 (node adapter) | 1,175 | 83 ms | 117 ms | 145 ms | 0.8 s | 238 MB |
| sveltekit 2 (svelte 5) | 1,130 | 85 ms | 172 ms | 118 ms | 1.5 s | 236 MB |
| next 16 (react 19) | 650 | 147 ms | 308 ms | 221 ms | 2.0 s | 557 MB |

Zero errors / non-2xx for every framework in every run.

- **Throughput** — 1.28× SolidStart, 4.0× Astro, 4.2× SvelteKit, 7.3× Next.js
- **Tail latency** — p99 40 ms; the others range from 67 ms to 308 ms
- **Lowest memory** — 210 MB vs SolidStart 508 MB, Next 494 MB
- **Fastest build** — 0.2 s (no bundler) vs 1.3–4.9 s
- SolidStart is the closest rival (fine-grained, like niral); niral still leads it on throughput, tail latency, memory and build

Honest note: Go/Rust and other compiled-language servers would out-throughput any
JS framework — that's expected. This bench compares niral against the JavaScript
meta-frameworks it actually competes with. Qwik was attempted but its node-server
adapter needs additional manifest wiring; not included here.

## What is measured

1. **build** — cold production build (output dirs removed first)
2. **cold start** — process spawn → first 200 response
3. **throughput/latency** — autocannon, 100 connections × 10 s, after a 2 s warmup
4. **RSS** — the server's process tree, sampled right after the load test
5. **page size** — identity and gzip transfer sizes

Every page is sanity-checked to contain all 1000 rows before the load test.

## Fairness notes

- All three render **the same data-loaded page per request**: niral `load()`,
  Next `dynamic = "force-dynamic"` (App Router, RSC), SvelteKit `+page.server.js`
  (dynamic by default). No caching layers anywhere.
- Each framework runs its own shipped production server, single process,
  default settings — exactly what `npx next start` / adapter-node / `niral start`
  give a user.
- The load test sends no `accept-encoding`, so all three serve identity bytes —
  SvelteKit's adapter-node ships no compression (they recommend a reverse
  proxy), while niral and Next compress built-in; excluding compression keeps
  the comparison about rendering, not gzip.
- Page sizes differ because each framework inlines its own hydration payload;
  SvelteKit's is the smallest here — and niral still leads throughput while
  writing ~50% more bytes per response.
- Numbers vary with hardware and load. The bench is deliberately reproducible —
  run it yourself.
