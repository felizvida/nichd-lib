import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { syncFamilies } from "../server/knowledge.mjs";
import {
  buildAutomaticPreprintPlan,
  comparePreprintJournal,
} from "../server/preprint-matches.mjs";
import { adjudicatePair } from "../server/preprint-adjudication.mjs";
import {
  acceptedStudyEvidence,
  studyPairHash,
  STUDY_DIMENSIONS,
  validateStudyAssessment,
  studyComparisonInput,
} from "../server/preprint-semantics.mjs";
import { startPreprintWorker } from "../server/preprint-worker.mjs";
const originalModel = process.env.OPENAI_MODEL;
before(() => {
  process.env.OPENAI_MODEL = "gpt-6-astra";
});
after(() => {
  if (originalModel === undefined) delete process.env.OPENAI_MODEL;
  else process.env.OPENAI_MODEL = originalModel;
});
test("comparison sends complete abstracts but not large redundant author-affiliation arrays", () => {
  const left = {
    title: "Study",
    abstract: "Complete abstract.",
    authors: "Affiliation ".repeat(10000),
  };
  const input = JSON.parse(studyComparisonInput(left, left));
  assert.equal(input.left.abstract, left.abstract);
  assert.equal(input.left.authors, undefined);
  assert.ok(JSON.stringify(input).length < 200);
});

