import * as monaco from "monaco-editor/editor";
import { createWebWorker } from "monaco-editor/internal/common/workers.js";
import "monaco-editor/features/register.all";
import "monaco-editor/languages/features/typescript/register";
import "monaco-editor/languages/features/html/register";
import "monaco-editor/languages/features/css/register";
import "monaco-editor/languages/features/json/register";
import { registerLanguages } from "./monaco-language.js";
import { connectLanguageServer } from "./language-server.js";
import { normalizeEditorSettings } from "./editor-settings.js";

function applyModelSettings(model, settings) {
  if (model.isDisposed()) return;
  if (settings.detectIndentation) model.detectIndentation(settings.insertSpaces, settings.tabSize);
  else model.updateOptions({ insertSpaces: settings.insertSpaces, tabSize: settings.tabSize, indentSize: settings.tabSize });
}

export function applyEditorSettings(editor, models, value) {
  const settings = normalizeEditorSettings(value);
  editor.updateOptions({ fontSize: settings.fontSize, lineHeight: Math.round(settings.fontSize * 1.5), wordWrap: settings.wordWrap ? "on" : "off", formatOnPaste: settings.formatOnPaste, formatOnType: settings.formatOnType });
  for (const model of models) applyModelSettings(model, settings);
}

export function createLanguageClient(options) { return connectLanguageServer(monaco, options); }

export function observeProblems(projectId, onChange) {
  const prefix = `/${projectId}/`;
  let disposed = false;
  let queued = false;
  const update = () => {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed) return;
      const problems = monaco.editor.getModelMarkers({}).flatMap(marker => {
        const model = monaco.editor.getModel(marker.resource);
        if (!model || model.isDisposed() || marker.resource.scheme !== "file" || !marker.resource.path.startsWith(prefix)) return [];
        if (marker.modelVersionId !== undefined && marker.modelVersionId !== model.getVersionId()) return [];
        return [{ ...marker, path: marker.resource.path.slice(prefix.length), version: model.getVersionId(), code: typeof marker.code === "object" ? marker.code.value : marker.code }];
      }).sort((first, second) => first.path.localeCompare(second.path) || first.startLineNumber - second.startLineNumber || first.startColumn - second.startColumn || second.severity - first.severity);
      onChange(problems);
    });
  };
  const listeners = [monaco.editor.onDidChangeMarkers(update), monaco.editor.onDidCreateModel(update), monaco.editor.onWillDisposeModel(update)];
  update();
  return { dispose() { disposed = true; for (const listener of listeners) listener.dispose(); } };
}

globalThis.MonacoEnvironment = {
  getWorker(_moduleId, label) {
    const name = { javascript: "typescript", typescript: "typescript", html: "html", css: "css", scss: "css", less: "css", json: "json" }[label] || "editor";
    return new Worker(`/monaco/${name}.worker.js`, { name: `niral-${name}` });
  },
};
registerLanguages(monaco);

