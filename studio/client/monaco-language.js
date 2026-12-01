import { conf as htmlConf, language as html } from "monaco-editor/languages/definitions/html/html";
import { conf as typescriptConf, language as typescript } from "monaco-editor/languages/definitions/typescript/typescript";
import { conf as javascriptConf, language as javascript } from "monaco-editor/languages/definitions/javascript/javascript";
import { conf as cssConf, language as css } from "monaco-editor/languages/definitions/css/css";
import { conf as markdownConf, language as markdown } from "monaco-editor/languages/definitions/markdown/markdown";
import { conf as pythonConf, language as python } from "monaco-editor/languages/definitions/python/python";
import { conf as rubyConf, language as ruby } from "monaco-editor/languages/definitions/ruby/ruby";
import { conf as goConf, language as go } from "monaco-editor/languages/definitions/go/go";
import { conf as shellConf, language as shell } from "monaco-editor/languages/definitions/shell/shell";

const languageNames = { javascript: "JavaScript", typescript: "TypeScript", niralscript: "NiralScript", niral: "Niral", html: "HTML", css: "CSS", json: "JSON", markdown: "Markdown", python: "Python", ruby: "Ruby", go: "Go", shell: "Shell", plaintext: "Plain text" };
const extensions = { js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", nrs: "niralscript", niral: "niral", html: "html", htm: "html", css: "css", json: "json", md: "markdown", py: "python", rb: "ruby", go: "go", sh: "shell", bash: "shell", zsh: "shell" };
export function language(path) {
  const id = extensions[path.split(".").pop().toLowerCase()] || "plaintext";
  return { id, name: languageNames[id] };
}

const embeddedAliases = { js: "javascript", javascript: "javascript", ts: "typescript", typescript: "typescript", niralscript: "niralscript", py: "python", python: "python", rb: "ruby", ruby: "ruby", go: "go" };
const component = { ...html, tokenizer: { ...html.tokenizer,
  root: [
    [/(<)(script|server)(?=[\s>])/, ["delimiter", { token: "tag", next: "@codeTag.javascript.$2" }]],
    ...html.tokenizer.root,
  ],
  codeTag: [
    ...Object.entries(embeddedAliases).map(([alias, id]) => [new RegExp(`(lang)(\\s*=\\s*)(["']${alias}["']|${alias}(?=[\\s>]))`), ["attribute.name", "delimiter", { token: "attribute.value", switchTo: `@codeTag.${id}.$S3` }]]),
    [/\/>/, "delimiter", "@pop"],
    [/>/, { token: "delimiter", next: "@codeBody.$S2.$S3", nextEmbedded: "$S2" }],
    [/[\w-]+/, "attribute.name"], [/=/, "delimiter"],
    [/"[^"]*"|'[^']*'/, "attribute.value"], [/\s+/, ""],
  ],
  codeBody: [
    [/<\/(script|server)\s*>/, { cases: { "$1==$S3": { token: "@rematch", next: "@popall", nextEmbedded: "@pop" }, "@default": "" } }],
    [/[^<]+/, ""], [/</, ""],
  ],
} };

export function registerLanguages(monaco) {
  for (const [id, grammar, configuration] of [
    ["javascript", javascript, javascriptConf], ["typescript", typescript, typescriptConf],
    ["niralscript", { ...typescript, keywords: [...typescript.keywords, "input", "state", "derive"] }, typescriptConf],
    ["html", html, htmlConf], ["niral", component, htmlConf], ["css", css, cssConf],
    ["markdown", markdown, markdownConf], ["python", python, pythonConf],
    ["ruby", ruby, rubyConf], ["go", go, goConf], ["shell", shell, shellConf],
  ]) {
    monaco.languages.register({ id, mimetypes: [`text/${id}`] });
    monaco.languages.setMonarchTokensProvider(id, grammar);
    monaco.languages.setLanguageConfiguration(id, configuration);
  }
}