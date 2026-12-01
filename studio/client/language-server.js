const completionKinds = ["Text", "Text", "Method", "Function", "Constructor", "Field", "Variable", "Class", "Interface", "Module", "Property", "Unit", "Value", "Enum", "Keyword", "Snippet", "Color", "File", "Reference", "Folder", "EnumMember", "Constant", "Struct", "Event", "Operator", "TypeParameter"];
const range = value => ({ startLineNumber: value.start.line + 1, startColumn: value.start.character + 1, endLineNumber: value.end.line + 1, endColumn: value.end.character + 1 });
const markdown = value => ({ value: typeof value === "string" ? value : value?.value || "", isTrusted: false, supportHtml: false });

export function connectLanguageServer(monaco, { projectId, request, onStatus, openDocument, onWorkspace }) {
  const client = globalThis.crypto.randomUUID();
  const endpoint = `/api/projects/${projectId}/lsp`;
  const documents = new Map();
  const prefix = `/${projectId}/`;
  let disposed = false;
  let queue = Promise.resolve();
  let polling = false;
  let session;
  let failures = 0;
  let retryAt = 0;
  let checkingWorkspace = false;
  const status = (label, detail = "") => { if (!disposed) onStatus({ label, detail }); };
  const send = input => request(endpoint, { client, ...input });
  const invalidate = () => {
    for (const document of documents.values()) {
      document.sent = 0;
      if (!document.model.isDisposed()) monaco.editor.setModelMarkers(document.model, "niral-lsp", []);
    }
  };
  const enqueue = operation => {
    const work = queue.then(() => { if (!disposed) return operation(); });
    queue = work.catch(failure => {
      if (disposed) return;
      invalidate();
      retryAt = Date.now() + Math.min(30000, 1500 * 2 ** Math.min(failures++, 5));
      status("Niral reconnecting", failure.message);
    });
    return work;
  };

  async function transmit(document) {
    if (documents.get(document.path) !== document || document.model.isDisposed()) return;
    const version = document.model.getVersionId();
    if (document.sent === version) return;
    const content = document.model.getValue(undefined, true);
    const response = await send({ action: "sync", path: document.path, version, content });
    if (disposed) return;
    if (response.session !== session) { invalidate(); session = response.session; }
    document.sent = version;
  }

  function sync(document) {
    return enqueue(() => Date.now() >= retryAt ? transmit(document) : undefined);
  }

  async function checkWorkspace() {
    if (disposed || checkingWorkspace || !onWorkspace || Date.now() < retryAt) return;
    checkingWorkspace = true;
    const progress = { files: [], checked: 0, total: 0, skipped: 0, truncated: false, checking: true, error: "" };
    const report = () => { if (!disposed) onWorkspace({ ...progress, files: [...progress.files] }); };
    report();
    try {
      const index = await request(`/api/projects/${projectId}/file-index`);
      if (disposed) return;
      const candidates = index.paths.filter(path => /\.(niral|nrs)$/.test(path));
      const paths = candidates.slice(0, 1000);
      progress.total = candidates.length;
      progress.truncated = index.truncated || candidates.length > paths.length;
      let count = 0;
      for (let offset = 0; offset < paths.length; offset += 8) {
        if (disposed) return;
        const response = await enqueue(async () => {
          for (const document of documents.values()) { if (disposed) return; await transmit(document); }
          if (!disposed) return send({ action: "workspace-diagnostics", paths: paths.slice(offset, offset + 8) });
        });
        if (disposed) return;
        if (response.session !== session) { invalidate(); session = response.session; }
        progress.checked += response.files.length;
        progress.skipped += response.skipped.length;
        for (const file of response.files) {
          if (!file.revision) continue;
          const diagnostics = file.diagnostics.slice(0, Math.max(0, 2000 - count));
          progress.truncated ||= diagnostics.length !== file.diagnostics.length || file.diagnostics.length === 500;
          count += diagnostics.length;
          progress.files.push({ ...file, diagnostics: diagnostics.map(item => ({
            ...range(item.range), path: file.path, revision: file.revision, message: item.message, source: item.source || "niral", code: item.code == null ? undefined : String(item.code),
            severity: [8, 8, 4, 2, 1][item.severity || 1],
          })) });
        }
        report();
        if (count >= 2000) { progress.truncated = true; break; }
      }
      if (paths.length) { failures = 0; retryAt = 0; status("Niral ready"); }
    } catch (failure) { progress.error = failure.message; }
    finally { checkingWorkspace = false; progress.checking = false; report(); }
  }

  async function diagnostics() {
    if (disposed || polling || !documents.size || Date.now() < retryAt) return;
    polling = true;
    try {
      const response = await enqueue(async () => {
        for (const document of documents.values()) { if (disposed) return; await transmit(document); }
        let result = await send({ action: "diagnostics" });
        if (disposed) return;
        if (result.session !== session || result.session === null) {
          status("Niral reconnecting");
          invalidate(); session = result.session;
          for (const document of documents.values()) { if (disposed) return; await transmit(document); }
          result = await send({ action: "diagnostics" });
        }
        return result;
      });
      if (disposed) return;
      failures = 0; retryAt = 0;
      status("Niral ready");
      for (const result of response.documents) {
        const document = documents.get(result.path);
        if (!document || document.model.isDisposed() || document.model.getVersionId() !== result.version) continue;
        monaco.editor.setModelMarkers(document.model, "niral-lsp", result.diagnostics.map(item => ({
          ...range(item.range), message: item.message, source: item.source || "niral", code: item.code == null ? undefined : String(item.code),
          severity: [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][item.severity || 1],
        })));
      }
    } catch {} finally { polling = false; }
  }

  async function feature(action, model, position, token) {
    const document = documents.get(model.uri.path.slice(prefix.length));
    if (!document || document.model !== model || token?.isCancellationRequested || Date.now() < retryAt) return null;
    const version = model.getVersionId();
    try {
      await sync(document);
      if (disposed || model.isDisposed() || version !== model.getVersionId() || token?.isCancellationRequested) return null;
      const response = await enqueue(() => send({ action, path: document.path, version, position: { line: position.lineNumber - 1, character: position.column - 1 } }));
      if (disposed || model.isDisposed() || version !== model.getVersionId() || token?.isCancellationRequested) return null;
      return response.result;
    } catch { return null; }
  }

  const registrations = [];
  for (const language of ["niral", "niralscript"]) {
    registrations.push(monaco.languages.registerCompletionItemProvider(language, {
      triggerCharacters: ["{", "#", ":", "@", "$", "<", " ", "."],
      async provideCompletionItems(model, position, _context, token) {
        const result = await feature("completion", model, position, token);
        if (!result) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const fallback = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
        return { incomplete: result.isIncomplete || false, suggestions: (result.items || result).map(item => ({
          label: item.label, kind: monaco.languages.CompletionItemKind[completionKinds[item.kind] || "Text"], detail: item.detail,
          documentation: item.documentation ? markdown(item.documentation) : undefined,
          insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
          insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
          range: item.textEdit?.range ? range(item.textEdit.range) : item.textEdit?.insert ? { insert: range(item.textEdit.insert), replace: range(item.textEdit.replace) } : fallback,
          sortText: item.sortText, filterText: item.filterText, preselect: item.preselect,
          additionalTextEdits: item.additionalTextEdits?.map(edit => ({ range: range(edit.range), text: edit.newText })),
        })) };
      },
    }));
    registrations.push(monaco.languages.registerHoverProvider(language, {
      async provideHover(model, position, token) {
        const result = await feature("hover", model, position, token);
        return result ? { contents: [markdown(result.contents)], range: result.range ? range(result.range) : undefined } : null;
      },
    }));
    registrations.push(monaco.languages.registerDefinitionProvider(language, {
      async provideDefinition(model, position, token) {
        const result = await feature("definition", model, position, token);
        return result?.map(location => ({ uri: monaco.Uri.from({ scheme: "file", path: `${prefix}${location.path}` }), range: range(location.range) })) || null;
      },
    }));
  }
  registrations.push(monaco.editor.registerEditorOpener({
    async openCodeEditor(_source, resource, selection) {
      if (disposed || resource.scheme !== "file" || !resource.path.startsWith(prefix)) return false;
      await openDocument(resource.path.slice(prefix.length), selection);
      return true;
    },
  }));
  const timer = setInterval(diagnostics, 1500);
  const workspaceTimer = onWorkspace ? setInterval(checkWorkspace, 30000) : null;
  const initialWorkspace = onWorkspace ? setTimeout(checkWorkspace, 250) : null;

  return {
    checkWorkspace,
    attach(model) {
      if (disposed || !["niral", "niralscript"].includes(model.getLanguageId()) || !model.uri.path.startsWith(prefix)) return;
      const path = model.uri.path.slice(prefix.length);
      const document = { path, model, sent: 0 };
      documents.set(path, document);
      let debounce;
      const changed = model.onDidChangeContent(() => {
        monaco.editor.setModelMarkers(model, "niral-lsp", []);
        clearTimeout(debounce);
        debounce = setTimeout(() => { sync(document).then(diagnostics).catch(() => {}); }, 180);
      });
      const closing = model.onWillDispose(() => {
        clearTimeout(debounce); changed.dispose(); closing.dispose(); documents.delete(path);
        if (!disposed) enqueue(() => send({ action: "close", path })).catch(() => {});
      });
      document.dispose = () => { clearTimeout(debounce); changed.dispose(); closing.dispose(); if (!model.isDisposed()) monaco.editor.setModelMarkers(model, "niral-lsp", []); };
      sync(document).then(diagnostics).catch(() => {});
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      clearInterval(workspaceTimer); clearTimeout(initialWorkspace);
      for (const registration of registrations) registration.dispose();
      for (const document of documents.values()) document.dispose();
      documents.clear();
      queue.then(() => send({ action: "dispose" })).catch(() => {});
    },
  };
}