export async function formatStyleBlocks(model, options, createWorker = createWebWorker) {
  const source = model.getValue();
  const blocks = [];
  let opening = null;
  let bodyStart = null;
  let closing = false;
  let previous = "";
  let offset = 0;
  const lines = source.split(model.getEOL());
  for (const [lineIndex, tokens] of monaco.editor.tokenize(source, "niral").entries()) {
    for (const [tokenIndex, token] of tokens.entries()) {
      const end = tokens[tokenIndex + 1]?.offset ?? lines[lineIndex].length;
      const text = lines[lineIndex].slice(token.offset, end);
      const start = offset + token.offset;
      if (token.type.startsWith("tag") && text.trim().toLowerCase() === "style") {
        if (previous === "<") opening = { offset: start - 1, tokens: [] };
        if (previous === "</" && opening && bodyStart !== null) closing = true;
      } else if (opening && bodyStart === null) {
        if (token.type.startsWith("delimiter") && text === ">") bodyStart = offset + end;
        else opening.tokens.push({ text, type: token.type });
      }
      if (closing && token.type.startsWith("delimiter") && text === ">") {
        const languageIndex = opening.tokens.findIndex(entry => entry.type.startsWith("attribute.name") && entry.text.toLowerCase() === "lang");
        const value = languageIndex < 0 ? null : opening.tokens.slice(languageIndex + 1).find(entry => entry.type.startsWith("attribute.value"));
        if (languageIndex < 0 || value?.text.replace(/^["']|["']$/g, "").toLowerCase() === "css") {
          blocks.push({ start: bodyStart, end: source.lastIndexOf("</", start), opening: opening.offset });
        }
        opening = null; bodyStart = null; closing = false;
      }
      previous = text;
    }
    offset += lines[lineIndex].length + model.getEOL().length;
  }
  if (!blocks.length) return [];
  const worker = createWorker({
    moduleId: "vs/language/css/cssWorker", label: "css",
    createData: { languageId: "css", options: { format: { braceStyle: "expand", newlineBetweenRules: true, preserveNewLines: false } } },
  });
  const edits = [];
  try {
    for (const block of blocks) {
      const content = source.slice(block.start, block.end);
      if (!content.trim()) continue;
      const temporary = monaco.editor.createModel(content.trim(), "plaintext");
      try {
        const formatter = await worker.withSyncedResources([temporary.uri]);
        const changes = await formatter.format(temporary.uri.toString(), null, options);
        temporary.applyEdits(changes.map(change => ({ range: new monaco.Range(change.range.start.line + 1, change.range.start.character + 1, change.range.end.line + 1, change.range.end.character + 1), text: change.newText })));
        const position = model.getPositionAt(block.opening);
        const indent = model.getLineContent(position.lineNumber).match(/^[\t ]*/)[0];
        const nestedIndent = indent + (options.insertSpaces ? " ".repeat(options.tabSize) : "\t");
        const formatted = temporary.getValue().trim().split(/\r?\n/).map(line => line ? nestedIndent + line : "").join(model.getEOL());
        const text = model.getEOL() + formatted + model.getEOL() + indent;
        if (text !== content) {
          const start = model.getPositionAt(block.start);
          const end = model.getPositionAt(block.end);
          edits.push({ range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column), text });
        }
      } finally { temporary.dispose(); }
    }
    return edits;
  } finally { worker.dispose(); }
}

export async function expandDocumentStyles(model, createWorker) {
  if (model.isDisposed() || model.getLanguageId() !== "niral") return false;
  const version = model.getVersionId();
  const { tabSize, insertSpaces } = model.getOptions();
  const edits = await formatStyleBlocks(model, { tabSize, insertSpaces }, createWorker);
  if (model.isDisposed() || model.getVersionId() !== version || !edits.length) return false;
  model.pushStackElement();
  model.pushEditOperations([], edits, () => null);
  model.pushStackElement();
  return true;
}

export function createEditor(host, { save, saveAll, openFiles, openCommands, onCursor }) {
  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = "/ide.css";
  const container = document.createElement("div");
  container.style.position = "absolute";
  container.style.inset = "0";
  shadow.replaceChildren(stylesheet, container);
  const editor = monaco.editor.create(container, {
    model: null, theme: "vs-dark", automaticLayout: true,
    fontFamily: 'Menlo, Monaco, Consolas, "Courier New", monospace',
    fontSize: 13, lineHeight: 20, fontLigatures: false,
    lineNumbers: "on", lineNumbersMinChars: 3, glyphMargin: true,
    minimap: { enabled: false }, scrollBeyondLastLine: false,
    wordWrap: "on", wrappingIndent: "same", tabSize: 2,
    padding: { top: 8, bottom: 8 }, renderLineHighlight: "all",
    guides: { indentation: true, highlightActiveIndentation: true, bracketPairs: true },
    bracketPairColorization: { enabled: true },
    fixedOverflowWidgets: false,
  });
  stylesheet.onload = () => monaco.editor.remeasureFonts();
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, save);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, saveAll);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, openFiles);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, openCommands);
  editor.addAction({
    id: "niral.formatStyles", label: "Format CSS blocks", precondition: "editorLangId == niral",
    contextMenuGroupId: "1_modification", contextMenuOrder: 1,
    async run() {
      const model = editor.getModel();
      if (!model || model.getLanguageId() !== "niral") return;
      const version = model.getVersionId();
      const edits = await formatStyleBlocks(model, model.getOptions());
      if (model.isDisposed() || editor.getModel() !== model || model.getVersionId() !== version) return;
      editor.pushUndoStop();
      editor.executeEdits("niral.formatStyles", edits);
      editor.pushUndoStop();
    },
  });
  editor.onDidChangeCursorPosition(onCursor);
  return editor;
}

export function createDocument(projectId, path, content, languageId, settings) {
  const model = monaco.editor.createModel(content, languageId, monaco.Uri.from({ scheme: "file", path: `/${projectId}/${path}` }));
  applyModelSettings(model, normalizeEditorSettings(settings));
  return model;
}

export function createDiffEditor(host, original, modified, languageId, options = {}) {
  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = "/ide.css";
  const container = document.createElement("div");
  container.style.position = "absolute";
  container.style.inset = "0";
  shadow.replaceChildren(stylesheet, container);
  const models = { original: monaco.editor.createModel(original, languageId), modified: monaco.editor.createModel(modified, languageId) };
  const editor = monaco.editor.createDiffEditor(container, {
    theme: "vs-dark", automaticLayout: true, readOnly: true, originalEditable: false,
    renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true, renderSideBySideInlineBreakpoint: 640,
    ignoreTrimWhitespace: !options.onChanges,
    fontFamily: 'Menlo, Monaco, Consolas, "Courier New", monospace', fontSize: 13,
    minimap: { enabled: false }, scrollBeyondLastLine: false,
    originalAriaLabel: options.originalLabel || "Original Git version", modifiedAriaLabel: options.modifiedLabel || "Changed Git version",
  });
  editor.setModel(models);
  const listener = options.onChanges ? editor.onDidUpdateDiff(() => options.onChanges(editor.getLineChanges() || [])) : null;
  stylesheet.onload = () => monaco.editor.remeasureFonts();
  return { dispose() { listener?.dispose(); editor.dispose(); models.original.dispose(); models.modified.dispose(); } };
}