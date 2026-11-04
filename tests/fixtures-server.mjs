import {
  openDb,
  upsertWork,
  indexPassages,
  setSetting,
} from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { importDirectoryReviewBundle } from "../server/directory-review.mjs";
import { directoryReviewFixture } from "./directory-review-fixture.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import { indexAuthors, authorFingerprint } from "../server/knowledge.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
} from "../server/review-role-identities.mjs";
const db = openDb(":memory:");
importDirectoryReviewBundle(db, directoryReviewFixture(db));
db.prepare(
  "INSERT INTO people(id,name,status,role,is_pi,source_date) VALUES (?,?,?,?,?,?)",
).run(
  "fixture-person",
  "Test Scientist",
  "current",
  "principal_investigator",
  1,
  "2026-01-01",
);
setSetting(db, "directory", { asOf: "2026-01-01", count: 1 });
db.exec("UPDATE people SET is_dir=1 WHERE id='fixture-person'");
setSetting(db, "daily-schedule", {
  enabled: true,
  timezone: "America/New_York",
  hour: 6,
  mode: "server-container",
});
setSetting(db, "archive-policy", { paused: true, status: "paused_by_owner" });
for (const [id, name, role, status] of [
  ["fixture-staff", "Example Collaborator", "staff_scientist", "current"],
  ["fixture-trainee", "Additional One", "postbac", "current"],
  ["fixture-alum", "Additional Two", "principal_investigator", "alumni"],
  ["fixture-dir-alum", "DIR Alum Example", "principal_investigator", "alumni"],
  ["fixture-volunteer", "Additional Three", "special_volunteer", "current"],
  ["fixture-support", "Research Support Example", "staff", "current"],
  ["fixture-admin", "Administrative Example", "other", "current"],
  ["fixture-contractor", "Contractor Example", "contractor", "current"],
  ["fixture-dir-other", "DIR Other Example", "other", "current"],
  ["fixture-der", "DER Example", "other", "current"],
  ["fixture-dea", "DEA Example", "other", "current"],
  ["fixture-ncmrr", "NCMRR Example", "other", "current"],
  ["fixture-nichd-other", "Other Division Example", "other", "current"],
])
  db.prepare(
    "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,?,?,?)",
  ).run(id, name, status, role, "2026-01-01");
db.exec(`
  INSERT INTO labs VALUES ('fixture-section','Section on Example Research',NULL,'2026-01-01');
  UPDATE people SET current_lab_id='fixture-section' WHERE id='fixture-trainee';
`);
for (const [id, group] of [
  ["fixture-support", "research_support_staff"],
  ["fixture-admin", "administrative_staff"],
  ["fixture-contractor", "contractor"],
  ["fixture-dir-other", "dir_other"],
  ["fixture-der", "der"],
  ["fixture-dea", "dea"],
  ["fixture-ncmrr", "ncmrr"],
  ["fixture-nichd-other", "nichd_other"],
])
  db.prepare(
    "INSERT INTO person_research_role_groups VALUES (?,?,?,'2026-01-01','Synthetic reviewed group')",
  ).run(id, group, "fixture");
