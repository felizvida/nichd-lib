import { dbRevision } from "./db.mjs";

// Literal keyword matching for the Library listing, analytics filter and the
// literal search mode. Title and abstract go through the FTS5 abstract passage
// index and author names through the FTS5 author-name index, each as one quoted
// phrase with a prefix on the last word, which keeps the former substring
// search's word-order semantics while reading indexes instead of every row.
// Manifestations without an indexed abstract passage fall back to LIKE on
// their own title and abstract; that list is computed once per database
// revision, so with complete coverage the fallback costs nothing per query.

// A phrase query FTS5 cannot misread: words only, each quoted; null when the
// text holds no indexable word.
export function ftsPhrase(text) {
  const words = String(text || "").match(/[\p{L}\p{N}]+/gu);
  if (!words) return null;
  return `"${words.join(" ")}"*`;
}

const likePattern = (text) => `%${String(text).replace(/[\\%_]/g, "\\$&")}%`;

const unindexedCache = new WeakMap();
// Work ids with no abstract passage, as a JSON array, per revision.
export function unindexedWorkIds(db) {
  const revision = dbRevision(db);
  const cached = unindexedCache.get(db);
  if (cached?.revision === revision) return cached.ids;
  const ids = JSON.stringify(
    db
      .prepare(
        "SELECT w.id FROM works w WHERE NOT EXISTS(SELECT 1 FROM passages x WHERE x.work_id=w.id AND x.source='abstract')",
      )
      .all()
      .map((r) => r.id),
  );
  unindexedCache.set(db, { revision, ids });
  return ids;
}

// SQL for a WHERE clause over `works w`: the work's own title, abstract or
// author names match, or a linked manifestation's do. Evaluated as one set.
// Excluded manifestations never qualify a family entry.
export function keywordClause(db, text) {
  const like = likePattern(text),
    phrase = ftsPhrase(text);
  if (!phrase)
    return {
      sql: "(w.title LIKE ? ESCAPE '\\' OR w.abstract LIKE ? ESCAPE '\\' OR w.authors LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM paper_families f JOIN works v ON v.id=f.work_id WHERE f.canonical_work_id=w.id AND v.review_status!='excluded' AND (v.title LIKE ? ESCAPE '\\' OR v.abstract LIKE ? ESCAPE '\\' OR v.authors LIKE ? ESCAPE '\\')))",
      params: [like, like, like, like, like, like],
    };
  const unindexed = unindexedWorkIds(db);
  const own = [
    "SELECT v.id FROM passage_search s JOIN passages p ON p.id=s.id JOIN works v ON v.id=p.work_id WHERE passage_search MATCH ? AND p.source='abstract' AND v.review_status!='excluded'",
    "SELECT v.id FROM author_search s JOIN works v ON v.id=s.work_id WHERE author_search MATCH ? AND v.review_status!='excluded'",
  ];
  const params = [phrase, phrase];
  if (unindexed !== "[]") {
    own.push(
      "SELECT v.id FROM works v WHERE v.id IN (SELECT value FROM json_each(?)) AND v.review_status!='excluded' AND (v.title LIKE ? ESCAPE '\\' OR v.abstract LIKE ? ESCAPE '\\')",
    );
    params.push(unindexed, like, like);
  }
  return {
    sql: `w.id IN (WITH own AS (${own.join(" UNION ")}) SELECT id FROM own UNION SELECT f.canonical_work_id FROM paper_families f JOIN own ON own.id=f.work_id)`,
    params,
  };
}