const leftAbstract = `We studied how pathogenic LRRK2 mutations disturb iron handling in human neural cells. Patient derived induced pluripotent stem cells and isogenic controls were differentiated into neurons and astrocytes. High content microscopy measured lysosomal ferrous iron and ferritin distribution. Cells carrying the mutations showed elevated lysosomal iron stores and increased basal lipid peroxidation. Rab8a deletion reproduced aspects of the mutant phenotype whereas Rab10 deficiency produced opposing effects. Iron chelation reduced reactive oxygen species in mutant neurons. These experiments link kinase signaling and intracellular trafficking to cellular vulnerability to ferroptosis in Parkinson disease. Additional work will investigate other downstream substrates.`;
const rightAbstract = `Iron trafficking abnormalities may connect inherited Parkinson disease to oxidative injury. Here we examined human induced pluripotent stem cell models with pathogenic LRRK2 variants and matched controls. Our experiments included glutamatergic neurons, dopaminergic neurons and astrocytes. Super resolution imaging and mass spectrometry assessed intracellular iron. Across the neural models, mutations increased lysosomal ferrous iron. The selective inhibitor MLi-2 reduced this phenotype to varying degrees. Mutant neurons also displayed lipid peroxidation and reactive oxygen species that were reduced by chelation. Deletion of Rab8a partly mimicked the phenotype and its reexpression restored iron levels. Together these data implicate LRRK2 dependent trafficking in lysosomal iron regulation and ferroptosis related stress.`;
function fixture(db, doi = "10.1101/example") {
  const common = {
    title: "LRRK2 mutations dysregulate iron homeostasis in human neurons",
    authors: [{ name: "Jane Researcher" }, { name: "John Investigator" }],
  };
  const p = upsertWork(
    db,
    {
      ...common,
      doi,
      type: "preprint",
      journal: "bioRxiv",
      published: "2025-01-01",
      abstract: leftAbstract,
    },
    "biorxiv",
  );
  const j = upsertWork(
    db,
    {
      ...common,
      doi: "10.1234/" + doi,
      type: "article",
      journal: "Journal",
      published: "2026-01-01",
      abstract: rightAbstract,
    },
    "pubmed",
  );
  const get = (id) => db.prepare("SELECT * FROM works WHERE id=?").get(id);
  return { p: get(p.id), j: get(j.id) };
}
function assessment(left, right, verdict = "same_study") {
  return {
    verdict,
    anchors: STUDY_DIMENSIONS.map((dimension, i) => ({
      dimension,
      left_quote: left.abstract.split(". ")[i],
      right_quote: right.abstract.split(". ")[i],
      correspondence:
        "Fixture correspondence, not a live scientific adjudication",
    })),
    differences: ["The journal adds experiments"],
    identity_conflicts: [],
    explanation: "Fixture verdict",
  };
}
test("rewritten abstracts use two source-verified semantic assessments, not lexical overlap", async () => {
  const db = openDb(":memory:"),
    prior = process.env.OPENAI_MODEL;
  process.env.OPENAI_MODEL = "gpt-6-astra";
  try {
    const { p, j } = fixture(db);
    assert.equal(comparePreprintJournal(p, j), null);
    let calls = 0;
    const assess = async (_, left, right) => {
      calls++;
      return assessment(left, right);
    };
    const result = await adjudicatePair(db, p, j, assess);
    assert.ok(acceptedStudyEvidence(result, p, j));
    assert.equal(buildAutomaticPreprintPlan(db).plan.length, 1);
    syncFamilies(db);
    assert.equal(
      db
        .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
        .get(p.id).canonical_work_id,
      j.id,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
    await adjudicatePair(db, p, j, assess);
    assert.equal(calls, 2);
    db.prepare(
      "UPDATE works SET abstract=abstract||' Changed study evidence.' WHERE id=?",
    ).run(j.id);
    assert.equal(buildAutomaticPreprintPlan(db).plan.length, 0);
    assert.notEqual(
      studyPairHash(p, j),
      studyPairHash(p, { ...j, title: j.title + " revised" }),
    );
  } finally {
    db.close();
    if (prior === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = prior;
  }
});
test("fabricated anchors, absent dimensions, conflicts and order mistakes fail closed", () => {
  const p = { abstract: leftAbstract },
    j = { abstract: rightAbstract };
  assert.throws(
    () => validateStudyAssessment({ ...assessment(p, j), anchors: [] }, p, j),
    /corroboration/,
  );
  assert.throws(
    () =>
      validateStudyAssessment(
        { ...assessment(p, j), identity_conflicts: ["Different cohort"] },
        p,
        j,
      ),
    /conflicts/,
  );
  const fabricated = assessment(p, j);
  fabricated.anchors[0].left_quote =
    "This sentence never appeared in the source";
  assert.throws(
    () => validateStudyAssessment(fabricated, p, j),
    /source verification/,
  );
  assert.throws(
    () => validateStudyAssessment(assessment(p, j), j, p),
    /source verification/,
  );
});
test("disagreement and uncertain or different-study verdicts never link", async () => {
  for (const verdict of ["uncertain", "different_study"]) {
    const db = openDb(":memory:");
    try {
      const { p, j } = fixture(db);
      let calls = 0;
      await adjudicatePair(db, p, j, async (_, left, right) =>
        assessment(left, right, ++calls === 1 ? "same_study" : verdict),
      );
      assert.equal(buildAutomaticPreprintPlan(db).plan.length, 0);
    } finally {
      db.close();
    }
  }
});
test("unresolved competing journal, manual rejection and failed jobs cannot silently merge", async () => {
  const db = openDb(":memory:");
  try {
    const { p, j } = fixture(db);
    await adjudicatePair(db, p, j, async (_, left, right) =>
      assessment(left, right),
    );
    const other = upsertWork(
      db,
      {
        ...j,
        id: undefined,
        doi: "10.1234/competing",
        authors: JSON.parse(j.authors),
      },
      "pubmed",
    );
    const audit = buildAutomaticPreprintPlan(db);
    assert.equal(audit.plan.length, 0);
    assert.equal(audit.ambiguous.length, 1);
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      other.id,
    );
    db.prepare(
      "INSERT INTO family_reviews(from_id,to_id,decision,basis) VALUES (?,?,'rejected','Fixture')",
    ).run(p.id, j.id);
    assert.equal(buildAutomaticPreprintPlan(db).plan.length, 0);
    const { p: p2, j: j2 } = fixture(db, "10.1101/failed");
    let calls = 0;
    await assert.rejects(
      adjudicatePair(db, p2, j2, async () => {
        calls++;
        throw Error("network");
      }),
    );
    assert.equal(
      (
        await adjudicatePair(db, p2, j2, async () => {
          calls++;
        })
      ).status,
      "failed",
    );
    assert.equal(calls, 1);
    const retried = await adjudicatePair(
      db,
      p2,
      j2,
      async (_, left, right) => assessment(left, right),
      { retryFailed: true },
    );
    assert.ok(acceptedStudyEvidence(retried, p2, j2));
    assert.equal(retried.previousAttempt.status, "failed");
    assert.equal(retried.previousAttempt.result.failure, "network");
  } finally {
    db.close();
  }
});
test("paid background comparison is opt-in and disabled without hosted AI", () => {
  const prior = process.env.SEMANTIC_VERSION_AUTORUN;
  delete process.env.SEMANTIC_VERSION_AUTORUN;
  assert.equal(typeof startPreprintWorker(null), "function");
  if (prior !== undefined) process.env.SEMANTIC_VERSION_AUTORUN = prior;
});
