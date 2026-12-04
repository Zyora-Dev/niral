/**
 * Niral server — full-text search, from the database already there.
 *
 *   await search.index("posts", { id: 1, title: "...", body: "..." })
 *   const hits = await search("posts", "compiler reactivity")
 *
 * SQLite ships FTS5, so searching a project's own content needs no service,
 * no second datastore and no embedding model. The index is a table beside
 * the data, written in the same transaction, which is what keeps results
 * from drifting out of step with what the pages actually say.
 *
 * This is lexical search: it finds documents containing the words asked for,
 * ranked by BM25. It does not find synonyms or paraphrases. Saying so is more
 * useful than implying otherwise, because the failure is silent — a query
 * that finds nothing looks the same as a corpus that holds nothing.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const sqlite = () => process.getBuiltinModule("node:sqlite");

const MAX_QUERY = 500;
const MAX_RESULTS = 50;
const DEFAULT_LIMIT = 20;

/** The database holding the indexes, opened once. */
let database = null;
let databasePath = null;
const prepared = new Map();

/** A name that can be put into SQL without escaping, because it is checked. */
const NAME = /^[a-z][a-z0-9_]{0,62}$/i;

function requireName(name, what) {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new Error(`search: ${what} must be letters, digits and underscores, starting with a letter`);
  }
  return name;
}

function open() {
  if (database) return database;
  const { DatabaseSync } = sqlite();
  databasePath ??= join(process.env.NIRAL_DATA_DIR || "data", "search.db");
  // A project that has never written to data/ does not have one yet, and
  // "unable to open database file" is a poor way to learn that.
  mkdirSync(dirname(databasePath), { recursive: true });
  database = new DatabaseSync(databasePath);
  database.exec("PRAGMA journal_mode = WAL");
  return database;
}

/** The FTS table for one collection, created the first time it is used. */
function ensure(collection) {
  const name = requireName(collection, "a collection name");
  if (prepared.has(name)) return name;
  const db = open();
  // `id` is unindexed: it is how a hit is joined back to the real record, not
  // something anyone searches for.
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search_${name} USING fts5(id UNINDEXED, title, body, tokenize='porter unicode61')`);
  prepared.set(name, true);
  return name;
}

/**
 * The characters FTS5 reads as operators.
 *
 * A user typing `c++` or `"quoted"` means those literally. Passing them
 * through unquoted is a syntax error at best and a different search at worst,
 * so each term is quoted and the search stays lexical.
 */
function toMatchExpression(query) {
  const terms = String(query)
    .slice(0, MAX_QUERY)
    .split(/\s+/)
    .map(term => term.replace(/["']/g, "").trim())
    .filter(term => term.length > 0);
  if (terms.length === 0) return null;
  // Every term must appear: a search for two words that returns documents
  // containing either is rarely what was meant.
  return terms.map(term => `"${term}"`).join(" AND ");
}

/**
 * Search a collection.
 *
 * Returns the best matches with a snippet showing where the words were found,
 * because a result list without context makes the reader open each one to
 * find out whether it was worth opening.
 */
export async function search(collection, query, { limit = DEFAULT_LIMIT } = {}) {
  const name = ensure(collection);
  const expression = toMatchExpression(query);
  if (!expression) return [];

  const count = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_RESULTS);
  const db = open();
  try {
    const statement = db.prepare(
      `SELECT id, title, snippet(search_${name}, 2, '', '', '…', 24) AS snippet, bm25(search_${name}) AS score
       FROM search_${name} WHERE search_${name} MATCH ? ORDER BY score LIMIT ?`,
    );
    // bm25 returns a smaller number for a better match; invert it so callers
    // can sort and compare the way they expect.
    return statement.all(expression, count).map(row => ({
      id: row.id,
      title: row.title,
      snippet: row.snippet,
      score: -row.score,
    }));
  } catch (error) {
    // A malformed MATCH expression is a bad query, not a broken server.
    if (/fts5|syntax/i.test(String(error?.message))) return [];
    throw error;
  }
}

/**
 * Add or replace one document.
 *
 * Replacing rather than appending, because indexing the same record twice is
 * the common mistake and duplicate hits are worse than a slower write.
 */
search.index = async function index(collection, document) {
  const name = ensure(collection);
  if (!document || typeof document !== "object") throw new Error("search.index: a document is required");
  const id = String(document.id ?? "");
  if (!id) throw new Error("search.index: the document needs an id to be found again");

  const db = open();
  db.prepare(`DELETE FROM search_${name} WHERE id = ?`).run(id);
  db.prepare(`INSERT INTO search_${name} (id, title, body) VALUES (?, ?, ?)`).run(
    id,
    String(document.title ?? "").slice(0, 2000),
    String(document.body ?? document.text ?? "").slice(0, 200_000),
  );
  return { id, collection: name };
};

/** Index many documents in one transaction, for a rebuild or an import. */
search.indexAll = async function indexAll(collection, documents) {
  const name = ensure(collection);
  if (!Array.isArray(documents)) throw new Error("search.indexAll: an array of documents is required");
  const db = open();
  db.exec("BEGIN");
  try {
    for (const document of documents) await search.index(name, document);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { collection: name, indexed: documents.length };
};

/** Remove one document, when the record behind it is deleted. */
search.remove = async function remove(collection, id) {
  const name = ensure(collection);
  open().prepare(`DELETE FROM search_${name} WHERE id = ?`).run(String(id));
  return { id: String(id), collection: name };
};

/** Empty a collection, for a rebuild from scratch. */
search.clear = async function clear(collection) {
  const name = ensure(collection);
  open().exec(`DELETE FROM search_${name}`);
  return { collection: name, cleared: true };
};

/** How many documents are indexed. For doctor and tests. */
search.stats = function stats(collection) {
  const name = ensure(collection);
  const row = open().prepare(`SELECT count(*) AS n FROM search_${name}`).get();
  return { collection: name, documents: row?.n ?? 0 };
};

/** Point the index somewhere else. Tests use this; applications should not. */
search.configure = function configure({ path } = {}) {
  if (typeof path === "string" && path) {
    database?.close?.();
    database = null;
    prepared.clear();
    databasePath = path;
  }
};
