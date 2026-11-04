import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb, setSetting, upsertWork } from "../server/db.mjs";
import { digest, normalizeName } from "../server/metadata-utils.mjs";
import { identifyAuthor } from "../server/knowledge.mjs";
import {
  storedJatsAuthorMetadata,
  storedAuthorMetadata,
} from "../server/stored-author-metadata.mjs";
import {
  cachedIdentityMetadata,
  buildInitialIdentityPlan,
  applyInitialIdentityPlan,
} from "../server/review-initial-identities.mjs";

// Synthetic front matter reproduces the reported shape: old citation metadata
// has only a first-author address; JATS explicitly assigns a different author.
const xml = `<?xml version="1.0"?><!DOCTYPE article SYSTEM "journal.dtd"><article><front><article-meta>
<article-id pub-id-type="doi">10.1234/stored</article-id><article-id pub-id-type="pmid">123</article-id>
<title-group><article-title>Studies on <italic>Xenopus laevis </italic>intestine &amp; development</article-title></title-group>
<contrib-group content-type="author">
<contrib><name><surname>Researcher</surname><given-names>First</given-names></name><xref ref-type="aff" rid="outside"/></contrib>
<contrib><name><surname>Scientist</surname><given-names>Alex</given-names></name><xref ref-type="aff" rid="nichd"/><xref ref-type="corresp" rid="contact"/></contrib>
<contrib><name><surname>Colleague</surname><given-names>Other</given-names></name></contrib>
</contrib-group><aff id="nichd"><label>1</label>Section on Morphogenesis, <institution>NICHD</institution>, NIH</aff>
<aff id="outside"><label>2</label>Other University</aff>
<author-notes><corresp id="contact">shared@nih.gov</corresp></author-notes>
<abstract><p>Abstract content must not enter author evidence.</p></abstract>
</article-meta></front><body><p>Body content must not enter author evidence.</p></body>
<back><ref-list><ref><name><surname>Fake</surname><given-names>Reference</given-names></name></ref></ref-list></back></article>`;

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "stored-author-metadata-"));
  const db = openDb(":memory:");
  setSetting(db, "identity-resolution-policy", { enabled: true });
  db.exec(
    "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES ('p','Alex Scientist, PH. D.','alex','current','senior_investigator',1,1,'2026-10-26','2026-10-26')",
  );
  db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
    "p",
    "Alex Scientist",
    normalizeName("Alex Scientist"),
  );
  const authors = [
    { name: "First Researcher", affiliations: ["Other University"] },
    { name: "Alex Scientist", affiliations: [] },
    { name: "Other Colleague", affiliations: [] },
  ];
  const id = upsertWork(
    db,
    {
      doi: "10.1234/stored",
      pmid: "123",
      title: "Studies on Xenopus laevis intestine & development",
      authors,
    },
    "fixture",
  ).id;
  mkdirSync(path.join(root, "papers"));
  writeFileSync(path.join(root, "papers", "article.xml"), xml);
  db.prepare(
    "INSERT INTO files(id,work_id,relative_path,sha256,media_type,source_url,license,version,downloaded_at) VALUES ('f',?,'papers/article.xml',?,'application/xml','https://example.org/stored.xml','https://creativecommons.org/licenses/by/4.0/','repository full-text XML','2026-10-23')",
  ).run(id, digest(xml));
  return {
    db,
    root,
    id,
    authors,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("stored JATS uses explicit author links, preserves mixed text, and omits body, shared correspondence and unassigned affiliations", () => {
  const m = storedJatsAuthorMetadata(xml);
  assert.equal(m.title, "Studies on Xenopus laevis intestine & development");
  assert.equal(m.authors.length, 3);
  assert.deepEqual(m.authors[0].affiliations, ["Other University"]);
  assert.deepEqual(m.authors[1].affiliations, [
    "Section on Morphogenesis, NICHD, NIH",
  ]);
  assert.deepEqual(m.authors[2].affiliations, []);
  assert.ok(!JSON.stringify(m).includes("shared@"));
  assert.ok(!JSON.stringify(m).includes("content must not"));
  const inline = xml.replace(
    '<xref ref-type="aff" rid="nichd"/>',
    "<aff>NICHD, NIH</aff>",
  );
  assert.deepEqual(storedJatsAuthorMetadata(inline).authors[1].affiliations, [
    "NICHD, NIH",
  ]);
});

test("unusable JATS front matter cannot create identity evidence", () => {
  for (const broken of [
    xml.replace('rid="nichd"', 'rid="absent"'),
    xml.replace('<aff id="outside">', '<aff id="nichd">'),
    xml.replace(
      "</article-meta>",
      '<article-id pub-id-type="doi">10.1234/different</article-id></article-meta>',
    ),
    xml.replace("</front>", ""),
    xml.replace(
      "<name><surname>Colleague</surname><given-names>Other</given-names></name>",
      "<name><surname>Unknown</surname></name>",
    ),
    xml.replace("</article>", "<front><article-meta/></front></article>"),
  ])
    assert.throws(() => storedJatsAuthorMetadata(broken));
});

test("JATS preserves collective authors and assigns only direct per-author email, never shared correspondence", () => {
  const collective = xml.replace(
    "<name><surname>Colleague</surname><given-names>Other</given-names></name>",
    "<collab>Example Research Consortium</collab>",
  );
  const direct = collective.replace(
    '<xref ref-type="corresp" rid="contact"/>',
    "<email>alex@nih.gov</email>",
  );
  const metadata = storedJatsAuthorMetadata(direct);
  assert.equal(metadata.authors[2].name, "Example Research Consortium");
  assert.equal(metadata.authors[1].email, "alex@nih.gov");
  assert.ok(metadata.authors.filter((a) => a.email).length === 1);
  assert.ok(!JSON.stringify(metadata).includes("shared@"));
});

test("registered hash and path checks reject altered files, symlinks, traversal and oversized files", () => {
  const f = fixture();
  try {
    const facts = storedAuthorMetadata(f.db, { dataRoot: f.root });
    assert.equal(facts.length, 1);
    assert.equal(facts[0].fileSha256, digest(xml));
    assert.equal(facts[0].fileId, "f");
    writeFileSync(path.join(f.root, "papers", "article.xml"), xml + " ");
    const report = {};
    assert.equal(
      storedAuthorMetadata(f.db, { dataRoot: f.root, report }).length,
      0,
    );
    assert.equal(report.failures.stored_xml_hash_mismatch, 1);
    writeFileSync(path.join(f.root, "papers", "article.xml"), xml);
    symlinkSync(
      path.join(f.root, "papers", "article.xml"),
      path.join(f.root, "alias.xml"),
    );
    for (const relative of [
      "alias.xml",
      "papers/../papers/article.xml",
      path.join(f.root, "papers", "article.xml"),
    ]) {
      f.db.prepare("UPDATE files SET relative_path=?").run(relative);
      assert.equal(storedAuthorMetadata(f.db, { dataRoot: f.root }).length, 0);
    }
    f.db.prepare("UPDATE files SET relative_path='papers/article.xml'").run();
    writeFileSync(
      path.join(f.root, "papers", "article.xml"),
      " ".repeat(20_000_001),
    );
    assert.equal(storedAuthorMetadata(f.db, { dataRoot: f.root }).length, 0);
  } finally {
    f.close();
  }
});

test("stored evidence resolves a missing-affiliation author with the existing guarded policy while preserving source history", () => {
  const f = fixture();
  try {
    assert.equal(
      identifyAuthor(f.db, f.id, 1, f.authors[1]).status,
      "candidate",
    );
    const before = f.db
      .prepare("SELECT authors FROM works WHERE id=?")
      .get(f.id).authors;
    const metadata = cachedIdentityMetadata(f.db, { dataRoot: f.root });
    const plan = buildInitialIdentityPlan(f.db, { metadata });
    assert.equal(plan.plan.length, 1);
    assert.equal(plan.plan[0].position, 1);
    assert.equal(plan.plan[0].role, "pi");
    assert.equal(plan.plan[0].evidence[0].fileSha256, digest(xml));
    const result = applyInitialIdentityPlan(f.db, plan, { metadata });
    assert.equal(result.reviewed, 1);
    assert.equal(identifyAuthor(f.db, f.id, 1, f.authors[1]).role, "pi");
    assert.equal(
      f.db.prepare("SELECT authors FROM works WHERE id=?").get(f.id).authors,
      before,
    );
    assert.equal(buildInitialIdentityPlan(f.db, { metadata }).plan.length, 0);
    assert.equal(
      storedAuthorMetadata(f.db, { dataRoot: f.root, workIds: new Set() })
        .length,
      0,
    );
    f.db
      .prepare("UPDATE works SET review_status='excluded' WHERE id=?")
      .run(f.id);
    assert.equal(storedAuthorMetadata(f.db, { dataRoot: f.root }).length, 0);
  } finally {
    f.close();
  }
});

test("stored author evidence retains DOI/title/alignment, namesake, identifier, prior rejection and directory confirmation guards", () => {
  for (const variant of [
    "doi",
    "title",
    "count",
    "namesake",
    "orcid",
    "rejection",
    "unconfirmed",
  ]) {
    const f = fixture();
    try {
      const metadata = cachedIdentityMetadata(f.db, { dataRoot: f.root });
      if (variant === "doi") metadata[0].metadata.doi = "10.1234/wrong";
      if (variant === "title") metadata[0].metadata.title = "Different paper";
      if (variant === "count") metadata[0].metadata.authors.pop();
      if (variant === "namesake")
        f.db.exec(
          "INSERT INTO directory_name_guards VALUES ('q','Alex Scientist','Alex Scientist','fixture','2026-10-27','collision')",
        );
      if (variant === "orcid") {
        metadata[0].metadata.authors[1].orcid = "0000-0002-1825-0097";
        f.db.exec(
          "INSERT INTO person_identity_keys VALUES ('p','orcid','0000-0001-5109-3700','fixture','2026-10-27')",
        );
      }
      if (variant === "rejection")
        f.db
          .prepare(
            "INSERT INTO identity_reviews VALUES (?,1,NULL,'rejected','Retained rejection','2026-10-27')",
          )
          .run(f.id);
      if (variant === "unconfirmed")
        f.db.exec("UPDATE people SET last_seen=NULL");
      assert.equal(
        buildInitialIdentityPlan(f.db, { metadata }).plan.length,
        0,
        variant,
      );
    } finally {
      f.close();
    }
  }
});
