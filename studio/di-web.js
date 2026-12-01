import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { load } from "cheerio";
import ipaddr from "ipaddr.js";

const MAX_BODY = 1024 * 1024;
const SEARCH_URL = "https://www.bing.com/search";
const errors = {
  address: "Only public HTTP(S) pages on standard ports are available. Local, private, reserved and credential-bearing addresses are blocked.",
  network: "The public website could not be reached. Do not invent page contents or search results.",
  status: "The website refused the request or returned an error. Login, CAPTCHA and access restrictions cannot be bypassed.",
  size: "The page exceeds the 1 MiB download limit. Try a smaller, more specific page.",
  type: "Only HTML and plain-text pages can be fetched. Use image URLs in source files; this tool does not download binary images or documents.",
  redirect: "The page exceeded the redirect limit or supplied an invalid redirect.",
  search: "Public search is unavailable or returned an unsupported page, possibly a CAPTCHA. Try fetching a known public URL instead.",
};

class WebError extends Error {
  constructor(code) { super(errors[code]); }
}

function publicIP(address) {
  if (!ipaddr.isValid(address)) return false;
  const parsed = ipaddr.parse(address);
  return parsed.range() === "unicast" && (parsed.kind() === "ipv4" || parsed.match(ipaddr.parse("2000::"), 3));
}

function publicURL(value, base) {
  let url;
  try { url = new URL(value, base); } catch { throw new WebError("address"); }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
    || !hostname.includes(".") && !ipaddr.isValid(hostname)
    || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(hostname)
    || ipaddr.isValid(hostname) && !publicIP(hostname)
    || url.href.length > 2048) throw new WebError("address");
  url.hash = "";
  return url;
}

function linkURL(value, base) {
  try { return publicURL(value, base).href; } catch { return null; }
}

function compact(value) { return value.replace(/\s+/g, " ").trim(); }

const MAX_STRUCTURED = 6000;

/** Reduce parsed JSON to readable text, dropping noise and bounding size. */
function summarizeJson(value, budget = { left: MAX_STRUCTURED }, depth = 0) {
  if (budget.left <= 0 || depth > 6) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") { budget.left -= 8; return value; }
  if (typeof value === "string") {
    const text = compact(value).slice(0, 400);
    if (!text || /^(?:https?:\/\/\S+\.(?:js|css|woff2?|png|jpe?g|svg|webp)|data:|[0-9a-f]{32,})$/i.test(text)) return undefined;
    budget.left -= text.length;
    return text;
  }
  if (Array.isArray(value)) {
    const items = [];
    for (const item of value.slice(0, 20)) {
      const reduced = summarizeJson(item, budget, depth + 1);
      if (reduced !== undefined) items.push(reduced);
      if (budget.left <= 0) break;
    }
    return items.length ? items : undefined;
  }
  if (typeof value !== "object") return undefined;
  const result = {};
  for (const [key, item] of Object.entries(value).slice(0, 40)) {
    if (/^(?:_|\$)|(?:buildId|assetPrefix|runtimeConfig|webpack|chunk|hash|nonce|csrf|token|key|secret)/i.test(key)) continue;
    const reduced = summarizeJson(item, budget, depth + 1);
    if (reduced !== undefined) result[key] = reduced;
    if (budget.left <= 0) break;
  }
  return Object.keys(result).length ? result : undefined;
}

/** Content that client-rendered pages ship in their HTML: JSON-LD, framework
 *  payloads and Open Graph tags. No JavaScript is executed to obtain it. */
export function extractStructured(document) {
  const data = [];
  const push = (source, raw) => {
    if (data.length >= 3 || typeof raw !== "string" || raw.length > 400000) return;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return; }
    const reduced = summarizeJson(parsed);
    if (reduced !== undefined) data.push({ source, content: reduced });
  };
  document('script[type="application/ld+json"]').each((_index, element) => push("json-ld", document(element).text()));
  for (const id of ["__NEXT_DATA__", "__NUXT_DATA__", "__remixContext"]) {
    const element = document(`script#${id}`).first();
    if (element.length) push(id, element.text());
  }
  const meta = {};
  for (const [field, selectors] of Object.entries({
    description: ['meta[name="description"]', 'meta[property="og:description"]'],
    siteName: ['meta[property="og:site_name"]'],
    type: ['meta[property="og:type"]'],
  })) {
    for (const selector of selectors) {
      const content = compact(document(selector).first().attr("content") || "").slice(0, 400);
      if (content) { meta[field] = content; break; }
    }
  }
  return { data, meta };
}

function withSignal(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); })
      .then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function boundedResult(result) {
  while (Buffer.byteLength(JSON.stringify(result)) > 48000) {
    result.truncated = true;
    if (result.text?.length) result.text = result.text.slice(0, Math.floor(result.text.length / 2));
    else if (result.images?.length) result.images.pop();
    else if (result.links?.length) result.links.pop();
    else if (result.results?.length) result.results.pop();
    else break;
  }
  return result;
}

