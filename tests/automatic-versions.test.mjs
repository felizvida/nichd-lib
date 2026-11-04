import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { syncFamilies, syncFamilyForRecord } from "../server/knowledge.mjs";
import {
  buildAutomaticVersionPlan,
  distinctTitleEvidence,
  duplicateReviewClue,
} from "../server/automatic-versions.mjs";
import {
  loadPublicationContext,
  publicationKind,
} from "../server/publication-stage.mjs";
const authors = [
  { name: "Jane Researcher" },
  { name: "John Investigator" },
  { name: "Anne Scientist" },
];
const abstract =
  "We investigated selective membrane transport in human neural cells using independent preparations and matched control samples. Quantitative imaging identified reproducible changes in intracellular distribution following selective channel inhibition. Measurements of ionic flux and cell integrity confirmed the mechanism across distinct experimental conditions. The findings support a specific contribution of membrane transport to neuronal vulnerability and establish an experimental framework for subsequent mechanistic analysis.";
const base = {
  title: "Selective membrane transport controls neuronal vulnerability",
  authors,
  abstract,
  journal: "Journal of Research",
  type: "article",
  published: "2025-01-01",
};
function work(db, doi, extra = {}) {
  const result = upsertWork(db, { ...base, doi, ...extra }, "fixture");
  return db.prepare("SELECT * FROM works WHERE id=?").get(result.id);
}
test("review clues identify the blocker and targeted evidence", () => {
  const a = { ...base, authors: JSON.stringify(authors), id: "a" },
    b = { ...base, authors: JSON.stringify(authors), id: "b" };
  const context = new Map([
    ["a", { types: ["Retracted Publication"], relations: [] }],
  ]);
  assert.match(duplicateReviewClue(a, b, context).blocker, /retracted/);
  assert.match(
    duplicateReviewClue(a, b, context).reviewHint,
    /republication notice/,
  );
  assert.match(
    duplicateReviewClue({ ...a, abstract: "" }, b, new Map()).blocker,
    /too short/,
  );
  assert.match(
    duplicateReviewClue(a, b, new Map()).reviewHint,
    /cohort or trial/,
  );
});
function claim(db, w, field, value) {
  db.prepare("INSERT INTO paper_metadata_fields VALUES (?,?,?,?,?)").run(
    w.id,
    field,
    JSON.stringify(value),
    "pubmed",
    null,
  );
}
const canonical = (db, w) =>
  db
    .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
    .get(w.id).canonical_work_id;
