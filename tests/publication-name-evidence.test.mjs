import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { digest } from "../server/metadata-utils.mjs";
import {
  identifyAuthor,
  roleCategory,
  authorFingerprint,
} from "../server/knowledge.mjs";
import { importPublicationNameEvidence } from "../server/publication-name-evidence.mjs";
import {
  compatiblePrintedName,
  directoryNameMatcher,
} from "../server/author-names.mjs";
import {
  buildCorroboratedIdentityRepair,
  applyCorroboratedIdentityRepair,
  buildCoauthorMetadataPlan,
} from "../server/coauthor-metadata.mjs";

function fixture(status = "current", role = "senior_investigator") {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO people(id,name,status,role,is_pi,source_date) VALUES ('p','Robin Rivera-Garcia',?,?,1,'2026-10-13')",
  ).run(status, role);
  db.prepare(
    "INSERT INTO aliases VALUES ('p','Robin Rivera-Garcia','robin rivera garcia','fixture')",
  ).run();
  db.prepare(
    "INSERT INTO person_identity_keys VALUES ('p','nih_email_sha256',?,'fixture','2026-10-13')",
  ).run(digest("fixture.two@mail.nih.gov"));
  const fact = {
    name: "Robin Rivera",
    publicEmail: "fixture.two@mail.nih.gov",
    sourceUrl: "https://irp.nih.gov/pi/fixture",
    observedAt: "2026-10-22",
    basis:
      "Independent official profile name and public institutional contact fixture",
  };
  const author = {
    name: "Robin Rivera",
    affiliations: ["NICHD, NIH"],
    email: "fixture.two@mail.nih.gov",
  };
  return { db, fact, author };
}
test("sourced publication name bridges a compound surname only with institutional evidence", () => {
  const { db, fact, author } = fixture();
  try {
    assert.equal(
      compatiblePrintedName(author.name, "Robin Rivera-Garcia"),
      false,
    );
    assert.notEqual(identifyAuthor(db, "w", 0, author).status, "verified");
    assert.deepEqual(importPublicationNameEvidence(db, [fact]), {
      added: 1,
      facts: 1,
      people: 1,
    });
    assert.equal(importPublicationNameEvidence(db, [fact]).added, 0);
    assert.equal(identifyAuthor(db, "w", 0, author).role, "pi");
    assert.equal(
      identifyAuthor(db, "w", 0, { name: author.name, affiliations: ["NICHD"] })
        .status,
      "verified",
    );
    assert.notEqual(
      identifyAuthor(db, "w", 0, { name: author.name, affiliations: [] })
        .status,
      "verified",
    );
    assert.notEqual(
      identifyAuthor(db, "w", 0, { name: "Rivera R", affiliations: ["NICHD"] })
        .status,
      "verified",
    );
    assert.equal(
      identifyAuthor(db, "w", 0, { ...author, name: "Rivera R" }).status,
      "verified",
    );
    assert.notEqual(
      identifyAuthor(db, "w", 0, { ...author, name: "Rodrigo Rivera" }).status,
      "verified",
    );
    assert.deepEqual(directoryNameMatcher(db)(author.name), [
      { person_id: "p" },
    ]);
  } finally {
    db.close();
  }
});
test("publication-name import rejects untrusted sources, missing/ambiguous keys, malformed names and stale identity data", () => {
  const { db, fact } = fixture();
  try {
    for (const bad of [
      { sourceUrl: "https://nih.gov.evil.example/profile" },
      { sourceUrl: "http://irp.nih.gov/pi/x" },
      { publicEmail: "nobody@example.com" },
      { publicEmail: "missing@nih.gov" },
      { name: "R Rivera" },
      { name: "Robert Rivera" },
      { observedAt: "" },
    ])
      assert.throws(() =>
        importPublicationNameEvidence(db, [{ ...fact, ...bad }]),
      );
    assert.equal(
      db.prepare("SELECT count(*) n FROM publication_name_evidence").get().n,
      0,
    );
    assert.throws(() =>
      importPublicationNameEvidence(db, [
        fact,
        { ...fact, publicEmail: "missing@nih.gov" },
      ]),
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM publication_name_evidence").get().n,
      0,
    );
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('q','Robin Other','current','2026-10-13')",
    ).run();
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('q','nih_email_sha256',?,'fixture','2026-10-13')",
    ).run(digest(fact.publicEmail));
    assert.throws(() => importPublicationNameEvidence(db, [fact]), /ambiguous/);
  } finally {
    db.close();
  }
});
test("documented aliases do not override conflicting identifiers, collisions or curator reviews", () => {
  const { db, fact, author } = fixture();
  try {
    const { id } = upsertWork(
      db,
      { doi: "10.1234/name", title: "Fixture", authors: [author] },
      "fixture",
    );
    importPublicationNameEvidence(db, [fact]);
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('q','Robin Other','current','fellow','2026-10-13')",
    ).run();
    db.prepare(
      "INSERT INTO aliases VALUES ('q','Robin Other','robin other','fixture')",
    ).run();
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('q','nih_email_sha256',?,'fixture','2026-10-13')",
    ).run(digest("other@nih.gov"));
    assert.notEqual(
      identifyAuthor(db, id, 0, { ...author, email: "other@nih.gov" }).status,
      "verified",
    );
    assert.notEqual(
      identifyAuthor(db, id, 0, {
        ...author,
        affiliations: ["NICHD; other@nih.gov"],
      }).status,
      "verified",
    );
    importPublicationNameEvidence(db, [
      {
        ...fact,
        publicEmail: "other@nih.gov",
        sourceUrl: "https://irp.nih.gov/pi/other-fixture",
      },
    ]);
    assert.notEqual(
      identifyAuthor(db, id, 0, { name: fact.name, affiliations: ["NICHD"] })
        .status,
      "verified",
    );
    assert.equal(identifyAuthor(db, id, 0, author).personId, "p");
    db.prepare(
      "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,0,'p','rejected','curator')",
    ).run(id);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      id,
      authorFingerprint(author),
    );
    assert.equal(identifyAuthor(db, id, 0, author).status, "rejected");
    assert.equal(
      identifyAuthor(db, id, 0, { ...author, name: "Robin J Rivera" }).status,
      "review_stale",
    );
  } finally {
    db.close();
  }
});
test("scientific-director precedence requires a separate PI flag and preserves alumni/unknown status", () => {
  for (const status of ["current", "alumni", "unresolved"]) {
    const { db, fact, author } = fixture(status, "scientific_director");
    try {
      importPublicationNameEvidence(db, [fact]);
      assert.equal(
        identifyAuthor(db, "w", 0, author).role,
        status === "current"
          ? "pi"
          : status === "alumni"
            ? "alumni"
            : "unknown",
      );
      assert.equal(
        roleCategory({ status, is_pi: 0 }, { role: "scientific_director" }),
        status === "alumni" ? "alumni" : "unknown",
      );
    } finally {
      db.close();
    }
  }
});
test("full-database repair covers complete metadata, preserves exclusions, records recovery and is repeat-safe", () => {
  const { db, fact, author } = fixture();
  try {
    const a = { name: author.name, affiliations: ["NICHD, NIH"] };
    const { id } = upsertWork(
      db,
      { doi: "10.1234/complete", title: "Complete metadata", authors: [a] },
      "fixture",
    );
    const excluded = upsertWork(
      db,
      { doi: "10.1234/excluded", title: "Excluded", authors: [a] },
      "fixture",
    ).id;
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      excluded,
    );
    const oldExcluded = db
      .prepare("SELECT * FROM authorships WHERE work_id=?")
      .all(excluded);
    importPublicationNameEvidence(db, [fact]);
    const plan = buildCorroboratedIdentityRepair(db);
    assert.equal(plan.works.length, 1);
    assert.equal(plan.works[0].id, id);
    const applied = applyCorroboratedIdentityRepair(db, plan);
    assert.equal(applied.works, 1);
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id=?").get(id).role,
      "pi",
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM observations WHERE source='corroborated-identity-repair'",
        )
        .get().n,
      1,
    );
    assert.deepEqual(
      db.prepare("SELECT * FROM authorships WHERE work_id=?").all(excluded),
      oldExcluded,
    );
    assert.equal(buildCorroboratedIdentityRepair(db).candidateWorks, 0);
  } finally {
    db.close();
  }
});
test("sourced unknown roles stay unknown and stale source keys cannot authorize aliases", () => {
  const { db, fact, author } = fixture("current", "other");
  try {
    importPublicationNameEvidence(db, [fact]);
    const resolved = identifyAuthor(db, "w", 0, author);
    assert.equal(resolved.status, "verified");
    assert.equal(resolved.role, "unknown");
    db.prepare("DELETE FROM person_identity_keys").run();
    assert.notEqual(identifyAuthor(db, "w", 0, author).status, "verified");
  } finally {
    db.close();
  }
});
test("same-DOI metadata recognizes independently sourced names without weakening author alignment", () => {
  const { db, fact, author } = fixture();
  try {
    const orcid = "0000-0002-1825-0097";
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('p','orcid',?,'fixture','2026-10-13')",
    ).run(orcid);
    const { id } = upsertWork(
      db,
      {
        doi: "10.1234/metadata",
        title: "Source metadata",
        authors: [{ name: "Rivera R", affiliations: [] }],
      },
      "fixture",
    );
    importPublicationNameEvidence(db, [fact]);
    const w = db.prepare("SELECT * FROM works WHERE id=?").get(id);
    const metadata = {
      doi: w.doi,
      title: w.title,
      source: "crossref-author-metadata",
      authors: [{ ...author, orcid }],
    };
    assert.equal(
      buildCoauthorMetadataPlan(db, w, metadata).authors[0].name,
      author.name,
    );
    assert.throws(
      () =>
        buildCoauthorMetadataPlan(db, w, {
          ...metadata,
          authors: [{ ...author, orcid }, author],
        }),
      /count_conflict/,
    );
  } finally {
    db.close();
  }
});
