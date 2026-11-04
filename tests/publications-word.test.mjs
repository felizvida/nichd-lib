import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { XMLValidator } from "fast-xml-parser";
import { openDb, upsertWork, digest } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { authorFingerprint } from "../server/knowledge.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import {
  renderPublicationsWord,
  publicationWordRows,
  publicationCitation,
} from "../server/publications-word.mjs";

const row = {
  id: "fixture",
  title: "Synthetic α-cell & β-cell study",
  journal: "Example Journal",
  published: "2026-10-28",
  pmid: "123456",
  doi: "10.1234/word",
  dirAuthors: ["Alex Scientist"],
  authors: [
    { name: "Alex Scientist", identity: { status: "verified" } },
    { name: "External Collaborator", identity: { status: "unresolved" } },
  ],
};
const report = (rows = [row]) => ({
  rows,
  start: "2026-10-26",
  period: "week",
  basis: "publication",
});
const unpack = (bytes) => {
  const parts = unzipSync(bytes);
  return {
    parts,
    document: strFromU8(parts["word/document.xml"]),
    rels: strFromU8(parts["word/_rels/document.xml.rels"]),
  };
};

test("Word uses the supplied template, native colored links and evidence-limited bold names", () => {
  const output = renderPublicationsWord(report()),
    { parts, document, rels } = unpack(output);
  assert.equal(output.subarray(0, 2).toString(), "PK");
  for (const [name, bytes] of Object.entries(parts))
    if (/\.(xml|rels)$/.test(name))
      assert.equal(XMLValidator.validate(strFromU8(bytes)), true, name);
  assert.match(document, /Week of Oct 26, 2026/);
  assert.match(document, /PI publications /);
  assert.match(
    document.replace(/<[^>]+>/g, ""),
    /Names in bold are NICHD Division of Intramural Research personnel\. Corresponding authors from NICHD DIR are noted\./,
  );
  assert.match(document, /α-cell &amp; β-cell/);
  assert.match(
    document,
    /<w:b\/><w:bCs\/>[^]*?<\/w:rPr><w:t[^>]*>Alex Scientist/,
  );
  assert.doesNotMatch(
    document,
    /<w:rPr>(?:(?!<\/w:rPr>)[^])*<w:b\/>(?:(?!<\/w:rPr>)[^])*<\/w:rPr><w:t[^>]*>External Collaborator/,
  );
  assert.match(document, />[,] <\/w:t>/);
  assert.match(document, /w:ascii="Aptos"/);
  assert.match(document, /w:val="4D8055"/);
  assert.match(document, /w:val="27"/);
  assert.match(document, /<w:hyperlink r:id="publication0"/);
  assert.match(rels, /Target="https:\/\/pubmed.ncbi.nlm.nih.gov\/123456\/"/);
  assert.match(
    strFromU8(parts["word/styles.xml"]),
    /<w:color w:val="0000FF"\/><w:u w:val="single"\/>/,
  );
  assert.doesNotMatch(
    strFromU8(parts["word/settings.xml"]),
    /<w:updateFields\b/,
  );
  const template = Object.fromEntries(
    Object.entries(JSON.parse(readFileSync(new URL("../server/assets/publications-word-template.json", import.meta.url), "utf8")))
      .map(([name, xml]) => [name, new TextEncoder().encode(xml)]),
  );
  for (const [name, bytes] of Object.entries(parts))
    if (!["word/document.xml", "word/_rels/document.xml.rels"].includes(name))
      assert.deepEqual(bytes, template[name], name);
  assert.doesNotMatch(
    document,
    /Twin pregnancy|Rivera|Balla lab|42957728|Coverage|Generated|Note:/,
  );
  assert.doesNotMatch(
    strFromU8(parts["docProps/core.xml"]),
    /creator|lastModifiedBy/,
  );
  const unverified = unpack(
    renderPublicationsWord(
      report([
        {
          ...row,
          authors: row.authors.map((a) => ({
            ...a,
            identity: { status: "candidate" },
          })),
        },
      ]),
    ),
  ).document;
  assert.doesNotMatch(unverified, /<w:b\/>/);
});

