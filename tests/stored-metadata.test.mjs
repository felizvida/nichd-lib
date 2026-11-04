import test from "node:test";
import assert from "node:assert/strict";
import {
  jatsMetadata,
  mergeMetadataAuthors,
  samePrintedAuthor,
} from "../server/stored-metadata.mjs";
import { europeRecord } from "../server/sources.mjs";
import { openDb, upsertWork, publicWork } from "../server/db.mjs";
import {
  buildStoredMetadataPlan,
  applyStoredMetadataPlan,
} from "../server/stored-metadata.mjs";
import { digest } from "../server/metadata-utils.mjs";
import { authorFingerprint } from "../server/knowledge.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
test("Stored XML restores numeric identifiers, full authors, collective names and ordered mixed abstract text", () => {
  const m = jatsMetadata(
    `<article><front><article-meta><article-id pub-id-type="pmcid">PMC123</article-id><article-id pub-id-type="pmid">456</article-id><article-id pub-id-type="doi">10.1234/test</article-id><title-group><article-title>Gene <italic>ABC</italic>1</article-title></title-group><contrib-group><contrib contrib-type="author"><name><surname>Doe</surname><given-names>Jane M</given-names></name><xref ref-type="aff" rid="a1"/></contrib><contrib><collab>Study Group</collab></contrib><contrib contrib-type="editor"><name><surname>Editor</surname></name></contrib></contrib-group><aff id="a1"><label>1</label>NICHD, NIH</aff><abstract><title>Abstract</title><sec><title>Results</title><p>Effect <italic>d</italic> = 1.1; <italic>p</italic> &lt; 0.001.</p></sec></abstract></article-meta></front><back><funding-group>NICHD grant funding</funding-group></back></article>`,
  );
  assert.equal(m.pmid, "456");
  assert.equal(m.title, "Gene ABC1");
  assert.equal(m.abstract, "Results Effect d = 1.1; p < 0.001.");
  assert.deepEqual(
    m.authors.map((a) => a.name),
    ["Jane M Doe", "Study Group"],
  );
  assert.deepEqual(m.authors[0].affiliations, ["NICHD, NIH"]);
  assert.deepEqual(m.authors[1].affiliations, []);
});
test("Source metadata recognizes group author names without treating funding as affiliation", () => {
  const r = europeRecord({
    title: "Group paper",
    authorList: {
      author: [{ collectiveName: "Generation Malawi Collaborator Group" }],
    },
  });
  assert.equal(r.authors[0].name, "Generation Malawi Collaborator Group");
  assert.deepEqual(r.authors[0].affiliations, []);
});
test("Same-paper enrichment handles surname/initials and preserves reviewed identity fingerprints", () => {
  assert.equal(
    samePrintedAuthor({ name: "Benson PJ" }, { name: "Parker James Benson" }),
    true,
  );
  assert.equal(
    samePrintedAuthor({ name: "Jane Doe" }, { name: "John Doe" }),
    false,
  );
  assert.equal(
    samePrintedAuthor(
      { name: "Manda-Taylor L" },
      { name: "Lucinda Manda-Taylor" },
    ),
    true,
  );
  assert.equal(
    samePrintedAuthor({ name: "Nzawa-Soko R" }, { name: "Rebecca Nzawa-Soko" }),
    true,
  );
  const r = mergeMetadataAuthors(
    [
      { name: "Benson PJ", affiliations: [] },
      { name: "Jane Doe", affiliations: [] },
    ],
    [
      { name: "Jane Doe", affiliations: ["External University"] },
      { name: "Parker James Benson", affiliations: ["NICHD, NIH"] },
    ],
    new Set([0]),
  );
  assert.equal(r.authors[1].name, "Benson PJ");
  assert.equal(r.positions.get(0), 1);
  assert.deepEqual(r.authors[1].affiliations, ["NICHD, NIH"]);
});
test("Ambiguous initials never grow the author list and exact source entries remain idempotent", () => {
  assert.throws(
    () =>
      mergeMetadataAuthors(
        [{ name: "Doe J", affiliations: [] }],
        [
          { name: "Jane Doe", affiliations: [] },
          { name: "John Doe", affiliations: [] },
        ],
      ),
    /Ambiguous same-paper author alignment/,
  );
  const original = [
    { name: "Doe J", affiliations: [] },
    { name: "Jane Doe", affiliations: [] },
  ];
  const source = [{ name: "Jane Doe", affiliations: [] }];
  const once = mergeMetadataAuthors(original, source).authors;
  assert.equal(once.length, 2);
  assert.deepEqual(mergeMetadataAuthors(once, source).authors, once);
  assert.deepEqual(
    mergeMetadataAuthors(source, source).authors,
    source.map((a) => ({ ...a, orcid: null })),
  );
});
test("All-record repair restores metadata, preserves curator bindings and status, and is idempotent", () => {
  const db = openDb(":memory:"),
    root = mkdtempSync(path.join(tmpdir(), "nichd-metadata-"));
  try {
    db.prepare(
      "INSERT INTO people(id,name,status,role,is_pi,source_date) VALUES ('person','Jane Scientist','current','principal_investigator',1,'2026-10-13')",
    ).run();
    const old = { name: "Jane Scientist", affiliations: ["NICHD, NIH"] };
    const w = upsertWork(
      db,
      {
        title: "A stored preprint",
        pmcid: "PMC123",
        journal: "Research square",
        authors: [old],
      },
      "fixture",
    );
    db.prepare(
      "INSERT INTO identity_reviews VALUES (?,0,'person','verified','Existing curator identity review',CURRENT_TIMESTAMP)",
    ).run(w.id);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      w.id,
      authorFingerprint(old),
    );
    db.prepare(
      "UPDATE works SET review_status='excluded',abstract='' WHERE id=?",
    ).run(w.id);
    const xml = `<article><front><article-meta><article-id pub-id-type="pmcid">PMC123</article-id><article-id pub-id-type="pmid">456</article-id><article-id pub-id-type="doi">10.1234/stored</article-id><title-group><article-title>A stored preprint</article-title></title-group><contrib-group><contrib><name><surname>Other</surname><given-names>Bob</given-names></name></contrib><contrib><name><surname>Scientist</surname><given-names>Jane</given-names></name><xref ref-type="aff" rid="a"/></contrib></contrib-group><aff id="a">NICHD, NIH</aff><abstract><p>This abstract was already stored in the XML.</p></abstract></article-meta></front></article>`;
    writeFileSync(path.join(root, "paper.xml"), xml);
    db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?)").run(
      "file",
      w.id,
      "paper.xml",
      digest(xml),
      "application/xml",
      "https://example.invalid",
      "CC BY",
      "fixture",
      "2026-10-22",
    );
    const plan = buildStoredMetadataPlan(db, root);
    assert.equal(plan.counts.scannedRecords, 1);
    assert.equal(plan.failures.length, 0);
    applyStoredMetadataPlan(db, plan);
    const saved = publicWork(
      db,
      db.prepare("SELECT * FROM works WHERE id=?").get(w.id),
    );
    assert.equal(saved.review_status, "excluded");
    assert.equal(saved.doi, "10.1234/stored");
    assert.equal(
      saved.abstract,
      "This abstract was already stored in the XML.",
    );
    assert.equal(saved.authors[1].identity.status, "verified");
    assert.equal(saved.authors[1].identity.role, "pi");
    assert.equal(buildStoredMetadataPlan(db, root).plans.length, 0);
    assert.throws(
      () => applyStoredMetadataPlan(db, plan),
      /Stale metadata plan/,
    );
  } finally {
    db.close();
  }
});
