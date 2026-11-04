import test from "node:test";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openDb,
  upsertWork,
  publicWork,
  digest,
  normalizeName,
} from "../server/db.mjs";
import {
  termsFromRaw,
  syncFamilies,
  queueDuplicates,
  roleCategory,
} from "../server/knowledge.mjs";
import { normalizeOrcid } from "../server/metadata-utils.mjs";
import { exportAnalysisDatabases } from "../server/analysis-databases.mjs";
function seedPerson(db, id, name, role, status = "current") {
  db.prepare(
    "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,?,?,?)",
  ).run(id, name, status, role, "2026-10-13");
  db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
    id,
    name,
    normalizeName(name),
    "synthetic",
  );
}
test("A shared full name and NICHD affiliation alone do not verify identity or grant a role color", () => {
  const db = openDb(":memory:");
  try {
    seedPerson(db, "p", "Jane Doe", "principal_investigator");
    const { id } = upsertWork(
      db,
      {
        title: "Evidence test",
        authors: [{ name: "Jane Doe", affiliations: ["NICHD, NIH"] }],
      },
      "test",
    );
    const a = publicWork(db, db.prepare("SELECT * FROM works").get())
      .authors[0];
    assert.equal(a.identity.status, "candidate");
    assert.equal(a.identity.role, "unknown");
    assert.equal(a.nichdEvidence.kind, "affiliation");
    assert.equal(
      db.prepare("SELECT count(*) n FROM authorships WHERE work_id=?").get(id)
        .n,
      1,
    );
  } finally {
    db.close();
  }
});
test("Public institutional identifier plus full name verifies identity and distinguishes PI, scientist, trainee and alumni", () => {
  const db = openDb(":memory:");
  try {
    for (const [i, role, status, expected] of [
      [1, "principal_investigator", "current", "pi"],
      [2, "staff_scientist", "current", "staff_scientist"],
      [3, "fellow", "current", "trainee"],
      [4, "principal_investigator", "alumni", "alumni"],
      [5, "staff", "current", "unknown"],
      [6, "special_volunteer", "current", "special_volunteer"],
      [7, "special_volunteer", "alumni", "alumni"],
      [8, "special_volunteer", "unresolved", "unknown"],
    ]) {
      const name = `Test Author${i}`,
        email = `fixture${i}@nih.gov`;
      seedPerson(db, `p${i}`, name, role, status);
      db.prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)").run(
        `p${i}`,
        "nih_email_sha256",
        digest(email),
        "synthetic",
        "2026-10-13",
      );
      const { id } = upsertWork(
        db,
        {
          title: `Role ${i}`,
          authors: [{ name, affiliations: [`NICHD, NIH; ${email}`] }],
        },
        "test",
      );
      const a = publicWork(
        db,
        db.prepare("SELECT * FROM works WHERE id=?").get(id),
      ).authors[0];
      assert.equal(a.identity.status, "verified");
      assert.equal(a.identity.role, expected);
      assert.equal(a.identity.roleAsOf, "2026-10-13");
    }
  } finally {
    db.close();
  }
});
test("Author introductions use verified current directory roles and omit stale or inactive context", () => {
  const db = openDb(":memory:");
  try {
    seedPerson(db, "intro", "Jane Doe", "postbac");
    db.exec(`INSERT INTO labs VALUES ('section','Section on Example Research',NULL,'2026-10-13');
      UPDATE people SET current_lab_id='section' WHERE id='intro'`);
    const email = "intro-fixture@nih.gov";
    const { id } = upsertWork(
      db,
      {
        title: "Synthetic author introduction",
        authors: [{ name: "Jane Doe", affiliations: [`NICHD; ${email}`] }],
      },
      "test",
    );
    const readAuthor = () =>
      publicWork(db, db.prepare("SELECT * FROM works WHERE id=?").get(id))
        .authors[0];
    assert.equal(
      readAuthor().introduction,
      null,
      "A name-only candidate has no introduction",
    );
    db.prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)").run(
      "intro",
      "nih_email_sha256",
      digest(email),
      "synthetic",
      "2026-10-13",
    );
    processMetadataChanges(db, { limit: 100000 });
    assert.equal(
      readAuthor().introduction,
      "Postbac with the Section on Example Research",
    );
    db.exec("UPDATE labs SET source_date='2025-01-01'");
    assert.equal(
      readAuthor().introduction,
      "Postbac",
      "Stale lab context is omitted",
    );
    db.exec("UPDATE people SET status='alumni' WHERE id='intro'");
    processMetadataChanges(db, { limit: 100000 });
    assert.equal(
      readAuthor().introduction,
      null,
      "Retained roles must not imply a current appointment",
    );
    db.exec("UPDATE people SET status='unresolved' WHERE id='intro'");
    processMetadataChanges(db, { limit: 100000 });
    assert.equal(readAuthor().introduction, null);
    db.exec(
      "UPDATE people SET status='current',role='other',current_lab_id=NULL WHERE id='intro'",
    );
    processMetadataChanges(db, { limit: 100000 });
    assert.equal(
      readAuthor().introduction,
      null,
      "Missing useful information stays empty",
    );
  } finally {
    db.close();
  }
});
test("Special-volunteer titles refine only generic roles and preserve status precedence", () => {
  for (const title of [
    "Special Volunteer",
    "Special Volunteer (Clinical Fellow)",
    "Special Volunteer (Senior Investigator)",
    "  SPECIAL   VOLUNTEER (NICHD)  ",
  ])
    assert.equal(
      roleCategory(
        { status: "current", role: "other", is_pi: 1 },
        { role: "other", title },
      ),
      "special_volunteer",
    );
  for (const title of [
    "Volunteer",
    "Former Special Volunteer",
    "Special Volunteer coordinator",
    "Staff Scientist",
    "",
  ])
    assert.equal(
      roleCategory(
        { status: "current", role: "other" },
        { role: "other", title },
      ),
      "unknown",
    );
  assert.equal(
    roleCategory(
      { status: "alumni" },
      { role: "other", title: "Special Volunteer" },
    ),
    "alumni",
  );
  assert.equal(
    roleCategory(
      { status: "unresolved" },
      { role: "other", title: "Special Volunteer" },
    ),
    "unknown",
  );
  assert.equal(
    roleCategory(
      { status: "current" },
      { role: "staff_scientist", title: "Special Volunteer" },
    ),
    "staff_scientist",
  );
});
test("Ambiguous directory identifiers and initials are not treated as verified identities", () => {
  const db = openDb(":memory:");
  try {
    seedPerson(db, "p", "Jane Doe", "staff_scientist");
    seedPerson(db, "q", "Other Doe", "fellow");
    for (const p of ["p", "q"])
      db.prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)").run(
        p,
        "nih_email_sha256",
        digest("shared@nih.gov"),
        "synthetic",
        "2026-01-01",
      );
    const { id } = upsertWork(
      db,
      {
        title: "Ambiguity",
        authors: [
          { name: "Jane Doe", affiliations: ["NICHD; shared@nih.gov"] },
          { name: "J Doe", affiliations: ["NICHD; shared@nih.gov"] },
        ],
      },
      "test",
    );
    const a = publicWork(
      db,
      db.prepare("SELECT * FROM works WHERE id=?").get(id),
    ).authors;
    assert.notEqual(a[0].identity.status, "verified");
    assert.notEqual(a[1].identity.status, "verified");
    assert.notEqual(
      db.prepare("SELECT author_id FROM authorships WHERE position=0").get()
        .author_id,
      db.prepare("SELECT author_id FROM authorships WHERE position=1").get()
        .author_id,
    );
  } finally {
    db.close();
  }
});
test("Publisher-linked preprint and journal manifestations collapse to one preferred entry without deleting either source or files", () => {
  const db = openDb(":memory:");
  try {
    const pre = upsertWork(
      db,
      {
        doi: "10.1101/example",
        title: "Original title",
        type: "preprint",
        published: "2020-01-01",
        raw: { published: "10.1234/journal", category: "cell biology" },
      },
      "biorxiv",
    );
    const journal = upsertWork(
      db,
      {
        doi: "10.1234/journal",
        title: "Revised title",
        type: "article",
        journal: "Example journal",
        published: "2021-01-01",
      },
      "pubmed",
    );
    assert.equal(
      db.prepare("SELECT count(DISTINCT family_id) n FROM paper_families").get()
        .n,
      1,
    );
    assert.equal(
      db
        .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
        .get(pre.id).canonical_work_id,
      journal.id,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM observations").get().n, 2);
    assert.equal(
      publicWork(
        db,
        db.prepare("SELECT * FROM works WHERE id=?").get(journal.id),
      ).versions.length,
      2,
    );
    db.prepare(
      "INSERT INTO family_reviews VALUES (?,?,?,?,CURRENT_TIMESTAMP)",
    ).run(
      pre.id,
      journal.id,
      "rejected",
      "Synthetic correction: publisher link was erroneous",
    );
    syncFamilies(db);
    assert.equal(
      db.prepare("SELECT count(DISTINCT family_id) n FROM paper_families").get()
        .n,
      2,
    );
  } finally {
    db.close();
  }
});
test("Matching conference/journal titles are queued, not automatically merged", () => {
  const db = openDb(":memory:");
  try {
    for (const [doi, type] of [
      ["10.1/conference", "conference-paper"],
      ["10.1/journal", "article"],
    ])
      upsertWork(
        db,
        {
          title: "A sufficiently long shared title about development",
          doi,
          type,
          authors: [{ name: "Jane Doe" }],
          published: "2021",
        },
        "test",
      );
    assert.equal(queueDuplicates(db), 1);
    assert.equal(
      db.prepare("SELECT count(DISTINCT family_id) n FROM paper_families").get()
        .n,
      2,
    );
  } finally {
    db.close();
  }
});
test("Identifier-free numerical gene titles are never merged by person-name normalization", () => {
  const db = openDb(":memory:");
  try {
    upsertWork(db, { title: "BRCA1 in cancer" }, "test");
    upsertWork(db, { title: "BRCA2 in cancer" }, "test");
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
  } finally {
    db.close();
  }
});
test("MeSH provenance, descriptor IDs and major-topic flags remain separate from keywords and bioRxiv categories", () => {
  const terms = termsFromRaw(
    {
      MedlineCitation: {
        MeshHeadingList: {
          MeshHeading: [
            {
              DescriptorName: {
                "#text": "Humans",
                "@_UI": "D006801",
                "@_MajorTopicYN": "N",
              },
            },
            {
              DescriptorName: {
                "#text": "RNA Splicing",
                "@_UI": "D012326",
                "@_MajorTopicYN": "Y",
              },
              QualifierName: { "#text": "genetics", "@_UI": "Q000235" },
            },
          ],
        },
        KeywordList: { Keyword: ["neurodevelopment"] },
      },
    },
    "pubmed",
  );
  assert.equal(terms[1].id, "D012326");
  assert.equal(terms[1].major, 1);
  assert.equal(terms[1].qualifiers[0].label, "genetics");
  assert.equal(terms[2].scheme, "author_keyword");
  assert.equal(
    termsFromRaw({ category: "Neuroscience" }, "biorxiv")[0].scheme,
    "biorxiv_category",
  );
  assert.equal(
    normalizeOrcid("https://orcid.org/0000-0002-1825-0097"),
    "0000-0002-1825-0097",
  );
  assert.equal(normalizeOrcid("0000-0002-1825-0098"), null);
});
test("Two analysis databases share a consistent export ID and joinable identities without private directory contact keys", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "nichd-analysis-")),
    db = openDb(path.join(root, "nichd-pub.sqlite"));
  try {
    seedPerson(db, "p", "Jane Doe", "staff_scientist");
    db.prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)").run(
      "p",
      "nih_email_sha256",
      digest("private-directory-only@nih.gov"),
      "synthetic",
      "2026-01-01",
    );
    upsertWork(
      db,
      {
        title: "Snapshot paper",
        authors: [{ name: "Jane Doe", affiliations: ["NICHD"] }],
        raw: { category: "Neuroscience", version: "1" },
      },
      "biorxiv",
    );
    const result = await exportAnalysisDatabases(db, root),
      folder = path.join(root, result.relativePath),
      p = new DatabaseSync(path.join(folder, "papers.sqlite"), {
        readOnly: true,
      }),
      a = new DatabaseSync(path.join(folder, "authors.sqlite"), {
        readOnly: true,
      });
    try {
      assert.equal(
        p.prepare("SELECT export_id FROM export_metadata").get().export_id,
        a.prepare("SELECT export_id FROM export_metadata").get().export_id,
      );
      const edge = p.prepare("SELECT author_id FROM paper_author_edges").get();
      assert.ok(
        a.prepare("SELECT 1 FROM authors WHERE id=?").get(edge.author_id),
      );
      assert.equal(
        a
          .prepare(
            "SELECT count(*) n FROM sqlite_master WHERE name='person_identity_keys'",
          )
          .get().n,
        0,
      );
      assert.equal(
        a.prepare("PRAGMA integrity_check").get().integrity_check,
        "ok",
      );
      assert.equal(
        JSON.parse(readFileSync(path.join(folder, "manifest.json")))
          .crossDatabaseAuthorReferencesVerified,
        true,
      );
    } finally {
      p.close();
      a.close();
    }
  } finally {
    db.close();
  }
});
