/**
 * A source scanner for the mistakes that should never ship.
 *
 * This is pattern matching, not program analysis. It reads text and reports
 * what looks wrong; it does not understand types, data flow or intent. It
 * will miss injection that passes through three functions, every authorization
 * flaw, and anything in a dependency.
 *
 * Its job is not to be clever. A model reading code finds more than these
 * patterns do, and is better at judging context — but a model can also be
 * distracted at turn thirty. This never is. It is the floor, not the ceiling:
 * the obvious things, caught every time, so attention is spent on the rest.
 *
 * Findings are evidence for a human to judge, never proof of a vulnerability
 * and never grounds for calling a project secure.
 */

const MAX_LINE = 400;
const MAX_FINDINGS = 120;

/** Severity order, most serious first, used for ranking and for the summary. */
export const SEVERITIES = ["critical", "high", "medium", "low"];

/**
 * A placeholder is not a leak.
 *
 * Example keys, documentation and obvious dummies outnumber real secrets in
 * most repositories, and reporting them is how a scanner teaches people to
 * ignore it.
 */
const PLACEHOLDER = /^(?:x{3,}|\.{3,}|<[^>]+>|\{\{?[^}]+\}?\}|\$\{[^}]*\}|%[sd]|changeme|placeholder|example|sample|dummy|test|fake|(?:your|my|insert|replace|enter)(?:[-_]\w+)*|todo|none|null|undefined|abc123|foo|bar|secret|password|key|token)$/i;

/** Entropy, as a rough signal that a string is random rather than a word. */
function entropy(value) {
  const counts = new Map();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    bits -= probability * Math.log2(probability);
  }
  return bits;
}

/** Does this look like a generated credential rather than prose? */
function looksRandom(value) {
  if (value.length < 16) return false;
  if (PLACEHOLDER.test(value)) return false;
  // A real key mixes classes and rarely spells words.
  if (/^[a-z]+$/i.test(value) || /^\d+$/.test(value)) return false;
  return entropy(value) >= 3.2;
}

/**
 * Blank out comments without moving anything.
 *
 * Replacing a comment with nothing shifts every line after it, so the reported
 * line no longer matches the file. Each character becomes a space, and
 * newlines are kept, so offsets and line numbers stay exact.
 */
function blank(match) {
  return match.replace(/[^\n]/g, " ");
}

function withoutComments(text, extension) {
  if (extension === ".py") return text.replace(/#[^\n]*/g, blank);
  if (extension === ".html") return text.replace(/<!--[\s\S]*?-->/g, blank);
  if (extension === ".css") return text.replace(/\/\*[\s\S]*?\*\//g, blank);
  return text
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (match, prefix) => prefix + blank(match.slice(prefix.length)));
}

/** The 1-based line a match falls on. */
function lineAt(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor++) {
    if (text[cursor] === "\n") line++;
  }
  return line;
}

function finding(rule, severity, message, text, index, fix) {
  const line = lineAt(text, index);
  const start = text.lastIndexOf("\n", index) + 1;
  let end = text.indexOf("\n", index);
  if (end === -1) end = text.length;
  return { rule, severity, message, line, evidence: text.slice(start, end).trim().slice(0, MAX_LINE), fix };
}

// --- Detectors ---------------------------------------------------------------
// Each takes the source and returns findings. They are separate so each can be
// tested, tuned and turned off on its own evidence.

const SECRET_PATTERNS = [
  [/\b(sk-[A-Za-z0-9_-]{20,})\b/g, "An OpenAI-style API key is written into the source."],
  [/\b(sk-ant-[A-Za-z0-9_-]{20,})\b/g, "An Anthropic API key is written into the source."],
  [/\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, "A GitHub token is written into the source."],
  [/\b(AKIA[0-9A-Z]{16})\b/g, "An AWS access key ID is written into the source."],
  [/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "A Slack token is written into the source."],
  [/-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g, "A private key is embedded in the source."],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:([^\s@/]{6,})@/gi, "A connection string carries a password."],
];

