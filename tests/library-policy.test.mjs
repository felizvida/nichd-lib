import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork, setSetting, publicWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { fundingFromObservation, fundingFromXml } from "../server/funding.mjs";
import {
  refreshWorkScope,
  reconcileVisibleCanonicals,
  fundingWatchlist,
} from "../server/library-policy.mjs";
import { authorFingerprint, indexAuthors } from "../server/knowledge.mjs";
import {
  buildInclusionPlan,
  applyInclusionPlan,
} from "../server/library-policy-cli.mjs";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
const aff =
  "Eunice Kennedy Shriver National Institute of Child Health and Human Development, NIH";
const enabled = (db) =>
  setSetting(db, "library_inclusion_policy", {
    enabled: true,
    rule: "verified-nichd-author-v1",
  });
const record = (id, authors, grants) => ({
  sourceId: id,
  title: `Paper ${id}`,
  authors,
  raw: { grantsList: { grant: grants } },
});
test("Funding is attributed only from funding fields or acknowledgment evidence, not affiliation, abstract, or methods", () => {
  assert.equal(
    fundingFromObservation("europepmc", {
      abstractText: "NICHD funded this work",
      authorList: { author: [{ affiliation: "NICHD" }] },
    }).length,
    0,
  );
  assert.equal(
    fundingFromObservation("europepmc", {
      grantsList: { grant: { agency: "NIH", grantId: "R01HD123456" } },
    }).length,
    1,
  );
  assert.equal(
    fundingFromObservation("pubmed", {
      MedlineCitation: {
        Article: {
          GrantList: {
            Grant: { Agency: "NICHD NIH HHS", GrantID: "HD012345" },
          },
        },
      },
    }).length,
    1,
  );
  assert.equal(
    fundingFromObservation("crossref", {
      funder: [
        {
          name: "National Institute on Minority Health and Health Disparities",
          award: ["R01MD123456"],
        },
      ],
    }).length,
    0,
  );
  assert.equal(
    fundingFromXml(
      "<article><body><p>NICHD method funded scale</p></body></article>",
    ).length,
    0,
  );
  assert.equal(
    fundingFromXml(
      "<article><funding-group><award-group><funding-source>NICHD</funding-source><award-id>U24HD104588</award-id></award-group></funding-group></article>",
    )[0].awardId,
    "U24HD104588",
  );
  assert.equal(
    fundingFromXml(
      "<article><ack><p>Supported by the NICHD under R01HD123456.</p></ack></article>",
    ).length,
    1,
  );
  assert.equal(
    fundingFromXml("<article><ack><p>Not funded by NICHD.</p></ack></article>")
      .length,
    0,
  );
});
test("Acknowledgment of NICHD staff is not funding attribution", () => {
  assert.equal(
    fundingFromXml(
      "<article><ack><p>Funded by NIMH. We thank NICHD staff for reviewing methods.</p></ack></article>",
    ).length,
    0,
  );
});
test("Whole-database policy application has exact recoverable state and is idempotent", () => {
  const db = openDb(":memory:");
  const root = mkdtempSync(path.join(tmpdir(), "nichd-inclusion-"));
  try {
    upsertWork(
      db,
      record("legacy-funded", [{ name: "External Author" }], {
        agency: "NICHD",
        grantId: "HD123456",
      }),
      "europepmc",
    );
    upsertWork(
      db,
      record("legacy-good", [{ name: "NICHD Author", affiliations: [aff] }]),
      "test",
    );
    const plan = buildInclusionPlan(db, root);
    assert.equal(plan.summary.scannedRecords, 2);
    assert.equal(plan.summary.newlyWithheld, 1);
    const applied = applyInclusionPlan(db, plan, root);
    assert.equal(applied.color.counts.noColor, 0);
    assert.equal(applied.color.counts.directoryCandidateOnly, 0);
    const before = JSON.parse(gunzipSync(readFileSync(applied.recovery)));
    assert.equal(before.statuses.length, 2);
    assert.equal(
      before.statuses.filter((s) => s.review_status === "candidate").length,
      2,
    );
    const again = buildInclusionPlan(db, root);
    assert.equal(again.summary.newlyWithheld, 0);
    assert.equal(fundingWatchlist(db).length, 1);
  } finally {
    db.close();
  }
});
test("The enabled policy excludes funding-only, name-only, unknown and authorless papers, and maintains an independent append-only watchlist", () => {
  const db = openDb(":memory:");
  try {
    enabled(db);
    const funded = upsertWork(
      db,
      record(
        "funded",
        [{ name: "External Author", affiliations: ["Other University"] }],
        { agency: "NICHD", grantId: "HD123456" },
      ),
      "europepmc",
    );
    const unknown = upsertWork(
      db,
      record("unknown", [{ name: "Unknown Author" }]),
      "europepmc",
    );
    const empty = upsertWork(db, record("empty", []), "europepmc");
    const both = upsertWork(
      db,
      record("both", [{ name: "NICHD Author", affiliations: [aff] }], {
        agency: "NICHD",
      }),
      "europepmc",
    );
    for (const id of [funded.id, unknown.id, empty.id])
      assert.equal(
        db.prepare("SELECT review_status FROM works WHERE id=?").get(id)
          .review_status,
        "excluded",
      );
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(both.id)
        .review_status,
      "candidate",
    );
    assert.equal(
      publicWork(db, db.prepare("SELECT * FROM works WHERE id=?").get(both.id))
        .funding.nichdFunded,
      true,
    );
    assert.equal(fundingWatchlist(db).length, 1);
    upsertWork(
      db,
      record("funded", [{ name: "External Author", affiliations: [aff] }]),
      "europepmc",
    );
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(funded.id)
        .review_status,
      "candidate",
    );
    assert.equal(fundingWatchlist(db).length, 1);
    assert.equal(
      fundingWatchlist(db)[0].disposition,
      "affiliation_verified_later",
    );
    assert.equal(
      publicWork(
        db,
        db.prepare("SELECT * FROM works WHERE id=?").get(funded.id),
      ).funding.nichdFunded,
      true,
    );
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      both.id,
    );
    refreshWorkScope(db, both.id);
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(both.id)
        .review_status,
      "excluded",
      "non-policy exclusions stay excluded",
    );
  } finally {
    db.close();
  }
});
test("Valid bound NICHD identities qualify without a guessed role; stale reviews and name matches do not", () => {
  const db = openDb(":memory:");
  try {
    enabled(db);
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('p','Jane Scientist','current','other','2026-10-13')",
    ).run();
    db.prepare(
      "INSERT INTO aliases VALUES ('p','Jane Scientist','jane scientist','test')",
    ).run();
    const w = upsertWork(
      db,
      record("identity", [{ name: "Jane Scientist" }]),
      "test",
    );
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(w.id)
        .review_status,
      "excluded",
    );
    db.prepare(
      "INSERT INTO identity_reviews VALUES (?,0,'p','verified','Source verified NICHD author evidence',CURRENT_TIMESTAMP)",
    ).run(w.id);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      w.id,
      authorFingerprint({ name: "Jane Scientist" }),
    );
    indexAuthors(db, w.id, [{ name: "Jane Scientist" }]);
    refreshWorkScope(db, w.id);
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(w.id)
        .review_status,
      "candidate",
    );
    const a = publicWork(
      db,
      db.prepare("SELECT * FROM works WHERE id=?").get(w.id),
    ).authors[0];
    assert.equal(a.identity.role, "unknown");
    assert.equal(a.nichdEvidence.kind, "verified_identity");
    db.prepare(
      "UPDATE identity_review_bindings SET author_fingerprint='stale' WHERE work_id=?",
    ).run(w.id);
    refreshWorkScope(db, w.id);
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(w.id)
        .review_status,
      "excluded",
    );
  } finally {
    db.close();
  }
});
test("Unsupported preferred versions cannot make a supported family disappear or display an uncolored canonical", () => {
  const db = openDb(":memory:");
  try {
    const a = upsertWork(
      db,
      record("journal", [{ name: "Unknown Author" }]),
      "test",
    );
    const b = upsertWork(
      db,
      {
        ...record("preprint", [{ name: "NICHD Author", affiliations: [aff] }]),
        type: "preprint",
      },
      "test",
    );
    db.prepare(
      "UPDATE paper_families SET family_id='shared',canonical_work_id=? WHERE work_id IN (?,?)",
    ).run(a.id, a.id, b.id);
    enabled(db);
    refreshWorkScope(db, a.id);
    refreshWorkScope(db, b.id);
    reconcileVisibleCanonicals(db);
    assert.equal(
      db
        .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
        .get(b.id).canonical_work_id,
      b.id,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
  } finally {
    db.close();
  }
});
test("Reader and curator boundaries enforce the inclusion invariant and protect the funding side product", async () => {
  const db = openDb(":memory:");
  try {
    enabled(db);
    const w = upsertWork(
      db,
      record("funding", [{ name: "Outside Author" }], {
        agency: "NICHD",
        grantId: "HD123456",
      }),
      "europepmc",
    );
    const good = upsertWork(
      db,
      record("good", [{ name: "NICHD Author", affiliations: [aff] }], {
        agency: "NICHD",
      }),
      "europepmc",
    );
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
    });
    const listed = (await request(app).get("/nichd-pub/api/works").expect(200))
      .body;
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].id, good.id);
    assert.equal(listed.items[0].funding.nichdFunded, true);
    await request(app).get(`/nichd-pub/api/works/${w.id}`).expect(404);
    await request(app)
      .post(`/nichd-pub/api/works/${w.id}/review`)
      .set("Authorization", "Bearer curator")
      .send({ status: "included" })
      .expect(400);
    await request(app).get("/nichd-pub/api/funding-only").expect(403);
    const side = await request(app)
      .get("/nichd-pub/api/funding-only")
      .set("Authorization", "Bearer curator")
      .expect(200);
    assert.equal(side.body.papers.length, 1);
    assert.equal(side.body.papers[0].id, w.id);
    assert.equal(
      (await request(app).get("/nichd-pub/api/analytics").expect(200)).body
        .papers,
      1,
    );
  } finally {
    db.close();
  }
});
