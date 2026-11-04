import test from "node:test";
import assert from "node:assert/strict";
import {
  openDb,
  upsertWork,
  publicWork,
  mergeAuthors,
  isNichdAffiliation,
} from "../server/db.mjs";
import { DEFAULT_QUERY, parsePubmed } from "../server/sources.mjs";
import {
  planHarvest,
  harvestPage,
  saveHarvestPage,
  biorxivRecord,
  relevantBiorxiv,
  jatsAuthors,
  repairBiorxivCorrespondingAuthors,
  harvestStatus,
} from "../server/harvest.mjs";

test("Historical plan is uncapped, year-partitioned, resumable and includes independent bioRxiv from 2013", () => {
  const db = openDb(":memory:");
  try {
    planHarvest(db, 2026);
    planHarvest(db, 2026);
    assert.equal(
      db.prepare("SELECT count(*) n FROM harvest_tasks").get().n,
      146,
    );
    assert.ok(DEFAULT_QUERY.includes("AFF:"));
    assert.ok(!DEFAULT_QUERY.includes("AFFILIATION:"));
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM harvest_tasks WHERE source='biorxiv' AND year<2023",
        )
        .get().n,
      10,
    );
    assert.ok(
      db
        .prepare(
          "SELECT query FROM harvest_tasks WHERE source='pubmed' AND year=1900",
        )
        .get()
        .query.includes("1800/01/01"),
    );
    assert.equal(harvestStatus(db).tasks.length, 146);
  } finally {
    db.close();
  }
});
test("Europe PMC uses real AFF syntax, advances cursor and never reports truncated search complete", async () => {
  const task = {
    source: "europepmc",
    query: DEFAULT_QUERY,
    cursor: "",
    scanned: 0,
  };
  const page = await harvestPage(task, new Set(), async (url) => {
    assert.equal(new URL(url).searchParams.get("cursorMark"), "*");
    return {
      hitCount: 3,
      nextCursorMark: "next",
      resultList: {
        result: [
          {
            id: "1",
            source: "MED",
            title: "One",
            authorList: {
              author: [
                { firstName: "Jane", lastName: "Doe", fullName: "Doe J" },
              ],
            },
          },
        ],
      },
    };
  });
  assert.equal(page.complete, false);
  assert.equal(page.cursor, "next");
  assert.equal(page.records[0].authors[0].name, "Jane Doe");
  await assert.rejects(
    harvestPage(task, new Set(), async () => ({
      hitCount: 3,
      resultList: { result: [] },
    })),
    /stopped before/,
  );
});
test("PubMed pagination exhausts results and fails explicitly for missing records and >9999 intervals", async () => {
  const task = {
    source: "pubmed",
    query: "NICHD[ad]",
    cursor: "0",
    scanned: 0,
  };
  let calls = 0;
  const xml =
    "<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Example</ArticleTitle><Journal><PubDate><Year>2021</Year></PubDate></Journal></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>";
  const page = await harvestPage(task, new Set(), async () =>
    ++calls === 1 ? { esearchresult: { count: "1", idlist: ["123"] } } : xml,
  );
  assert.equal(page.complete, true);
  assert.equal(page.cursor, "1");
  await assert.rejects(
    harvestPage(task, new Set(), async () => ({
      esearchresult: { count: "10001", idlist: [] },
    })),
    /split the interval/,
  );
  calls = 0;
  await assert.rejects(
    harvestPage(task, new Set(), async () =>
      ++calls === 1
        ? { esearchresult: { count: "2", idlist: ["123", "456"] } }
        : xml,
    ),
    /parser missed/,
  );
});
test("bioRxiv retains institutional and exact full-name candidates, not funding-only or surname matches", async () => {
  const raw = {
    doi: "10.1101/000123",
    title: "Early preprint",
    authors: "Jane Doe; Bob Smith;",
    author_corresponding: "Jane Doe",
    author_corresponding_institution: "NICHD, NIH",
    version: "1",
    date: "2013-11-11",
    published: "10.1234/published",
  };
  assert.equal(relevantBiorxiv(raw, new Set()), true);
  assert.equal(
    relevantBiorxiv(
      { ...raw, author_corresponding_institution: "Supported by NICHD" },
      new Set(),
    ),
    false,
  );
  assert.equal(
    relevantBiorxiv(
      { ...raw, author_corresponding_institution: "Other university" },
      new Set(["smith"]),
    ),
    false,
  );
  assert.equal(
    relevantBiorxiv(
      { ...raw, author_corresponding_institution: "Other university" },
      new Set(["bob smith"]),
    ),
    true,
  );
  const page = await harvestPage(
    {
      source: "biorxiv",
      query: "2013-01-01/2013-12-31",
      cursor: "0",
      scanned: 0,
    },
    new Set(),
    async () => ({
      messages: [{ status: "ok", total: "1" }],
      collection: [raw],
    }),
  );
  assert.equal(page.complete, true);
  assert.equal(page.records[0].type, "preprint");
  assert.equal(page.records[0].authors[0].name, "Jane Doe");
  assert.deepEqual(page.records[0].authors[0].affiliations, ["NICHD, NIH"]);
  assert.deepEqual(page.records[0].authors[1].affiliations, []);
  const db = openDb(":memory:");
  try {
    planHarvest(db, 2026);
    const task = db
      .prepare(
        "SELECT * FROM harvest_tasks WHERE source='biorxiv' AND year=2013",
      )
      .get();
    saveHarvestPage(db, task, page);
    const v2 = biorxivRecord({ ...raw, date: "2014-01-11", version: "2" });
    upsertWork(db, v2, "biorxiv");
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 1);
    assert.equal(
      db.prepare("SELECT published FROM works").get().published,
      "2013-11-11",
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM work_relations").get().n,
      1,
    );
    assert.equal(
      db.prepare("SELECT status FROM harvest_tasks WHERE id=?").get(task.id)
        .status,
      "complete",
    );
    assert.equal(
      publicWork(db, db.prepare("SELECT * FROM works").get()).authors[0]
        .nichdEvidence.kind,
      "affiliation",
    );
  } finally {
    db.close();
  }
});
test("bioRxiv maps a full corresponding name and institution onto a unique initials-only author", () => {
  const record = biorxivRecord({
    doi: "10.64898/2026.10.13.758914",
    title: "Initials-only author list",
    authors:
      "Rostovtseva, T. K.; Rajendran, M.; Bezrukov, S. M.; Bezrukov, T. M.;",
    author_corresponding: "Tatiana K Rostovtseva",
    author_corresponding_institution: "NICHD, NIH",
    version: "1",
    date: "2026-10-19",
  });
  assert.deepEqual(record.authors[0], {
    name: "Tatiana K Rostovtseva",
    affiliations: ["NICHD, NIH"],
  });
  assert.deepEqual(record.authors[1], {
    name: "Rajendran, M.",
    affiliations: [],
  });

  const ambiguous = biorxivRecord({
    doi: "10.64898/2026.10.13.758907",
    title: "Ambiguous initials",
    authors: "Bezrukov, S. M.; Bezrukov, S. P.;",
    author_corresponding: "Sergey M Bezrukov",
    author_corresponding_institution: "NICHD, NIH",
    version: "1",
    date: "2026-10-19",
  });
  assert.deepEqual(
    ambiguous.authors.map((author) => author.affiliations),
    [[], []],
  );
});
test("stored bioRxiv observations can be repaired without downloading full text", () => {
  const db = openDb(":memory:");
  try {
    const raw = {
      doi: "10.64898/2026.10.13.758914",
      title: "Stored initials-only record",
      authors: "Rostovtseva, T. K.; Bezrukov, S. M.;",
      author_corresponding: "Tatiana K Rostovtseva",
      author_corresponding_institution: "NICHD, NIH",
      version: "1",
      date: "2026-10-19",
    };
    upsertWork(
      db,
      {
        ...biorxivRecord({
          ...raw,
          author_corresponding: "",
          author_corresponding_institution: "",
        }),
        raw,
      },
      "biorxiv",
      "daily",
    );
    assert.equal(
      publicWork(db, db.prepare("SELECT * FROM works").get()).authors[0]
        .nichdEvidence,
      null,
    );
    assert.deepEqual(repairBiorxivCorrespondingAuthors(db), {
      source: "biorxiv",
      scanned: 1,
      repaired: 1,
    });
    const author = publicWork(db, db.prepare("SELECT * FROM works").get())
      .authors[0];
    assert.equal(author.name, "Tatiana K Rostovtseva");
    assert.equal(author.nichdEvidence.kind, "affiliation");
  } finally {
    db.close();
  }
});
test("Sparse cross-source metadata preserves full names and NICHD affiliations without conflating different people", () => {
  const old = [
    { name: "Jane Doe", affiliations: ["NICHD, NIH"] },
    { name: "John Smith", affiliations: ["NICHD, NIH"] },
  ];
  const next = mergeAuthors(old, [
    { name: "J Doe", affiliations: [] },
    { name: "James Smith", affiliations: ["Other institution"] },
  ]);
  assert.equal(next[0].name, "Jane Doe");
  assert.ok(next[0].affiliations.includes("NICHD, NIH"));
  assert.deepEqual(next[1].affiliations, ["Other institution"]);
  const ambiguous = mergeAuthors(
    [
      { name: "John Smith", affiliations: ["NICHD"] },
      { name: "Jane Smith", affiliations: [] },
    ],
    [
      { name: "J Smith", affiliations: [] },
      { name: "J Smith", affiliations: [] },
    ],
  );
  assert.deepEqual(ambiguous[0].affiliations, []);
  assert.equal(
    isNichdAffiliation(
      "Eunice Kennedy Shriver National Institute of Child Health & Human Development, NIH",
    ),
    true,
  );
  assert.equal(isNichdAffiliation("Children’s Hospital, NICHD Network"), false);
  assert.equal(
    isNichdAffiliation(
      "Eunice Kennedy Shriver National Institute of Child Health and Human Development, National Institute of Health, NIH grant # Z1A HD0009006, Bethesda, MD. Electronic address: fixture.four@nih.gov.",
    ),
    true,
  );
  assert.equal(isNichdAffiliation("Supported by NICHD grant HD12345"), false);
  assert.equal(
    isNichdAffiliation(
      "Institute for Child Health and Human Development, University of Example, Canada",
    ),
    false,
  );
  assert.equal(
    isNichdAffiliation("NICHD Maternal-Fetal Medicine Units Network"),
    false,
  );
  assert.equal(
    isNichdAffiliation("Division of Intramural Research, NICHD, NIH, Bethesda"),
    true,
  );
  assert.equal(
    isNichdAffiliation(
      "University of Example, funded by NICHD; Division of Intramural Research, NICHD, NIH",
    ),
    true,
  );
});
test("Numeric XML entities in author names decode before identity matching, merging and display", () => {
  const db = openDb(":memory:");
  try {
    const { id } = upsertWork(
      db,
      {
        title: "Accented author",
        doi: "10.1234/accented",
        authors: [{ name: "Marek Ku&#x10d;ka", affiliations: ["NICHD, NIH"] }],
      },
      "test",
    );
    const work = publicWork(
      db,
      db.prepare("SELECT * FROM works WHERE id=?").get(id),
    );
    assert.equal(work.authors[0].name, "Marek Kučka");
    assert.equal(work.authors[0].nichdEvidence.kind, "affiliation");
    assert.equal(
      mergeAuthors(
        [{ name: "Marek Ku&#x10d;ka", affiliations: ["NICHD"] }],
        [{ name: "Marek Kučka", affiliations: [] }],
      )[0].name,
      "Marek Kučka",
    );
  } finally {
    db.close();
  }
});
test("JATS author affiliations are assigned by explicit xref, not to all coauthors", () => {
  const authors = jatsAuthors(
    '<article><front><article-meta><contrib-group><contrib><name><surname>Doe</surname><given-names>Jane</given-names></name><xref ref-type="aff" rid="a1"/></contrib><contrib><name><surname>Smith</surname><given-names>Bob</given-names></name><xref ref-type="aff" rid="a2"/></contrib></contrib-group><aff id="a1">NICHD, NIH</aff><aff id="a2">Other university</aff></article-meta></front></article>',
  );
  assert.equal(authors[0].name, "Jane Doe");
  assert.deepEqual(authors[0].affiliations, ["NICHD, NIH"]);
  assert.deepEqual(authors[1].affiliations, ["Other university"]);
});
test("Legacy PubMed date ranges and partial dates do not create fictitious month/day precision", () => {
  const xml =
    "<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Old record</ArticleTitle><Journal><JournalIssue><PubDate><MedlineDate>1978 Jul-Aug</MedlineDate></PubDate></JournalIssue></Journal></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>";
  assert.equal(parsePubmed(xml)[0].published, "1978");
  assert.equal(
    parsePubmed(xml.replace("<PMID>", '<PMID Version="1">'))[0].pmid,
    "123",
  );
  assert.equal(
    isNichdAffiliation(
      "Department of Child Health and Human Development, Another University",
    ),
    false,
  );
});
test("PubMed book chapters use chapter authors/date, not editor affiliations or the entire unlicensed book body", () => {
  const xml =
    '<PubmedArticleSet><PubmedBookArticle><BookDocument><PMID Version="1">987</PMID><Book><BookTitle>Reference book</BookTitle><PubDate><Year>2000</Year></PubDate><AuthorList><Author><ForeName>Editor</ForeName><LastName>Person</LastName></Author></AuthorList></Book><ArticleTitle>Chapter title</ArticleTitle><ContributionDate><Year>2021</Year><Month>6</Month></ContributionDate><AuthorList Type="authors"><Author><ForeName>Jane</ForeName><LastName>Doe</LastName><AffiliationInfo><Affiliation>NICHD, NIH</Affiliation></AffiliationInfo></Author></AuthorList><Sections>Do not archive this unlicensed chapter text</Sections></BookDocument></PubmedBookArticle></PubmedArticleSet>';
  const r = parsePubmed(xml)[0];
  assert.equal(r.pmid, "987");
  assert.equal(r.published, "2021-6");
  assert.equal(r.type, "book-chapter");
  assert.equal(r.authors[0].name, "Jane Doe");
  assert.equal(r.authors.length, 1);
  assert.equal(JSON.stringify(r.raw).includes("Do not archive"), false);
});