db.exec(
  "INSERT INTO person_dir_history VALUES ('fixture-dir-alum','Synthetic reviewed historical DIR','2026-01-01','Fixture history; current is_dir remains zero')",
);
db.exec(
  "INSERT INTO person_dir_history VALUES ('fixture-der','Synthetic past DIR','2025-01-01','Prior DIR');INSERT INTO person_dir_alumni VALUES ('fixture-der','Synthetic transfer','2026-01-01','Current DER, formerly DIR');INSERT INTO person_affiliation_observations VALUES ('fixture-der','NICHD','fixture','2026-01-01',1,'Current NICHD, DER')",
);
db.exec(
  "INSERT INTO aliases VALUES ('fixture-support','Research Support Example','research support example','fixture')",
);
db.prepare(
  "INSERT INTO harvest_tasks(id,source,year,query,status,expected,scanned,retained) VALUES (?,?,?,?,?,?,?,?)",
).run(
  "fixture-coverage",
  "biorxiv",
  2013,
  "fixture-only",
  "complete",
  30,
  30,
  1,
);
for (let i = 0; i < 5; i++) {
  const paper = upsertWork(
    db,
    {
      sourceId: `fixture-${i}`,
      title: `Synthetic browser test paper ${i + 1}: placental development and Respiratory-Syncytial-Virus-Vaccination-With-Long-Scientific-Terminology`,
      abstract:
        "This synthetic fixture exists only in the isolated browser-test server. The investigators examined placental cells using microscopy.",
      year: 2026,
      published: `2026-01-0${i + 1}`,
      authors: [
        { name: "Test Scientist" },
        { name: "Example Collaborator" },
        { name: "Additional One" },
        { name: "Additional Two" },
        { name: "Additional Three" },
        { name: "Affiliated Scientist", affiliations: ["NICHD, NIH"] },
        { name: "Research Support Example", affiliations: ["NICHD, NIH"] },
        { name: "Administrative Example" },
        { name: "Contractor Example" },
        { name: "DIR Other Example" },
        { name: "DER Example" },
        { name: "DEA Example" },
        { name: "NCMRR Example" },
        { name: "Other Division Example" },
        { name: "DIR Alum Example" },
      ],
      topics: ["Placenta"],
      raw: {
        MedlineCitation: {
          Article: {
            GrantList: {
              Grant: {
                Agency: "NICHD NIH HHS",
                GrantID: i === 4 ? "1ZIAHD000711" : "HD123456",
              },
            },
          },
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
                  "#text": "Placenta",
                  "@_UI": "D010920",
                  "@_MajorTopicYN": "Y",
                },
              },
            ],
          },
        },
      },
      oa: true,
    },
    "pubmed",
  );
  db.prepare(
    "INSERT INTO identity_reviews VALUES (?,0,'fixture-person','verified','Synthetic test-only reviewed identity',CURRENT_TIMESTAMP)",
  ).run(paper.id);
  for (const [position, id] of [
    [1, "fixture-staff"],
    [2, "fixture-trainee"],
    [3, "fixture-alum"],
    [4, "fixture-volunteer"],
    [7, "fixture-admin"],
    [8, "fixture-contractor"],
    [9, "fixture-dir-other"],
    [10, "fixture-der"],
    [11, "fixture-dea"],
    [12, "fixture-ncmrr"],
    [13, "fixture-nichd-other"],
    [14, "fixture-dir-alum"],
  ])
    db.prepare(
      "INSERT INTO identity_reviews VALUES (?,?,?,'verified','Synthetic test-only reviewed identity',CURRENT_TIMESTAMP)",
    ).run(paper.id, position, id);
  indexAuthors(
    db,
    paper.id,
    JSON.parse(
      db.prepare("SELECT authors FROM works WHERE id=?").get(paper.id).authors,
    ),
  );
  for (const position of [0, 1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14])
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,?,?)").run(
      paper.id,
      position,
      authorFingerprint(
        JSON.parse(
          db.prepare("SELECT authors FROM works WHERE id=?").get(paper.id)
            .authors,
        )[position],
      ),
    );
  indexAuthors(
    db,
    paper.id,
    JSON.parse(
      db.prepare("SELECT authors FROM works WHERE id=?").get(paper.id).authors,
    ),
  );
  applyRoleReviewPlan(
    db,
    buildRoleReviewPlan(db, { workIds: new Set([paper.id]) }),
  );
  indexPassages(
    db,
    paper.id,
    "This is synthetic full text used only to verify the reader. Scientific findings are not represented by this fixture.",
    "fulltext",
  );
  db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?)").run(
    `fixture-file-${i}`,
    paper.id,
    "fixture.xml",
    "fixture-hash-" + i,
    "application/xml",
    "https://example.invalid/test",
    "https://creativecommons.org/licenses/by/4.0/",
    "test fixture",
    "2026-01-01",
  );
}
const { syncIdentityInventory } =
  await import("../server/identity-workflow.mjs");
syncIdentityInventory(db);
processMetadataChanges(db, { limit: 100000 });
// All parallel browser cases share this synthetic server and loopback IP.
// Keep their aggregate traffic separate from the production per-reader limit.
const server = createApp(db, {
  accessToken: "",
  apiRequestLimit: 10000,
  searchRequestLimit: 10000,
}).listen(8788, "127.0.0.1");
process.on("SIGTERM", () =>
  server.close(() => {
    db.close();
    process.exit(0);
  }),
);
