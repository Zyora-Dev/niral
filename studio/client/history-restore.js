export function restoreHunks(current, snapshot, changes) {
  const original = current.split(/\r\n|\r|\n/);
  const modified = snapshot.split(/\r\n|\r|\n/);
  const eol = current.match(/\r\n|\r|\n/)?.[0] || snapshot.match(/\r\n|\r|\n/)?.[0] || "\n";
  for (const change of [...changes].sort((left, right) => right.originalStartLineNumber - left.originalStartLineNumber)) {
    const start = change.originalEndLineNumber === 0 ? change.originalStartLineNumber : change.originalStartLineNumber - 1;
    const count = change.originalEndLineNumber === 0 ? 0 : change.originalEndLineNumber - start;
    const replacement = change.modifiedEndLineNumber === 0 ? [] : modified.slice(change.modifiedStartLineNumber - 1, change.modifiedEndLineNumber);
    original.splice(start, count, ...replacement);
  }
  return original.join(eol);
}