/** Credentials written into source, where they reach every reader of the repo. */
export function findSecrets(source, extension) {
  const text = withoutComments(source, extension);
  const results = [];
  for (const [pattern, message] of SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const captured = match[1] ?? match[0];
      // A password inside a URL is a leak whatever it looks like: `hunter2` is
      // as exposed as a random string, and entropy is the wrong question here.
      const isConnectionString = match[0].includes("://");
      if (match[1] && !isConnectionString && !looksRandom(captured) && !/PRIVATE KEY/.test(match[0])) continue;
      if (isConnectionString && PLACEHOLDER.test(captured)) continue;
      results.push(finding("secret", "critical", message, text, match.index,
        "Move it to an environment variable, then rotate the exposed credential: it is in the history even after you delete the line."));
    }
  }
  // Assignments that name a credential and hold something random.
  for (const match of text.matchAll(/\b(?:api[_-]?key|access[_-]?key|secret|password|passwd|token|auth|credential|private[_-]?key|key)\s*[:=]\s*["'`]([^"'`\n]{8,})["'`]/gi)) {
    const value = match[1];
    if (!looksRandom(value)) continue;
    if (/^process\.env|^import\.meta|^os\.environ|^\$\{/.test(value)) continue;
    results.push(finding("secret", "critical", "A credential is assigned a literal value rather than read from the environment.", text, match.index,
      "Read it from an environment variable, and rotate the exposed value."));
  }
  return results;
}

/** SQL built by joining strings, which is how injection arrives. */
export function findSqlInjection(source, extension) {
  const text = withoutComments(source, extension);
  const results = [];
  // A statement, not a word. `UPDATE` alone matches `update ?` and prose;
  // requiring the clause that always follows it is what separates SQL from
  // English. This misses exotic statements by design: a quiet scanner that is
  // right is worth more than a loud one that is not.
  const statement = String.raw`(?:SELECT\s+[\s\S]*?\sFROM\s|INSERT\s+INTO\s|UPDATE\s+\w+\s+SET\s|DELETE\s+FROM\s|DROP\s+(?:TABLE|DATABASE)\s|TRUNCATE\s+TABLE\s|ALTER\s+TABLE\s)`;
  // Template literal with an interpolation inside a statement.
  for (const match of text.matchAll(new RegExp(`\`[^\`]*${statement}[^\`]*\\$\\{[^}]+\\}[^\`]*\``, "gi"))) {
    results.push(finding("sql-injection", "critical", "A SQL statement interpolates a value directly into the query text.", text, match.index,
      "Use a parameterised query: pass the value as a parameter, never as part of the statement."));
  }
  // String concatenation into a statement.
  for (const match of text.matchAll(new RegExp(`["'][^"'\\n]*${statement}[^"'\\n]*["']\\s*\\+`, "gi"))) {
    results.push(finding("sql-injection", "critical", "A SQL statement is built by concatenating strings.", text, match.index,
      "Use a parameterised query rather than joining the value into the statement."));
  }
  // Python f-string and %-formatting.
  if (extension === ".py") {
    for (const match of text.matchAll(new RegExp(`f["'][^"'\\n]*${statement}[^"'\\n]*\\{`, "gi"))) {
      results.push(finding("sql-injection", "critical", "A SQL statement is built with an f-string.", text, match.index,
        "Pass parameters to execute() instead of formatting them into the statement."));
    }
  }
  return results;
}

