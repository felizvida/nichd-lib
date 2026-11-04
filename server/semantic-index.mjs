import { digest, cleanText } from "./metadata-utils.mjs";

export const ABSTRACT_INDEX_SCHEMA = "abstract-v1";
export const ABSTRACT_INDEX_DIMENSIONS = 3072;
export const abstractIndexModel = () =>
  process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-large";

const eligibleWhere = `w.review_status!='excluded'
  AND trim(coalesce(w.abstract,''))!=''
  AND (f.work_id IS NULL OR f.canonical_work_id=w.id)`;

export function abstractDocument(row) {
  return [cleanText(row.title), cleanText(row.abstract)]
    .filter(Boolean)
    .join("\n\n");
}

export function initSemanticIndex(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS semantic_documents(
      id INTEGER PRIMARY KEY,
      work_id TEXT NOT NULL UNIQUE REFERENCES works(id),
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      schema_version TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS semantic_index_runs(
      id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      schema_version TEXT NOT NULL,
      status TEXT NOT NULL,
      eligible_count INTEGER NOT NULL DEFAULT 0,
      indexed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS semantic_documents_work ON semantic_documents(work_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS semantic_vectors_v1 USING vec0(
      embedding float[3072] distance_metric=cosine
    );
  `);
}

function removeDocument(db, workId) {
  const existing = db
    .prepare("SELECT id FROM semantic_documents WHERE work_id=?")
    .get(workId);
  if (!existing) return false;
  db.prepare("DELETE FROM semantic_vectors_v1 WHERE rowid=?").run(existing.id);
  db.prepare("DELETE FROM semantic_documents WHERE id=?").run(existing.id);
  return true;
}

export function invalidateSemanticDocument(db, workId) {
  return removeDocument(db, workId);
}

export function abstractIndexStatus(db) {
  const model = abstractIndexModel();
  const eligible = Number(
    db
      .prepare(
        `SELECT count(*) n FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE ${eligibleWhere}`,
      )
      .get().n,
  );
  const titleOnly = Number(
    db
      .prepare(
        `SELECT count(*) n FROM works w LEFT JOIN paper_families f ON f.work_id=w.id
         WHERE w.review_status!='excluded' AND trim(coalesce(w.abstract,''))=''
           AND (f.work_id IS NULL OR f.canonical_work_id=w.id)`,
      )
      .get().n,
  );
  const indexed = Number(
    db
      .prepare(
        `SELECT count(*) n FROM semantic_documents d
         JOIN works w ON w.id=d.work_id
         LEFT JOIN paper_families f ON f.work_id=w.id
         WHERE ${eligibleWhere} AND d.model=? AND d.dimensions=? AND d.schema_version=?`,
      )
      .get(model, ABSTRACT_INDEX_DIMENSIONS, ABSTRACT_INDEX_SCHEMA).n,
  );
  const stored = Number(
    db.prepare("SELECT count(*) n FROM semantic_documents").get().n,
  );
  const characters = Number(
    db
      .prepare(
        `SELECT coalesce(sum(length(trim(w.title))+2+length(trim(w.abstract))),0) n
         FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE ${eligibleWhere}`,
      )
      .get().n,
  );
  const lastRun = db
    .prepare(
      "SELECT status,indexed_count,failed_count,started_at,updated_at,error FROM semantic_index_runs ORDER BY started_at DESC LIMIT 1",
    )
    .get();
  return {
    stage: "title-and-abstract",
    schemaVersion: ABSTRACT_INDEX_SCHEMA,
    model,
    dimensions: ABSTRACT_INDEX_DIMENSIONS,
    eligible,
    indexed,
    remaining: Math.max(0, eligible - indexed),
    titleOnly,
    stale: Math.max(0, stored - indexed),
    estimatedInputCharacters: characters,
    estimatedInputTokens: Math.ceil(characters / 4),
    estimatedVectorBytes: eligible * ABSTRACT_INDEX_DIMENSIONS * 4,
    ready: indexed > 0,
    complete: eligible > 0 && indexed === eligible,
    lastRun: lastRun || null,
  };
}

export function nextAbstractDocuments(db, limit = 32) {
  const model = abstractIndexModel();
  return db
    .prepare(
      `SELECT w.id work_id,w.title,w.abstract
       FROM works w
       LEFT JOIN paper_families f ON f.work_id=w.id
       LEFT JOIN semantic_documents d ON d.work_id=w.id
         AND d.model=? AND d.dimensions=? AND d.schema_version=?
       WHERE ${eligibleWhere} AND d.id IS NULL
       ORDER BY w.id LIMIT ?`,
    )
    .all(
      model,
      ABSTRACT_INDEX_DIMENSIONS,
      ABSTRACT_INDEX_SCHEMA,
      Math.max(1, Math.min(Number(limit) || 32, 128)),
    )
    .map((row) => {
      const text = abstractDocument(row);
      return { ...row, text, sourceHash: digest(text) };
    });
}

export function validateEmbedding(vector) {
  if (!Array.isArray(vector) || vector.length !== ABSTRACT_INDEX_DIMENSIONS)
    throw new Error(
      `Embedding must contain ${ABSTRACT_INDEX_DIMENSIONS} dimensions`,
    );
  let normSquared = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error("Embedding is not finite");
    normSquared += value * value;
  }
  if (!Number.isFinite(normSquared) || normSquared < 1e-12)
    throw new Error("Embedding has an invalid norm");
  return new Uint8Array(new Float32Array(vector).buffer);
}

export function upsertAbstractEmbedding(db, document, vector) {
  const model = abstractIndexModel();
  const bytes = validateEmbedding(vector);
  db.exec("BEGIN IMMEDIATE");
  try {
    removeDocument(db, document.work_id);
    const result = db
      .prepare(
        `INSERT INTO semantic_documents(work_id,model,dimensions,schema_version,source_hash,indexed_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(
        document.work_id,
        model,
        ABSTRACT_INDEX_DIMENSIONS,
        ABSTRACT_INDEX_SCHEMA,
        document.sourceHash,
        new Date().toISOString(),
      );
    db.prepare(
      "INSERT INTO semantic_vectors_v1(rowid,embedding) VALUES (?,?)",
    ).run(BigInt(result.lastInsertRowid), bytes);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function pruneSemanticIndex(db) {
  const model = abstractIndexModel();
  const stale = db
    .prepare(
      `SELECT d.work_id FROM semantic_documents d
       LEFT JOIN works w ON w.id=d.work_id
       LEFT JOIN paper_families f ON f.work_id=w.id
       WHERE w.id IS NULL OR w.review_status='excluded' OR trim(coalesce(w.abstract,''))=''
         OR (f.work_id IS NOT NULL AND f.canonical_work_id!=w.id)
         OR d.model!=? OR d.dimensions!=? OR d.schema_version!=?`,
    )
    .all(model, ABSTRACT_INDEX_DIMENSIONS, ABSTRACT_INDEX_SCHEMA);
  for (const row of stale) removeDocument(db, row.work_id);
  return stale.length;
}

export function semanticNeighbors(db, vector, limit = 30) {
  const model = abstractIndexModel();
  const bytes = validateEmbedding(vector);
  return db
    .prepare(
      `SELECT d.work_id,v.distance
       FROM semantic_vectors_v1 v
       JOIN semantic_documents d ON d.id=v.rowid
       JOIN works w ON w.id=d.work_id
       LEFT JOIN paper_families f ON f.work_id=w.id
       WHERE v.embedding MATCH ? AND k=?
         AND ${eligibleWhere}
         AND d.model=? AND d.dimensions=? AND d.schema_version=?
       ORDER BY v.distance`,
    )
    .all(
      bytes,
      Math.max(1, Math.min(Number(limit) || 30, 100)),
      model,
      ABSTRACT_INDEX_DIMENSIONS,
      ABSTRACT_INDEX_SCHEMA,
    )
    .map((row) => ({
      workId: row.work_id,
      score: 1 - Number(row.distance),
      passageId: `${row.work_id}:abstract:0`,
    }));
}
