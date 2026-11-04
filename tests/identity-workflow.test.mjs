import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { identifyAuthor, authorFingerprint } from "../server/knowledge.mjs";
import { digest, normalizeName } from "../server/metadata-utils.mjs";
import {
  syncIdentityInventory,
  identityResolutionSummary,
  identityResolutionQueue,
  collectIdentityMetadata,
  applyCachedIdentityEvidence,
  requestIdentityRetry,
} from "../server/identity-workflow.mjs";
import { cachedIdentityMetadata } from "../server/review-initial-identities.mjs";
import { fetchPubmedIdentityMetadata } from "../server/identity-metadata.mjs";
import { parsePubmed } from "../server/sources.mjs";
import { refreshIdentitySourceConflicts } from "../server/identity-workflow.mjs";

function fixture() {
  const db = openDb(":memory:");
  setSetting(db, "identity-resolution-policy", { enabled: true });
  for (const [id, name, role, status] of [
    ["p", "Laverne Elspeth Gibson Mensah", "principal_investigator", "current"],
    ["q", "Sam Scientist", null, "unresolved"],
  ]) {
    db.prepare(
      "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES (?,?,?,?,?,1,1,'2026-10-26','2026-10-26')",
    ).run(id, name, id, status, role);
    db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
      id,
      name,
      normalizeName(name),
    );
  }
  return db;
}

test("new primary identifier conflicts cannot teach an ORCID through previously accepted roots", () => {
  const db = fixture();
  try {
    const a = {
      name: "Laverne G Mensah",
      affiliations: ["NICHD NIH"],
      orcid: "0000-0003-3470-9424",
    };
    const roots = [0, 1].map(
      (i) =>
        upsertWork(
          db,
          { doi: `10.1234/root-${i}`, title: `Root ${i}`, authors: [a] },
          "fixture",
        ).id,
    );
    db.prepare(
      "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,0,'p','verified','Independent prior identity review')",
    ).run(roots[0]);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      roots[0],
      authorFingerprint(a),
    );
    const target = upsertWork(
      db,
      {
        doi: "10.1234/initial-target",
        title: "Initial target",
        authors: [{ ...a, name: "L G Mensah" }],
      },
      "fixture",
    ).id;
    const metadata = {
      source: "pubmed-author-metadata",
      doi: "10.1234/root-0",
      title: "Root 0",
      authors: [{ ...a, orcid: "0000-0001-9407-7540" }],
    };
    db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
      digest(metadata),
      roots[0],
      metadata.source,
      roots[0],
      "fixture",
      "2026-10-27",
      JSON.stringify({ metadata }),
    );
    assert.equal(applyCachedIdentityEvidence(db).reviewed, 0);
    assert.equal(
      db
        .prepare("SELECT identity_status FROM authorships WHERE work_id=?")
        .get(target).identity_status,
      "unresolved",
    );
    syncIdentityInventory(db, { reconcile: true });
    assert.equal(
      db
        .prepare("SELECT status FROM author_resolution_cases WHERE work_id=?")
        .get(roots[0]).status,
      "needs_identity_review",
    );
    assert.equal(
      db
        .prepare("SELECT decision FROM identity_reviews WHERE work_id=?")
        .get(roots[0]).decision,
      "verified",
    );
  } finally {
    db.close();
  }
});

test("aligned current source ORCID conflicts block general name resolution and retain event history", () => {
  const db = fixture();
  try {
    const a = {
      name: "Laverne G Mensah",
      affiliations: ["NICHD NIH"],
      orcid: "0000-0003-3470-9424",
    };
    const id = upsertWork(
      db,
      {
        doi: "10.1234/conflicting-source",
        title: "Identifier challenge",
        authors: [a],
      },
      "fixture",
    ).id;
    const metadata = {
      source: "pubmed-author-metadata",
      doi: "10.1234/conflicting-source",
      title: "Identifier challenge",
      authors: [{ ...a, orcid: "0000-0001-9407-7540" }],
    };
    db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
      digest(metadata),
      id,
      metadata.source,
      id,
      "fixture",
      "2026-10-27",
      JSON.stringify({ metadata }),
    );
    assert.equal(refreshIdentitySourceConflicts(db).changed, 1);
    assert.notEqual(identifyAuthor(db, id, 0, a).status, "verified");
    assert.equal(
      db.prepare("SELECT active FROM identity_source_conflicts").get().active,
      1,
    );
    const corrected = { ...metadata, authors: [a] };
    db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
      digest(corrected),
      id,
      metadata.source,
      id,
      "fixture",
      "2026-10-28",
      JSON.stringify({ metadata: corrected }),
    );
    assert.equal(refreshIdentitySourceConflicts(db).changed, 1);
    assert.equal(identifyAuthor(db, id, 0, a).status, "verified");
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM author_resolution_events WHERE event='source_identifier_conflict'",
        )
        .get().n,
      2,
    );
  } finally {
    db.close();
  }
});