/** Untrusted values written into the DOM as markup. */
export function findXss(source, extension) {
  const text = withoutComments(source, extension);
  const results = [];
  for (const match of text.matchAll(/\.(innerHTML|outerHTML)\s*=\s*([^;\n]+)/g)) {
    const assigned = match[2].trim();
    // A literal with no interpolation is author-controlled markup.
    if (/^["'][^"']*["']$/.test(assigned) || (/^`[^`]*`$/.test(assigned) && !assigned.includes("${"))) continue;
    results.push(finding("xss", "high", `A value is assigned to ${match[1]}, so any markup in it is executed.`, text, match.index,
      "Use textContent for text, or sanitise the markup before assigning it."));
  }
  for (const match of text.matchAll(/\bdocument\.write(?:ln)?\s*\(/g)) {
    results.push(finding("xss", "high", "document.write inserts its argument as markup.", text, match.index,
      "Build the node and set textContent instead."));
  }
  for (const match of text.matchAll(/dangerouslySetInnerHTML\s*=\s*\{\{/g)) {
    results.push(finding("xss", "high", "dangerouslySetInnerHTML renders raw markup.", text, match.index,
      "Render text as a child, or sanitise the markup first."));
  }
  for (const match of text.matchAll(/\bv-html\s*=/g)) {
    results.push(finding("xss", "high", "v-html renders raw markup.", text, match.index, "Use text interpolation, or sanitise first."));
  }
  return results;
}

/** Turning data into code. */
export function findCodeExecution(source, extension) {
  const text = withoutComments(source, extension);
  const results = [];
  for (const match of text.matchAll(/\beval\s*\(/g)) {
    results.push(finding("code-execution", "critical", "eval runs its argument as code.", text, match.index,
      "Parse the data instead: JSON.parse for JSON, a lookup table for a dispatch."));
  }
  for (const match of text.matchAll(/\bnew\s+Function\s*\(/g)) {
    results.push(finding("code-execution", "critical", "new Function compiles its argument as code.", text, match.index,
      "Use a lookup table or a parser rather than compiling a string."));
  }
  // A shell invocation carrying an interpolated value.
  for (const match of text.matchAll(/\b(?:exec|execSync|spawnSync?)\s*\(\s*[`"'][^`"']*\$\{[^}]+\}/g)) {
    results.push(finding("command-injection", "critical", "A shell command interpolates a value into the command line.", text, match.index,
      "Pass arguments as an array to spawn/execFile so no shell parses them."));
  }
  if (extension === ".py") {
    for (const match of text.matchAll(/\b(?:eval|exec)\s*\(|\bos\.system\s*\(|subprocess\.\w+\([^)]*shell\s*=\s*True/g)) {
      results.push(finding("code-execution", "critical", "Data is executed as code or passed through a shell.", text, match.index,
        "Pass an argument list without shell=True, and avoid eval/exec."));
    }
  }
  return results;
}

/** Algorithms too weak for the job they are doing. */
export function findWeakCrypto(source, extension) {
  const text = withoutComments(source, extension);
  const results = [];
  for (const match of text.matchAll(/createHash\s*\(\s*["'](md5|sha1)["']/gi)) {
    const nearby = text.slice(Math.max(0, match.index - 200), match.index + 200);
    const forPassword = /password|passwd|secret|credential/i.test(nearby);
    results.push(finding("weak-crypto", forPassword ? "critical" : "low",
      forPassword
        ? `${match[1].toUpperCase()} is being used on a password; it is not a password hash.`
        : `${match[1].toUpperCase()} is cryptographically broken; it is only safe for non-security checksums.`,
      text, match.index,
      forPassword ? "Use a password hash with a work factor: bcrypt, scrypt or argon2." : "Use SHA-256 or stronger where this is security-relevant."));
  }
  for (const match of text.matchAll(/Math\.random\s*\(\s*\)/g)) {
    const nearby = text.slice(Math.max(0, match.index - 200), match.index + 200);
    // Deliberately narrow: shuffling and jitter are the common honest uses, and
    // a bare `id` matches inside words like `items`. Only flag names that are
    // unambiguously security-relevant.
    if (!/\b(?:token|secret|password|passwd|nonce|salt|otp|csrf|session[_-]?id|api[_-]?key|private[_-]?key|verification|reset[_-]?code)\b/i.test(nearby)) continue;
    results.push(finding("weak-crypto", "high", "Math.random is predictable and must not generate anything secret.", text, match.index,
      "Use crypto.randomUUID() or crypto.randomBytes() for anything security-relevant."));
  }
  return results;
}

/** Data turned back into objects without checking what it is. */
export function findUnsafeDeserialization(source, extension) {
  const text = withoutComments(source, extension);
  const results = [];
  if (extension === ".py") {
    for (const match of text.matchAll(/\bpickle\.loads?\s*\(|\byaml\.load\s*\((?![^)]*Loader\s*=\s*yaml\.SafeLoader)/g)) {
      results.push(finding("unsafe-deserialization", "critical", "Deserialising untrusted data can execute code.", text, match.index,
        "Use json, or yaml.safe_load; never pickle data you did not produce."));
    }
  }
  for (const match of text.matchAll(/JSON\.parse\s*\(\s*(?:await\s+)?(?:req(?:uest)?\.body|req(?:uest)?\.query|req(?:uest)?\.params|decodeURIComponent|location\.|window\.name)/g)) {
    results.push(finding("unvalidated-input", "medium", "Request data is parsed without validating its shape.", text, match.index,
      "Validate the parsed value against a schema before using it."));
  }
  return results;
}

/** A query that reads or writes a record without any nearby ownership check. */
export function findMissingAuth(source, extension) {
  if (![".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".niral", ".nrs"].includes(extension)) return [];
  const text = withoutComments(source, extension);
  const results = [];
  // Only server-side handlers: a client-side query is a different problem.
  if (!/\b(?:export\s+(?:async\s+)?function|app\.(?:get|post|put|patch|delete)|router\.|<server>)/.test(text)) return results;
  const authSignals = /\b(?:auth|session|currentUser|userId|req\.user|locals\.user|isOwner|can[A-Z]|permission|requireLogin|verifyToken|getUser)\b/i;
  for (const match of text.matchAll(/\b(?:db|database|prisma|knex|sql|pool|client|supabase)\s*\.\s*(?:query|execute|raw|delete|update|insert|from)\s*\(/gi)) {
    const window_ = text.slice(Math.max(0, match.index - 600), match.index + 200);
    if (authSignals.test(window_)) continue;
    results.push(finding("missing-authorization", "medium",
      "A database call in a server handler has no visible authentication or ownership check nearby.",
      text, match.index,
      "Confirm who the caller is and that the record belongs to them before reading or writing it."));
  }
  return results;
}

const DETECTORS = [findSecrets, findSqlInjection, findXss, findCodeExecution, findWeakCrypto, findUnsafeDeserialization, findMissingAuth];

/**
 * Is this finding probably noise?
 *
 * Tests, fixtures, examples and documentation are where fake credentials and
 * deliberately bad code live. Reporting them is how a scanner trains people to
 * stop reading it.
 */
export function isLikelyFalsePositive(result, path) {
  const where = path.toLowerCase();
  if (/(?:^|\/)(?:test|tests|spec|__tests__|fixtures?|mocks?|examples?|samples?|docs?|node_modules|vendor|dist|build)(?:\/|$)/.test(where)) return true;
  if (/\.(?:test|spec|example|sample|fixture)\.[a-z]+$/.test(where)) return true;
  if (/\.(?:md|txt)$/.test(where) && result.severity !== "critical") return true;
  return false;
}

/** Rank by severity, then by position, so the worst is read first. */
export function severityOf(result) {
  const rank = SEVERITIES.indexOf(result.severity);
  return rank === -1 ? SEVERITIES.length : rank;
}

/** Group findings so a host reads a digest rather than a wall of text. */
export function summarize(results) {
  const counts = Object.fromEntries(SEVERITIES.map(level => [level, 0]));
  const files = new Set();
  for (const result of results) {
    counts[result.severity] = (counts[result.severity] ?? 0) + 1;
    if (result.file) files.add(result.file);
  }
  return { total: results.length, files: files.size, ...counts };
}

/**
 * Scan one file's text.
 *
 * `path` only decides which language-specific rules apply and whether the file
 * looks like a test; nothing is read from disk here.
 */
export function scanSource(text, path = "") {
  if (typeof text !== "string" || !text) return [];
  const extension = (path.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();
  const results = [];
  for (const detect of DETECTORS) {
    try { results.push(...detect(text, extension)); }
    catch { /* one bad pattern must not lose the other detectors' findings */ }
  }
  for (const result of results) result.file = path;
  // One line reported twice reads as two problems. A named-key pattern and the
  // generic assignment rule often match the same credential; keep the first,
  // which is the more specific of the two.
  const seen = new Set();
  const unique = results.filter(result => {
    const key = `${result.rule}:${result.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.sort((a, b) => severityOf(a) - severityOf(b) || a.line - b.line);
}