test("Word reports retain page numbering without requesting field refresh or linking external files", () => {
  for (const input of [report(), { ...report(), period: "month" }, { ...report(), period: "year" }, report([])]) {
    const { parts } = unpack(renderPublicationsWord(input));
    assert.doesNotMatch(strFromU8(parts["word/settings.xml"]), /<w:updateFields\b/);
    const fields = [];
    for (const [name, bytes] of Object.entries(parts)) {
      const content = strFromU8(bytes);
      if (name.endsWith(".xml")) {
        fields.push(
          ...Array.from(
            content.matchAll(/<w:instrText[^>]*>([^]*?)<\/w:instrText>/g),
            (m) => m[1].trim(),
          ),
        );
        assert.doesNotMatch(content, /<w:fldSimple\b|w:dirty="(?:true|1|on)"/);
      }
      if (name.endsWith(".rels")) {
        for (const rel of content.matchAll(
          /<Relationship\b[^>]*TargetMode="External"[^>]*\/>/g,
        )) {
          assert.match(rel[0], /Type="[^"]*\/hyperlink"/);
          assert.match(
            rel[0],
            /Target="https:\/\/(?:pubmed\.ncbi\.nlm\.nih\.gov|doi\.org)\//,
          );
        }
      }
    }
    assert.deepEqual(fields, ["PAGE", "PAGE"]);
  }
});

test("Word handles monthly, discovery, empty reports, literal XML and large limits", () => {
  assert.match(
    unpack(
      renderPublicationsWord({
        ...report([]),
        period: "month",
        start: "2026-10-01",
        basis: "discovery",
      }),
    ).document,
    /Month of October 2026 \(discovered\)/,
  );
  assert.match(
    unpack(renderPublicationsWord(report([]))).document,
    /No publications for this period\./,
  );
  const malicious = unpack(
    renderPublicationsWord(
      report([
        {
          ...row,
          title: "&lt;w:p&gt;literal&lt;/w:p&gt; $& \\ \u0001",
          doi: '10.1234/"/><script>',
          pmid: null,
        },
      ]),
    ),
  );
  assert.equal(XMLValidator.validate(malicious.document), true);
  assert.equal(XMLValidator.validate(malicious.rels), true);
  assert.doesNotMatch(malicious.rels, /<script>/);
  assert.throws(
    () => renderPublicationsWord(report(Array(2001).fill(row))),
    /too large/,
  );
});

function fixture() {
  const db = openDb(":memory:");
  const author = { name: "Alex Scientist", affiliations: ["NICHD, NIH"] };
  db.exec(
    "INSERT INTO people(id,name,status,is_dir,source_date) VALUES ('p','Alex Scientist','current',1,'2026-01-01')",
  );
  const work = upsertWork(
    db,
    {
      ...row,
      sourceId: "word",
      authors: [author, { name: "External Collaborator" }],
    },
    "fixture",
  );
  db.prepare(
    "INSERT INTO identity_reviews VALUES (?,0,'p','verified','Synthetic reviewed identity',CURRENT_TIMESTAMP)",
  ).run(work.id);
  db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
    work.id,
    authorFingerprint(author),
  );
  processMetadataChanges(db, { limit: 10000 });
  return { db, work, row: { ...row, id: work.id } };
}
function observation(db, id, raw, source = "pubmed", at = "2026-10-29") {
  db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
    digest(JSON.stringify(raw)),
    id,
    source,
    source + "-word",
    "fixture",
    at,
    JSON.stringify(raw),
  );
}
const raw = {
  MedlineCitation: {
    PMID: "123456",
    Article: {
      ArticleTitle: row.title,
      Journal: {
        ISOAbbreviation: "Exam J",
        JournalIssue: {
          Volume: "12",
          Issue: "3",
          PubDate: { Year: "2026", Month: "Oct", Day: "28" },
        },
      },
      Pagination: { MedlinePgn: "100-109" },
      AuthorList: {
        Author: [
          { ForeName: "Alex", LastName: "Scientist", Initials: "A" },
          { ForeName: "External", LastName: "Collaborator", Initials: "E" },
        ],
      },
      PublicationTypeList: { PublicationType: "Review" },
      ArticleDate: {
        "@_DateType": "Electronic",
        Year: "2026",
        Month: "09",
        Day: "07",
      },
    },
  },
  PubmedData: {
    ArticleIdList: { ArticleId: { "@_IdType": "doi", "#text": row.doi } },
  },
};

