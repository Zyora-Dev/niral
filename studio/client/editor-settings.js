export const editorSettingsKey = "niral.ide.editor-settings";
export const defaultEditorSettings = Object.freeze({
  fontSize: 13, tabSize: 2, insertSpaces: true, detectIndentation: true,
  wordWrap: true, formatOnPaste: false, formatOnType: false,
  formatCssOnOpen: true, formatCssOnSave: false,
});

export function normalizeEditorSettings(value) {
  const settings = { ...defaultEditorSettings };
  if (!value || typeof value !== "object") return settings;
  for (const key of Object.keys(settings)) {
    if (typeof settings[key] === "boolean" && typeof value[key] === "boolean") settings[key] = value[key];
  }
  if (Number.isInteger(value.fontSize) && value.fontSize >= 10 && value.fontSize <= 32) settings.fontSize = value.fontSize;
  if (Number.isInteger(value.tabSize) && value.tabSize >= 1 && value.tabSize <= 8) settings.tabSize = value.tabSize;
  return settings;
}

export function readEditorSettings(storage) {
  try {
    const saved = JSON.parse((storage ?? globalThis.localStorage).getItem(editorSettingsKey));
    return normalizeEditorSettings(saved?.version === 1 ? saved.settings : null);
  } catch { return { ...defaultEditorSettings }; }
}