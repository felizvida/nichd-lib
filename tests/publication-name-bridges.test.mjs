import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { digest, normalizeName } from "../server/metadata-utils.mjs";
import { importPublicationNameEvidence } from "../server/publication-name-evidence.mjs";
import { auditPublicationNameGaps } from "../server/publication-name-audit.mjs";
import { identifyAuthor, authorFingerprint } from "../server/knowledge.mjs";
import { sourcedPublicationNames } from "../server/author-names.mjs";
import {
  buildCorroboratedIdentityRepair,
  applyCorroboratedIdentityRepair,
} from "../server/coauthor-metadata.mjs";

function fixture() {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO people(id,name,status,role,source_date) VALUES ('p','Gloria Exampleton','current','fellow','2026-10-13')",
  ).run();
  db.prepare(
    "INSERT INTO aliases VALUES ('p','Gloria Ann Exampleton','gloria ann exampleton','fixture')",
  ).run();
  db.prepare(
    "INSERT INTO person_identity_keys VALUES ('p','nih_email_sha256',?,'fixture','2026-10-13')",
  ).run(digest("nadine.exampleton@nih.gov"));
  const author = { name: "Nadine A Exampleton", affiliations: ["NICHD, NIH"] };
  const fact = {
    name: author.name,
    institutionalEmail: "nadine.exampleton@nih.gov",
    sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/99900001/",
    observedAt: "2026-10-23",
    basis: "Independent name and reviewed cached directory alias fixture",
    identityReview: {
      personId: "p",
      directoryNameHash: digest(normalizeName("Gloria Exampleton")),
      kind: "directory_alias_and_independent_name",
      evidenceHash: digest("inspected-source-fixture"),
      reviewedAt: "2026-10-23",
      basis: "Explicit reviewed identity bridge fixture",
    },
  };
  return { db, author, fact };
}

