import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { normalizeName } from "../server/metadata-utils.mjs";
import {
  syncIdentityInventory,
  applyCachedIdentityEvidence,
  collectIdentityMetadata,
  runIdentityMaintenance,
} from "../server/identity-workflow.mjs";
import {
  enqueueSupplementalIdentityMetadata,
  collectSupplementalIdentityMetadata,
} from "../server/supplemental-identity-metadata.mjs";
import { fetchCoauthorMetadata } from "../server/coauthor-metadata.mjs";

function fixture() {
  const db = openDb(":memory:");
  setSetting(db, "identity-resolution-policy", { enabled: true });
  db.exec(
    "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES ('p','Alex Scientist','alex','current','senior_investigator',1,1,'2026-10-26','2026-10-26')",
  );
  db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
    "p",
    "Alex Scientist",
    normalizeName("Alex Scientist"),
  );
  const authors = [
    { name: "First Researcher", affiliations: ["NICHD"] },
    { name: "Alex Scientist", affiliations: [] },
  ];
  const id = upsertWork(
    db,
    {
      doi: "10.1234/missing",
      pmid: "123",
      title: "Incomplete author coverage",
      authors,
      year: 2026,
    },
    "fixture",
  ).id;
  syncIdentityInventory(db);
  return { db, id, authors };
}
const options = {
  checkStorage: () => {},
  sleep: async () => {},
  now: "2026-10-27",
};
const fact = (provider) => ({
  source: provider + "-author-metadata",
  doi: "10.1234/missing",
  pmid: "123",
  title: "Incomplete author coverage",
  authors: [
    { name: "First Researcher", affiliations: ["NICHD"] },
    { name: "Alex Scientist", affiliations: ["NICHD, NIH"] },
  ],
});

test("complete first-author-only PubMed metadata still receives independent author evidence and preserves source arrays", async () => {
  const { db, id } = fixture();
  try {
    await collectIdentityMetadata(db, {
      ...options,
      limit: 1,
      pubmedFetcher: async () => ({
        records: [
          {
            ...fact("pubmed"),
            authors: JSON.parse(
              db.prepare("SELECT authors FROM works WHERE id=?").get(id)
                .authors,
            ),
          },
        ],
        attempt: { status: 200 },
      }),
    });
    syncIdentityInventory(db);
    assert.equal(
      db
        .prepare("SELECT status FROM identity_metadata_jobs WHERE work_id=?")
        .get(id).status,
      "complete",
    );
    const before = db
      .prepare("SELECT authors FROM works WHERE id=?")
      .get(id).authors;
    assert.equal(enqueueSupplementalIdentityMetadata(db).enqueued, 2);
    assert.equal(enqueueSupplementalIdentityMetadata(db).enqueued, 0);
    const r = await collectSupplementalIdentityMetadata(db, {
      ...options,
      limit: 2,
      fetcher: async (w, { providers }) => ({
        metadata: fact(providers[0]),
        attempts: [{ status: 200 }],
      }),
    });
    assert.equal(r.captured, 2);
    assert.equal(r.requests, 2);
    assert.equal(applyCachedIdentityEvidence(db).reviewed, 1);
    assert.equal(
      db
        .prepare("SELECT role FROM authorships WHERE work_id=? AND position=1")
        .get(id).role,
      "pi",
    );
    assert.equal(
      db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
      before,
    );
    assert.equal(
      (
        await collectSupplementalIdentityMetadata(db, {
          ...options,
          limit: 2,
          fetcher: () => {
            throw Error("No repeat request expected");
          },
        })
      ).selected,
      0,
    );
  } finally {
    db.close();
  }
});

test("supplemental source changes, contradictions, retries and retained observations are handled independently", async () => {
  for (const variant of ["stale", "identifier", "count", "retry", "cached"]) {
    const { db, id } = fixture();
    try {
      enqueueSupplementalIdentityMetadata(db);
      if (variant === "cached") {
        const metadata = fact("crossref");
        db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
          "cached",
          id,
          metadata.source,
          metadata.doi,
          "fixture",
          "2026-10-26",
          JSON.stringify({ metadata }),
        );
      }
      const r = await collectSupplementalIdentityMetadata(db, {
        ...options,
        limit: 1,
        fetcher: async () => {
          if (variant === "cached")
            throw Error("Retained metadata must be reused");
          if (variant === "retry")
            return { metadata: null, attempts: [{ status: 503 }] };
          const metadata = fact("crossref");
          if (variant === "stale")
            db.prepare("UPDATE works SET title='New source' WHERE id=?").run(
              id,
            );
          if (variant === "identifier") metadata.doi = "10.1234/other";
          if (variant === "count") metadata.authors.pop();
          return { metadata, attempts: [{ status: 200 }] };
        },
      });
      if (variant === "stale") {
        assert.equal(r.stale, 1);
        assert.equal(enqueueSupplementalIdentityMetadata(db).enqueued, 2);
      }
      if (["identifier", "count"].includes(variant)) {
        assert.equal(r.conflicts, 1);
        assert.equal(applyCachedIdentityEvidence(db).reviewed, 0);
      }
      if (variant === "retry") {
        assert.equal(r.retry, 1);
        assert.equal(
          (
            await collectSupplementalIdentityMetadata(db, {
              ...options,
              limit: 0,
            })
          ).selected,
          0,
        );
      }
      if (variant === "cached") {
        assert.equal(r.reused, 1);
        assert.equal(r.requests, 0);
      }
    } finally {
      db.close();
    }
  }
});

test("maintenance shares its existing record budget between primary and supplemental sources", async () => {
  const { db } = fixture();
  try {
    const r = await runIdentityMaintenance(db, {
      ...options,
      metadataLimit: 2,
      directoryLimit: 0,
      pubmedFetcher: async () => ({
        records: [
          {
            ...fact("pubmed"),
            authors: [
              { name: "First Researcher", affiliations: ["NICHD"] },
              { name: "Alex Scientist", affiliations: [] },
            ],
          },
        ],
        attempt: { status: 200 },
      }),
      supplementalOptions: {
        fetcher: async (w, { providers }) => ({
          metadata: fact(providers[0]),
          attempts: [{ status: 200 }],
        }),
      },
    });
    assert.equal(r.metadata.selected + r.supplementalMetadata.selected, 2);
    assert.equal(r.repaired.reviewed, 1);
  } finally {
    db.close();
  }
});

test("independent-provider fetches stay on bibliographic endpoints and support exact PMID-only records", async () => {
  const urls = [];
  const result = await fetchCoauthorMetadata(
    { pmid: "123", title: "PMID only" },
    {
      providers: ["europepmc"],
      fetchImpl: async (url) => {
        urls.push(url);
        return new Response(
          JSON.stringify({
            resultList: {
              result: [
                {
                  source: "MED",
                  id: "123",
                  title: "PMID only",
                  authorList: {
                    author: [{ firstName: "Alex", lastName: "Scientist" }],
                  },
                },
              ],
            },
          }),
        );
      },
    },
  );
  assert.equal(result.metadata.pmid, "123");
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes("/rest/search?"));
  assert.ok(!urls[0].includes("fullTextXML"));
  await assert.rejects(
    () =>
      fetchCoauthorMetadata(
        { doi: "10.1234/missing" },
        { providers: ["unapproved"] },
      ),
    /invalid_metadata_provider/,
  );
});
