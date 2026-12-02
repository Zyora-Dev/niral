/**
 * HTML text extraction for DI's web tools.
 *
 * Not a parser and not a DOM: a scanner that pulls out readable text, links,
 * image URLs and the structured data a page ships in its markup. That is all
 * `fetch_webpage` needs, and it keeps the framework dependency-free.
 *
 * Scripts are never executed. Content inside script, style and template tags
 * is skipped, except where a tag is explicitly read for structured data.
 */

const SKIP_CONTENT = new Set(["script", "style", "noscript", "template", "svg", "iframe", "object", "canvas"]);
const SKIP_REGION = new Set(["nav", "footer", "form"]);
const BLOCK = new Set(["p", "div", "br", "li", "tr", "section", "article", "header", "main", "aside", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "ul", "ol", "table", "hr"]);

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'",
  mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘",
  ldquo: "“", rdquo: "”", middot: "·", bull: "•", copy: "©", reg: "®", trade: "™",
};

/** Decode the entities that appear in ordinary prose. */
export function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, name) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[name] ?? match;
  });
}

/** Attributes of one tag, lowercased names, entity-decoded values. */
export function parseAttributes(tag) {
  const attributes = {};
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("[^"]*"|'[^']*'|[^\s"'`=<>]+))?/g;
  let match;
  let first = true;
  while ((match = pattern.exec(tag))) {
    if (first) { first = false; continue; } // the tag name itself
    const name = match[1].toLowerCase();
    let value = match[2] ?? "";
    if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1, -1);
    attributes[name] = decodeEntities(value);
  }
  return attributes;
}

/**
 * Walk an HTML document once, collecting what DI can use.
 * Returns { title, text, links, images, meta, scripts }.
 */
export function extractDocument(html, { maxText = 18000, maxLinks = 12, maxImages = 12 } = {}) {
  const links = [];
  const images = [];
  const meta = {};
  const scripts = [];
  let title = "";
  let text = "";

  let index = 0;
  let skipDepth = 0;           // inside script/style/etc
  let skipTag = null;
  let regionDepth = 0;         // inside nav/footer/form
  let regionTag = null;
  let inTitle = false;
  let pendingLink = null;

  const addText = value => {
    if (skipDepth || regionDepth || text.length > maxText * 2) return;
    const decoded = decodeEntities(value).replace(/\s+/g, " ");
    if (!decoded.trim()) return;
    if (inTitle) { title += decoded; return; }
    if (pendingLink) pendingLink.text += decoded;
    text += decoded;
  };

  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) { addText(html.slice(index)); break; }
    if (open > index) addText(html.slice(index, open));

    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open);
      index = end === -1 ? html.length : end + 3;
      continue;
    }
    const close = html.indexOf(">", open);
    if (close === -1) break;
    const raw = html.slice(open + 1, close);
    index = close + 1;
    if (!raw || raw[0] === "!" || raw[0] === "?") continue;

    const closing = raw[0] === "/";
    const name = (closing ? raw.slice(1) : raw).match(/^[a-zA-Z][-a-zA-Z0-9]*/)?.[0]?.toLowerCase();
    if (!name) continue;

    if (closing) {
      if (skipTag === name && skipDepth) { skipDepth--; if (!skipDepth) skipTag = null; }
      else if (regionTag === name && regionDepth) { regionDepth--; if (!regionDepth) regionTag = null; }
      else if (name === "title") inTitle = false;
      else if (name === "a" && pendingLink) {
        if (pendingLink.href && links.length < maxLinks && !links.some(link => link.href === pendingLink.href)) {
          links.push({ href: pendingLink.href, text: pendingLink.text.replace(/\s+/g, " ").trim().slice(0, 150) });
        }
        pendingLink = null;
      }
      if (BLOCK.has(name)) text += "\n";
      continue;
    }

    const selfClosing = raw.endsWith("/");
    const attributes = parseAttributes(raw);

    if (SKIP_CONTENT.has(name)) {
      // Script contents are captured for structured data, never executed.
      if (name === "script" && !selfClosing) {
        const end = html.toLowerCase().indexOf("</script", index);
        const body = end === -1 ? "" : html.slice(index, end);
        if (body.length <= 400000) scripts.push({ type: (attributes.type || "").toLowerCase(), id: attributes.id || "", body });
        index = end === -1 ? html.length : end;
        continue;
      }
      if (!selfClosing) { skipDepth++; skipTag = name; }
      continue;
    }
    if (SKIP_REGION.has(name) && !selfClosing) { regionDepth++; regionTag = name; continue; }

    if (name === "title") { inTitle = true; continue; }
    if (name === "meta") {
      const key = (attributes.property || attributes.name || "").toLowerCase();
      if (key && attributes.content && !meta[key]) meta[key] = attributes.content.slice(0, 400);
      if (key === "og:image" && attributes.content && images.length < maxImages) {
        images.push({ src: attributes.content, alt: "" });
      }
      continue;
    }
    // Links inside skipped regions are navigation chrome, not page content.
    if (name === "a" && attributes.href) {
      if (!skipDepth && !regionDepth) pendingLink = { href: attributes.href, text: "" };
      continue;
    }
    if (name === "img") {
      if (skipDepth || regionDepth) continue;
      const src = attributes.src || attributes["data-src"];
      if (src && images.length < maxImages && !images.some(image => image.src === src)) {
        images.push({ src, alt: (attributes.alt || "").slice(0, 150) });
      }
      continue;
    }
    if (BLOCK.has(name)) text += "\n";
  }

  const cleaned = text
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    title: decodeEntities(title).replace(/\s+/g, " ").trim().slice(0, 300),
    text: cleaned.slice(0, maxText),
    truncated: cleaned.length > maxText,
    links, images, meta, scripts,
  };
}

/** Items from an RSS or Atom feed, used by web search. */
export function extractFeedItems(xml, limit = 5) {
  const items = [];
  const pattern = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = pattern.exec(xml)) && items.length < limit) {
    const body = match[2];
    const field = tag => {
      const found = body.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
      if (!found) return "";
      return decodeEntities(found[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, ""))
        .replace(/\s+/g, " ").trim();
    };
    const link = field("link") || body.match(/<link\b[^>]*href=["']([^"']+)["']/i)?.[1] || "";
    items.push({ title: field("title").slice(0, 200), url: link.slice(0, 2048), snippet: (field("description") || field("summary")).slice(0, 300) });
  }
  return items;
}