export function createWebTools({ lookupImpl = lookup, requestImpl = (url, options, callback) => (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, callback) } = {}) {
  async function download(input, signal, types = ["text/html", "text/plain", "application/xhtml+xml"]) {
    let url = publicURL(input);
    for (let redirects = 0; redirects <= 3; redirects++) {
      signal.throwIfAborted();
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = ipaddr.isValid(hostname)
        ? [{ address: hostname, family: ipaddr.parse(hostname).kind() === "ipv4" ? 4 : 6 }]
        : await withSignal(() => lookupImpl(hostname, { all: true, verbatim: true }), signal);
      signal.throwIfAborted();
      if (!addresses.length || addresses.some(item => !publicIP(item.address))) throw new WebError("address");
      const response = await new Promise((resolve, reject) => {
        const pinned = addresses[0];
        const request = requestImpl(url, {
          method: "GET", signal, agent: false,
          headers: { "user-agent": "Niral-DI/0.1", accept: types.join(", "), "accept-encoding": "identity" },
          lookup: (_hostname, options, callback) => options.all ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family),
        }, response => {
          response.on("error", reject);
          if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
            resolve({ location: response.headers.location });
            response.destroy();
            return;
          }
          if (response.statusCode < 200 || response.statusCode >= 300) { reject(new WebError("status")); response.destroy(); return; }
          const type = response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
          if (!types.includes(type)
            || response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
            reject(new WebError("type")); response.destroy(); return;
          }
          if (Number(response.headers["content-length"]) > MAX_BODY) { reject(new WebError("size")); response.destroy(); return; }
          const chunks = [];
          let size = 0;
          response.on("data", chunk => {
            size += chunk.length;
            if (size > MAX_BODY) { reject(new WebError("size")); response.destroy(); return; }
            chunks.push(chunk);
          });
          response.on("end", () => resolve({ type, body: Buffer.concat(chunks).toString("utf8") }));
        });
        request.on("error", reject);
        request.end();
      });
      if ("location" in response) {
        if (!response.location || redirects === 3) throw new WebError("redirect");
        url = publicURL(response.location, url);
      } else return { ...response, url: url.href };
    }
  }

  function tool(name, description, field, maxLength, execute) {
    return {
      name, description,
      parameters: { type: "object", properties: { [field]: { type: "string", minLength: 1, maxLength } }, required: [field], additionalProperties: false },
      validate: args => !!args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 1
        && typeof args[field] === "string" && args[field].trim().length > 0 && args[field].length <= maxLength,
      async execute(args, { signal } = {}) {
        const timeout = AbortSignal.timeout(15000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        try {
          const result = await execute(args[field], combined);
          combined.throwIfAborted();
          return boundedResult({ untrusted: true, ...result });
        }
        catch (error) {
          signal?.throwIfAborted();
          return { untrusted: true, error: timeout.aborted ? "Web request timed out after 15 seconds." : error instanceof WebError ? error.message : errors.network };
        }
      },
    };
  }

  return [
    tool("search_web", "Search the public web using Bing RSS search. The query is sent to Bing. Returns up to five untrusted titles, URLs and snippets; search may be blocked. Never send secrets or private source content.", "query", 500, async (query, signal) => {
      const target = new URL(SEARCH_URL);
      target.searchParams.set("format", "rss");
      target.searchParams.set("q", query);
      const page = await download(target.href, signal, ["application/rss+xml", "application/xml", "text/xml", "text/html"]);
      const document = load(page.body, { xmlMode: true });
      if (document("rss > channel").length !== 1) throw new WebError("search");
      const results = [];
      document("rss > channel > item").each((_index, element) => {
        if (results.length >= 5) return;
        const item = document(element);
        const href = item.children("link").first().text().trim();
        const url = href && linkURL(href, page.url);
        if (url) results.push({ title: compact(item.children("title").first().text()).slice(0, 300), url, snippet: compact(item.children("description").first().text()).slice(0, 1000) });
      });
      return { source: "Bing", url: page.url, results };
    }),
    tool("fetch_webpage", "Fetch a public HTTP(S) page and extract untrusted text, links and image URLs. No scripts, logins, private networks or binary downloads. Limited to 1 MiB, 15 seconds and three redirects. Use returned image URLs in page source and retain attribution; never invent image URLs.", "url", 2048, async (url, signal) => {
      const page = await download(url, signal);
      if (page.type === "text/plain") return { url: page.url, text: page.body.slice(0, 18000), truncated: page.body.length > 18000 };
      const document = load(page.body);
      const title = compact(document("title").first().text()).slice(0, 300);
      // Read embedded data before scripts are stripped: pages that render in
      // the browser still ship their content here as JSON or meta tags.
      const structured = extractStructured(document);
      document("script, style, noscript, template, svg, form, nav, footer, [hidden], [aria-hidden='true']").remove();
      const links = [];
      const images = [];
      document("a[href]").each((_index, element) => {
        const url = linkURL(document(element).attr("href"), page.url);
        if (url && links.length < 12 && !links.some(link => link.url === url)) links.push({ url, text: compact(document(element).text()).slice(0, 150) });
      });
      document("img[src], img[data-src], meta[property='og:image']").each((_index, element) => {
        const image = document(element);
        const url = linkURL(image.attr("src") || image.attr("data-src") || image.attr("content"), page.url);
        if (url && images.length < 12 && !images.some(item => item.url === url)) images.push({ url, alt: compact(image.attr("alt") || "").slice(0, 150), sourcePage: page.url });
      });
      document("br, p, div, li, h1, h2, h3, section, article").append("\n");
      const text = document("body").text().replace(/[\t ]+/g, " ").replace(/\n\s*\n/g, "\n\n").trim();
      // A page whose body is nearly empty rendered its content with JavaScript.
      // Say so plainly, and hand over whatever structured data it did ship.
      const clientRendered = text.length < 200 && (structured.data.length > 0 || !!structured.meta.description);
      return {
        url: page.url, title, text: text.slice(0, 18000), truncated: text.length > 18000, links, images,
        ...(structured.meta.description || structured.meta.siteName ? { meta: structured.meta } : {}),
        ...(structured.data.length ? { structuredData: structured.data } : {}),
        ...(clientRendered ? { note: "This page renders its content with JavaScript, which is not executed. The visible text is minimal; the structured data and meta fields above are what the page shipped in its HTML. Do not invent the rest of the content." } : {}),
      };
    }),
  ];
}