test("shared resolver closes middle-name omissions on import and separates unknown roles", () => {
  const db = fixture();
  try {
    const id = upsertWork(
      db,
      {
        doi: "10.1234/systemic",
        title: "Systemic",
        year: 2026,
        authors: [
          { name: "Laverne G Mensah", affiliations: ["NICHD, NIH"] },
          { name: "Sam Scientist", affiliations: ["NICHD, NIH"] },
          { name: "External Person", affiliations: ["Other institution"] },
        ],
      },
      "fixture",
    ).id;
    const authors = JSON.parse(
      db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
    );
    assert.equal(identifyAuthor(db, id, 0, authors[0]).personId, "p");
    assert.equal(identifyAuthor(db, id, 1, authors[1]).role, "unknown");
    assert.equal(
      syncIdentityInventory(db, {
        reconcile: true,
        now: "2026-10-26T23:00:00Z",
      }).appearances,
      3,
    );
    assert.equal(identityResolutionSummary(db).missingInventoryAppearances, 0);
    assert.deepEqual(
      db
        .prepare("SELECT status FROM author_resolution_cases ORDER BY position")
        .all()
        .map((r) => r.status),
      [
        "verified_directory",
        "verified_role_unknown",
        "source_other_affiliation",
      ],
    );
    const events = db
      .prepare("SELECT count(*) n FROM author_resolution_events")
      .get().n;
    assert.equal(
      syncIdentityInventory(db, {
        reconcile: true,
        now: "2026-10-27T23:00:00Z",
      }).changedCases,
      0,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM author_resolution_events").get().n,
      events,
    );
  } finally {
    db.close();
  }
});

test("ambiguity, duplicate authors and curator decisions block automatic names", () => {
  const db = fixture();
  try {
    db.prepare(
      "INSERT INTO directory_name_guards VALUES ('outside','Laverne Grace Mensah','Laverne Grace Mensah','full','2026-10-26','namesake')",
    ).run();
    const a = { name: "Laverne G Mensah", affiliations: ["NICHD, NIH"] };
    let id = upsertWork(
      db,
      { doi: "10.1234/ambiguous-systemic", title: "Ambiguous", authors: [a] },
      "fixture",
    ).id;
    assert.notEqual(identifyAuthor(db, id, 0, a).status, "verified");
    db.prepare(
      "DELETE FROM directory_name_guards WHERE person_id='outside'",
    ).run();
    id = upsertWork(
      db,
      { doi: "10.1234/repeated-systemic", title: "Repeated", authors: [a, a] },
      "fixture",
    ).id;
    assert.notEqual(identifyAuthor(db, id, 0, a).status, "verified");
    id = upsertWork(
      db,
      { doi: "10.1234/rejected-systemic", title: "Rejected", authors: [a] },
      "fixture",
    ).id;
    db.prepare(
      "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,0,'p','rejected','Curator found a different person')",
    ).run(id);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      id,
      authorFingerprint(a),
    );
    assert.equal(identifyAuthor(db, id, 0, a).status, "rejected");
    syncIdentityInventory(db, { reconcile: true });
    assert.equal(
      db
        .prepare("SELECT status FROM author_resolution_cases WHERE work_id=?")
        .get(id).status,
      "blocked_review",
    );
  } finally {
    db.close();
  }
});

test("exact-PMID metadata evidence is durable and repairs identity without replacing source authors", async () => {
  const db = fixture();
  try {
    const a = { name: "L G Mensah", affiliations: ["NICHD, NIH"] };
    const id = upsertWork(
      db,
      { pmid: "12345", title: "Exact PMID study", year: 2026, authors: [a] },
      "fixture",
    ).id;
    const before = db
      .prepare("SELECT authors FROM works WHERE id=?")
      .get(id).authors;
    syncIdentityInventory(db, { reconcile: true });
    const collection = await collectIdentityMetadata(db, {
      limit: 10,
      now: "2026-10-26T23:00:00Z",
      checkStorage: () => {},
      sleep: async () => {},
      pubmedFetcher: async () => ({
        records: [
          {
            source: "pubmed-author-metadata",
            pmid: "12345",
            doi: null,
            title: "Exact PMID study",
            authors: [
              { name: "Laverne Gibson Mensah", affiliations: ["NICHD, NIH"] },
            ],
            sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/12345/",
          },
        ],
        attempt: { status: 200 },
      }),
    });
    assert.equal(collection.captured, 1);
    assert.equal(applyCachedIdentityEvidence(db).reviewed, 1);
    assert.equal(
      db.prepare("SELECT person_id FROM authorships WHERE work_id=?").get(id)
        .person_id,
      "p",
    );
    assert.equal(
      db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
      before,
    );
    syncIdentityInventory(db, { reconcile: true });
    assert.equal(applyCachedIdentityEvidence(db).reviewed, 0);
  } finally {
    db.close();
  }
});