test("candidate audit is read-only and constructed emails never establish identity", () => {
  const { db, author } = fixture();
  try {
    upsertWork(
      db,
      { doi: "10.1234/gap", title: "Name gap", authors: [author] },
      "fixture",
    );
    const before = db.prepare("SELECT * FROM authorships").all();
    const audit = auditPublicationNameGaps(db);
    assert.equal(audit.counts.candidateOccurrences, 1);
    assert.equal(audit.reasons.needs_independent_name_evidence, 1);
    assert.deepEqual(db.prepare("SELECT * FROM authorships").all(), before);
    assert.notEqual(before[0].identity_status, "verified");
    assert.equal(
      auditPublicationNameGaps(db, { summaryOnly: true }).candidates,
      undefined,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM publication_name_evidence").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("audit distinguishes absent role data from a missing name bridge and excludes excluded papers", () => {
  const { db, author } = fixture();
  try {
    db.prepare("INSERT INTO aliases VALUES ('p',? ,?,'fixture')").run(
      author.name,
      normalizeName(author.name),
    );
    db.prepare("UPDATE people SET role=NULL WHERE id='p'").run();
    upsertWork(
      db,
      { doi: "10.1234/unknown-role", title: "Unknown role", authors: [author] },
      "fixture",
    );
    const excluded = upsertWork(
      db,
      { doi: "10.1234/excluded-gap", title: "Excluded gap", authors: [author] },
      "fixture",
    ).id;
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      excluded,
    );
    const audit = auditPublicationNameGaps(db);
    assert.equal(audit.counts.activeVersions, 1);
    assert.equal(audit.reasons.directory_match_without_supported_role, 1);
    assert.equal(audit.reasons.needs_independent_name_evidence, undefined);
  } finally {
    db.close();
  }
});

test("audit follows current directory clusters instead of the legacy narrow role map", () => {
  const { db, author } = fixture();
  try {
    db.prepare("UPDATE people SET name=?,role='other' WHERE id='p'").run(
      author.name,
    );
    db.prepare("INSERT INTO aliases VALUES ('p',?,?,'fixture')").run(
      author.name,
      normalizeName(author.name),
    );
    db.prepare(
      "INSERT INTO person_research_role_groups VALUES ('p','contractor','fixture','2026-10-26','reviewed cluster')",
    ).run();
    upsertWork(
      db,
      {
        doi: "10.1234/current-cluster",
        title: "Current cluster",
        authors: [author],
      },
      "fixture",
    );
    const audit = auditPublicationNameGaps(db);
    assert.equal(
      audit.reasons.directory_match_without_supported_role,
      undefined,
    );
    assert.equal(audit.reasons.needs_supported_identity_review, 1);
    assert.equal(audit.reasons.needs_independent_name_evidence, undefined);
    assert.equal(
      db.prepare("SELECT count(*) n FROM identity_reviews").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("audit separates name ambiguity and disagreement with a candidate email key", () => {
  const { db, author } = fixture();
  try {
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('q',?,'current','2026-10-26')",
    ).run(author.name);
    db.prepare("INSERT INTO aliases VALUES ('q',?,?,'fixture')").run(
      author.name,
      normalizeName(author.name),
    );
    upsertWork(
      db,
      {
        doi: "10.1234/key-disagreement",
        title: "Key disagreement",
        authors: [author],
      },
      "fixture",
    );
    assert.equal(
      auditPublicationNameGaps(db).reasons.directory_key_name_conflict,
      1,
    );
    db.prepare("UPDATE people SET name=? WHERE id='p'").run(author.name);
    db.prepare("INSERT INTO aliases VALUES ('p',?,?,'fixture')").run(
      author.name,
      normalizeName(author.name),
    );
    const audit = auditPublicationNameGaps(db);
    assert.equal(audit.reasons.ambiguous_directory_name, 1);
    assert.equal(audit.reasons.needs_independent_name_evidence, undefined);
  } finally {
    db.close();
  }
});

test("candidate counts distinguish recent appearances and deduplicated papers without leaking details in summaries", () => {
  const { db, author } = fixture();
  try {
    const old = upsertWork(
      db,
      {
        doi: "10.1234/old-gap",
        title: "Old gap",
        year: 2020,
        authors: [author],
      },
      "fixture",
    ).id;
    const recent = upsertWork(
      db,
      {
        doi: "10.1234/recent-gap",
        title: "Recent gap",
        year: 2026,
        authors: [author],
      },
      "fixture",
    ).id;
    db.prepare(
      "UPDATE paper_families SET canonical_work_id=? WHERE work_id=?",
    ).run(recent, old);
    const audit = auditPublicationNameGaps(db, { recentFromYear: 2025 });
    assert.equal(audit.counts.candidateOccurrences, 2);
    assert.equal(audit.counts.canonicalPapers, 1);
    assert.equal(audit.counts.recentCandidateOccurrences, 1);
    assert.equal(audit.counts.recentCanonicalPapers, 1);
    assert.equal(audit.candidates[0].recentOccurrences, 1);
    assert.equal(audit.candidates[0].examples[0].workId, recent);
    assert.equal(
      auditPublicationNameGaps(db, { summaryOnly: true }).candidates,
      undefined,
    );
    assert.throws(() => auditPublicationNameGaps(db, { recentFromYear: NaN }));
  } finally {
    db.close();
  }
});

test("stale indexed verification cannot hide an unresolved name candidate", () => {
  const { db, author } = fixture();
  try {
    const id = upsertWork(
      db,
      {
        doi: "10.1234/stale-index-gap",
        title: "Stale index",
        authors: [author],
      },
      "fixture",
    ).id;
    db.prepare(
      "UPDATE authorships SET identity_status='verified',person_id='p' WHERE work_id=?",
    ).run(id);
    assert.equal(identifyAuthor(db, id, 0, author).status, "unresolved");
    assert.equal(auditPublicationNameGaps(db).counts.candidateOccurrences, 1);
  } finally {
    db.close();
  }
});

test("audit explains duplicate author occurrences that the role-review guard withholds", () => {
  const { db, author } = fixture();
  try {
    db.prepare("UPDATE people SET name=?,role='other' WHERE id='p'").run(
      author.name,
    );
    db.prepare("INSERT INTO aliases VALUES ('p',?,?,'fixture')").run(
      author.name,
      normalizeName(author.name),
    );
    db.prepare(
      "INSERT INTO person_research_role_groups VALUES ('p','contractor','fixture','2026-10-26','reviewed')",
    ).run();
    upsertWork(
      db,
      {
        doi: "10.1234/repeated-author",
        title: "Repeated author",
        authors: [author, author],
      },
      "fixture",
    );
    const a = auditPublicationNameGaps(db);
    assert.equal(a.reasons.repeated_directory_person_on_work, 2);
    assert.equal(a.reasons.needs_supported_identity_review, undefined);
    assert.equal(
      db.prepare("SELECT count(*) n FROM identity_reviews").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("reviewed different-given-name bridges repair complete metadata and future imports idempotently", () => {
  const { db, author, fact } = fixture();
  try {
    const first = upsertWork(
      db,
      { doi: "10.1234/before", title: "Before", authors: [author] },
      "fixture",
    ).id;
    assert.notEqual(identifyAuthor(db, first, 0, author).status, "verified");
    assert.equal(importPublicationNameEvidence(db, [fact]).added, 1);
    assert.equal(importPublicationNameEvidence(db, [fact]).added, 0);
    applyCorroboratedIdentityRepair(db, buildCorroboratedIdentityRepair(db));
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id=?").get(first)
        .role,
      "trainee",
    );
    const future = upsertWork(
      db,
      { doi: "10.1234/after", title: "After", authors: [author] },
      "fixture",
    ).id;
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id=?").get(future)
        .role,
      "trainee",
    );
    assert.equal(identifyAuthor(db, future, 0, author).personId, "p");
    assert.equal(auditPublicationNameGaps(db).counts.candidateOccurrences, 0);
    // The daily role-review phase also persists the future paper's binding.
    applyCorroboratedIdentityRepair(db, buildCorroboratedIdentityRepair(db));
    assert.equal(buildCorroboratedIdentityRepair(db).candidateWorks, 0);
    assert.match(
      db.prepare("SELECT basis FROM publication_name_evidence").get().basis,
      /identityReview/,
    );
  } finally {
    db.close();
  }
});

test("different-given-name importer rejects unreviewed, wrong-person, stale-name and unbound-alias facts atomically", () => {
  const { db, fact } = fixture();
  try {
    for (const identityReview of [
      undefined,
      { ...fact.identityReview, personId: "q" },
      { ...fact.identityReview, directoryNameHash: digest("another person") },
      { ...fact.identityReview, evidenceHash: "" },
      { ...fact.identityReview, kind: "guessed_nickname" },
    ])
      assert.throws(() =>
        importPublicationNameEvidence(db, [{ ...fact, identityReview }]),
      );
    assert.throws(() =>
      importPublicationNameEvidence(db, [
        fact,
        { ...fact, name: "Noelle Exampleton" },
      ]),
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM publication_name_evidence").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("bridges preserve missing-affiliation, initials, middle-name conflict, curator rejection and unknown-role guards", () => {
  const { db, author, fact } = fixture();
  try {
    importPublicationNameEvidence(db, [fact]);
    for (const a of [
      { ...author, affiliations: [] },
      { ...author, name: "N Exampleton" },
      { ...author, name: "Nadine B Exampleton" },
    ])
      assert.notEqual(identifyAuthor(db, "w", 0, a).status, "verified");
    db.prepare("UPDATE people SET role=NULL WHERE id='p'").run();
    assert.equal(identifyAuthor(db, "w", 0, author).role, "unknown");
    db.prepare("UPDATE people SET status='alumni' WHERE id='p'").run();
    assert.equal(identifyAuthor(db, "w", 0, author).role, "alumni");
    const id = upsertWork(
      db,
      { doi: "10.1234/rejected", title: "Rejected", authors: [author] },
      "fixture",
    ).id;
    db.prepare(
      "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,0,'p','rejected','curator')",
    ).run(id);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      id,
      authorFingerprint(author),
    );
    assert.equal(identifyAuthor(db, id, 0, author).status, "rejected");
    assert.equal(
      identifyAuthor(db, id, 0, { ...author, name: "Nadine Exampleton" }).status,
      "review_stale",
    );
  } finally {
    db.close();
  }
});

test("source authority is invalid when its identifier is removed or later shared with another person", () => {
  const { db, author, fact } = fixture();
  try {
    importPublicationNameEvidence(db, [fact]);
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('q','Another Person','current','2026-10-23')",
    ).run();
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('q','nih_email_sha256',?,'fixture','2026-10-23')",
    ).run(digest(fact.institutionalEmail));
    assert.deepEqual(sourcedPublicationNames(db, "p"), []);
    assert.notEqual(identifyAuthor(db, "w", 0, author).status, "verified");
    assert.throws(() => importPublicationNameEvidence(db, [fact]), /ambiguous/);
    db.prepare("DELETE FROM person_identity_keys").run();
    assert.deepEqual(sourcedPublicationNames(db, "p"), []);
  } finally {
    db.close();
  }
});
