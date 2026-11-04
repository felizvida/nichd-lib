import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import {
  abstractIndexStatus,
  nextAbstractDocuments,
  semanticNeighbors,
  upsertAbstractEmbedding,
  validateEmbedding,
} from "../server/semantic-index.mjs";

const vector = (position) => {
  const result = Array(3072).fill(0);
  result[position] = 1;
  return result;
};

test("abstract-first index includes eligible canonical works and reports title-only gaps", () => {
  const db = openDb(":memory:");
  try {
    db.prepare(
      "INSERT INTO works(id,title,abstract,authors,review_status) VALUES (?,?,?,?,?)",
    ).run("eligible", "Placenta", "Placental biology", "[]", "candidate");
    db.prepare(
      "INSERT INTO works(id,title,abstract,authors,review_status) VALUES (?,?,?,?,?)",
    ).run("title-only", "No abstract", "", "[]", "candidate");
    db.prepare(
      "INSERT INTO works(id,title,abstract,authors,review_status) VALUES (?,?,?,?,?)",
    ).run("excluded", "Excluded", "Has an abstract", "[]", "excluded");

    const status = abstractIndexStatus(db);
    assert.equal(status.eligible, 1);
    assert.equal(status.titleOnly, 1);
    assert.equal(status.indexed, 0);
    assert.deepEqual(
      nextAbstractDocuments(db, 10).map((row) => row.work_id),
      ["eligible"],
    );
  } finally {
    db.close();
  }
});

test("sqlite vector search returns cosine-ranked abstract documents", () => {
  const db = openDb(":memory:");
  try {
    for (const [id, title] of [
      ["a", "Placenta"],
      ["b", "Neurodevelopment"],
    ])
      db.prepare(
        "INSERT INTO works(id,title,abstract,authors) VALUES (?,?,?,?)",
      ).run(id, title, `${title} research`, "[]");
    const documents = nextAbstractDocuments(db, 10);
    upsertAbstractEmbedding(
      db,
      documents.find((row) => row.work_id === "a"),
      vector(0),
    );
    upsertAbstractEmbedding(
      db,
      documents.find((row) => row.work_id === "b"),
      vector(1),
    );

    assert.deepEqual(
      semanticNeighbors(db, vector(0), 2).map((row) => row.workId),
      ["a", "b"],
    );
    assert.equal(abstractIndexStatus(db).complete, true);
  } finally {
    db.close();
  }
});

test("changed title or abstract invalidates its semantic vector", () => {
  const db = openDb(":memory:");
  try {
    const first = {
      sourceId: "1",
      title: "Initial title",
      abstract: "Initial abstract",
      authors: [],
    };
    const { id } = upsertWork(db, first, "test");
    upsertAbstractEmbedding(db, nextAbstractDocuments(db, 1)[0], vector(0));
    assert.equal(abstractIndexStatus(db).indexed, 1);

    upsertWork(
      db,
      { ...first, title: "Updated title", abstract: "Updated abstract" },
      "test",
    );
    assert.equal(abstractIndexStatus(db).indexed, 0);
    assert.equal(nextAbstractDocuments(db, 1)[0].work_id, id);
  } finally {
    db.close();
  }
});

test("invalid and wrong-dimension vectors are rejected before storage", () => {
  assert.throws(() => validateEmbedding([1, 0]), /3072 dimensions/);
  const invalid = vector(0);
  invalid[4] = Number.NaN;
  assert.throws(() => validateEmbedding(invalid), /not finite/);
  assert.throws(() => validateEmbedding(Array(3072).fill(0)), /invalid norm/);
});