test("full preprint outranks a later poster/abstract even when mislabeled article", () => {
  const db = openDb(":memory:");
  try {
    const p = work(db, "10.1101/pre", { type: "preprint", journal: "bioRxiv" });
    const poster = work(db, "10.1234/poster", {
      published: "2026-01-01",
      raw: {
        relation: {
          "is-version-of": [{ "id-type": "doi", id: "10.1101/pre" }],
        },
      },
    });
    claim(db, poster, "publication_types", { pubType: ["Abstract"] });
    syncFamilies(db);
    assert.equal(canonical(db, poster), p.id);
    syncFamilyForRecord(db, poster.id);
    assert.equal(canonical(db, poster), p.id);
    const final = work(db, "10.1234/final", { published: "2025-06-01" });
    syncFamilies(db);
    assert.equal(canonical(db, poster), final.id);
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 3);
  } finally {
    db.close();
  }
});
test("published corrections attach through source PMID and cannot replace the article", () => {
  const db = openDb(":memory:");
  try {
    const primary = work(db, "10.1234/main", { pmid: "12345" });
    const notice = work(db, "10.1234/erratum", {
      title: "Author Correction: " + base.title,
      abstract: "",
      published: "2026-01-01",
    });
    claim(db, notice, "publication_types", {
      PublicationType: { "#text": "Published Erratum" },
    });
    claim(db, notice, "corrections", {
      CommentsCorrections: {
        "@_RefType": "ErratumFor",
        PMID: { "#text": "12345" },
      },
    });
    syncFamilies(db);
    assert.equal(canonical(db, notice), primary.id);
    assert.equal(publicationKind(notice, loadPublicationContext(db)), "notice");
  } finally {
    db.close();
  }
});
test("same title does not merge different annual items, numbered parts or disease types", () => {
  const db = openDb(":memory:");
  try {
    for (const [left, right] of [
      ["The important advances of 2017", "The important advances of 2018"],
      ["Research methods part 1", "Research methods part 2"],
      [
        "Multiple Endocrine Neoplasia Type 4",
        "Multiple Endocrine Neoplasia Type 5",
      ],
    ]) {
      assert.ok(distinctTitleEvidence({ title: left }, { title: right }));
    }
    assert.equal(
      distinctTitleEvidence(
        { title: "Disease type I" },
        { title: "Disease type 1" },
      ),
      null,
    );
    const a = work(db, "10.1234/annual1", {
        title: "The important advances of 2017",
      }),
      b = work(db, "10.1234/annual2", {
        title: "The important advances of 2018",
      });
    const [x, y] = [a.id, b.id].sort();
    db.prepare("INSERT INTO duplicate_candidates VALUES (?,?,?,'review')").run(
      x,
      y,
      "fixture",
    );
    syncFamilies(db);
    assert.notEqual(canonical(db, a), canonical(db, b));
    assert.equal(
      db.prepare("SELECT status FROM duplicate_candidates").get().status,
      "auto_distinct",
    );
    db.prepare("UPDATE works SET title=? WHERE id=?").run(
      "The important advances of 2017",
      b.id,
    );
    syncFamilies(db);
    assert.equal(canonical(db, a), canonical(db, b));
  } finally {
    db.close();
  }
});
test("manual rejected relationship cannot be bypassed through a third identical manifestation", () => {
  const db = openDb(":memory:");
  try {
    const a = work(db, "10.1234/a"),
      b = work(db, "10.1234/b"),
      c = work(db, "10.1234/c");
    db.prepare(
      "INSERT INTO family_reviews VALUES (?,?,'rejected','Distinct studies',CURRENT_TIMESTAMP)",
    ).run(a.id, b.id);
    syncFamilies(db);
    assert.notEqual(canonical(db, a), canonical(db, b));
    assert.ok([canonical(db, a), canonical(db, b)].includes(canonical(db, c)));
  } finally {
    db.close();
  }
});
test("preprints without abstracts can match using specific title and full author/venue evidence", () => {
  const db = openDb(":memory:");
  try {
    const a = work(db, "10.1101/one", {
      type: "preprint",
      journal: "bioRxiv",
      abstract: "",
    });
    const b = work(db, "10.21203/two", {
      type: "preprint",
      journal: "Research Square",
      abstract: "",
    });
    assert.equal(buildAutomaticVersionPlan(db).links.length, 1);
    syncFamilies(db);
    assert.equal(canonical(db, a), canonical(db, b));
  } finally {
    db.close();
  }
});
test("retracted records and distinct commentaries never enter identical-abstract heuristics", () => {
  const db = openDb(":memory:");
  try {
    const a = work(db, "10.1234/old"),
      b = work(db, "10.1234/new");
    claim(db, a, "publication_types", {
      PublicationType: { "#text": "Retracted Publication" },
    });
    assert.equal(buildAutomaticVersionPlan(db).links.length, 0);
    claim(db, b, "corrections", {
      CommentsCorrections: {
        "@_RefType": "CommentOn",
        PMID: { "#text": "123" },
      },
    });
    const p = buildAutomaticVersionPlan(db);
    assert.equal(p.links.length, 0);
    assert.equal(p.distinct.length, 1);
  } finally {
    db.close();
  }
});
test("two corrections with the same source primary PMID group even when primary is absent", () => {
  const db = openDb(":memory:");
  try {
    const a = work(db, "10.1234/correction1", {
      title: "Author Correction: " + base.title,
      abstract: "",
    });
    const b = work(db, "10.1234/correction2", {
      title: a.title,
      abstract: "",
      published: "2026-01-01",
    });
    for (const w of [a, b])
      claim(db, w, "corrections", {
        CommentsCorrections: {
          "@_RefType": "ErratumFor",
          PMID: { "#text": "999" },
        },
      });
    syncFamilies(db);
    assert.equal(canonical(db, a), canonical(db, b));
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
  } finally {
    db.close();
  }
});
test("numbered parts are automatically kept distinct even without sufficient author overlap", () => {
  const db = openDb(":memory:");
  try {
    work(db, "10.1234/part1", {
      title: "Specialized clinical research methods Part 1",
      authors: [{ name: "Jane One" }],
    });
    work(db, "10.1234/part2", {
      title: "Specialized clinical research methods Part 2",
      authors: [{ name: "Anne Two" }],
    });
    assert.equal(buildAutomaticVersionPlan(db).distinct.length, 1);
  } finally {
    db.close();
  }
});
test("separate review publications do not require duplicate review just because titles match", () => {
  const db = openDb(":memory:");
  try {
    const a = work(db, "10.1234/review1", {
      title: "A common clinical research review topic",
      abstract: "",
      published: "2003-01-01",
    });
    const b = work(db, "10.5678/review2", {
      title: a.title,
      journal: "Another Journal",
      published: "2005-01-01",
    });
    for (const w of [a, b])
      claim(db, w, "publication_types", {
        PublicationType: { "#text": "Review" },
      });
    const p = buildAutomaticVersionPlan(db);
    assert.equal(p.distinct.length, 1);
    assert.equal(p.links.length, 0);
  } finally {
    db.close();
  }
});
test("the same named short protocol can group across manuals, but different protocols cannot", () => {
  const db = openDb(":memory:");
  try {
    const a = work(db, "10.1002/0471141111.mb001", {
      journal: "Current protocols in molecular biology",
    });
    const b = work(db, "10.1002/0471142222.ps002", {
      journal: "Current protocols in protein science",
      abstract: abstract.replace("Quantitative imaging", "Detailed imaging"),
    });
    syncFamilies(db);
    assert.equal(canonical(db, a), canonical(db, b));
    const c = work(db, "10.1002/0471143333.cb003", {
      title: "A different biochemical protocol",
      journal: "Current protocols in cell biology",
    });
    syncFamilies(db);
    assert.notEqual(canonical(db, a), canonical(db, c));
  } finally {
    db.close();
  }
});
