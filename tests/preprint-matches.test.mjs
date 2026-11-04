import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { syncFamilies } from "../server/knowledge.mjs";
import {
  buildAutomaticPreprintPlan,
  comparePreprintJournal,
} from "../server/preprint-matches.mjs";

const abstract = `Membrane transport supports the development of neural tissue and regulates local cellular signaling. We measured the diffusion properties of water across intact biological membranes using quantitative magnetic resonance imaging. Multiple experimental conditions tested the contribution of lipid composition temperature and extracellular ionic strength. The resulting observations were compared with predictions from a physical model of passive exchange. We found consistent relationships between membrane structure and transport kinetics across independent preparations. Control experiments excluded major contributions from active pumps under these conditions. These results provide a mechanistic explanation for variations in tissue relaxation measurements and establish a framework for future studies of cellular organization. Additional validation will assess the generality of this framework in living organisms.`;
const authors = [
  { name: "Parker J Example", affiliations: ["NICHD, NIH"] },
  { name: "Jane Author", affiliations: ["External University"] },
];
const pre = {
  type: "preprint",
  journal: "bioRxiv",
  title: "Passive membrane transport and neural tissue relaxation",
  published: "2025-01-01",
  abstract,
  authors: JSON.stringify(authors),
};
const journal = {
  ...pre,
  type: "article",
  journal: "Journal of Example Research",
  published: "2026-01-01",
  authors: JSON.stringify([{ name: "Example PJ" }, { name: "Author J" }]),
};

test("near-identical abstracts, later journal date and corroborating authors qualify automatically", () => {
  const match = comparePreprintJournal(pre, {
    ...journal,
    abstract: abstract.replace(
      "local cellular signaling",
      "local intercellular signaling",
    ),
  });
  assert.ok(match.abstractSimilarity >= 0.9);
  assert.equal(match.sharedAuthors, 2);
  assert.equal(
    comparePreprintJournal(pre, { ...journal, published: "2024-01-01" }),
    null,
  );
  assert.equal(
    comparePreprintJournal(
      { ...pre, published: "2026" },
      { ...journal, published: "2026-01" },
    ),
    null,
  );
  assert.equal(
    comparePreprintJournal(pre, {
      ...journal,
      authors: JSON.stringify([{ name: "Different Person" }]),
    }),
    null,
  );
  assert.equal(
    comparePreprintJournal(
      { ...pre, title: pre.title + " gene 12" },
      { ...journal, title: journal.title + " gene 13" },
    ),
    null,
  );
  assert.equal(
    comparePreprintJournal(
      { ...pre, abstract: "A short generic abstract." },
      { ...journal, abstract: "A short generic abstract." },
    ),
    null,
  );
  assert.equal(
    comparePreprintJournal(pre, {
      ...journal,
      abstract: "Independent studies of another biological process. ".repeat(
        30,
      ),
    }),
    null,
  );
  assert.equal(
    comparePreprintJournal(pre, { ...journal, type: "book-chapter" }),
    null,
  );
  assert.equal(
    comparePreprintJournal(pre, { ...journal, journal: "Research square" }),
    null,
  );
  assert.ok(
    comparePreprintJournal(
      { ...pre, type: "article", journal: "Research square" },
      journal,
    ),
  );
});

function fixture(db, suffix = "") {
  const p = upsertWork(
    db,
    { ...pre, doi: `10.1101/pre${suffix}`, authors },
    "biorxiv",
  );
  const j = upsertWork(
    db,
    { ...journal, doi: `10.1234/journal${suffix}`, authors },
    "pubmed",
  );
  return { p, j };
}
test("automatic version linking hides the preprint, resolves its review entry, preserves authors and revalidates metadata", () => {
  const db = openDb(":memory:");
  try {
    const { p, j } = fixture(db);
    const [left, right] = [p.id, j.id].sort();
    db.prepare("INSERT INTO duplicate_candidates VALUES (?,?,?,'review')").run(
      left,
      right,
      "Fixture",
    );
    assert.equal(buildAutomaticPreprintPlan(db).plan.length, 1);
    syncFamilies(db);
    assert.equal(
      db
        .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
        .get(p.id).canonical_work_id,
      j.id,
    );
    assert.equal(
      db.prepare("SELECT status FROM duplicate_candidates").get().status,
      "auto_resolved",
    );
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM authorships").get().n, 4);
    assert.equal(
      db.prepare("SELECT count(*) n FROM family_reviews").get().n,
      0,
    );
    assert.equal(syncFamilies(db).automaticPreprintLinks, 1);
    db.prepare("UPDATE works SET abstract=? WHERE id=?").run(
      "A completely different scientific investigation. ".repeat(30),
      j.id,
    );
    syncFamilies(db);
    assert.equal(
      db.prepare("SELECT status FROM automatic_preprint_links").get().status,
      "stale",
    );
    assert.notEqual(
      db
        .prepare("SELECT family_id FROM paper_families WHERE work_id=?")
        .get(p.id).family_id,
      db
        .prepare("SELECT family_id FROM paper_families WHERE work_id=?")
        .get(j.id).family_id,
    );
    assert.equal(
      db.prepare("SELECT status FROM duplicate_candidates").get().status,
      "review",
    );
  } finally {
    db.close();
  }
});
test("curator rejections are honored and identical parallel journal manifestations can form one family", () => {
  const db = openDb(":memory:");
  try {
    const { p, j } = fixture(db);
    db.prepare(
      "INSERT INTO family_reviews VALUES (?,?,'rejected',?,CURRENT_TIMESTAMP)",
    ).run(p.id, j.id, "Curator established distinct studies");
    assert.equal(buildAutomaticPreprintPlan(db).plan.length, 0);
    db.prepare("DELETE FROM family_reviews").run();
    upsertWork(db, { ...journal, doi: "10.1234/another", authors }, "pubmed");
    const result = buildAutomaticPreprintPlan(db);
    assert.equal(result.plan.length, 0);
    assert.equal(result.ambiguous.length, 1);
    syncFamilies(db);
    assert.notEqual(
      db
        .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
        .get(p.id).canonical_work_id,
      p.id,
    );
  } finally {
    db.close();
  }
});
