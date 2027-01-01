/**
 * Docs content — every page as markdown. Grouped for the sidebar.
 */

export const GROUPS = [
  { name: "Start", slugs: ["getting-started", "components", "reactivity"] },
  { name: "Build", slugs: ["routing", "styling", "typescript", "niralscript"] },
  { name: "Frameworks", slugs: ["use-in-react", "use-in-vite", "use-in-nextjs"] },
  { name: "Server", slugs: ["server", "api-routes", "database", "auth", "validation", "realtime"] },
  { name: "Capabilities", slugs: ["ai", "jobs", "utilities", "images"] },
  { name: "Ship", slugs: ["deployment", "zhost", "scaling", "security", "cli", "niral-di", "studio", "benchmarks"] },
];

export const PAGES = {
  "niralscript": {
    title: "NiralScript",
    seoTitle: "NiralScript Compiler, CLI and Runtime | Niral Docs",
    description: "Install NiralScript, check and compile .nrs files, use compiler APIs and standalone reactive modules, and understand runtime behavior and licensing.",
    body: `
NiralScript is an independent, experimental language with its own zero-dependency
compiler. Niral is its first framework integration. The language uses
\`.nrs\` files; Niral components still use \`.niral\`.

## Install the standalone compiler

Requires Node.js 22 or newer. In a standalone project:

\`\`\`sh
npm install --save-dev niralscript
npx nrs --help
\`\`\`

For a one-off command without installing into your project:

\`\`\`sh
npx --package niralscript nrs --help
\`\`\`

The package is named \`niralscript\`; the executable is \`nrs\`. Niral itself
vendors the compiler and does not need an additional runtime dependency.

## Check and compile a module

Save this as \`counter.nrs\`:

\`\`\`text
input initial: number
state count: number = initial
derive doubled: number = count * 2

export function increment(): number {
  count += 1
  return doubled
}
\`\`\`

\`\`\`sh
npx nrs check counter.nrs --strict
npx nrs compile counter.nrs --strict --out counter.mjs
\`\`\`

Compilation emits \`counter.mjs\` and \`counter.mjs.map\`. Neither command executes
your source. The compiled module embeds the reactive primitives it needs; there
is no separate runtime package to install.

Save this consumer as \`consumer.mjs\`:

\`\`\`js
import { createInstance } from "./counter.mjs";

const counter = createInstance({ initial: 2 });
console.log(counter.values.count);       // 2
console.log(counter.values.increment()); // 6
counter.updateInputs({ initial: 8 });
console.log(counter.values.initial);     // 8
console.log(counter.values.count);       // 3
\`\`\`

\`\`\`sh
node --enable-source-maps consumer.mjs
\`\`\`

## Language tour

The [playground](/niralscript#playground) and Niral run everything on this page.
The \`niralscript\` package on npm is still version 0.1.1, which has none of the
syntax in this tour and only part of the types.

### Everyday JavaScript

Most JavaScript works as you know it, including \`switch\`, generators, regular
expressions, destructuring, optional chaining, tagged templates and \`for await\`.

\`\`\`nrs
enum Color { Red, Green = "g", Blue = "b" }

function name(color: Color): string {
  switch (color) {
    case Color.Red: return "red"
    case Color.Green: return "green"
    case Color.Blue: return "blue"
  }
}

const words = "one, two,three"
  .split(/,\\s*/)
  .map(word => word.toUpperCase())
\`\`\`

- A \`switch\` that covers every value needs no \`default\`. Leave one out and the error names it.
- A line that starts with \`.name\`, \`?.\` or \`|>\` continues the line before it.
- \`==\`, \`var\` and assignments used as values are not supported.

### Modules

\`\`\`nrs
import { format } from "date-fns"
import { clamp } from "./math.js"

const limit = 10
function fit(value: number): number { return clamp(value, 0, limit) }

export { limit, fit as fitToLimit }
export type Fit = typeof fit
\`\`\`

Besides \`.nrs\` files you can import JavaScript files and npm packages. Their values are
typed \`any\`. Relative paths need the file extension. Niral components can import \`.js\`
files but not npm packages, which a browser cannot load without a bundler.

### Types

The type language follows TypeScript: unions and intersections, tuples, \`readonly\`,
\`keyof\`, \`typeof\`, mapped, conditional and template literal types, overloads, type
predicates, \`as const\`, \`satisfies\`, and utility types such as \`Partial\`, \`Pick\`,
\`Omit\`, \`Record\` and \`ReturnType\`.

\`\`\`nrs
interface Shape { readonly name: string, area(): number }
type Point = [x: number, y?: number]
type Options = Partial<Record<"width" | "height", number>>

abstract class Base implements Shape {
  abstract readonly name: string
  abstract area(): number
  label(): string { return \`\${this.name}: \${this.area()}\` }
}

class Square extends Base {
  override readonly name = "square"
  side: number
  constructor(side: number) { super(); this.side = side }
  override area(): number { return this.side ** 2 }
}

const label = new Square(3).label()
\`\`\`

Checking is gradual unless you ask for \`--strict\`. Strict checking also refuses
\`text * 2\`, members that do not exist and misspelled properties.

### match

\`match\` gives a value, and every value its subject can have needs an arm.

\`\`\`nrs
function size(count: number): string {
  return match (count) {
    0 => "none",
    1 | 2 => "few",
    3..10 => "some",
    n if n < 0 => \`\${n} is not a count\`,
    _ => "many",
  }
}
\`\`\`

\`return\` and \`break\` cannot leave a \`match\` from inside an arm.

### Enums that carry data, and value?

\`\`\`nrs
enum Result<T, E> { Ok(value: T), Err(error: E) }

function parse(text: string): Result<number, string> {
  const n = Number(text)
  return n === n ? Result.Ok(n) : Result.Err(\`\${text} is not a number\`)
}

function add(a: string, b: string): Result<number, string> {
  const x = parse(a)?
  const y = parse(b)?
  return Result.Ok(x + y)
}

const message = match (add("1", "2")) {
  Result.Ok(value) => \`total \${value}\`,
  Result.Err(error) => error,
}
\`\`\`

\`value?\` at the end of a statement returns from the function early when the value is
\`null\`, \`undefined\`, an \`Err\` or a \`None\`. Otherwise it gives what succeeded.
\`Result\` is not built in: declare it once and import it.

### Distinct types, pipes, ranges and defer

\`\`\`nrs
type UserId = distinct string
const id = "u1" as UserId

const twice = (n: number): number => n * 2
const six = 3 |> twice

const log: string[] = []
function work(): void {
  defer log.push("closed")
  for (const i of 0..3) { log.push(\`step \${i}\`) }
}
work()
\`\`\`

- A \`UserId\` can be used as a string, but no other string can be used as a \`UserId\`.
- \`value |> f\` is \`f(value)\`.
- \`0..3\` stops before 3, and \`0..=3\` includes it.
- \`defer\` runs when the block around it ends, however it ends.

### Derived values

A derived value may call the read-only methods of anything its types say is a list,
text, number, map or set.

\`\`\`nrs
input prices: number[]
derive total = prices.reduce((sum, price) => sum + price, 0)
derive label = prices.map(price => price.toFixed(2)).join(", ")
\`\`\`

## Command reference

\`\`\`text
nrs check <file.nrs>... [--root <directory>] [--global <name>] [--strict] [--json]
nrs compile <file.nrs> --out <file.mjs> [--root <directory>] [--global <name>] [--strict] [--json]
\`\`\`

- \`check\` accepts one or more entry files and checks their imported module graphs.
- \`compile\` accepts exactly one entry and requires \`--out\` ending in \`.mjs\`.
- \`--root\` selects an existing project directory; input/output paths are relative
  to it. The default is the current directory.
- \`--strict\` requires narrowing of unknown and nullable values before typed use.
- Repeat \`--global name\` to allow explicit host identifiers. Supply actual values
  in the second argument of \`createInstance\`; the option does not inject them.
- \`--json\` emits \`{ ok, entries, diagnostics }\` with original-source locations.
- \`--help\` or \`-h\` shows usage. \`--\` treats subsequent arguments as entry paths.

Exit codes: 0 success, 1 source/file errors, 2 invalid arguments. Imports must use
explicit relative \`.nrs\` paths and stay inside the root. Source symlinks are
rejected. Output parent directories must already exist. Existing output files
are never overwritten. There is no watch mode or \`nrs build\` command.

## Compiler APIs

\`\`\`js
import { parseNiralScript } from "niralscript";
import { checkNiralScript } from "niralscript/check";
import { compileNiralScript } from "niralscript/compile";

const source = "state count: number = 1\\n derive doubled = count * 2";
const program = parseNiralScript(source, "counter.nrs");
checkNiralScript(source, "counter.nrs", { strictTypes: true });
const { code, map, topLevelAwait } = compileNiralScript(source, "counter.nrs", {
  strictTypes: true, file: "counter.mjs",
});
\`\`\`

APIs do not read/write files or execute source. For imports, hosts provide
\`resolveModule(specifier, importer, location)\`, returning \`{ filename, source }\`.
The host owns filesystem policy. Source maps include original source text;
do not expose them publicly when source must remain private.

## Runtime behavior

Each \`createInstance(inputs, globals, runtime?)\` initializes independent state
and imported module scopes. \`values\` exposes entry bindings; state values are
writable, while inputs and derives are readonly. \`updateInputs\` updates known
inputs without resetting state or rerunning ordinary initializers.

The embedded runtime is pull-based. Derives are read on demand, using
instance-wide revision invalidation where caching is needed; simple derives can
be inlined. Object/array reactivity is shallow: replace a binding to invalidate
dependent values. Nested mutations do not automatically trigger updates.
There are no subscriptions or DOM rendering in the default runtime.

Top-level await makes the factory asynchronous; await \`createInstance\` before
reading its values. Hosts can inject a runtime providing
\`signal(initial) -> { get, set }\` and \`derived(compute) -> { get }\` as the third
argument. Host integration must preserve immediate reads and instance isolation.

## Types and external data

Annotations are erased: they do not validate external data at runtime. Ask for that
with \`contract\`.

\`\`\`text
type Order = { quantity: number, note?: string }

export function readOrder(candidate: unknown): Order {
  return contract<Order>(candidate)
}
\`\`\`

Explicit contracts copy valid data and throw NRS081 with a field path on invalid
data. They do not coerce values. Tuples, records with any key, enums that carry data and
distinct types can be checked too. Recursive, class, function, promise and unknown
schemas cannot become runtime contracts.

## Integrations and license

Niral is the first-class framework integration, and you can also consume compiled
\`.nrs\` modules in existing React, Vite and Next.js projects through the official
adapters: [Use in React](/docs/use-in-react), [Use with Vite](/docs/use-in-vite)
and [Use in Next.js](/docs/use-in-nextjs). Full JavaScript/TypeScript source
compatibility is not a goal — \`.nrs\` files hold reactive logic. The published
[Niral VS Code extension](https://marketplace.visualstudio.com/items?itemName=zyoralabs.niral-vscode)
supports standalone files; language-server features require \`niral lsp\`.

NiralScript is **Apache-2.0 with a Runtime Library Exception**. Emitted runtime
code and compiled output may be distributed under your own terms; the compiler
remains Apache-2.0. The Niral framework is separately MIT-licensed.

[Full license](https://github.com/Zyora-Dev/niralscript/blob/main/LICENSE) |
[Language reference](https://github.com/Zyora-Dev/niralscript/blob/main/NIRALSCRIPT.md) |
[Standalone source](https://github.com/Zyora-Dev/niralscript) |
[NiralScript overview and playground](/niralscript)
`,
  },
  "use-in-react": {
    title: "Use NiralScript in React",
    seoTitle: "Use NiralScript in React with @niral/react | Niral Docs",
    description: "Consume compiled NiralScript (.nrs) modules as idiomatic React with the @niral/react adapter: useNrs, bindNrs, live reactive reads, RPCs and prop flow.",
    body: `
\`.nrs\` files hold reactive logic — \`input\`, \`state\`, \`derive\` and exported
functions — with no markup. In a React app, **React owns the markup** and the
\`@niral/react\` adapter turns a compiled \`.nrs\` module into live reactive values
and callable functions through the \`useNrs\` hook.

The adapter is peer-only: it declares \`react\` as a peer dependency and ships no
bundler or runtime of its own, so your app stays in control of its dependencies.

## Install

Requires Node.js 22 or newer and React 18 or newer. You also need a bundler
step that can import \`.nrs\` files — see [Use with Vite](/docs/use-in-vite) or
[Use in Next.js](/docs/use-in-nextjs).

\`\`\`sh
npm install @niral/react
\`\`\`

## Write a component

Save the reactive logic as \`counter.nrs\`:

\`\`\`text
input initial: number
state count: number = initial
derive doubled: number = count * 2
derive parity: string = count % 2 === 0 ? "even" : "odd"

export function increment(): number {
  count += 1
  return count
}

export function reset(): void {
  count = initial
}
\`\`\`

Then render it with React. The \`.nrs\` import is resolved by the bundler loader;
\`useNrs\` returns a live view — reactive reads stay current, exported functions
are stable callbacks:

\`\`\`jsx
import * as counter from "./counter.nrs";
import { useNrs } from "@niral/react";

export function Counter({ initial = 0 }) {
  const c = useNrs(counter, { initial });
  return (
    <div>
      <p>{c.count} (x2 = {c.doubled}, {c.parity})</p>
      <button onClick={c.increment}>increment</button>
      <button onClick={c.reset}>reset</button>
    </div>
  );
}
\`\`\`

## How useNrs works

\`useNrs(module, props, globals?)\` creates exactly **one** NiralScript instance
for the lifetime of the mounted component. It subscribes React to the module's
reactive revision through \`useSyncExternalStore\`, so a state change re-renders
only components that read it. Changed \`props\` are pushed into the module's
\`input\` signals after each commit via the module's \`updateInputs\`.

- Reactive bindings (\`state\`, \`derive\`, \`input\`) are read through live getters —
  access \`c.count\` during render and you always get the current value.
- Exported functions are returned as stable callbacks you can pass to \`onClick\`.
- One instance per component means two \`<Counter />\` mounts hold independent state.

\`useNrs\` is synchronous and does **not** support \`.nrs\` modules that use
top-level \`await\` (an async factory). Keep awaited work out of module top level,
or resolve it in your React data layer and pass the result in as an \`input\`.

## Bind a whole component

When a component is just "render this module", \`bindNrs\` wraps the hook and a
render callback into a standalone component:

\`\`\`jsx
import * as counter from "./counter.nrs";
import { bindNrs } from "@niral/react";

export default bindNrs(counter, (c) => (
  <button onClick={c.increment}>{c.count} / {c.doubled}</button>
));
\`\`\`

## Strict types and globals

Enable NiralScript strict checking in your bundler loader (the
[Vite](/docs/use-in-vite) and [Next.js](/docs/use-in-nextjs) adapters both take
\`{ strictTypes: true }\`). If your module declares host globals, pass their values
as the third argument: \`useNrs(module, props, { now: Date.now() })\`.

## Server-side rendering

\`useNrs\` reads the module's initial revision as its SSR snapshot, so
\`react-dom/server\` renders the initial state deterministically; the client then
hydrates and takes over reactivity. This is what the Next.js adapter relies on
for Client Components.

[Use with Vite](/docs/use-in-vite) |
[Use in Next.js](/docs/use-in-nextjs) |
[NiralScript language](/docs/niralscript)
`,
  },
  "use-in-vite": {
    title: "Use NiralScript with Vite",
    seoTitle: "Use NiralScript with Vite via @niral/vite | Niral Docs",
    description: "Import NiralScript (.nrs) files directly in a Vite app with the @niral/vite plugin: zero-config transform, HMR, strict types and diagnostics.",
    body: `
The \`@niral/vite\` plugin lets you \`import\` a \`.nrs\` file like any other module
in a Vite project. It compiles each \`.nrs\` source to the standalone ES module
that \`nrs compile\` emits — exporting \`createInstance\` plus your top-level
exports — and hands Vite the code and source map. Pair it with
[\`@niral/react\`](/docs/use-in-react) to render the result.

\`niralscript\` (the compiler) is a dependency of the plugin; \`vite\` is a peer
dependency, so the plugin adds no bundler of its own.

## Install

Requires Node.js 22 or newer and Vite 5 or newer.

\`\`\`sh
npm install -D @niral/vite
npm install @niral/react react react-dom
\`\`\`

## Configure Vite

Register the plugin with \`enforce: "pre"\` handled for you. Put it before your
framework plugin:

\`\`\`js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import niralscript from "@niral/vite";

export default defineConfig({
  plugins: [niralscript(), react()],
});
\`\`\`

## Import a .nrs file

With the plugin registered, import the module and feed it to \`useNrs\`:

\`\`\`jsx
// src/App.jsx
import * as counter from "./counter.nrs";
import { useNrs } from "@niral/react";

export default function App() {
  const c = useNrs(counter, { initial: 2 });
  return <button onClick={c.increment}>{c.count} / {c.doubled}</button>;
}
\`\`\`

Run the dev server:

\`\`\`sh
npm run dev
\`\`\`

## Hot module replacement

In \`vite dev\`, the plugin injects HMR glue so editing a \`.nrs\` file swaps the
compiled module in place without a full reload. Modules that use top-level
\`await\` are skipped for HMR (they can't be hot-swapped safely) and trigger a
normal reload instead.

## Options

\`niralscript(options)\` accepts:

\`\`\`text
strictTypes   boolean   Enable NiralScript strict type checking (default false).
hmr           boolean   Inject HMR glue (default: true during "vite dev").
\`\`\`

\`\`\`js
niralscript({ strictTypes: true });
\`\`\`

## Diagnostics

Compile errors surface as real Vite build/transform errors with the original
\`.nrs\` file, line and column — for example a reactive cycle or a type error —
so they appear in the terminal and the dev overlay. Fix the \`.nrs\` source and
the module recompiles.

[Use in React](/docs/use-in-react) |
[Use in Next.js](/docs/use-in-nextjs) |
[NiralScript language](/docs/niralscript)
`,
  },
  "use-in-nextjs": {
    title: "Use NiralScript in Next.js",
    seoTitle: "Use NiralScript in Next.js with @niral/next | Niral Docs",
    description: "Compile NiralScript (.nrs) files in a Next.js App Router app with @niral/next: withNiral config, webpack and Turbopack support, and Client Components.",
    body: `
The \`@niral/next\` adapter wraps your Next.js config so \`.nrs\` files compile
through the NiralScript compiler, then you consume them as **Client Components**
with [\`@niral/react\`](/docs/use-in-react). It targets the App Router and works in
both \`next dev\` and \`next build\`.

A compiled \`.nrs\` module is reactive client logic, so the loader marks its output
\`"use client"\`. The module naturally sits on the Client Component side of the
App Router boundary; your Server Components can import and render the wrapping
client component normally.

## Install

Requires Node.js 22 or newer, Next.js 14 or newer and React 18 or newer.

\`\`\`sh
npm install @niral/next @niral/react
\`\`\`

## Wrap your Next config

\`\`\`js
// next.config.mjs
import { withNiral } from "@niral/next";

export default withNiral({
  reactStrictMode: true,
});
\`\`\`

\`withNiral\` registers the webpack loader for \`.nrs\` and mirrors it in Turbopack
rules, and preserves any existing \`webpack\` hook and \`experimental\` options in
your config. Pass compiler options as the second argument:

\`\`\`js
export default withNiral({ reactStrictMode: true }, { strictTypes: true });
\`\`\`

## Create a Client Component

The component that uses \`useNrs\` must be a Client Component — add the
\`"use client"\` directive at the top:

\`\`\`jsx
// app/counter.jsx
"use client";
import * as counter from "./counter.nrs";
import { useNrs } from "@niral/react";

export default function Counter({ initial = 0 }) {
  const c = useNrs(counter, { initial });
  return (
    <button onClick={c.increment}>
      {c.count} (x2 = {c.doubled})
    </button>
  );
}
\`\`\`

## Render it from a Server Component

A Server Component (the default in the App Router) can import and render the
client component directly:

\`\`\`jsx
// app/page.jsx
import Counter from "./counter";

export default function Page() {
  return (
    <main>
      <h1>NiralScript in Next.js</h1>
      <Counter initial={5} />
    </main>
  );
}
\`\`\`

Run the app:

\`\`\`sh
npm run dev      # development
npm run build    # production build
\`\`\`

## Notes

- Keep the \`"use client"\` directive on files that call \`useNrs\`; the \`.nrs\`
  module itself is already compiled as client code.
- \`withNiral\` sets Turbopack rules under \`experimental.turbo\` so it stays quiet
  on Next 14. On Next 15 you can additionally opt into the stable top-level
  \`turbopack.rules\` key if you prefer.
- Compile errors (type errors, reactive cycles) surface as build errors with the
  original \`.nrs\` file, line and column.

[Use in React](/docs/use-in-react) |
[Use with Vite](/docs/use-in-vite) |
[NiralScript language](/docs/niralscript)
`,
  },
  "api-routes": {
    title: "HTTP API routes",
    seoTitle: "HTTP API Routes and Webhooks | Niral Docs",
    description: "Build HTTP APIs in Niral with file-based server routes, native Request and Response objects, method handlers, validation and signed webhook examples.",
    body: `
Export HTTP methods from a \`routes/**/*.server.js\` file. Endpoints run only on the
server and return native Web \`Response\` objects. No component or browser bundle is required.

## Start an endpoint

\`\`\`sh
niral add api
niral dev
\`\`\`

The recipe creates \`routes/api/index.server.js\` at \`/api\`, with GET and POST handlers.
It refuses to overwrite an existing route. API-only projects also support \`niral build\`
and \`niral start\`.

\`\`\`js
// routes/api/orders/[id].server.js
export function GET({ params, url, user }) {
  if (!user()) return Response.json({ error: "Sign in first" }, { status: 401 });
  return Response.json({ id: params.id, format: url.searchParams.get("format") });
}

export async function PATCH({ params, request, user }) {
  if (!user()) return Response.json({ error: "Sign in first" }, { status: 401 });
  const changes = await request.json();
  if (typeof changes?.title !== "string") {
    return Response.json({ error: "title is required" }, { status: 422 });
  }
  return Response.json({ id: params.id, title: changes.title });
}
\`\`\`

This example validates and echoes a change. Persist updates in your database and
check ownership against \`user().id\` before reading or changing a record.

## Routing and methods

- \`routes/api/index.server.js\` maps to \`/api\`.
- \`routes/api/orders/[id].server.js\` maps to \`/api/orders/:id\`.
- \`routes/api/files/[...path].server.js\` captures the remaining path, including an empty suffix.
- Static endpoint segments win over parameters; parameters win over catch-alls.
- Export GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS. Other methods receive
  **405** with an **Allow** header. HEAD falls back to GET without sending its body;
  explicit HEAD overrides it. OPTIONS defaults to **204** with Allow.
- Endpoints run before static files and pages, after middleware. A page and endpoint
  cannot own the same route pattern, even with different parameter names. Keep API
  routes under a distinct prefix to avoid overlapping page patterns.
- Catch-alls must be last, parameter names cannot repeat, and \`/@niral\` and \`/assets\`
  are reserved. Trailing slashes are equivalent. Malformed URL encoding returns 400.

## Request context

Handlers receive \`{ request, url, params, locals, session, user }\`:

- \`request\` is a native Request: use json(), text(), arrayBuffer() or formData().
  The body is buffered once, preserving bytes for signature verification.
- \`url\` is a URL with searchParams. \`params\` contains decoded route parameters.
- \`locals\` comes from hooks.js. Middleware guards and short-circuit responses still apply.
- \`session\` supports get(key, default), set(key, value), delete(key), all().
  Middleware and endpoint writes share one signed session and persist in Set-Cookie.
- \`user()\` returns the session user or null. Authentication is explicit, not automatic.

The default body limit is **1 MiB**; set the positive-integer \`NIRAL_MAX_BODY\` byte limit
server-side to change it. Oversized requests return 413; JSON syntax errors return
400. Unhandled failures return 500 with details only in dev; production logs retain
the exception. Validate application inputs and return your own 4xx responses.

Unsafe methods reject an Origin whose host differs from the request URL. Set
\`NIRAL_ORIGIN=https://your-domain.example\` behind a reverse proxy to provide the canonical
request URL; forwarded headers are not trusted automatically. Cross-origin writes
are not enabled by default. Server-to-server webhooks without Origin are supported.
Always authenticate API clients and verify webhook signatures.

## Signed webhooks

\`\`\`js
// routes/api/webhook.server.js
import { createHmac, timingSafeEqual } from "node:crypto";

export async function POST({ request }) {
  const raw = Buffer.from(await request.arrayBuffer());
  const expected = createHmac("sha256", process.env.WEBHOOK_SECRET).update(raw).digest();
  const signature = request.headers.get("x-signature") ?? "";
  if (!/^[0-9a-f]{64}$/.test(signature) ||
      !timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    return new Response(null, { status: 401 });
  }
  const event = JSON.parse(raw.toString("utf8"));
  return Response.json({ received: event.type });
}
\`\`\`

Declare WEBHOOK_SECRET in hooks.js's required env list. Match your provider's signing
format; add timestamp validation and persistent event-ID deduplication for replay
protection before processing real events. The example demonstrates byte-exact HMAC verification.

## Responses and private imports

Return Response.json(), a Response containing text or binary bytes, or a Response
with a ReadableStream. Status, headers and multiple Set-Cookie values are preserved;
streaming respects backpressure and disconnects. Set session values before returning
the Response, not during streaming. Responses default to Cache-Control: no-store.

Relative ESM imports with explicit .js, .mjs or .json extensions and Node built-ins
are supported. JSON imports use Node's import attributes. Literal dynamic imports
are supported; computed dynamic imports and imports in template expressions are not.
CommonJS loading and package imports are not part of the endpoint build contract.

The endpoint dependency graph is copied into the release's private server directory,
never public assets. Imported helpers become server-only even without a .server.js
suffix. Do not share those helpers with browser modules. Build validates syntax and
hashes dependencies; dev reloads the graph when any imported source changes.
\`import.meta.url\` refers to the copied module. Use a configured absolute data path
for persistent storage, never a path relative to a release module.
`,
  },
  /* ── START ─────────────────────────────────────────────────── */
  "getting-started": {
    title: "Getting started",
    seoTitle: "Install Niral and Create Your First App | Niral Docs",
    description: "Install Niral with Node.js 22+, create your first full-stack app, choose a starter template and learn the commands for development, testing and deployment.",
    body: `
நிரல் (Niral, Tamil for "program") is a full-stack web framework with **zero dependencies** —
compiler, signals runtime, router, SSR, WebSockets, auth, jobs, mail and AI helpers are all
built on the Node standard library. Node 22+ is the only requirement.

## Install

The fastest way — one command, like you'd expect:

\`\`\`sh
npx create-niral my-app
\`\`\`

That downloads the framework once to \`~/.niral/framework\` (zero runtime
dependencies) and installs a \`niral\` command. To start immediately in the
same terminal:

\`\`\`sh
cd my-app
npx niral dev
\`\`\`

Open a new terminal to use the generated \`niral\` command after its zsh/bash
PATH update. For other shells, add the install's \`bin\` directory to PATH or
keep using \`npx niral\`. Set \`NIRAL_HOME\` to choose another install directory;
keep projects outside it. Normal commands reuse the cached framework.

For a global npm launcher, choose either \`npm install -g niral\` or
\`npm install -g create-niral\`, not both: they expose the same executable names.
See [CLI updates](/docs/cli) for the separate framework update workflow.
No npm? Use the installer:

\`\`\`sh
curl -fsSL https://niral.site/install.sh | bash
\`\`\`

Or go direct — a git clone IS the framework:

\`\`\`sh
git clone https://github.com/Zyora-Dev/niral.git
alias niral="node $PWD/niral/bin/niral.js"   # add to your shell profile
\`\`\`

Either way, nothing runs on anyone else's servers — no account, no cloud,
no telemetry. Your app is yours.

## Create an app

\`\`\`sh
niral create my-app
cd my-app
niral dev            # http://localhost:5199 — HMR, error overlays
\`\`\`

The scaffold is a real working app: a server-rendered page with reactive state,
a keyed list, and a server function called over RPC.

## Starter templates

Prefer to learn from a fuller example? Pass \`--template\`:

\`\`\`sh
niral create my-blog --template blog        # posts + dynamic [slug] routes + a data module
niral create my-app  --template dashboard   # a sidebar layout, stat cards, a live-refresh RPC
niral create my-app  --template minimal     # the default — SSR + state + RPC
\`\`\`

Each is small and heavily commented — they teach the core patterns by example,
not a giant app to wade through.

## One file, whole feature

A route is a single \`.niral\` file. Server code, client logic, markup and styles
live together — the compiler splits them:

\`\`\`html
<server>
export async function load() {
  return { greeting: "வணக்கம்" }        // runs on the SERVER, SSR'd into props
}
export async function save(text) {      // callable from the client — RPC stub
  return { ok: true }
}
</server>

<script>
  let { greeting } = $props
  let count = $state(0)
</script>

<h1>{greeting} — {count}</h1>
<button on:click={() => count++}>+1</button>

<style>
  h1 { color: rebeccapurple; }          /* scoped to this component */
</style>
\`\`\`

Server code **never ships to the browser** — \`save\` becomes a typed fetch stub,
and reading \`process.env\` in client code is a compile error.

## Commands you'll use daily

| Command | What it does |
|---------|--------------|
| \`niral dev\` | dev server — compile on demand, HMR with state preservation |
| \`niral check\` | real TypeScript checking (after \`niral add typescript\`) |
| \`niral build\` | content-hashed release, atomically activated |
| \`niral start\` | production server for \`dist/current\` |
| \`niral export\` | prerender to static files |
| \`niral add <recipe>\` | tailwind, auth, chat, sqlite, image, llm … |
`,
  },

  components: {
    title: "Components",
    seoTitle: "Components, Templates and JSX | Niral Docs",
    description: "Build Niral components with server blocks, scripts, templates and scoped CSS. Learn props, slots, events, bindings and JSX or TSX without React.",
    body: `
Components are \`.niral\` files — or \`.jsx\` / \`.tsx\` if you prefer JSX. Same compiler,
same runtime, no React.

## Blocks

\`\`\`html
<server>   … server-only code (any language) … </server>
<script>   … client logic with runes …         </script>
<head>     <title>{title}</title>              </head>
<style>    … scoped CSS …                      </style>
… template …
\`\`\`

## Template syntax

\`\`\`html
<p>{expression}</p>

{#if user}
  <b>Hi {user.name}</b>
{:else if pending}
  <span>loading…</span>
{:else}
  <a href="/auth/login">sign in</a>
{/if}

{#for item, i of items key item.id}
  <li>{i}: {item.text}</li>
{/for}

{#await promise}
  <p>loading…</p>
{:then value}
  <p>{value}</p>
{:catch err}
  <p>{err.message}</p>
{/await}

{@html trustedHtml}
\`\`\`

Keyed \`{#for}\` does real reconciliation — DOM nodes, input state and effects
survive reorders, and \`animate:flip\` makes rows glide.

## Directives

| Directive | Purpose |
|-----------|---------|
| \`on:click={fn}\` | events (any DOM event) |
| \`bind:value={name}\` | two-way input binding — paths work too: \`bind:value={todo.text}\` |
| \`class:active={cond}\` | toggle one class |
| \`style:color={c}\` | one reactive style property |
| \`transition:fade\` | enter/leave animation (\`slide\`, \`scale\` too) |
| \`animate:flip\` | FLIP animation on keyed rows |
| \`use:action\` | run a function with the element (client-only) |

## Composition

\`\`\`html
<script>
  import Card from "../components/Card.niral"
  let n = $state(0)
</script>

<Card title="Stats" tone="accent" on:save={() => n++}>
  clicked {n} times          <!-- slot content -->
</Card>
\`\`\`

Inside \`Card.niral\`, \`<slot/>\` renders the children and \`on:save\` arrives as an
\`onSave\` prop. Props update **fine-grained** — the child keeps its local state.

### Named slots and fallbacks

\`Card.niral\` can expose multiple outlets:

\`\`\`html
<header><slot name="header">Untitled</slot></header>
<main><slot>No content yet</slot></main>
<footer><slot name="footer"/></footer>
\`\`\`

The parent assigns direct children to those outlets:

\`\`\`html
<Card>
  <h2 slot="header">Account</h2>
  <p>Account details</p>
  <template slot="footer">
    <button on:click={save}>Save</button>
    <button on:click={cancel}>Cancel</button>
  </template>
</Card>
\`\`\`

Names must be static, non-empty strings. Unassigned children use the default
slot. A \`template\` group adds no DOM wrapper, and assignment attributes are
not rendered. Fallback content renders only when the caller supplies no content
for that outlet; an explicitly empty group suppresses it. Put conditional named
content inside a \`template slot="name"\` group. The same rules work in JSX/TSX,
SSR and hydration.

### Two-way component bindings

A parent explicitly grants write access with \`bind:\`:

\`\`\`html
<script>
  import Editor from "../components/Editor.niral"
  let name = $state("")
</script>

<Editor bind:value={name}/>
<p>{name}</p>
\`\`\`

Inside \`Editor.niral\`, use the prop directly:

\`\`\`html
<script>
  let { value = "" } = $props
</script>

<input bind:value={value}/>
\`\`\`

Updates flow in both directions without recreating the child. Ordinary props
remain read-only; no child-side rune is required. Wrappers can forward a binding
with \`<Editor bind:value={value}/>\`. State property paths such as
\`bind:value={form.name}\` and \`bind:value={form[field]}\` also work. Derived
values, plain variables and arbitrary expressions are rejected as binding
targets. Forwarding a prop that the caller did not bind remains read-only.

### Lifecycle and cleanup

\`onMount\` and \`onDestroy\` are available in component scripts without imports:

\`\`\`html
<script>
  let seconds = $state(0)

  onMount(() => {
    const timer = setInterval(() => seconds++, 1000)
    return () => clearInterval(timer)
  })
</script>

<p>{seconds} seconds</p>
\`\`\`

\`onMount\` runs in a microtask after DOM attachment or hydration, never during
SSR. Return a cleanup function from a synchronous callback to release resources
on unmount. Removing a component before that microtask cancels its mount callback.
\`onDestroy(() => cleanup())\` registers setup-time cleanup, including during SSR.
Cleanup follows ownership through conditional branches and keyed rows, runs once,
and also runs if component setup fails. Runtime \`effect\` callbacks may return a
cleanup function; it runs before the next execution and on disposal.

## JSX / TSX

\`\`\`jsx
export default function Todo({ items }) {
  let draft = $state("")
  return (
    <ul>
      {items.map((t) => <li key={t.id}>{t.text}</li>)}
    </ul>
  )
}
\`\`\`

\`.tsx\` files are type-stripped at compile time and checked by \`niral check\`.
`,
  },

  reactivity: {
    title: "Reactivity",
    seoTitle: "Fine-Grained Reactivity and Signals | Niral Docs",
    description: "Learn Niral's fine-grained reactivity with state, derived values and props. Use signals, effects, batching and context without a virtual DOM.",
    body: `
Niral compiles runes to **fine-grained signals** — no virtual DOM, no re-renders.
When state changes, exactly the text nodes and attributes that depend on it update.

## Runes

\`\`\`js
let count = $state(0)                   // reactive state
let double = $derived(count * 2)        // recomputes when count changes
let { title, limit = 10 } = $props      // component props (with defaults)
\`\`\`

Assignments just work — \`count++\`, \`count += n\`, \`items = [...items, x]\` all
compile to signal updates. Mutating an object inside a signal? Reassign it
(\`items = [...items]\`) or produce a new row object so keyed lists repaint.

## Effects and batching

\`\`\`js
import { effect, batch, untrack } from "niral/runtime"

effect(() => console.log("count is", count))   // re-runs on change
batch(() => { a = 1; b = 2 })                  // one flush for many writes
untrack(() => read(count))                     // read without subscribing
\`\`\`

## Context — no prop drilling

\`\`\`js
// provider (any ancestor)
setContext("theme", "dark")

// any descendant component, however deep
const theme = getContext("theme", "light")
\`\`\`

## Props are live views

A child never rebuilds when props change — each prop is a reactive view into the
parent. Local \`$state\`, focus, and input contents all survive updates. Props are
read-only; writing one throws with a hint.
`,
  },

  /* ── BUILD ─────────────────────────────────────────────────── */
  routing: {
    title: "Routing",
    seoTitle: "File-Based Routing, Layouts and SSR | Niral Docs",
    description: "Learn Niral file-based routing with dynamic parameters, nested layouts, SSR loaders, error pages and client-side navigation for full-stack Node.js apps.",
    body: `
File-based routing under \`routes/\`:

| File | URL |
|------|-----|
| \`routes/index.niral\` | \`/\` |
| \`routes/about.niral\` | \`/about\` |
| \`routes/blog/[slug].niral\` | \`/blog/:slug\` — \`params.slug\` |
| \`routes/docs/[...path].niral\` | catch-all — \`params.path = "a/b/c"\` |
| \`routes/_404.niral\`, \`routes/_error.niral\` | custom error pages |

## Layouts

\`routes/_layout.niral\` wraps every route in its directory and below. Layouts nest,
each has a \`<slot/>\`, and each can have its own \`<server>\` block with \`load()\` —
layout data merges into every page's props.

Client-side navigation preserves the shared outer layout chain, including local
state, DOM nodes and context. Loader props update reactively. Layouts outside that
shared chain are disposed, and their lifecycle cleanup runs; returning creates
fresh instances. The page itself remounts, including when only its route parameter
or query changes. Use \`pageRefresh()\` to update loader data while keeping page-local
state. A retained layout's \`$state(prop)\` stays local; read the prop directly or use
\`$derived\` when its value should follow loader updates.

## Page modes

\`\`\`html
<script mode="static">  <!-- zero JS shipped — pure HTML -->
<script>                <!-- default: SSR + hydration -->
<script stream>         <!-- streaming SSR: head flushes BEFORE load() runs -->
\`\`\`

## Navigation

Same-origin links become client-side navigations automatically — \`load()\` runs on
the server per navigation, JSON comes back, the page swaps without a reload.
Links prefetch on hover. Non-JS visitors get normal full-page navigation.

Only the latest navigation may replace the page: late responses and module imports
from superseded navigations are ignored. Links with \`target\`, \`download\` or
\`rel="external"\`, and modifier-key clicks, retain browser behavior. Static and
streaming destinations use a full-page navigation.

\`pageNavigation()\` exposes read-only reactive state in any page or layout:

\`\`\`html
<script>
  const navigation = pageNavigation();
</script>

{#if navigation.pending}
  <p role="status">Loading...</p>
{/if}
<slot/>
\`\`\`

- \`pending\`: true while a client navigation fetches data and loads modules.
- \`from\`, \`to\`: absolute URL strings while pending; otherwise \`null\`.
- Server-rendered state is idle. This tracks navigation, not \`pageRefresh()\` or
  form submission; those expose their own pending state.

New navigations scroll to the top and focus the first heading in \`main\`, then the
first page heading, or the page root when no heading exists. Hash links scroll to
and focus the matching ID or named anchor. Same-page hash changes keep the page
instance. Back/Forward restores the stored window scroll position for that history
entry, including across routes. Nested scroll containers are not restored.

## Head and shell

\`\`\`html
<head>
  <title>{post.title}</title>   <!-- props interpolate, HTML-escaped -->
</head>
\`\`\`

Customize the document with \`routes/_shell.html\` — put fonts, meta tags and the
\`<!--niral:head-->\` / \`<!--niral:outlet-->\` markers where you want them.
`,
  },

  styling: {
    title: "Styling",
    seoTitle: "Scoped CSS, Tailwind and Transitions | Niral Docs",
    description: "Style Niral apps with component-scoped CSS, global selectors, the standalone Tailwind integration and built-in transitions for interactive interfaces.",
    body: `
## Scoped styles

\`<style>\` blocks are scoped to their component — selectors are rewritten with a
content-derived class so components never leak into each other. \`body\`, \`html\`
and \`:root\` stay global; escape a selector with \`:global(.selector)\`; opt a whole
block out with \`<style global>\`.

## Tailwind — no npm

\`\`\`sh
niral add tailwind
\`\`\`

Downloads the standalone Tailwind binary (one time), wires \`styles/tw.css\` into
your shell, watches during \`niral dev\`, and minifies during \`niral build\`.

## Transitions

\`\`\`html
<p transition:fade>appears and disappears smoothly</p>
<li transition:slide={{ duration: 300 }}>…</li>

{#for row of rows key row.id}
  <tr animate:flip>…</tr>     <!-- rows glide on reorder -->
{/for}
\`\`\`

Enter plays on insert, leave plays before removal, FLIP animates reorders.
All powered by the Web Animations API — SSR and hydration never flash.
`,
  },

  typescript: {
    title: "TypeScript",
    seoTitle: "TypeScript and Typed Server Contracts | Niral Docs",
    description: "Use TypeScript in Niral scripts, server blocks and TSX components. Check types with niral check and get inferred RPC, form action and component contracts.",
    body: `
Write \`<script lang="ts">\`, \`.ts\` modules, or \`.tsx\` components. Types are
stripped at compile time; **checking** uses the real TypeScript compiler:

\`\`\`sh
niral add typescript    # downloads tsc once into .niral/ (no npm needed)
niral check             # strict by default; your tsconfig.json is respected
\`\`\`

\`niral check\` understands \`.niral\` files:

- \`<script lang="ts">\` and \`<server lang="ts">\` blocks are checked in place —
  diagnostics point at the **original line** in your .niral file
- runes (\`$state\`, \`$props\` …) and server ambients (\`session\`, \`log\`, \`v\` …) are
  pre-declared — no setup
- JavaScript/TypeScript server exports supply RPC argument and result types;
  calls always return promises, and generic async signatures are preserved
- page props combine URL parameters with the return value of the page's own
  \`load()\`; TypeScript loaders receive inferred \`params\` and \`locals\` context
- component tags check required props, value types, callback props and both
  directions of \`bind:prop\`; template loops, conditionals and await branches
  retain their local scopes

\`\`\`html
<script lang="ts">
  let count = $state(0)
  const label: string = count   // niral check: TS2322, right here
</script>
\`\`\`

If the project already has \`node_modules/typescript\`, that install is used.

## Inferred server contracts

\`load()\` determines page data without a separate client interface:

\`\`\`html
<server lang="ts">
  export async function load({ params }) {
    return { title: params.slug, count: 1 }
  }
  export async function save(id: number, title: string) {
    return { id, title }
  }
</server>
<script lang="ts">
  let { title, count } = $props
  async function submit() {
    const saved = await save(count, title)
    console.log(saved.title.toUpperCase())
  }
</script>
\`\`\`

On a \`routes/[slug].niral\` page, \`params.slug\` is a string. Passing a string
instead of a number to \`save\`, or reading a missing property from its result,
reports a type error at that expression. Plain JavaScript servers infer from
their implementation and JSDoc; add JSDoc for otherwise untyped parameters.

## Typed form actions

\`formAction("save")\` infers its result from the local server export and its
field errors from the action's first argument. \`withSchema\` infers validated
values too: \`v.int()\` becomes a number, optional rules stay optional, and nested
objects retain their field names. Unknown action names and missing result/error
properties are diagnostics in TypeScript client blocks.

\`saving.result\` is initially undefined; guard it before reading success data.
These types do not replace runtime validation. Form payloads still pass through
the existing server schema, including string coercion and upload checks.
See [Reactive form actions](/docs/server#reactive-form-actions) for a complete example.

\`pageRefresh().refresh()\` returns \`Promise<boolean>\`: true only when new
loader props were applied. The inferred loader prop types remain unchanged.
\`formAction("save", { refresh: true })\` keeps the same inferred action result
and adds typed \`refreshing\` and \`refreshError\` getters.

## Component contracts

Annotate the existing props destructure when a component needs an explicit contract:

\`\`\`html
<script lang="ts">
  type Props = { value: number; label: string; onSave?: (value: number) => void }
  let { value, label, onSave }: Props = $props
</script>
<input type="number" bind:value={value} />
<button on:click={() => onSave?.(value)}>{label}</button>
\`\`\`

An unannotated default such as \`let { value = 0 } = $props\` infers an optional
numeric input. Parent bindings also check the child's write-back type, so a
child accepting \`string | number\` cannot bind to number-only parent state.
Props with neither an annotation nor a default remain \`any\`.

The Niral language server publishes these same diagnostics after edits, including
unsaved parent/child contracts. Install TypeScript in the app with
\`niral add typescript\`; without it, compiler diagnostics still work. Type
checking does not emit browser code or add runtime dependencies.

Inference currently covers \`.niral\` contracts. Plain-JavaScript client blocks
remain unchecked; polyglot RPCs keep permissive signatures. Loader inference is
page-local, not an aggregation of ancestor layout loaders. Synchronous generic
or overloaded RPCs use TypeScript's \`Parameters\`/\`ReturnType\` projection;
use async exported functions to preserve those call signatures. Type contracts
are not runtime validation or a guarantee that a value is JSON-serializable.
`,
  },

  /* ── SERVER ────────────────────────────────────────────────── */
  server: {
    title: "Server functions",
    seoTitle: "Server Functions, SSR and Form Actions | Niral Docs",
    description: "Build Niral backends with server blocks, SSR loaders, RPC endpoints and progressive form actions. Explore middleware, sessions and streaming responses.",
    body: `
The \`<server>\` block is your backend. Exports become **RPC endpoints** with
compile-time client stubs; \`load()\` runs during SSR and feeds \`$props\`.

\`\`\`html
<server>
export async function load({ params }) {
  return { post: await findPost(params.slug) }
}
export async function like(postId) {
  session.set("liked", true)
  return { count: 42 }
}
</server>

<script>
  let { post } = $props
  // like("id") — just call it; it's a POST under the hood
</script>
\`\`\`

## Ambient helpers

Every JS server block gets these without imports:

| Ambient | Purpose |
|---------|---------|
| \`session\` | get/set/delete/clear — signed cookie (or DB store) |
| \`user()\`, \`auth.*\` | the signed-in user, login/logout, passkeys, TOTP, OAuth |
| \`v\`, \`validate\`, \`withSchema\` | input validation |
| \`ai\`, \`rag\` | AI chat/stream/embed + retrieval |
| \`mail()\` | send email over SMTP |
| \`enqueue()\` | queue a background job |
| \`publish()\` | push to a live channel |
| \`log\` | structured logging |
| \`env()\` | environment variables |
| \`projectImport()\` | import project files (lib/db.js …) |

## Streaming responses

An \`async function*\` streams — perfect for AI tokens and progress:

\`\`\`js
// server
export async function* ask(prompt) {
  for await (const chunk of ai.stream(prompt)) yield chunk
}
// client
const stream = await ask("explain closures")
for await (const chunk of stream) text += chunk
\`\`\`

## Form actions — works without JS

\`\`\`html
<form method="post" action="?/save">
  <input name="title" />
  <button>Save</button>
</form>
\`\`\`

\`save(fields)\` runs on the server. Ordinary enhanced forms rerun the page loader
and replace the page component; without JS the browser does a classic POST and
re-render. The action result becomes \`$props.form\`. Multipart uploads arrive as
\`{ filename, type, size, data }\` buffers, capped and sanitized.

## Reactive form actions

Opt in to per-form state without replacing the page DOM:

\`\`\`html
<server>
  export const save = withSchema({ title: v.string({ min: 3 }) }, async ({ title }) => {
    session.set("title", title)
    return { title }
  })
</server>
<script lang="ts">
  const saving = formAction("save")
</script>
<form method="post" action="?/save" on:submit={saving.submit}>
  <label>Title <input name="title" /></label>
  {#if saving.errors.title}<p role="alert">{saving.errors.title}</p>{/if}
  <button disabled={saving.pending}>{saving.pending ? "Saving..." : "Save"}</button>
</form>
{#if saving.error}<p role="alert">{saving.error}</p>{/if}
{#if saving.result}<p>Saved: {saving.result.title}</p>{/if}
\`\`\`

Create one controller per form in the component script. The action name must
match the form's \`?/name\`. Reactive getters update templates without another
\`$state\` wrapper; read them from the controller, not a one-time destructure.

| Member | Meaning |
|--------|---------|
| \`pending\` | True while this controller is submitting |
| \`status\` | \`idle\`, \`pending\`, \`success\`, or \`error\` |
| \`result\` | The successful action return value, otherwise undefined |
| \`errors\` | Field messages from validation, initially an empty object |
| \`error\` | General failure message, otherwise null |
| \`statusCode\` | Response HTTP status, or 0 before a response/after transport failure |
| \`refreshing\` | True during an opted-in loader refresh after success |
| \`refreshError\` | Loader refresh failure, separate from the saved action result |
| \`submit\` | Attach to \`on:submit\`; preserves submitter name/value |
| \`reset()\` | Abort the active fetch and clear controller state, not input values |

Pending starts with cleared previous results/errors. On validation failure,
inputs, focus, and selected files remain intact. Success also leaves inputs in
place. By default, reactive submissions **do not rerun \`load()\` or update \`$props.form\`**;
render the returned result or opt in to page refresh below. Successful actions returning
\`{ redirect: "/done" }\` navigate normally. Each controller is independent.

\`withSchema\` returns field errors with HTTP 400. For business validation, an
action can return \`{ errors: { title: "Already taken" } }\` or
\`{ error: "Unable to save" }\`; these reserved result fields mark failure.
Nested object errors may contain nested maps; narrow them before rendering.
Unexpected production server failures use a generic message.

For uploads add \`enctype="multipart/form-data"\` and a named file input.
Enhanced forms preserve file bytes and let the browser set the multipart
boundary; the encoding attribute also makes uploads work without JavaScript.
Submit buttons can override the action, method, target and encoding using
standard form attributes. Only same-origin POST actions targeting the current
window are enhanced. A different action name falls back to ordinary enhancement.

JavaScript-disabled submissions keep the classic server-rendered behavior.
Render \`$props.form\` as well when no-JS users need inline results or field
messages; the controller itself starts idle and has no client state without JS.

Concurrent submissions of the same form are suppressed while its request is
in flight. This is not a server-side idempotency guarantee. Network failures
never trigger an automatic native resubmission: check whether the operation
completed before retrying. Ordinary enhanced forms dispatch a bubbling
\`niral:form-error\` event with \`event.detail.error\` when their response cannot
be applied. Resetting or leaving a component aborts the client fetch and ignores
late controller results, but cannot undo an action already executing on the server.

Form writes reject mismatched Origin hosts and cross-site Fetch Metadata when
Origin is absent. Reverse-proxy deployments can set \`NIRAL_ORIGIN\` to their
canonical public URL. Session authentication and server validation still apply.

## State-preserving page refresh

Use \`pageRefresh()\` in a hydrated page or component to rerun the current page's
loader and update page/layout props without remounting:

\`\`\`html
<server>
  export async function load() {
    return { title: session.get("title") ?? "Untitled" }
  }
  export async function save(fields) {
    session.set("title", fields.title)
    return { saved: true }
  }
</server>
<script>
  let { title } = $props
  let draft = $state(title)
  const data = pageRefresh()
  const saving = formAction("save", { refresh: true })
</script>
<h1>{title}</h1>
<form method="post" action="?/save" on:submit={saving.submit}>
  <label>Title <input name="title" bind:value={draft} /></label>
  <button disabled={saving.pending || saving.refreshing}>Save</button>
</form>
<button on:click={data.refresh} disabled={data.pending}>Refresh</button>
{#if data.error}<p role="alert">{data.error}</p>{/if}
{#if saving.error}<p role="alert">{saving.error}</p>{/if}
{#if saving.refreshError}<p role="alert">Saved, but the page could not refresh.</p>{/if}
\`\`\`

| Member | Meaning |
|--------|---------|
| \`pending\` | True while this controller refreshes |
| \`status\` | \`idle\`, \`pending\`, \`success\`, or \`error\` |
| \`error\` | Read failure message, otherwise null |
| \`refresh()\` | Returns true when fresh props were applied, false on failure/cancellation |
| \`reset()\` | Abort this request and clear status/error; retain currently displayed data |

Refresh uses the current URL, including query parameters, bypasses prefetched
navigation data, and keeps the existing DOM and component instances. Destructured
\`$props\` bindings update reactively; local \`$state\` is not reinitialized.
In the example, \`title\` updates but \`draft\` stays as the user typed it.
Keyed lists keep surviving rows; removed rows or changed conditional branches
are still removed normally. Focus, selected files and scroll remain untouched
unless application rendering itself removes or changes their elements.

Create the controller during component setup and read its getters directly.
Repeated calls on one pending controller are ignored. Across controllers, only
the latest-started refresh may apply. Navigation, reset or component disposal
prevents stale results from updating the page. Requests are not retried automatically.
Read failures retain the previous props and can be retried with \`refresh()\`.

The form option refreshes only after a successful, non-redirecting action. A
failed refresh does not turn a saved action into a failed write: \`status\`
remains \`success\`, with \`refreshError\` reported separately. Redirecting
actions navigate normally; failed validation does not trigger a refresh.
\`saving.reset()\` cancels its refresh too, but cannot undo server work.

This is page-level loader refresh, not selective queries, polling or optimistic
updates. It does not reload component code, styles or document head. Non-client
or redirected responses are reported as refresh errors rather than silently
remounting the page. Static/no-JavaScript pages keep their existing behavior.

## Python, Ruby, Go backends

\`\`\`html
<server lang="python">
import statistics
def stats(xs):
    return { "mean": statistics.mean(xs) }
</server>
\`\`\`

Same RPC, same sessions, same \`load()\` — the code runs in a persistent worker
speaking a newline-JSON protocol. Go is compiled once at first use. In a
polyglot block \`load\` receives the route params as its one argument:
\`def load(params):\`, matching \`load({ params })\` in JavaScript.

### Use the SDK that already exists

The worker runs your system \`python3\`, \`ruby\` or \`go\`, so anything
installed for those runtimes is importable. Payments, object storage, PDF
generation, scientific libraries — whichever language has the better client,
use that one.

\`\`\`html
<server lang="python">
import razorpay

client = razorpay.Client(auth=(env("RAZORPAY_KEY_ID"), env("RAZORPAY_KEY_SECRET")))

def create_order(amount_paise):
    return client.order.create({
        "amount": amount_paise,
        "currency": "INR",
        "payment_capture": 1,
    })
</server>
\`\`\`

\`\`\`html
<server lang="python">
import stripe

stripe.api_key = env("STRIPE_SECRET_KEY")

def checkout(price_id):
    session = stripe.checkout.Session.create(
        mode="payment",
        line_items=[{"price": price_id, "quantity": 1}],
        success_url=env("APP_URL") + "/paid",
    )
    return { "url": session.url }
</server>
\`\`\`

\`pip install razorpay\` or \`pip install stripe\` as you normally would.
This adds nothing to the framework: Niral still installs zero npm packages,
and the SDK lives in your Python environment, where you can audit and upgrade
it on its own schedule.

The same applies to webhooks, which need a signature check before anything
else happens:

\`\`\`html
<server lang="python">
import hmac, hashlib

def verify(body, signature):
    expected = hmac.new(env("WEBHOOK_SECRET").encode(), body.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)
</server>
\`\`\`

Compare with \`hmac.compare_digest\`, never \`==\`: a plain comparison returns
early on the first wrong byte, and the time it takes leaks the signature.

## Middleware — hooks.js

\`\`\`js
// hooks.js at the project root
export async function handle(event) {
  if (event.path.startsWith("/admin") && !event.session.get("user")) {
    return event.redirect("/auth/login")
  }
  event.locals.tenant = lookupTenant(event.headers.host)
  return null // continue
}
\`\`\`

## Sessions at scale

Sessions live in a signed HttpOnly cookie by default. Set
\`NIRAL_SESSION_STORE=db\` and the data moves into \`data/sessions.db\` — the
cookie shrinks to a signed id, and the 4KB limit disappears.

## Databases

SQLite is built in and is the **default** — one file, zero setup, survives
deploys. Outgrowing one box? Niral ships its own **pure-Node Postgres** driver
(no \`pg\`, TLS included) — set \`NIRAL_DATABASE_URL\` and use the ambient \`sql\`
in any \`<server>\` block:

\`\`\`html
<server>
export async function load() {
  const { rows } = await sql.query("select * from posts where author = $1", [id])
  return { posts: rows }
}
</server>
\`\`\`

Full guide: [Databases — SQLite & Postgres](/docs/database).
`,
  },

  database: {
    title: "Databases",
    seoTitle: "SQLite and PostgreSQL Databases | Niral Docs",
    description: "Add a database to Niral with built-in SQLite or connect to PostgreSQL. Learn persistent data storage, parameterized queries, TLS and multi-server setup.",
    body: `
Niral has a database in the box. **SQLite is the default** — and for most
apps, the finish line. When you outgrow one machine, the **same code** talks to
Postgres instead. No ORM to learn, no driver to install.

## SQLite — the default

\`node:sqlite\` ships with Node, so there's nothing to set up. Your data lives in
\`data/app.db\`, which sits **outside** the release folder — so it survives every
deploy — and \`niral snapshot\` backs it up.

The fastest start is a recipe — it scaffolds a complete, working database-backed
route you own:

\`\`\`sh
niral add sqlite
\`\`\`

Or open a database yourself in any \`<server>\` block with Node's built-in driver:

\`\`\`html
<server>
import { DatabaseSync } from "node:sqlite"
const db = new DatabaseSync("data/app.db")
db.exec("CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY, title TEXT)")

export async function load() {
  return { posts: db.prepare("SELECT * FROM posts ORDER BY id DESC").all() }
}
export async function add(title) {
  db.prepare("INSERT INTO posts (title) VALUES (?)").run(title)
}
</server>
\`\`\`

One file, one process, zero services — a \$5 box runs the whole thing. Most
products never need more.

## Postgres — when you need it

Heavy concurrent writes, multiple servers, or big data? Point at Postgres. Niral
speaks the Postgres wire protocol **directly** — SCRAM-SHA-256 auth, TLS,
parameterized queries and a connection pool — with its **own pure-Node driver.
No \`pg\`, no npm, still zero dependencies.**

You don't install Postgres either: use a **managed database** (Neon, Supabase,
AWS RDS, GCP Cloud SQL, Railway, …). They hand you a URL — set one env var:

\`\`\`sh
# managed — install nothing, TLS is built in
NIRAL_DATABASE_URL=postgres://user:pass@ep-cool-name.neon.tech/db?sslmode=require

# or your own box on a private network
NIRAL_DATABASE_URL=postgres://user:pass@localhost:5432/mydb
\`\`\`

Now the ambient \`sql\` works in any \`<server>\` block:

\`\`\`html
<server>
export async function load({ params }) {
  // $1, $2 params are SQLi-safe — the value is data, never SQL
  const { rows } = await sql.query(
    "select id, title from posts where author = $1 order by created_at desc",
    [params.author]
  )
  return { posts: rows }
}

export async function publish(title, body) {
  const { rows } = await sql.query(
    "insert into posts (title, body) values ($1, $2) returning id",
    [title, body]
  )
  return rows[0].id
}
</server>
\`\`\`

\`sql.query(text, params)\` returns \`{ rows, fields }\`. Types come back decoded —
\`int → number\`, \`bool → boolean\`, \`json/jsonb → object\`. A pool is managed for
you; just \`await sql.query(...)\`.

## TLS modes

TLS follows libpq semantics via the connection string:

| \`sslmode\` | behaviour |
| --- | --- |
| *(none)* / \`disable\` | plaintext — localhost or a private network |
| \`require\` | encrypt the connection (managed providers) |
| \`verify-full\` | encrypt **and** validate the server certificate |

## Safety

Always pass values as **parameters** (\`$1\`, \`?\`), never string-concatenate
them into SQL. Parameters are sent separately from the query text, so an
injection payload arrives as plain data — it can never become SQL. This is the
same rule for SQLite and Postgres.

## Scaling out

Running Postgres across **multiple servers**? See [Scaling to many
servers](/docs/scaling) — the same database also powers Niral's realtime
backplane and its shared background-job queue, so a whole cluster coordinates
through one Postgres with no extra moving parts.
`,
  },

  auth: {
    title: "Authentication",
    seoTitle: "Authentication, Passkeys and OAuth | Niral Docs",
    description: "Scaffold Niral authentication with passwords, WebAuthn passkeys, TOTP two-factor authentication and OAuth. Protect routes and manage signed-in users.",
    body: `
\`\`\`sh
niral add auth
\`\`\`

Scaffolds working pages into **your** project (you own the code):
\`/auth/register\`, \`/auth/login\`, \`/auth/account\` and an OAuth callback route —
with passwords (scrypt), **passkeys** (WebAuthn), **TOTP 2FA**, login rate
limiting, and session rotation. Zero dependencies — Niral implements WebAuthn,
CBOR and TOTP itself.

## Guarding routes

\`\`\`html
<server auth>            <!-- signed-in users only -->
<server auth="admin">    <!-- role required -->
\`\`\`

Guards run **before any user code** — pages redirect to login (with \`?next=\`),
RPC and form actions return 401/403. Layout guards protect whole sections.

## The user, everywhere

\`props.user\` is available on every page; \`user()\` in every server block.

\`\`\`js
export async function load() {
  return { orders: await ordersFor(user().email) }
}
\`\`\`

## OAuth

Set \`NIRAL_OAUTH_GOOGLE_ID\` / \`_SECRET\` (also github, microsoft, linkedin) and
"Continue with Google" appears on the scaffolded login page. PKCE + state on
every provider.
`,
  },

  validation: {
    title: "Validation",
    seoTitle: "Form and RPC Input Validation | Niral Docs",
    description: "Validate Niral form actions and RPC inputs with built-in schemas. Coerce form values, validate nested data and return useful field-level error messages.",
    body: `
Built-in coercing schemas — form strings become typed values, errors become
field messages. No Zod needed.

\`\`\`js
export const signup = withSchema(
  {
    email: v.email(),
    age: v.int({ min: 13 }),
    tags: v.array(v.string({ min: 1 }), { min: 1, max: 5 }),
    bio: v.optional(v.string({ max: 500 })),
  },
  async ({ email, age, tags, bio }) => {
    // values are validated AND coerced ("42" → 42, "on" → true)
    return { ok: true }
  }
)
\`\`\`

- **RPC callers** get a 400 with \`{ errors: { field: message } }\` — the thrown
  client error carries \`.errors\` for form UIs
- **Ordinary form actions** surface it as \`form.errors.field\` in props
- **Reactive form actions** expose \`saving.errors.field\` on the
  \`formAction("signup")\` controller without remounting the form
- \`v.file()\` validates uploads (size, types — \`image/*\` wildcards work)

Rules: \`string\`, \`email\`, \`int\`, \`number\`, \`bool\`, \`oneOf\`, \`array\`, \`file\`,
\`object\`, \`optional\`.

TypeScript infers \`withSchema\` handler values and return types, as well as
\`validate(shape, data)\` results. Check \`result.ok\` before using its fully
validated value. Nested object errors retain their field structure; array
validation errors are a single message for the field.
`,
  },

  realtime: {
    title: "Realtime",
    seoTitle: "Realtime WebSocket Channels | Niral Docs",
    description: "Build realtime Niral apps with live WebSocket channels, server-side publishing and automatic reconnects. Authorize subscriptions with channel guards.",
    body: `
Live channels over framework-owned WebSockets — no socket.io.

\`\`\`html
<server>
export async function notify(text) {
  publish("alerts", { text })          // reaches every subscribed browser
  return true
}
</server>

<script>
  let feed = $state([])
  live("alerts", (msg) => feed = [...feed, msg])
</script>
\`\`\`

\`live(channel, cb)\` subscribes (auto-reconnect included) and returns
\`{ send, close }\` — \`send\` fans out to the channel's other members.
\`publish()\` works from **any** server language, jobs included.

## Guarding channels

\`\`\`js
// hooks.js
export function liveAuth({ channel, user }) {
  if (channel.startsWith("private:")) return !!user
  return true
}
\`\`\`

Denied joins get \`{ type: "denied" }\` — and a crashing guard denies, never
fails open.

> Running on more than one server? Turn on the [cluster backplane](/docs/scaling)
> and \`publish()\` reaches subscribers on **every** node, not just the one that
> ran the code.
`,
  },

  scaling: {
    title: "Scaling to many servers",
    seoTitle: "Horizontal Scaling and Clustering | Niral Docs",
    description: "Scale a Niral app across servers with PostgreSQL, a realtime backplane and shared job queues. Configure load balancing, sessions and health checks.",
    body: `
Niral is built to run beautifully on **one small box** — a ₹300/month VPS, a
free tier, a shared laptop. Most apps never need more. But when you outgrow a
single server, Niral scales horizontally without changing your code.

## The shape of a cluster

Run the **same app on N servers** behind a load balancer. Three things make
that just work:

- **Stateless requests.** Sessions live in a signed cookie by default, so any
  server can serve any request — no sticky sessions, no shared session store.
- **Shared database.** Point every node at the same [Postgres](/docs/server)
  (\`NIRAL_DATABASE_URL\`) — managed (Neon / Supabase / RDS) or your own.
- **A real-time backplane.** So \`publish()\` on one node reaches clients
  connected to *another* node.

## Turn on the backplane

Set two env vars and real-time channels fan out across every server using
**Postgres LISTEN/NOTIFY** — no Redis, no extra dependency, just the pg driver
Niral already ships:

\`\`\`sh
NIRAL_CLUSTER=1
NIRAL_DATABASE_URL=postgres://user:pass@host:5432/db?sslmode=require
\`\`\`

Nothing else changes. \`publish("alerts", msg)\` and client \`send()\` now reach
subscribers on **any** node — behaviour is identical whether you run 1 server
or 50. Off by default: Niral stays a single fast process until you ask for more.

## Load balancer

\`niral deploy\` writes a ready \`deploy/nginx-cluster.conf\` — an nginx upstream
that spreads requests across your instances (no stickiness needed):

\`\`\`nginx
upstream app_cluster {
    least_conn;
    server 127.0.0.1:8201;
    server 127.0.0.1:8202;
    server 127.0.0.1:8203;
    keepalive 32;
}
server {
    location / {
        proxy_pass http://app_cluster;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;   # WebSocket live channels
        proxy_set_header Connection "upgrade";
    }
}
\`\`\`

Start the instances with the templated systemd unit (\`deploy/niral-cluster@.service\`):

\`\`\`sh
sudo systemctl enable --now app@8201 app@8202 app@8203
\`\`\`

Add more ports (or more boxes) to scale out — every instance is stateless, so
there is nothing to coordinate.

## Background jobs

Two options across a cluster:

- **Shared Postgres queue (symmetric).** Set \`NIRAL_JOBS_STORE=pg\` on every
  node — any node enqueues, any node works the queue (claimed with \`FOR UPDATE
  SKIP LOCKED\`), and cron fires once via a Postgres advisory-lock leader. No
  special box. See [Jobs](/docs/jobs).
- **Dedicated worker.** Or run the queue + cron on **one** \`niral jobs\` process
  and set \`NIRAL_JOBS=off\` on the web instances.

## Health checks

Every instance exposes \`GET /@niral/health\` (release + uptime, no secrets) —
point your balancer's health check at it so a bad node is pulled automatically.
`,
  },

  /* ── CAPABILITIES ──────────────────────────────────────────── */
  ai: {
    title: "AI",
    seoTitle: "AI Chat, Streaming, Embeddings and RAG | Niral Docs",
    description: "Add AI features to Niral apps with server-side chat, streaming, embeddings and retrieval-augmented generation using compatible hosted or local models.",
    body: `
Looking for AI assistance while developing your app? [Niral DI](/di) runs in your
terminal with your chosen provider and approval-gated workspace tools. This guide
covers the separate server-side AI features used inside your application.

Niral speaks the OpenAI-compatible wire format — point it at OpenAI, Azure,
Ollama, vLLM, llama.cpp or your own model:

\`\`\`sh
NIRAL_AI_URL=http://localhost:11434/v1   # e.g. Ollama
NIRAL_AI_MODEL=llama3.2
NIRAL_AI_KEY=…                           # cloud providers
\`\`\`

## The ambient ai

\`\`\`js
const text = await ai.chat("explain closures", { system: "be brief" })
const data = await ai.chat(prompt, { json: true })        // parsed JSON output
const [vec] = await ai.embed(["some text"])               // embeddings

export async function* ask(messages) {                     // token streaming
  for await (const chunk of ai.stream(messages)) yield chunk
}
\`\`\`

Streaming server functions pair with streaming RPC — the client consumes tokens
with \`for await\`. \`niral add chat\` scaffolds a complete streaming chat page.

## RAG — retrieval built in

\`\`\`js
await rag.ingest(handbookText, { source: "handbook.md" })
const hits = await rag.search("refund policy", { k: 5 })
const answer = await ai.chat(
  "Answer from the context:\\n" + hits.map((h) => h.content).join("\\n---\\n") +
  "\\n\\nQuestion: " + q
)
\`\`\`

Chunks and embeddings live in \`data/rag.db\` — they survive deploys.

## Fully local

\`\`\`sh
niral add llm          # official llama.cpp server binary, one download
\`\`\`

Run a GGUF model on localhost, point \`NIRAL_AI_URL\` at it — every AI feature
works offline, no keys, no cloud.
`,
  },

  jobs: {
    title: "Jobs & cron",
    seoTitle: "Background Jobs, Retries and Cron | Niral Docs",
    description: "Run durable background jobs and cron schedules in Niral. Learn delayed tasks, retry handling, persistent SQLite queues and shared PostgreSQL workers.",
    body: `
A durable background queue — in the framework, not a Redis cluster.

\`\`\`js
// jobs.js at the project root
export const jobs = {
  sendWelcome: async ({ email }) => {
    await mail({ to: email, subject: "Welcome!", text: "…" })
  },
}

export const schedules = [
  { cron: "0 9 * * 1", job: "weeklyDigest" },   // Mondays 9:00
]
\`\`\`

\`\`\`js
// any server block
await enqueue("sendWelcome", { email }, { delay: 5000, maxAttempts: 5 })
\`\`\`

- Jobs persist in \`data/jobs.db\` — they **survive restarts and deploys**
- Failures retry with exponential backoff; exhausted jobs land in a dead-letter
  list you can inspect
- One sleeping timer — zero cost on the request path
- Scale out with \`niral jobs\` as a dedicated worker process (\`NIRAL_JOBS=off\`
  on the web servers)

## Shared queue across servers

SQLite is the default (one box). Running a [cluster](/docs/scaling)? Set
\`NIRAL_JOBS_STORE=pg\` (+ \`NIRAL_DATABASE_URL\`) and the queue moves into
**Postgres** — the same zero-dep driver, no Redis:

\`\`\`sh
NIRAL_JOBS_STORE=pg
NIRAL_DATABASE_URL=postgres://user:pass@host:5432/db?sslmode=require
\`\`\`

Now **any** node can \`enqueue()\` and **any** worker picks the job up — claimed
atomically with \`SELECT … FOR UPDATE SKIP LOCKED\` so a job never runs twice.
Cron fires **once** across the whole cluster (one node wins a Postgres advisory
lock and owns the schedule; if it dies, another takes over). A job abandoned by
a crashed worker is reclaimed automatically. Same \`jobs.js\`, same \`enqueue()\` —
just a bigger queue. Tip: \`await enqueue(...)\` so the row is committed before
your response returns.
`,
  },

  utilities: {
    title: "Mail, i18n & observability",
    seoTitle: "Email, Internationalization and Monitoring | Niral Docs",
    description: "Send email over SMTP, translate Niral apps with locale catalogs and monitor requests with built-in observability. Configure helpers without runtime packages.",
    body: `
## Mail — own SMTP client

\`\`\`sh
NIRAL_SMTP_URL=smtp://user:pass@smtp.provider.com:587
NIRAL_MAIL_FROM="App <noreply@app.dev>"
\`\`\`

\`\`\`js
await mail({ to, subject: "Reset your password", text, html })
\`\`\`

STARTTLS, AUTH, MIME multipart, unicode subjects, header-injection rejection —
works with SES, Mailgun, Postmark, Gmail.

## i18n

Put catalogs in \`i18n/\` — \`en.json\`, \`ta.json\` … (nested keys flatten):

\`\`\`html
<h1>{t("nav.home")}</h1>
<p>{t("greet", { name })}</p>
\`\`\`

The locale is negotiated per request — \`niral_locale\` cookie (your language
switcher sets it) → Accept-Language → default. SSR and client render from the
same catalog, so there's no flash. \`props.locale\` is on every page.

## Observability

Production logs are structured JSON lines with request correlation:

\`\`\`json
{"t":"…","level":"info","msg":"request","req":"a1b2c3d4","method":"GET","path":"/","status":200,"ms":3.1}
\`\`\`

- 4xx and slow requests (\`NIRAL_SLOW_MS\`) escalate to warn, 5xx to error
- \`log.info("payment ok", { orderId })\` — ambient in server blocks
- \`GET /@niral/health\` → release hash, uptime, pid (for load balancers)
- \`NIRAL_LOG=pretty\` for humans, \`=off\` for silence
`,
  },

  images: {
    title: "Images",
    seoTitle: "Responsive Images and WebP Optimization | Niral Docs",
    description: "Add responsive images to Niral with lazy loading, explicit dimensions and priority loading. Generate WebP variants with optional build-time transcoding.",
    body: `
\`\`\`sh
niral add image              # a best-practice <Img> component (yours to edit)
niral add image --transcode  # + official cwebp — builds emit .webp variants
\`\`\`

\`<Img>\` ships lazy loading, async decode, explicit dimensions (zero layout
shift) and \`priority\` for hero images.

With transcoding, \`niral build\` turns every raster image into responsive WebP:

\`\`\`text
hero.jpg (1800px)  →  hero.webp
                      hero-480.webp   480w
                      hero-960.webp   960w
                      hero-1600.webp  1600w    (never upscaled)
\`\`\`

\`\`\`html
<Img src="/hero.webp" width={1800} height={1200}
     srcset="/hero-480.webp 480w, /hero-960.webp 960w, /hero-1600.webp 1600w"
     sizes="(max-width: 600px) 100vw, 600px" priority={true} />
\`\`\`

Results are content-hash cached — rebuilds are free.
`,
  },

  /* ── SHIP ──────────────────────────────────────────────────── */
  deployment: {
    title: "Deployment",
    seoTitle: "Deploy Niral: Self-Hosting and Static Export | Niral Docs",
    description: "Deploy Niral to your own server or zHost. Learn production builds, nginx and systemd setup, atomic releases, rollback, environment checks and static export.",
    body: `
Two ways to ship: **[zHost](/docs/zhost)** (ZyoraLabs' cloud — easiest, three commands) or
**your own server** (the generated deploy kit — full control).

## Deploy to zHost (ZyoraLabs cloud)

The fastest path from your machine to a live URL — no server to provision.
zHost detects Niral automatically, builds with \`niral build\`, and runs your app
in an isolated sandbox at \`https://<slug>.zyora.in\`.

\`\`\`sh
curl -fsSL https://dl.zyora.in/zhost/install.sh | sh

zhost login
zhost link <slug>
zhost deploy        # → https://<slug>.zyora.in
\`\`\`

Full walkthrough — account, project, settings, how the build works, redeploys —
on the dedicated [Instant deploys · zHost](/docs/zhost) page.

## Deploy to your own server

Prefer your own box? \`niral deploy\` generates a complete, self-owned kit:

## Atomic releases

\`\`\`sh
niral build     # dist/releases/<hash>/ — then dist/current flips atomically
niral start     # serves dist/current
niral deploy    # generates deploy/ — setup.sh (one-time Linux provisioning:
                # node 22, systemd, nginx, generated NIRAL_SECRET), deploy.sh
                # (rsync → build ON the server → restart → health check),
                # systemd unit, nginx conf, Dockerfile. Templates you own.
\`\`\`

- A **failed build never touches production** — the flip only happens on success
- The last 5 releases stay on disk: rollback = repoint one symlink
- Assets are served under versioned paths with \`immutable\` caching; stale
  hashes from mid-deploy sessions redirect to the current release
- \`data/\` lives outside releases — SQLite databases survive every deploy

## Graceful shutdown

\`niral start\` drains on \`SIGTERM\`/\`SIGINT\` (what \`systemctl restart\` sends):
it stops accepting, lets in-flight requests finish, sends live WebSockets a
proper close frame so clients reconnect to the new process, stops jobs and
workers — then exits. A deploy never drops work mid-request.

## Required environment

Declare what the app cannot run without in \`hooks.js\`:

\`\`\`js
export const env = ["STRIPE_KEY", "SMTP_PASS"]
\`\`\`

Production **refuses to boot** when any are missing — the failure happens at
deploy time with a message naming them, not at 3am mid-request. Dev warns.

## Security defaults

Every production response ships CSP with per-request nonces, \`nosniff\`,
frame denial and referrer policy. Sessions are HttpOnly + SameSite (+ \`Secure\`
with \`NIRAL_SECURE=1\`). RPC requires a CSRF header and is rate limited.
Page caching: \`<script cache="120">\` sets \`stale-while-revalidate\` headers.

## Static export

\`\`\`sh
niral export    # prerenders every parameterless route to out/
\`\`\`

Pretty URLs, hashed assets, custom 404 — host it anywhere. Client pages still
hydrate; server features (RPC, actions) need \`niral start\`.

## Environment

| Variable | Purpose |
|----------|---------|
| \`NIRAL_SECRET\` | session signing key (set it in production!) |
| \`NIRAL_SECURE=1\` | Secure cookies behind HTTPS |
| \`NIRAL_SESSION_STORE=db\` | server-side session data |
| \`NIRAL_LOG\`, \`NIRAL_ACCESS_LOG\`, \`NIRAL_SLOW_MS\` | logging |
| \`NIRAL_AI_URL/KEY/MODEL\` | AI endpoint |
| \`NIRAL_SMTP_URL\`, \`NIRAL_MAIL_FROM\` | mail |
| \`NIRAL_SNAPSHOT_REMOTE_*\` | encrypted S3-compatible off-box snapshots |
| \`NIRAL_WORKERS\` | polyglot worker pool size |
`,
  },

  zhost: {
    title: "Instant deploys · zHost",
    seoTitle: "Deploy Niral Apps to zHost | Niral Docs",
    description: "Deploy a Niral app to zHost from your terminal. Set up an account, install the CLI, link a project and publish to an HTTPS URL with automatic builds.",
    body: `
**zHost** is ZyoraLabs' deployment cloud — the fastest way to put a Niral app
on the internet. No server to provision, no nginx to configure, no CI to wire.
Three commands from your machine to a live HTTPS URL.

\`\`\`sh
curl -fsSL https://dl.zyora.in/zhost/install.sh | sh

zhost login
zhost link <slug>
zhost deploy        # → https://<slug>.zyora.in
\`\`\`

## 1 · Create your account & project

1. Register at **[console.zyoralabs.com](https://console.zyoralabs.com)** — one
   ZyoraLabs account works across every product.
2. In the console, open **zHost** and **create a project**. The slug you pick
   becomes your URL: \`https://<slug>.zyora.in\`.
3. Open the project's **Settings** — it shows the exact CLI commands for your
   project, ready to copy.

## 2 · Install the CLI & log in

\`\`\`sh
curl -fsSL https://dl.zyora.in/zhost/install.sh | sh
zhost login          # your console email + password
\`\`\`

The CLI installs to \`~/.local/bin/zhost\`. \`zhost login\` authenticates your
machine against the console.

## 3 · Link & deploy

From your app's directory (any \`npx create-niral\` app works as-is):

\`\`\`sh
cd my-app
zhost link <slug>    # writes ./zhost.json — remembers which project this is
zhost deploy
\`\`\`

\`\`\`
› Packing source…
› Uploading 3 KB → <slug>.zyora.in
✓ Queued deployment 98aeb00c
› Building…
  queued → building → deploying → live
✓ Live → https://<slug>.zyora.in
\`\`\`

Ship again any time — every \`zhost deploy\` packs your source, builds a fresh
version on the platform, and flips your URL over when it's live.

## What happens under the hood

- zHost **detects Niral automatically** (your \`routes/*.niral\` files) — no
  config, no Dockerfile needed.
- It builds a container: Node 22 → \`niral build\` (0.2 s) → \`niral start\`.
- Your app runs **sandboxed with gVisor** on an isolated network — real
  container isolation, not just a process.
- HTTPS + routing for \`<slug>.zyora.in\` are handled for you.
- Environment variables set in the console are **encrypted at rest** and
  injected at runtime — pair them with \`export const env = [...]\` in
  \`hooks.js\` so a missing secret fails the deploy, not production at 3am.

## Why Niral apps are ideal on zHost

- **~200 MB memory, one process** — your app is cheap to host and quick to start.
- **0.2 s builds, zero \`npm install\` of app dependencies** — deploys take
  seconds, not minutes.
- **SQLite in the box** — most apps need no external database at all.

## Bring a Dockerfile (optional)

Already have a \`Dockerfile\`? zHost uses it as-is instead of the Niral
buildpack — full control when you need it.

## Prefer your own server?

Niral never locks you in: \`niral deploy\` generates a complete self-owned kit
(systemd + nginx + atomic releases) for any Linux box — see
[Deployment](/docs/deployment).
`,
  },

  security: {
    title: "Security & Shield",
    seoTitle: "Security, Shield and Disaster Recovery | Niral Docs",
    description: "Explore Niral security defaults, Shield request protection, release integrity checks and encrypted snapshots. Learn recovery tools and their limits.",
    body: `
Niral is **hardened by default** — and with the **Shield**, a niral app also
watches itself, evicts attackers, and detects tampering. All in-process, no
external service, no second machine.

> Honest scope: this protects your app and narrows an attacker's options on the
> box. It cannot stop a volumetric DDoS (that needs network-edge capacity) or
> someone who already has root. Niral is *self-healing under attack* — never
> *unhackable*, and we will never claim otherwise.

## Hardened by default

Every production response and request already carries:

- **CSP with per-request nonces**, \`X-Frame-Options: DENY\`, \`nosniff\`, referrer policy
- **Signed, HttpOnly, SameSite** sessions (+ \`Secure\` with \`NIRAL_SECURE=1\`)
- **CSRF blocked structurally** — RPC is JSON-only and requires an \`x-niral-rpc\` header
- **XSS** — templates auto-escape; **SQLi** — \`node:sqlite\` is parameterized
- **Rate limiting**, body/upload/argument caps, path-traversal blocks, private-file 404s
- Secrets that **cannot reach the browser** (reading \`process.env\` in client code is a compile error)

## The Shield

The Shield inspects every request *before routing* and responds in-process:

- **Scanner bans** — a request for something a niral app never has (\`/wp-admin\`,
  \`.php\`, \`/.env\`, \`/.git\`) is a scanner. A few of those and the IP is banned.
- **Brute-force & flood detection** — repeated 401/403/404s from one IP raise
  strikes; past the threshold, a temporary ban (fail2ban-style, in memory).
- **Injection heuristics** — traversal, reflected-XSS and SQLi shapes in the URL
  are blocked and counted.
- **Lockdown** — a *sustained* attack freezes writes: POST/PUT/PATCH/DELETE get
  \`503\`, the site stays up **read-only**, the attack surface closes.
- **Tamper-evident audit log** — every event is hash-chained in
  \`data/shield.log.jsonl\`; altering a past entry breaks the chain (\`niral shield verify\`).
- **Owner alerts** — with \`NIRAL_SMTP_URL\` + \`NIRAL_ALERT_TO\` set, the first ban,
  lockdown, and any tampering mail you (throttled — an attack can't flood your inbox).

The Shield is on by default. Tune or disable it:

\`\`\`sh
NIRAL_SHIELD=off              # disable entirely
NIRAL_SHIELD_STRIKES=6        # strikes before a ban (probes weigh 3)
NIRAL_SHIELD_BAN_MS=900000    # ban duration (15 min)
NIRAL_SHIELD_LOCKDOWN=8       # distinct bans in 5 min → lockdown
NIRAL_TRUST_PROXY=loopback    # accept a single visitor IP only from a local proxy
\`\`\`

Behind local nginx, use \`NIRAL_TRUST_PROXY=loopback\` and have nginx overwrite
\`X-Forwarded-For\` with \`$remote_addr\`, not append client-supplied headers.
With Cloudflare in front, configure nginx's real-IP module to accept
\`CF-Connecting-IP\` only from Cloudflare's published proxy networks, then forward
the resolved visitor address. Keep the app port inaccessible from the internet.
Without correct visitor identity, a scanner can cause a shared proxy-IP ban.
The legacy \`NIRAL_TRUST_PROXY=1\` trusts forwarded headers from any peer; do not
use it on an app port reachable by untrusted clients.

Public documentation can stay open to readers, search engines and AI crawlers.
Shield checks request behavior, not user-agent names: normal page reads are
allowed, while attack probes and repeated error responses accumulate strikes.
Claiming to be Googlebot or an AI crawler does not bypass protection.

## Release integrity — tamper detection

A niral release is content-hashed, so tamper detection is nearly free. \`niral build\`
writes \`integrity.json\` — a sha256 of every file in the release. The running
server re-hashes itself on a timer; if a served file changed on disk (a defaced
page, an injected script, a swapped server module), it's logged and mailed.

\`\`\`sh
niral shield integrity        # re-hash the current release vs its build manifest
niral shield verify           # confirm the audit log's hash chain is unbroken
niral shield log              # recent bans, probes and lockdowns
\`\`\`

Because deploys are atomic and the last releases are kept, recovering from a
tampered release is a one-symlink rollback.

## Recover — snapshots, restore, rollback, eviction

Detection is half the story. Niral also **revives** — all on the same box:

\`\`\`sh
niral snapshot                # back up every data/*.db right now
niral snapshot list           # what's available (newest first)
niral restore latest          # roll databases back to a snapshot (undoable —
                              # the live state is snapshotted first)
niral rollback                # flip dist/current to the previous release
niral rollback --to <hash>    # …or a specific one
niral rotate-secret           # new NIRAL_SECRET — every session dies at once
\`\`\`

**Snapshots are automatic** at the moments data is most at risk: hourly, before
every migration, and before every deploy (the generated \`deploy.sh\` snapshots
first). They use SQLite's \`VACUUM INTO\` — a consistent copy even while the app
is writing. The newest 24 are kept; older ones prune.

## Encrypted off-box snapshots

Local snapshots protect against bad deploys and corruption. Remote snapshots
survive the entire server being lost. Niral supports any S3-compatible object
store with no SDK and no plaintext upload:

> **Off-box recovery is opt-in.** Until you set \`NIRAL_SNAPSHOT_REMOTE_*\`, every
> snapshot lives on the same disk as your database — if the box is terminated,
> wiped, or its disk fails, the backups go with it. Configure the vars below to
> get true disaster recovery; the encrypted upload path itself is free.

1. package the local snapshot databases
2. gzip the package
3. derive a 256-bit key with scrypt
4. encrypt with AES-256-GCM (tamper authenticated)
5. sign the request with native AWS Signature V4

\`\`\`sh
NIRAL_SNAPSHOT_REMOTE_URL=https://s3.example.com
NIRAL_SNAPSHOT_REMOTE_BUCKET=my-backups
NIRAL_SNAPSHOT_REMOTE_REGION=us-east-1
NIRAL_SNAPSHOT_REMOTE_PREFIX=niral/my-app
NIRAL_SNAPSHOT_REMOTE_ACCESS_KEY=…
NIRAL_SNAPSHOT_REMOTE_SECRET_KEY=…
NIRAL_SNAPSHOT_REMOTE_KEY=a-separate-long-encryption-passphrase
NIRAL_SNAPSHOT_REMOTE_KEEP=30
\`\`\`

\`\`\`sh
niral snapshot --remote              # local snapshot + encrypted upload
niral snapshot push latest           # upload an existing local snapshot
niral snapshot list --remote         # remote inventory
niral restore latest --remote        # download, authenticate, decrypt, restore
\`\`\`

The generated deploy script automatically pushes the newest pre-deploy snapshot
when \`NIRAL_SNAPSHOT_REMOTE_URL\` is configured in server-side \`app.env\`.
The encryption key is independent of the object-store credentials: losing the
bucket credentials does not reveal database contents, but losing
\`NIRAL_SNAPSHOT_REMOTE_KEY\` makes remote backups intentionally unrecoverable.

**Auto-rollback**: set \`NIRAL_AUTO_ROLLBACK=1\` and a tampered release reverts to
the previous good one and restarts itself — the site heals without you awake.

**Session eviction**: \`niral rotate-secret\` writes a fresh signing key, so every
existing cookie stops verifying instantly — an attacker who stole a session is
kicked out on the next request.

## The watchdog — an independent guardian

The Shield runs inside the app. But an app can't report its own death, and a
compromised app could silence its own checks. So Niral also ships a **watchdog**
— a SEPARATE process (its own systemd unit) that guards the app from outside:

- **probes \`/@niral/health\`** — down repeatedly → alerts you (and catches a
  crash-loop systemd can't)
- **re-hashes the release independently** — catches tampering even if the app's
  own integrity check was disabled or the app process was compromised
- **verifies the audit chain** from outside the app
- with \`NIRAL_AUTO_ROLLBACK=1\`, **rolls back a tampered release and restarts** the
  app unit

If an attacker kills the app, the watchdog survives to act; if they kill the
watchdog, systemd brings it back. The two processes guard each other and share
no memory — only the files on disk. \`niral deploy\` generates the watchdog unit
and \`setup.sh\` enables it automatically.

> On-box snapshots are the fast rollback path. Encrypted remote snapshots are
> the disaster-recovery path when the machine itself is gone.

## Audit your setup

\`\`\`sh
niral doctor --security       # is the Shield on? proxy IP trusted? cookies
                              # Secure? alerts wired? integrity + audit intact?
\`\`\`

## What no other framework ships

Every serious framework hardens your app. Niral is the first that also **watches
it, evicts attackers, restores it, and heals itself** — because it's the only
one that owns the server, the deploy, and the database in one zero-dependency
codebase.
`,
  },

  studio: {
    title: "Niral Studio",
    seoTitle: "Niral Studio Local Browser Workspace | Niral Docs",
    description: "Run Niral Studio locally to manage projects, edit in a browser IDE with terminals and Git, preview a running app, and work with DI built in.",
    body: `
Niral Studio is an optional local workspace for Niral projects: a dashboard that
runs them, a browser IDE, and [DI](/di) built in. It binds to \`127.0.0.1\`,
requires no account and sends no telemetry.

Studio is early and will change. Node.js 22 or newer is required.

## Run it

\`\`\`sh
npx niral-studio
\`\`\`

Studio opens your browser on \`127.0.0.1:5188\` and prints the URL. The first
launch includes a one-time setup token in the URL fragment: keep that link
private, create an administrator with a password of at least 12 characters, then
use the dashboard. Later launches show the login page.

Install it globally to keep the command around:

\`\`\`sh
npm install -g niral-studio
niral-studio --port 5200 --no-open
niral-studio --data-dir /absolute/private/directory
\`\`\`

Starting again with the same data directory opens the existing instance. Ctrl+C
stops Studio, its shells, and the projects it started.

## What is inside

**Dashboard.** Create a project or open an existing folder containing
\`routes/\`. Run, stop and restart it on a remembered port, with live logs.
Projects left running resume when Studio next opens.

**Browser IDE.** Monaco with the Niral language server: completion, hover,
diagnostics and go-to-definition for \`.niral\` and \`.nrs\`. Quick Open,
command palette, workspace search, local file history and native PTY terminals.

**Source control.** Stage, unstage, discard, commit and switch branches, with a
diff view for the working tree and the index.

**Live preview.** The running app in a frame with selectable viewport widths.
Turn on inspection and clicking an element opens the source line that produced
it.

**Server inspector.** Route and RPC traces from the dev server: status, timing,
failures and which loader broke. Payload capture is opt-in, time-boxed and
key-redacted.

## DI inside Studio

The same DI that runs standalone through \`niral di\` is built into Studio, with
the services Studio already runs. It compiles what it writes, reads
language-server diagnostics, runs the project's tests, reviews configuration for
secrets and session problems, and reads failing requests from the dev server.

Writes pause for Studio's editor guard, which refuses to overwrite unsaved work;
Changed files offers a diff, Keep and Undo. Commands run through a shell tool
that never invokes a shell: the command is tokenised and spawned directly, so
there is no chaining, redirection or substitution, and anything destructive —
including every Git write — stops for your approval.

Bring your own model: OpenAI, Anthropic, Azure OpenAI, AWS Bedrock or any
compatible endpoint. Credentials live in Studio's private data directory with
owner-only permissions and are never written into your project.

## Lost credentials

A forgotten username is readable: \`auth.json\` in the data directory stores it
in plaintext. Only the password is hashed.

A forgotten password is replaced without losing the account. Stop Studio, then:

\`\`\`sh
niral-studio reset-password
\`\`\`

It keeps the username, projects, local history and saved DI conversations, and
signs every existing session out. \`reset-admin\` is the heavier option: it
discards the administrator entirely, and saved DI conversations are addressed by
username, so they become unreachable unless the same username is chosen again.

## What Studio is not

It is not a sandbox. Running a project loads its \`.env\` and executes its code
with your own account's privileges, so only open and run projects you trust.

It is not multi-user or remote. One administrator, one machine, loopback only.
Session scoping is not isolation: every session runs as the same OS user.

Stored credentials are plaintext local files with owner-only permissions, not an
encrypted vault or an OS keychain.
`,
  },
  "niral-di": {
    title: "Niral DI",
    seoTitle: "Niral DI — Terminal AI Coding Agent | Niral Docs",
    description: "Install Niral DI from npm or run it inside Niral. Set up a provider, learn every CLI command, and understand the approval model.",
    body: `
DI is a coding agent that reads your project, edits it, and checks its own work.
It runs on a model you choose and supply the key for: there is no default model,
no substitution and no Niral account.

It ships three ways. The standalone package \`niral-di\` works in any project,
whether or not it uses Niral. The framework includes it as \`niral di\`. And
[Niral Studio](/studio) runs the same engine in the browser.

## Install

Standalone, in any project, with Node.js 20.3 or newer:

\`\`\`sh
npm install -g niral-di
niral-di --version
\`\`\`

Without a global install:

\`\`\`sh
npx niral-di --help
\`\`\`

If your project already uses Niral, DI is included and the command is
\`niral di\` with a space. Everything below applies to both; only the command
name differs.

## Set up a provider

\`\`\`sh
niral-di setup
\`\`\`

This asks which provider you use (OpenAI, Claude, Azure OpenAI or a custom
endpoint), the exact model name, and the environment variable holding your key.
The key itself is never written to configuration, never passed as an argument,
and never stored in your project.

For automation, pass the flags instead:

\`\`\`sh
niral-di setup --protocol responses \\
  --base-url https://your-provider.example/v1 \\
  --model YOUR_EXACT_MODEL \\
  --auth bearer --key-env NIRAL_DI_API_KEY
\`\`\`

Then confirm it took:

\`\`\`sh
niral-di status
\`\`\`

\`status\` prints the saved configuration and whether a credential is readable.
It never prints the credential.

## Commands

\`\`\`sh
niral-di --version                    show the installed version
niral-di --help                       list commands and flags
niral-di setup                        choose and save a provider
niral-di status                       show configuration, never credentials
niral-di ask "<prompt>"               one request, then exit
niral-di chat                         a conversation, kept per project
\`\`\`

Useful flags:

\`\`\`sh
niral-di chat --new                   start a fresh conversation
niral-di chat --read-only             inspection only; no file changes
niral-di ask "<prompt>" --root ./app  work in a different directory
niral-di ask "<prompt>" --no-tools    prompt only; reads nothing
\`\`\`

A conversation is kept per project, so closing the terminal does not discard
it. \`--new\` starts another; \`/clear\` inside a chat forgets the current one.

## What it can do

DI has eighteen tools. Files: create directories and files, edit part of a
file without rewriting it, move, delete, and search by meaning rather than
exact text. Verification: compile \`.niral\`, \`.jsx\` and \`.tsx\`, typecheck
\`.nrs\`, parse \`.js\` and \`.ts\`, read language-server diagnostics and run tests.
Context: Git history and uncommitted changes, a public web page, a public
GitHub repository without cloning, and a bounded read-only research helper.
Commands: one program at a time, in your project.

Two tools are Niral-specific and appear only in a Niral project: running
\`niral test\`, and reading a dev server's failing requests.

## Approval

Every tool call waits for you. Only \`y\` approves; Enter denies. There is no
auto-approve flag.

Commands never reach a shell interpreter. The command line is tokenised and
the program spawned directly, so there is no chaining, redirection, globbing
or substitution: \`npm install && rm -rf .\` is refused, not run. Destructive
and privileged commands are refused with the reason.

Git is read-only. DI reads status, diffs and history, but cannot stage,
commit, push, stash or discard. Asked to commit, it drafts the message for
you to use.

## What it will not reach

Paths outside the project, dot paths, and conventional data, dependency,
build, backup and secret paths are unreachable, as are symlinks and binary
files. An edit requires the hash from the latest read, so a file that changed
since DI read it is never overwritten. Originals are backed up outside the
project before any write or delete.

These are guardrails against ordinary mistakes, not a sandbox. DI runs with
your own account's permissions, and a secret sitting in ordinary source can
still be disclosed through a read you approve. A model's output is not
evidence that the work is correct: DI is instructed to say what it did not
verify, and you should read what it changed.

## Troubleshooting

**\`niral-di: command not found\`**

The global bin directory is not on your \`PATH\`. Check where npm puts it:

\`\`\`sh
npm prefix -g
\`\`\`

Add that directory's \`bin\` to your \`PATH\`, or skip the global install and use
\`npx niral-di\` instead.

**\`niral-di --version\` fails, but \`npm view niral-di version\` works**

These test different things. \`npm view\` asks the registry over the network;
\`niral-di --version\` runs the binary on your disk. If one works and the other
does not, your shell is using a cached path to an older install:

\`\`\`sh
hash -r
niral-di --version
\`\`\`

Opening a new terminal tab has the same effect. Versions before 0.1.2 had no
\`--version\` flag at all, so upgrade if it still fails:

\`\`\`sh
npm install -g niral-di
\`\`\`

**\`npm view\` reports an old version after an upgrade**

npm caches registry metadata for a few minutes. To see the current state:

\`\`\`sh
npm cache clean --force
npm view niral-di version
\`\`\`

**\`DI: not configured\`**

No provider is saved. Run \`niral-di setup\`, then \`niral-di status\` to confirm.

**\`DI: provider HTTP 404\`**

The base URL or model name is wrong. A 404 comes from the provider, not from
DI. Check \`niral-di status\`, then confirm the exact model name with your
provider: deployment names on Azure differ from model names elsewhere. Re-run
\`niral-di setup --replace\` to correct it.

**\`DI: provider HTTP 401\`**

The key is missing or wrong. DI reads it from the environment variable you
named during setup, so confirm that variable is exported in the shell you are
running from:

\`\`\`sh
niral-di status
echo $NIRAL_DI_API_KEY | head -c 4
\`\`\`

**\`niral-di needs Node 20.3 or newer\`**

Your Node is too old. Check with \`node --version\` and upgrade from
[nodejs.org](https://nodejs.org).

**A tool call was refused**

Read the reason it gives. Shell operators, destructive commands and privileged
commands are refused by design. Paths outside the project, dot paths and
secret paths are unreachable by design. These are not bugs.

**DI says it cannot verify something**

That is intended. DI reports what it did not check rather than implying
success. Run the check yourself, or ask it to.

## Using it as a library

The package is importable, so DI can run inside your own Node program:

\`\`\`js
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
\`\`\`

Your program supplies \`authorize\`. It must return exactly \`true\` to allow a
call: any other value, including a truthy one like \`"yes"\` or \`1\`, denies it.
Tool schemas are not permissions. \`readOnly: true\` withholds every tool that
changes the project.

## Privacy

Your prompt and the results of approved tool calls are sent to the provider
you configured. Workspace content is untrusted input: review what DI asks to
do. Retention and billing are governed by that provider, not by Niral, and DI
makes no blanket privacy guarantee on their behalf.
`,
  },
  cli: {
    title: "CLI reference",
    seoTitle: "Niral CLI Commands and Developer Tools | Niral Docs",
    description: "Find Niral CLI commands for creating apps, development, builds, tests, deployment and migrations. Explore recipes, diagnostics and Developer Intelligence.",
    body: `
Use \`niral <command>\` through the installed launcher, or
\`npx niral <command>\` without configuring PATH. Node.js 22+ is required.

\`\`\`text
niral --help                    show commands without running them
niral --version                 installed framework version (npm also shows launcher)
niral update                    explicitly update the managed framework
niral di <command>              Developer Intelligence (setup/status/ask/chat/new)
niral create <name|.>            new/empty project [--template minimal|blog|dashboard]
niral dev [dir] [-p port]        dev server (HMR, overlays)      default 5199
niral doctor [dir]               diagnose "why won't it start" problems
niral check [dir]                TypeScript checking
niral test [dir]                 run the project's tests/
niral migrate [dir] [--db path]  apply pending migrations/ (auto-runs at boot)
niral build [dir] [-o dist]      production release
niral start [dir] [-p port]      production server               default 8199
niral deploy [dir]               generate deploy/ — systemd, nginx, Dockerfile
niral export [dir] [-o out]      static site
niral jobs [dir]                 standalone job/cron worker
niral compile <file> [-o out]    compile one component
niral serve [dir] [-p port]      static development server       default 4173
niral add <recipe> [dir]         add a framework recipe
niral shield <status|log|verify|integrity> [dir]
niral watchdog [dir] [-p port]   independent health/integrity guardian
niral snapshot [list] [dir]      local snapshots
niral snapshot --remote [dir]    encrypted remote snapshot
niral snapshot list --remote [dir]
niral snapshot push <label|latest>
niral restore <label|latest> [dir] [--remote]
niral rollback [dir] [--to hash]  restore a previous built release
niral rotate-secret [dir] [--env file]
niral lsp                        language server (stdio)
\`\`\`

\`-h\` and \`-v\` alias \`--help\` and \`--version\`. Appending \`--help\`
shows help without executing a command. Unknown commands and failed child
commands return a nonzero exit status. Restore, rollback and secret rotation
change state; inspect the [security guide](/docs/security) before using them.

## Framework and launcher updates

Launcher 0.1.4 supports explicit framework updates and revision pins:

\`\`\`sh
npx niral@latest update
niral update
\`\`\`

The npm form handles updates before calling the cached CLI, so it can upgrade an
older framework without an update command. The direct form works after that
framework update. Both update only \`NIRAL_HOME/framework\` (default:
\`~/.niral/framework\`) from the official repository's \`main\` branch.
There is no automatic background update or per-command network refresh.
Set \`NIRAL_REF\` to a reviewed full lowercase 40-character commit SHA or existing
\`v\`-prefixed version tag on an explicit install/update. The selection persists
in \`NIRAL_HOME/.framework-ref\`; plain updates retain it. Tags can move, so use
full commit SHAs for reproducibility. Use
\`NIRAL_REF=main npx niral@latest update\` to remove the pin. Changing a cached
installation requires an explicit update. Framework pins are independent of npm
versions. Generated shell launchers retain their updater outside the framework,
so older pinned revisions do not need their own update command.

\`npx create-niral@latest\` selects the npm launcher; it does not update an
already cached framework. Update a globally installed npm launcher separately
with \`npm install -g niral@latest\` or \`npm install -g create-niral@latest\`,
whichever you installed. Installing both globally can cause executable conflicts.

Stop active Niral development/build commands before updating. Git installs must
be clean, on \`main\` or a managed detached pin, and use the official HTTPS origin;
fast-forward failures stop without an archive fallback. Pin changes and archive
replacements are staged and the old
directory is kept at the printed \`framework-backup-*/framework\` path. Local
additions remain there, not merged into the new framework. Backups are not pruned.
Concurrent installers and symlinked framework paths are refused. After an
interruption, inspect other installers before removing a stale
\`NIRAL_HOME/.framework-install-lock\` directory.

Keep applications outside the framework installation. Source checkouts outside
the managed path must be updated with Git. Updating the framework does not
migrate projects, update npm packages or restart/deploy production servers.

## Developer Intelligence - niral di

DI ships with the framework as \`niral di\`, and separately as the standalone
package \`niral-di\`, which works in any project. See [Niral DI](/docs/niral-di)
for the standalone install, every flag and troubleshooting.
No Niral Cloud account is required. Choose a provider preset or configure a custom
endpoint; there is no default model, substitution or provisioning.

\`\`\`sh
niral di setup
niral di status
niral di ask "Explain this project's routes" --root ./myapp --read-only
niral di ask "Add a contact page" --root ./myapp
niral di chat --root ./myapp
niral di chat --root ./myapp --new
niral di new myblog "Customize the home page" --template blog
niral di ask "Explain server blocks" --no-tools
\`\`\`

Bare \`niral di setup\` offers OpenAI, Claude (Anthropic), Azure OpenAI or Custom.
Named providers set protocol/auth automatically. OpenAI uses Responses with bearer
auth at \`https://api.openai.com/v1\`; Claude uses Messages with x-api-key auth at
\`https://api.anthropic.com/v1\` and version \`2023-06-01\`. Azure uses Responses
with api-key auth: enter your HTTPS resource URL or \`/openai/v1\` base; a resource
URL is expanded to \`/openai/v1\`, without an API-version query. Enter the exact
deployment name for Azure, or exact model name for other providers.
Custom keeps manual protocol, endpoint, auth and optional version choices.
There is no endpoint probing. Amazon Bedrock is available in Niral Studio,
which signs Converse requests with AWS SigV4; the CLI does not configure it.
Setup asks for the credential variable name, never the key.
Ctrl-C or end-of-input cancels without saving.
For automation, pass explicit flags listed by \`niral di setup --help\`.
Supply the credential privately in
the named environment variable. Do not paste keys into CLI arguments, project
files, shell history or chat. \`setup\` stores settings and the variable name in
\`NIRAL_HOME/di.json\` (default \`~/.niral/di.json\`, mode 0600), never the key.
It makes no API request and requires \`--replace\` to overwrite existing settings.
\`status\` stays offline and reports credential availability without printing it.
DI does not load .env files or use app-side \`NIRAL_AI_*\` settings.

Replies stream as they arrive, with tool calls shown as they happen. \`chat\`
keeps its history per project under \`NIRAL_HOME\`, so closing the terminal does
not discard the conversation; \`--new\` starts a fresh session and \`/clear\`
forgets. Transient provider failures (rate limits, dropped connections) retry
twice with backoff; authentication failures surface immediately.

Protocols: \`responses\`, \`chat-completions\`, \`anthropic\`. Explicit auth:
\`bearer\`, \`api-key\`, \`x-api-key\`, \`none\`. The API base excludes the final
operation path and query string; use \`--api-version VERSION\` when required.
HTTPS is required except for loopback endpoints, which can use \`--auth none\`.
Provider compatibility requires the selected protocol and function calling.

Interactive sessions disclose the destination/model, then request approval for
each tool with its JSON-escaped arguments. Only \`y\` approves; Enter denies.
There is no auto-approve flag. \`--read-only\` removes writes, but still requires
approval. Noninteractive runs require \`ask <prompt> --no-tools\`; no workspace
content is attached in that mode. Ctrl-C cancels pending work, not completed edits.

The tools list one directory (at most 100 entries), search the project with
relevance-ranked multi-word queries, read UTF-8 source/text files a page at a
time, edit part of a file with anchored replacements, and create or replace whole
files. \`check_file\` compiles what was written: the component compiler for
\`.niral\`, \`.jsx\` and \`.tsx\`, the NiralScript compiler for \`.nrs\`, and a
parse for \`.js\` and \`.ts\`. \`get_diagnostics\` reports language-server problems
for \`.niral\` and \`.nrs\`. \`run_tests\` runs the project suite, \`security_check\`
reviews configuration, \`get_runtime_errors\` reads failing requests from a running
dev server, and \`git_status\`, \`git_diff\` and \`git_log\` are read-only: DI cannot
stage, commit, push or discard. \`delegate\` hands one research question to a
bounded helper that can only read. Edits require the hash
from the latest read; a changed file rejects the edit. Approval displays full new
content, not a computed diff. Original content/path/hash are backed up as private
JSON under \`NIRAL_HOME/di-backups/<run-id>/\` before writing; originals for new
files are null. Backups are retained without pruning or automatic rollback.

Workspace paths cannot escape the selected root. Dot paths, conventional data,
dependency, build, backup and secret paths, symlinks, binary/unsupported files
and hard-linked file reads/writes are blocked. NIRAL_HOME is excluded too.
Supported extensions: .niral, .nrs, .js, .mjs, .cjs, .ts, .jsx, .tsx, .css,
.html, .md, .json, .txt, .sql. Gitignore rules are not interpreted. Ordinary source can still
contain secrets: review every read before sending it to your provider. These
checks are not an OS sandbox or a guarantee against prompt injection/concurrent
hostile filesystem changes. The model is instructed to read applicable AGENTS.md
files, but approval remains your responsibility.

\`chat\` keeps up to eight user/assistant text exchanges and 32 KiB of context in
memory; no transcripts are saved. Use \`/clear\` or \`/exit\`. Prompts are limited
to 32 KiB. \`new\` accepts a simple directory name under the current directory,
requires an empty/new target, and asks before scaffolding minimal/blog/dashboard.
A later DI failure preserves the scaffold. No shell execution, dependency
installation, automatic tests, streaming or deployment. Review changes, then run
\`niral check\`, \`niral test\` and \`niral build\` yourself. Provider retention
and charges depend on your chosen service; DI makes no blanket privacy guarantee.

## Testing — niral test

Drop \`tests/*.test.js\` in the project. Helpers are ambient — no imports:

\`\`\`js
test("home renders and the server answers", async () => {
  const app = await startApp()          // boots THIS app on a random port
  const html = await (await fetch(app.url + "/")).text()
  ok(html.includes("<h1>"), "rendered")
})
\`\`\`

\`test\` \`ok\` \`eq\` \`startApp\` \`renderRoute\` — exits 1 on failure, CI-ready.

## Doctor — niral doctor

One command that checks the things that actually go wrong: Node version,
broken \`hooks.js\`/\`jobs.js\` (a syntax error there breaks every request),
\`.gitignore\` covering env files, \`NIRAL_SECRET\`, \`data/\` writability,
pending migrations, and whether a production release exists. ✓ / ! / ✗ lines —
exits 1 only on hard failures.

### The secrets your app needs

Doctor reads your source and reports every environment variable the
application asks for, and which of them are not set:

\`\`\`text
✗ 3 required environment variables not set
    SESSION_SECRET, SMTP_PASSWORD, STRIPE_SECRET_KEY — set them before starting
\`\`\`

It finds them because the compiler already refuses to let client code read
\`process.env\` (NIRAL044), so every secret is named somewhere the build can
see: \`env("KEY")\` in a \`<server>\` block, or \`process.env.KEY\` in a
server-only module. Nothing is declared by hand.

Names only — never values. Knowing an app wants \`STRIPE_KEY\` is useful;
printing it into a terminal, a CI log or a screenshot is a leak. A variable
read by a computed name, such as \`process.env[key]\`, cannot be resolved
before the app runs, so it is counted and reported as unresolvable rather
than quietly missed.

## Migrations — niral migrate

Numbered SQL files in \`migrations/\` run once each, in order, in transactions:

\`\`\`text
migrations/001-create-users.sql
migrations/002-add-votes.sql       → applied to data/app.db, tracked in _migrations
\`\`\`

They auto-apply when the server boots — a deploy that adds a migration ships
its own schema change. A failing file rolls back and stops the boot loudly.

## Recipes — niral add

Recipes either scaffold code you own, or download one official binary. Never npm.

| Recipe | What you get |
|--------|--------------|
| \`api\` | native GET/POST Request/Response endpoint at /api |
| \`auth\` | register/login/account pages — passkeys, 2FA, OAuth, guards |
| \`tailwind\` | standalone Tailwind binary, wired and watched |
| \`chat\` | streaming AI chat page |
| \`llm [--model url]\` | local llama.cpp server — offline AI |
| \`typescript\` | the real TS compiler for \`niral check\` |
| \`image [--transcode]\` | \`<Img>\` component (+ cwebp WebP pipeline) |
| \`sqlite\` | a database-backed route (Python + sqlite3) |
| \`fonts [--family N]\` | self-hosted Google Fonts |

## Editor support

The \`editors/vscode\` extension gives syntax highlighting, diagnostics with
teaching hints, completions and hover docs — driven by \`niral lsp\`, which any
LSP-capable editor can use.
`,
  },

  benchmarks: {
    title: "Benchmarks",
    seoTitle: "Niral and NiralScript Performance Benchmarks | Niral Docs",
    description: "Benchmarks for the Niral framework covering SSR throughput, hydration and server rendering, plus NiralScript execution, with methodology and test conditions.",
    body: `
Two independent benchmark suites. First the **Niral framework** — SSR
throughput, hydration and server rendering against other web frameworks. Then
**NiralScript** — the language's per-call execution measured directly against
JavaScript and TypeScript. Every number below is measured; nothing is
estimated. Methodology lives in the repo under \`bench/\` — run it yourself.

# Niral framework

Identical 1000-row SSR'd apps per framework, same machine, alternating-order
runs, medians reported. Full methodology lives under \`bench/hydration/\` and
\`bench/e2e/\`.

## End-to-end — real production servers

The whole request path: each framework's own production server, dynamic SSR on
every request, no caching, 100 connections for 10 seconds. Zero errors for
every framework.

| Framework | req/s | p50 | p99 | cold start | build | memory |
|-----------|------:|----:|----:|-----------:|------:|-------:|
| **niral** | **4,722** | **20 ms** | **40 ms** | **108 ms** | **0.1 s** | **196 MB** |
| solidstart 1 | 3,696 | 22 ms | 67 ms | 118 ms | 2.8 s | 489 MB |
| astro 5 | 1,175 | 83 ms | 117 ms | 145 ms | 0.8 s | 238 MB |
| sveltekit 2 | 1,130 | 85 ms | 172 ms | 118 ms | 1.5 s | 236 MB |
| next 16 | 650 | 147 ms | 308 ms | 221 ms | 2.0 s | 557 MB |

Relative throughput, niral as the baseline:

| Framework | req/s | vs niral |
|-----------|------:|---------:|
| **niral** | **4,722** | **1.00×** |
| solidstart 1 | 3,696 | 0.78× |
| astro 5 | 1,175 | 0.25× |
| sveltekit 2 | 1,130 | 0.24× |
| next 16 | 650 | 0.14× |

The compiler-first approach shows up in every column, not only throughput:
the lowest tail latency (p99 40 ms, where the others range from 67 ms to
308 ms), the fastest cold start, a build an order of magnitude quicker, and
the least memory under the same load.

*Measured 3 December 2026 on an Apple M5, 10 cores, 16 GB, Node 26.13.0.
Four runs agreed within 3%.*

## Hydration (parse start → interactive)

| Framework | median | p90 | JS shipped |
|-----------|-------:|----:|-----------:|
| **niral** | **6.6 ms** | **9.1 ms** | **29.7 KB** |
| svelte 5 | 6.4 ms | 15.8 ms | 51.1 KB (min) |
| react 19 | 20.3 ms | 22.5 ms | 189.0 KB (min) |

Niral and Svelte hydrate in the same ~6.5 ms band; niral ships the **least
JavaScript** of the three — 29.7 KB versus 51.1 KB (Svelte) and 189.0 KB (React).

## Server rendering (renders/second, same page)

| Framework | ms/render | renders/sec |
|-----------|----------:|------------:|
| svelte 5 | 0.18 | ~5,600 |
| **niral** | **0.18–0.24** | **~4,200–5,500** |
| react 19 | 2.5 | ~395 |

Niral compiles a second, string-concatenation renderer per component — server
output is byte-identical to what hydration expects, with none of the tree cost.

# NiralScript

NiralScript compiles to JavaScript and runs on the same V8 engine as JavaScript
and TypeScript, so the question is whether that compilation adds overhead.
GitHub Actions ran **identical function bodies** in JS, TS and NRS across four
workloads; all correctness checks passed. These are direct language tests — no
components, no reactive operations.

## Per-call execution — JS vs TS vs NRS

Microseconds per complete function call. Median of three process medians; lower
is faster.

| Runner / workload | JS | TS | NRS |
|-------------------|----:|----:|----:|
| Node 22 / 10,000 numbers | 9.436 | 9.442 | 9.430 |
| Node 22 / 1,000 records | 1.310 | 1.303 | 1.313 |
| Node 22 / 1,000 strings | 37.066 | 37.346 | 37.632 |
| Node 22 / 100 awaits | 7.186 | 6.708 | 6.646 |
| Node 24 / 10,000 numbers | 7.476 | 7.469 | 7.420 |
| Node 24 / 1,000 records | 1.165 | 1.235 | 1.154 |
| Node 24 / 1,000 strings | 35.306 | 35.336 | 35.523 |
| Node 24 / 100 awaits | 5.716 | 5.779 | 5.768 |

Across every workload NRS lands within run-to-run noise of hand-written
JavaScript — the compiler adds no measurable execution cost. Ubuntu 24.04 x64,
TypeScript 5.7.3, 30 warmups and 12 rotated rounds per process. Compilation,
module loading and instance setup are excluded from execution timings. The
Node 22 runner used AMD EPYC 7763; Node 24 used AMD EPYC 9V74 — compare
languages within each runner, not Node versions.

Two findings repeat across every local run: class construction with a private
counter and accessor is consistently faster in NiralScript than in either JS or
TS, and NiralScript matches JavaScript on decorators while TypeScript's
decorator emit stays measurably slower. These four workloads establish neither a
universal speed winner nor full TypeScript type-system parity.

Numbers vary with hardware and load; compare within one session and prefer
medians. Both suites are deliberately reproducible — we'd rather you check.
`,
  },
};