test("metadata retries obey cooldowns and source changes invalidate review requests", async () => {
  const db = fixture();
  try {
    const id = upsertWork(
      db,
      {
        doi: "10.1234/retry-systemic",
        title: "Retry study",
        year: 2026,
        authors: [{ name: "L G Mensah", affiliations: ["NICHD, NIH"] }],
      },
      "fixture",
    ).id;
    syncIdentityInventory(db);
    const options = {
      limit: 10,
      now: "2026-10-26T23:00:00Z",
      checkStorage: () => {},
      sleep: async () => {},
      otherFetcher: async () => ({
        metadata: null,
        reason: "source_unavailable",
        attempts: [],
      }),
    };
    assert.equal((await collectIdentityMetadata(db, options)).retry, 1);
    assert.equal((await collectIdentityMetadata(db, options)).selected, 0);
    const row = identityResolutionQueue(db, { fromYear: 2025 }).items[0];
    assert.equal(
      requestIdentityRetry(db, id, 0, {
        sourceHash: row.sourceHash,
        basis: "Source metadata was independently corrected",
      }).queued,
      true,
    );
    db.prepare("UPDATE works SET authors=? WHERE id=?").run(
      JSON.stringify([{ name: "Different Author", affiliations: ["NICHD"] }]),
      id,
    );
    assert.throws(
      () =>
        requestIdentityRetry(db, id, 0, {
          sourceHash: row.sourceHash,
          basis: "Source metadata was independently corrected",
        }),
      /stale_identity_case/,
    );
  } finally {
    db.close();
  }
});

test("new provider evidence supersedes old evidence; equal-time conflicts remain explicit", () => {
  const db = fixture();
  try {
    const id = upsertWork(
      db,
      {
        doi: "10.1234/supersession",
        title: "Supersession",
        authors: [{ name: "L G Mensah", affiliations: [] }],
      },
      "fixture",
    ).id;
    for (const [at, name] of [
      ["2026-10-27", null],
      ["2026-01-01", "Old Name"],
      ["2026-10-26", "Current Name"],
      ["2026-10-26", "Competing Name"],
    ]) {
      const raw = {
        metadata: {
          source: "crossref-author-metadata",
          doi: "10.1234/supersession",
          title: "Supersession",
          authors: name ? [{ name, affiliations: [] }] : [],
        },
      };
      db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
        digest(raw),
        id,
        "crossref-author-metadata",
        id,
        "fixture",
        at,
        JSON.stringify(raw),
      );
    }
    const facts = cachedIdentityMetadata(db);
    assert.equal(facts.length, 2);
    assert.ok(
      facts.every(
        (f) => !f.metadata.authors.some((a) => a.name === "Old Name"),
      ),
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM observations WHERE source='crossref-author-metadata'",
        )
        .get().n,
      4,
    );
  } finally {
    db.close();
  }
});

test("PubMed metadata preserves initials safely, binds requested IDs and omits article bodies", async () => {
  const xml =
    "<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Primary title</ArticleTitle><Abstract><AbstractText>DO NOT STORE</AbstractText></Abstract><AuthorList><Author><LastName>Mensah</LastName><Initials>LG</Initials><AffiliationInfo><Affiliation>NICHD</Affiliation></AffiliationInfo></Author></AuthorList></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>";
  assert.equal(parsePubmed(xml)[0].authors[0].name, "L G Mensah");
  const r = await fetchPubmedIdentityMetadata([{ pmid: "123" }], {
    fetchImpl: async () => new Response(xml, { status: 200 }),
  });
  assert.equal(r.records[0].pmid, "123");
  assert.equal(JSON.stringify(r).includes("DO NOT STORE"), false);
  await assert.rejects(
    () =>
      fetchPubmedIdentityMetadata([{ pmid: "456" }], {
        fetchImpl: async () => new Response(xml, { status: 200 }),
      }),
    /ambiguous_pubmed_metadata_response/,
  );
});