test("citation fields come from the same publication and author abbreviations require alignment", () => {
  const f = fixture();
  try {
    observation(f.db, f.work.id, raw);
    let enriched = publicationWordRows(f.db, [f.row], {
      dataRoot: "/absent",
    })[0];
    assert.equal(
      publicationCitation(enriched),
      "Exam J. 2026 Oct 28;12(3):100-109. doi: 10.1234/word. Epub 2026 Sep 7.",
    );
    assert.equal(enriched.authors[0].citationName, "Scientist A");
    assert.match(
      unpack(renderPublicationsWord(report([enriched]))).document,
      /Review\./,
    );
    const changed = structuredClone(raw);
    changed.MedlineCitation.Article.AuthorList.Author.reverse();
    observation(f.db, f.work.id, changed, "pubmed", "2026-10-30");
    enriched = publicationWordRows(f.db, [f.row], { dataRoot: "/absent" })[0];
    assert.equal(enriched.authors[0].citationName, "Alex Scientist");
    changed.MedlineCitation.PMID = "999999";
    observation(f.db, f.work.id, changed, "pubmed", "2026-10-31");
    enriched = publicationWordRows(f.db, [f.row], { dataRoot: "/absent" })[0];
    assert.equal(enriched.citation, undefined);
    assert.match(publicationCitation(enriched), /^Example Journal\./);
  } finally {
    f.db.close();
  }
});

test("only explicit matching and hash-checked JATS can supply DIR corresponding-author notes", () => {
  const f = fixture(),
    root = mkdtempSync(path.join(tmpdir(), "word-correspondence-"));
  try {
    const data = `<article><front><article-meta><article-id pub-id-type="doi">${row.doi}</article-id><title-group><article-title>${row.title.replaceAll("&", "&amp;")}</article-title></title-group><contrib-group><contrib corresp="yes"><name><surname>Scientist</surname><given-names>Alex</given-names></name></contrib><contrib><name><surname>Collaborator</surname><given-names>External</given-names></name></contrib></contrib-group></article-meta></front></article>`;
    writeFileSync(path.join(root, "source.xml"), data);
    f.db
      .prepare(
        "INSERT INTO files(id,work_id,relative_path,sha256,media_type,source_url,license,version,downloaded_at) VALUES ('word-file',?,'source.xml',?,'application/xml','https://example.org/source.xml','CC-BY','source XML','2026-10-29')",
      )
      .run(f.work.id, digest(data));
    let enriched = publicationWordRows(f.db, [f.row], { dataRoot: root })[0];
    assert.equal(enriched.authors[0].corresponding, true);
    assert.equal(enriched.authors[1].corresponding, false);
    assert.match(
      unpack(renderPublicationsWord(report([enriched]))).document,
      /Alex Scientist is corresponding author\./,
    );
    f.db.exec("UPDATE files SET sha256='changed'");
    enriched = publicationWordRows(f.db, [f.row], { dataRoot: root })[0];
    assert.equal(enriched.authors[0].corresponding, false);
    assert.doesNotMatch(
      unpack(renderPublicationsWord(report([enriched]))).document,
      /Alex Scientist is corresponding/,
    );
  } finally {
    f.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reader Word downloads share the weekly/monthly/yearly DIR-publication cohort and access boundary", async () => {
  const f = fixture();
  try {
    upsertWork(
      f.db,
      {
        ...row,
        doi: "10.1234/preprint",
        pmid: "654321",
        title: "Synthetic preprint excluded",
        type: "preprint",
        authors: [{ name: "Alex Scientist", affiliations: ["NICHD"] }],
      },
      "fixture",
    );
    const app = createApp(f.db, {
      accessToken: "reader-test",
      curatorToken: "curator-test",
      publicRead: true,
    });
    for (const query of ["period=week&week=2026-10-31", "month=2026-10", "period=year&year=2026"]) {
      const result = await request(app)
        .get(`/nichd-pub/api/publications/export?format=docx&${query}`)
        .buffer(true)
        .parse((res, done) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      assert.match(
        result.headers["content-type"],
        /application\/vnd.openxmlformats-officedocument.wordprocessingml.document/,
      );
      assert.match(result.headers["content-disposition"], /publication.docx/);
      const { document } = unpack(result.body);
      assert.match(document, /Synthetic α-cell &amp; β-cell study/);
      assert.doesNotMatch(document, /Synthetic preprint excluded/);
      if (query.startsWith("period=year")) {
        assert.match(document, /Year 2026/);
        assert.match(result.headers["content-disposition"], /year-2026-publication.docx/);
      }
    }
    const annual = await request(app).get("/nichd-pub/api/publications?period=year&year=2026").expect(200);
    assert.deepEqual(annual.body.drafts, []);
    for (const format of ["pdf", "csv", "html"])
      await request(app).get(`/nichd-pub/api/publications/export?period=year&year=2026&format=${format}`).expect(400);
    await request(app).get("/nichd-pub/api/publications/export?period=year&year=invalid&format=docx").expect(400);
    await request(app).get("/nichd-pub/api/people").expect(403);
    await request(app)
      .get(
        "/nichd-pub/api/publications/export?format=docx&period=week&week=2026-02-30",
      )
      .expect(400);
  } finally {
    f.db.close();
  }
});
