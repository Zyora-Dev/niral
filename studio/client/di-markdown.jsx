import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy, AlertCircle } from "lucide-react";

export function CopyText({ label, getText }) {
  const [status, setStatus] = useState("idle");
  useEffect(() => {
    if (status === "idle") return;
    const timer = setTimeout(() => setStatus("idle"), 2000);
    return () => clearTimeout(timer);
  }, [status]);
  const Icon = status === "copied" ? Check : status === "failed" ? AlertCircle : Copy;
  const title = status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : label;
  return <button type="button" className="workbench-icon di-copy" aria-label={title} title={title} onClick={async () => {
    try { await navigator.clipboard.writeText(getText()); setStatus("copied"); }
    catch { setStatus("failed"); }
  }}><Icon size={14} aria-hidden="true" /></button>;
}

function CodeBlock({ children }) {
  const content = useRef(null);
  const language = children?.props?.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1] || "text";
  return <div className="di-code-block"><div className="di-code-heading"><span>{language}</span><CopyText label="Copy code" getText={() => content.current.textContent} /></div><pre ref={content}>{children}</pre></div>;
}

const components = {
  pre: CodeBlock,
  a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
  img: ({ alt }) => <span className="di-image-alt">{alt || "Image"}</span>,
  table: ({ children }) => <div className="di-table-scroll" role="region" aria-label="Response table" tabIndex={0}><table>{children}</table></div>,
};
const remarkPlugins = [remarkGfm];
const rehypePlugins = [[rehypeHighlight, { detect: false, ignoreMissing: true }]];

export function MarkdownMessage({ content }) {
  return <div className="di-markdown"><ReactMarkdown skipHtml components={components} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} urlTransform={url => /^(https?:\/\/|mailto:)/i.test(url) ? url : ""}>{content}</ReactMarkdown></div>;
}