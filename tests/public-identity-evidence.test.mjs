import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { digest, normalizeName } from "../server/metadata-utils.mjs";
import { importPublicationNameEvidence } from "../server/publication-name-evidence.mjs";
import { importPublicIdentityEvidence } from "../server/public-identity-evidence.mjs";
import {
  buildCorroboratedIdentityRepair,
  applyCorroboratedIdentityRepair,
} from "../server/coauthor-metadata.mjs";

function fixture() {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO people(id,name,status,role,is_pi,is_dir,source_date) VALUES ('p','Robin Rivera-Garcia','current','senior_investigator',1,1,'2026-10-13')",
  ).run();
  db.prepare(
    "INSERT INTO aliases VALUES ('p','Robin Rivera-Garcia','robin rivera garcia','fixture')",
  ).run();
  db.prepare(
    "INSERT INTO person_identity_keys VALUES ('p','nih_email_sha256',?,'fixture','2026-10-13')",
  ).run(digest("fixture.two@mail.nih.gov"));
  importPublicationNameEvidence(db, [
    {
      name: "Robin Rivera",
      publicEmail: "fixture.two@mail.nih.gov",
      sourceUrl: "https://irp.nih.gov/pi/robin-rivera",
      observedAt: "2026-10-22",
      basis: "Official NIH profile and institutional contact fixture",
    },
  ]);
  const fact = {
    personId: "p",
    kind: "orcid",
    value: "0000-0000-0000-0028",
    printedName: "Robin Rivera",
    sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/99900002/",
    nameEvidenceSourceUrl: "https://irp.nih.gov/pi/robin-rivera",
    directoryNameHash: digest(normalizeName("Robin Rivera-Garcia")),
    observedAt: "2026-10-23",
    basis: "PubMed assigns the ORCID to this author with NICHD affiliation",
  };
  return { db, fact };
}

test("reviewed public ORCID evidence repairs compatible occurrences without changing directory facts", () => {
  const { db, fact } = fixture();
  try {
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('q','Casey Moss','current','2026-10-13')",
    ).run();
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('q','nih_email_sha256',?,'fixture','2026-10-13')",
    ).run(digest("fixture.one@nih.gov"));
    const { id } = upsertWork(
      db,
      {
        doi: "10.1234/rivera-orcid",
        title: "ORCID-only identity fixture",
        authors: [
          {
            name: "R Rivera",
            orcid: "https://orcid.org/0000-0000-0000-0028",
            affiliations: [
              "Perinatology Research Branch, NICHD; fixture.one@nih.gov; fixture.two@mail.nih.gov",
            ],
          },
        ],
      },
      "fixture",
    );
    assert.equal(
      db.prepare("SELECT identity_status FROM authorships").get()
        .identity_status,
      "unresolved",
    );
    assert.deepEqual(importPublicIdentityEvidence(db, [fact]), {
      facts: 1,
      people: 1,
      identityKeysAdded: 1,
      evidenceAdded: 1,
    });
    assert.deepEqual(importPublicIdentityEvidence(db, [fact]), {
      facts: 1,
      people: 1,
      identityKeysAdded: 0,
      evidenceAdded: 0,
    });
    const plan = buildCorroboratedIdentityRepair(db);
    assert.equal(plan.candidateWorks, 1);
    assert.equal(plan.withheld.length, 0);
    applyCorroboratedIdentityRepair(db, plan);
    assert.deepEqual(
      {
        ...db
          .prepare(
            "SELECT person_id,identity_status,role FROM authorships WHERE work_id=?",
          )
          .get(id),
      },
      { person_id: "p", identity_status: "verified", role: "pi" },
    );
    assert.deepEqual(
      {
        ...db
          .prepare("SELECT status,role,is_pi,is_dir FROM people WHERE id='p'")
          .get(),
      },
      { status: "current", role: "senior_investigator", is_pi: 1, is_dir: 1 },
    );
  } finally {
    db.close();
  }
});

test("reviewed ORCID facts permit middle initials, still reject initial-only given names, and respect caller transactions", () => {
  const { db, fact } = fixture();
  try {
    importPublicationNameEvidence(db, [
      {
        name: "Robin A Rivera",
        publicEmail: "fixture.two@mail.nih.gov",
        sourceUrl: fact.nameEvidenceSourceUrl,
        observedAt: "2026-10-26",
        basis:
          "Inspected publication author with expanded given name and middle initial fixture",
      },
    ]);
    const middle = { ...fact, printedName: "Robin A Rivera" };
    assert.throws(() =>
      importPublicIdentityEvidence(db, [
        { ...middle, printedName: "R A Rivera" },
      ]),
    );
    assert.throws(() =>
      importPublicIdentityEvidence(db, [
        { ...middle, printedName: "Robin A R" },
      ]),
    );
    db.exec("BEGIN IMMEDIATE");
    assert.equal(
      importPublicIdentityEvidence(db, [middle], { transaction: false })
        .identityKeysAdded,
      1,
    );
    db.exec("ROLLBACK");
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM person_identity_keys WHERE kind='orcid'",
        )
        .get().n,
      0,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM public_identity_evidence").get().n,
      0,
    );
    assert.equal(
      importPublicIdentityEvidence(db, [middle]).identityKeysAdded,
      1,
    );
  } finally {
    db.close();
  }
});

test("public identity import rejects name-only, stale, conflicting and unapproved facts atomically", () => {
  const { db, fact } = fixture();
  try {
    for (const bad of [
      { sourceUrl: "https://example.com/paper" },
      { kind: "email" },
      { value: "not-an-orcid" },
      { printedName: "R Rivera" },
      { personId: "missing" },
      { directoryNameHash: "0".repeat(64) },
      { nameEvidenceSourceUrl: "https://irp.nih.gov/pi/missing" },
      { observedAt: "" },
      { basis: "" },
    ])
      assert.throws(() =>
        importPublicIdentityEvidence(db, [{ ...fact, ...bad }]),
      );
    assert.equal(
      db.prepare("SELECT count(*) n FROM public_identity_evidence").get().n,
      0,
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM person_identity_keys WHERE kind='orcid'",
        )
        .get().n,
      0,
    );
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('q','Other Person','current','2026-10-23')",
    ).run();
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('q','orcid',?,'fixture','2026-10-23')",
    ).run(fact.value);
    assert.throws(
      () => importPublicIdentityEvidence(db, [fact]),
      /another person/,
    );
  } finally {
    db.close();
  }
});
