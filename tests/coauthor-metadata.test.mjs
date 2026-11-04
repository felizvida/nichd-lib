import test from "node:test";
import assert from "node:assert/strict";
import {
  openDb,
  upsertWork,
  annotateAuthors,
  mergeAuthors,
  digest,
} from "../server/db.mjs";
import {
  authorFingerprint,
  indexAuthors,
  identifyAuthor,
} from "../server/knowledge.mjs";
import {
  compatiblePrintedName,
  compatibleFullName,
} from "../server/author-names.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
} from "../server/review-role-identities.mjs";
import {
  buildCoauthorMetadataPlan,
  applyCoauthorMetadataPlan,
  crossrefAuthorMetadata,
  fetchCoauthorMetadata,
  runCoauthorEnrichment,
  authorResolutionCoverage,
  assertCoauthorStorage,
  buildCorroboratedIdentityRepair,
  applyCorroboratedIdentityRepair,
} from "../server/coauthor-metadata.mjs";
import { runDailyRefresh } from "../server/daily.mjs";
import { CLUSTER_LABELS } from "../server/role-clusters.mjs";
const affiliation = "NICHD, NIH";
const orcid = "0000-0002-1825-0097";

test("coverage includes every supported cluster and can isolate recent canonical papers", () => {
  const db = openDb(":memory:");
  try {
    const roles = [...Object.keys(CLUSTER_LABELS), "dir_alumni", "alumni"];
    const ids = [];
    for (const [i, role] of roles.entries()) {
      const id = upsertWork(
        db,
        {
          doi: `10.1234/coverage-${i}`,
          title: `Cluster ${role}`,
          year: 2026,
          authors: [{ name: "Unlinked Author", affiliations: ["NICHD, NIH"] }],
        },
        "fixture",
      ).id;
      ids.push(id);
      db.prepare(
        "UPDATE authorships SET identity_status='verified',role=? WHERE work_id=?",
      ).run(role, id);
    }
    const old = upsertWork(
      db,
      {
        doi: "10.1234/old-coverage",
        title: "Old",
        year: 2020,
        authors: [{ name: "Old Author", affiliations: ["NICHD, NIH"] }],
      },
      "fixture",
    ).id;
    db.prepare(
      "UPDATE paper_families SET canonical_work_id=? WHERE work_id=?",
    ).run(ids[0], old);
    upsertWork(
      db,
      {
        doi: "10.1234/undated-coverage",
        title: "Undated",
        authors: [{ name: "Unknown Author", affiliations: ["NICHD, NIH"] }],
      },
      "fixture",
    );
    const recent = authorResolutionCoverage(db, {
      canonicalOnly: true,
      fromYear: 2025,
    });
    assert.equal(recent.works, roles.length);
    assert.equal(recent.knownRole, roles.length);
    assert.equal(recent.nichdAffiliated, roles.length);
    assert.equal(recent.affiliationOnly, 0);
    assert.equal(
      authorResolutionCoverage(db, { canonicalOnly: true }).works,
      roles.length + 1,
    );
    assert.equal(authorResolutionCoverage(db).works, roles.length + 2);
    assert.throws(() => authorResolutionCoverage(db, { fromYear: NaN }));
  } finally {
    db.close();
  }
});
function fixture() {
  const db = openDb(":memory:");
  for (const [id, name, role, status] of [
    ["s", "Sam Staff", "staff_scientist", "current"],
    ["p", "Pat Investigator", "principal_investigator", "current"],
    ["t", "Terry Fellow", "fellow", "current"],
    ["a", "Alma Former", "principal_investigator", "alumni"],
  ]) {
    db.prepare(
      "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date) VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      id,
      name,
      id,
      status,
      role,
      Number(role === "principal_investigator"),
      1,
      "2026-10-13",
    );
    db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
      id,
      name,
      name.toLowerCase(),
      "fixture",
    );
  }
  const authors = [
    { name: "Sam Staff", affiliations: [affiliation] },
    { name: "Investigator, P.", affiliations: [] },
    { name: "Fellow, T.", affiliations: [] },
    { name: "External, E.", affiliations: [] },
  ];
  const { id } = upsertWork(
    db,
    { doi: "10.1234/pilot", title: "A source-bound study", authors },
    "fixture",
  );
  db.prepare(
    "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,0,'s','verified','curator fixture')",
  ).run(id);
  db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
    id,
    authorFingerprint(authors[0]),
  );
  indexAuthors(db, id, authors);
  const metadata = {
    source: "crossref-author-metadata",
    doi: "10.1234/pilot",
    title: "A source-bound study",
    authors: [
      { name: "Sam Staff", affiliations: [affiliation], orcid },
      { name: "Pat Investigator", affiliations: [affiliation], orcid: null },
      { name: "Terry Fellow", affiliations: [affiliation], orcid: null },
      {
        name: "Ella External",
        affiliations: ["Other university"],
        orcid: null,
      },
    ],
  };
  return {
    db,
    id,
    metadata,
    get: () => db.prepare("SELECT * FROM works WHERE id=?").get(id),
  };
}
test("printed-name compatibility supports comma/compact initials, compound surnames and conflicts without verifying initials alone", () => {
  for (const [a, b] of [
    ["Sodt, A. J.", "Alexander J Sodt"],
    ["Bezrukov SM", "Sergey Michael Bezrukov"],
    ["Queralt-Martin, M.", "María Queralt-Martín"],
    ["Motahareh G Larimi", "Larimi, M. G."],
    ["Anup Dey", "Anup Dey, Ph.D."],
    ["Janice Chou", "Janice Chou, Ph.D., MS"],
  ])
    assert.equal(compatiblePrintedName(a, b), true);
  assert.equal(compatiblePrintedName("Sodt, A. K.", "Alexander J Sodt"), false);
  assert.equal(
    compatiblePrintedName("Patricia Scientist", "Paul Scientist"),
    false,
  );
  assert.equal(compatibleFullName("Sodt, A. J.", "Alexander J Sodt"), false);
  assert.equal(
    compatibleFullName("Sodt, Alexander J", "Alexander James Sodt"),
    true,
  );
});
test("matching ORCID/NIH email supports compatible initials, not conflicting names or a name-only candidate", () => {
  const f = fixture();
  try {
    f.db
      .prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)")
      .run("p", "orcid", orcid, "fixture", "2026-10-13");
    assert.equal(
      identifyAuthor(f.db, f.id, 1, { name: "Investigator, P.", orcid })
        .personId,
      "p",
    );
    assert.equal(
      identifyAuthor(f.db, f.id, 1, { name: "Other, X.", orcid }).status,
      "unresolved",
    );
    assert.notEqual(
      identifyAuthor(f.db, f.id, 1, { name: "Investigator, P." }).status,
      "verified",
    );
    f.db
      .prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)")
      .run(
        "t",
        "nih_email_sha256",
        digest("terry.fellow@nih.gov"),
        "fixture",
        "2026-10-13",
      );
    assert.equal(
      identifyAuthor(f.db, f.id, 2, {
        name: "Fellow, T.",
        email: "terry.fellow@nih.gov",
      }).personId,
      "t",
    );
    assert.notEqual(
      identifyAuthor(f.db, f.id, 2, {
        name: "Fellow, T.",
        email: "terry.fellow@nih.gov",
        orcid,
      }).status,
      "verified",
    );
  } finally {
    f.db.close();
  }
});
test("same-DOI enrichment expands coauthors, preserves reviews, records recovery and leaves other-institute authors uncolored", () => {
  const f = fixture();
  try {
    const oldReview = f.db.prepare("SELECT * FROM identity_reviews").all(),
      oldBinding = f.db.prepare("SELECT * FROM identity_review_bindings").all();
    const plan = buildCoauthorMetadataPlan(f.db, f.get(), f.metadata);
    assert.equal(plan.counts.namesExpanded, 3);
    applyCoauthorMetadataPlan(f.db, plan);
    applyRoleReviewPlan(f.db, buildRoleReviewPlan(f.db));
    const authors = annotateAuthors(f.db, f.id, JSON.parse(f.get().authors));
    assert.deepEqual(
      authors.map((a) => a.identity.role),
      ["staff_scientist", "pi", "trainee", "unknown"],
    );
    assert.equal(authors[3].nichdEvidence, null);
    assert.equal(authors[0].orcid, null);
    assert.deepEqual(
      f.db.prepare("SELECT * FROM identity_reviews WHERE position=0").all(),
      oldReview,
    );
    assert.deepEqual(
      f.db
        .prepare("SELECT * FROM identity_review_bindings WHERE position=0")
        .all(),
      oldBinding,
    );
    assert.equal(
      buildCoauthorMetadataPlan(f.db, f.get(), f.metadata).changed,
      false,
    );
    const obs = JSON.parse(
      f.db
        .prepare(
          "SELECT raw_json FROM observations WHERE source='crossref-author-metadata'",
        )
        .get().raw_json,
    );
    assert.ok(obs.recovery.beforeAuthors.includes("Investigator, P."));
    const coverage = authorResolutionCoverage(f.db);
    assert.equal(coverage.authors, 4);
    assert.equal(coverage.knownRole, 3);
    assert.equal(coverage.reportedOtherInstitution, 1);
  } finally {
    f.db.close();
  }
});
test("wrong DOI/title, conflicting ORCID, ambiguous authors and changed plans fail closed", () => {
  const f = fixture();
  try {
    assert.throws(
      () =>
        buildCoauthorMetadataPlan(f.db, f.get(), {
          ...f.metadata,
          doi: "10.1234/other",
        }),
      /doi_conflict/,
    );
    assert.throws(
      () =>
        buildCoauthorMetadataPlan(f.db, f.get(), {
          ...f.metadata,
          title: "A different study",
        }),
      /title_conflict/,
    );
    const conflict = structuredClone(f.metadata);
    conflict.authors[1].name = "Sam Staff";
    assert.throws(
      () => buildCoauthorMetadataPlan(f.db, f.get(), conflict),
      /ambiguous_author/,
    );
    const plan = buildCoauthorMetadataPlan(f.db, f.get(), f.metadata);
    f.db.prepare("UPDATE works SET title='Changed' WHERE id=?").run(f.id);
    assert.throws(() => applyCoauthorMetadataPlan(f.db, plan), /stale/);
  } finally {
    f.db.close();
  }
});
test("source metadata cannot override a rejected author review or invent a current role for alumni", () => {
  const f = fixture();
  try {
    f.db
      .prepare(
        "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,1,'p','rejected','not this author')",
      )
      .run(f.id);
    f.db
      .prepare("INSERT INTO identity_review_bindings VALUES (?,1,?)")
      .run(f.id, authorFingerprint(JSON.parse(f.get().authors)[1]));
    applyCoauthorMetadataPlan(
      f.db,
      buildCoauthorMetadataPlan(f.db, f.get(), f.metadata),
    );
    const plan = buildRoleReviewPlan(f.db);
    assert.ok(plan.plan.every((p) => p.personId !== "p"));
    applyRoleReviewPlan(f.db, plan);
    assert.equal(
      annotateAuthors(f.db, f.id, JSON.parse(f.get().authors))[1].identity
        .status,
      "rejected",
    );
    const w = upsertWork(
      f.db,
      {
        doi: "10.1234/alum",
        title: "Earlier work",
        authors: [{ name: "Alma Former", affiliations: [affiliation] }],
      },
      "fixture",
    );
    applyRoleReviewPlan(f.db, buildRoleReviewPlan(f.db));
    assert.equal(
      annotateAuthors(
        f.db,
        w.id,
        JSON.parse(
          f.db.prepare("SELECT authors FROM works WHERE id=?").get(w.id)
            .authors,
        ),
      )[0].identity.role,
      "dir_alumni",
    );
  } finally {
    f.db.close();
  }
});
test("a later sparse source cannot erase expanded coauthor metadata or move an existing review", () => {
  const f = fixture();
  try {
    applyCoauthorMetadataPlan(
      f.db,
      buildCoauthorMetadataPlan(f.db, f.get(), f.metadata),
    );
    applyRoleReviewPlan(f.db, buildRoleReviewPlan(f.db));
    const reviews = f.db
      .prepare("SELECT * FROM identity_reviews ORDER BY position")
      .all();
    upsertWork(
      f.db,
      {
        doi: f.get().doi,
        title: f.get().title,
        authors: [
          { name: "Fellow, T." },
          { name: "External, E." },
          { name: "Investigator, P." },
          { name: "Sam Staff" },
        ],
      },
      "fixture-refresh",
    );
    const names = JSON.parse(f.get().authors).map((a) => a.name);
    assert.deepEqual(names, [
      "Sam Staff",
      "Pat Investigator",
      "Terry Fellow",
      "Ella External",
    ]);
    assert.deepEqual(
      f.db.prepare("SELECT * FROM identity_reviews ORDER BY position").all(),
      reviews,
    );
    assert.equal(
      annotateAuthors(f.db, f.id, JSON.parse(f.get().authors))[1].identity.role,
      "pi",
    );
    assert.equal(
      mergeAuthors(
        [{ name: "Rosencrans, W. M." }],
        [{ name: "Wesley M Rosencrans" }],
      )[0].name,
      "Wesley M Rosencrans",
    );
  } finally {
    f.db.close();
  }
});
test("metadata fetching is bounded, uses exact DOI and falls back without downloading article bodies", async () => {
  const f = fixture();
  try {
    const calls = [];
    const r = await fetchCoauthorMetadata(f.get(), {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.includes("crossref"))
          return new Response("busy", {
            status: 429,
            headers: { "retry-after": "900" },
          });
        return Response.json({
          resultList: {
            result: [
              {
                doi: f.get().doi,
                title: f.get().title,
                authorList: {
                  author: [
                    {
                      firstName: "Pat",
                      lastName: "Investigator",
                      authorAffiliationDetailsList: {
                        authorAffiliation: [{ affiliation }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        });
      },
    });
    assert.equal(calls.length, 2);
    assert.equal(r.attempts[0].status, 429);
    assert.equal(r.metadata.source, "europepmc-author-metadata");
    assert.ok(
      calls.every((u) => !u.includes("fullTextXML") && !u.includes(".pdf")),
    );
    const m = crossrefAuthorMetadata({
      DOI: "10.1234/test",
      title: ["A"],
      abstract: "DO NOT STORE",
      body: "DO NOT STORE",
      author: [
        {
          given: "Pat",
          family: "Investigator",
          affiliation: [{ name: affiliation }],
        },
      ],
    });
    assert.equal(m.abstract, undefined);
    assert.equal(m.body, undefined);
  } finally {
    f.db.close();
  }
});
test("storage guard blocks fetches and queue mutations; successful jobs are cached and bounded", async () => {
  const f = fixture();
  try {
    let calls = 0;
    const fetchMetadata = async () => {
      calls++;
      return { metadata: f.metadata, attempts: [] };
    };
    const result = await runCoauthorEnrichment(f.db, {
      workIds: new Set([f.id]),
      fetchMetadata,
      checkStorage: () => {
        throw Error("storage low");
      },
    });
    assert.equal(result.status, "storage_blocked");
    assert.equal(calls, 0);
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM coauthor_metadata_jobs").get().n,
      0,
    );
    assert.throws(
      () =>
        assertCoauthorStorage("ignored", () => ({ bavail: 1, bsize: 4096 })),
      /below 2 GB/,
    );
    const options = {
      workIds: new Set([f.id]),
      fetchMetadata,
      checkStorage: () => {},
      sleep: async () => {},
      now: new Date("2026-10-22T12:00:00Z"),
    };
    assert.equal((await runCoauthorEnrichment(f.db, options)).changed, 1);
    assert.equal((await runCoauthorEnrichment(f.db, options)).attempted, 0);
    assert.equal(calls, 1);
  } finally {
    f.db.close();
  }
});
test("daily collection enriches incomplete coauthors before role review, without AI or full-text work", async () => {
  const f = fixture();
  try {
    f.db.prepare("DELETE FROM coauthor_metadata_jobs").run();
    const result = await runDailyRefresh(f.db, {
      now: new Date("2026-10-22T12:00:00Z"),
      enforceStorage: false,
      sleep: async () => {},
      pageFetcher: async () => ({
        records: [
          {
            sourceId: "daily-pilot",
            doi: f.metadata.doi,
            title: f.metadata.title,
            published: "2026-10-22",
            authors: [
              { name: "Sam Staff", affiliations: [affiliation] },
              { name: "Investigator, P." },
              { name: "Fellow, T." },
              { name: "External, E." },
            ],
          },
        ],
        scanned: 1,
        expected: 1,
        cursor: "done",
        complete: true,
      }),
      coauthorMetadataFetcher: async () => ({
        metadata: f.metadata,
        attempts: [],
      }),
    });
    assert.equal(result.coauthorMetadata.changed, 1);
    assert.equal(
      annotateAuthors(f.db, f.id, JSON.parse(f.get().authors))[1].identity.role,
      "pi",
    );
    assert.equal(f.db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM files").get().n, 0);
    assert.equal(result.coauthorMetadata.status, "complete");
  } finally {
    f.db.close();
  }
});
test("ORCID conflicts, source-size limits and protected semantic lists are withheld", async () => {
  const f = fixture();
  try {
    f.db
      .prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)")
      .run("p", "orcid", orcid, "fixture", "2026-10-13");
    const bad = structuredClone(f.metadata);
    bad.authors[0].orcid = null;
    bad.authors[1].name = "Paula Investigator";
    bad.authors[1].orcid = orcid;
    assert.throws(
      () => buildCoauthorMetadataPlan(f.db, f.get(), bad),
      /directory_identifier_name_conflict/,
    );
    f.db
      .prepare(
        "INSERT INTO semantic_version_decisions(source_hash,preprint_id,journal_id,model,rule,status) VALUES (?,?,?,?,?,'complete')",
      )
      .run("protected", f.id, f.id, "fixture", "fixture");
    assert.throws(
      () => buildCoauthorMetadataPlan(f.db, f.get(), f.metadata),
      /semantic_bound/,
    );
    const large = await fetchCoauthorMetadata(f.get(), {
      fetchImpl: async () =>
        new Response("{}", { headers: { "content-length": "2000000" } }),
    });
    assert.equal(large.metadata, null);
    assert.ok(large.attempts.every((x) => x.reason === "metadata_too_large"));
  } finally {
    f.db.close();
  }
});
test("Retry-After is retained and a failed enrichment is not reported as complete", async () => {
  const f = fixture();
  try {
    const now = new Date("2026-10-22T12:00:00Z");
    const result = await runCoauthorEnrichment(f.db, {
      workIds: new Set([f.id]),
      now,
      checkStorage: () => {},
      sleep: async () => {},
      fetchMetadata: async () => ({
        metadata: null,
        reason: "source_rate_limited",
        attempts: [{ source: "crossref", status: 429, retryAfter: "1209600" }],
      }),
    });
    assert.equal(result.status, "partial_failure");
    const job = f.db
      .prepare("SELECT * FROM coauthor_metadata_jobs WHERE work_id=?")
      .get(f.id);
    assert.ok(Date.parse(job.retry_at) >= now.getTime() + 1209600 * 1000);
    assert.match(job.reason, /source_rate_limited/);
  } finally {
    f.db.close();
  }
});
test("cached identifier repair reindexes atlas identities without fetching metadata and is repeat-safe", () => {
  const f = fixture();
  try {
    const authors = JSON.parse(f.get().authors);
    authors[1].orcid = orcid;
    f.db
      .prepare("UPDATE works SET authors=? WHERE id=?")
      .run(JSON.stringify(authors), f.id);
    indexAuthors(f.db, f.id, authors);
    f.db
      .prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)")
      .run("p", "orcid", orcid, "fixture", "2026-10-13");
    const plan = buildCorroboratedIdentityRepair(f.db, { limit: 10 });
    assert.equal(plan.identifierAssignments, 1);
    assert.equal(applyCorroboratedIdentityRepair(f.db, plan).works, 1);
    const saved = f.db
      .prepare("SELECT * FROM authorships WHERE work_id=? AND position=1")
      .get(f.id);
    assert.equal(saved.person_id, "p");
    assert.equal(saved.role, "pi");
    assert.equal(buildCorroboratedIdentityRepair(f.db).works.length, 0);
    assert.equal(
      f.db
        .prepare(
          "SELECT count(*) n FROM observations WHERE source='corroborated-identity-repair'",
        )
        .get().n,
      1,
    );
  } finally {
    f.db.close();
  }
});
