import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  openDb,
  upsertWork,
  publicWork,
  digest,
  setSetting,
} from "../server/db.mjs";
import { identifyAuthor } from "../server/knowledge.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import { metadataProjectionStatus } from "../server/metadata-state.mjs";
import { searchWithPlan } from "../server/research-planner.mjs";
import { startMetadataWorker } from "../server/metadata-worker.mjs";
const options = {
  canUseAI: false,
  embed: () => {
    throw Error("No AI expected");
  },
};
const query = (db, text) =>
  searchWithPlan(db, { version: "research-plan-v2", query: text }, options);
function seed(
  db,
  {
    id = "p",
    name = "Target Scientist",
    group = "der",
    orcid = "0000-0002-1825-0097",
  } = {},
) {
  db.prepare(
    "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,'current','other','2026-10-01')",
  ).run(id, name);
  db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
    id,
    name,
    name.toLowerCase(),
  );
  db.prepare(
    "INSERT INTO person_research_role_groups VALUES (?,?,'fixture','2026-10-01','Synthetic role evidence')",
  ).run(id, group);
  if (orcid)
    db.prepare(
      "INSERT INTO person_identity_keys VALUES (?,'orcid',?,'fixture','2026-10-01')",
    ).run(id, orcid);
  return { name, orcid, affiliations: ["NICHD, NIH"] };
}
const add = (db, id, authors) =>
  upsertWork(
    db,
    { sourceId: id, title: id, authors, year: 2026, published: "2026-01-01" },
    "fixture",
  ).id;

test("structured author facts, witnesses, annual counts and history survive restart and readers never resolve identities", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "nichd-metadata-")),
    filename = path.join(dir, "library.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let db = openDb(filename);
  const author = seed(db),
    id = add(db, "durable", [author, author]);
  assert.equal(
    db.prepare("SELECT count(*) n FROM metadata_author_facts").get().n,
    2,
  );
  assert.equal(
    db
      .prepare(
        "SELECT witness_count n FROM metadata_paper_groups WHERE work_id=? AND group_key='der' AND directory_status=''",
      )
      .get(id).n,
    2,
  );
  assert.equal(
    db
      .prepare(
        "SELECT papers n FROM metadata_group_years WHERE group_key='der' AND directory_status='' AND year=2026",
      )
      .get().n,
    1,
  );
  const events = db
    .prepare("SELECT count(*) n FROM metadata_fact_history")
    .get().n;
  db.close();
  db = openDb(filename);
  t.after(() => db.close());
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (
      /\b(?:identity_reviews|identity_review_bindings|author_resolution_cases|person_identity_keys|directory_name_guards)\b/i.test(
        sql,
      )
    )
      throw Error("Reader attempted identity classification");
    return prepare(sql);
  };
  const changes = prepare("SELECT total_changes() n").get().n;
  const result = await query(db, "DER papers");
  assert.equal(result.total, 1);
  assert.match(result.items[0].matchReason.text, /Target Scientist: DER/);
  const paper = publicWork(
    db,
    prepare("SELECT * FROM works WHERE id=?").get(id),
  );
  assert.equal(paper.authors[0].identity.role, "der");
  assert.equal(
    prepare("SELECT count(*) n FROM metadata_fact_history").get().n,
    events,
  );
  assert.equal(prepare("SELECT total_changes() n").get().n, changes);
});

test("source updates mark stale facts, writes refresh them, and unchanged identities are reused for date changes", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const author = seed(db),
    id = add(db, "changes", [author]);
  const source = db
    .prepare("SELECT authors FROM works WHERE id=?")
    .get(id).authors;
  db.exec(
    "UPDATE person_research_role_groups SET group_key='dea' WHERE person_id='p'",
  );
  const changes = db.prepare("SELECT total_changes() n").get().n;
  assert.equal((await query(db, "DER papers")).status, "unavailable");
  assert.equal(db.prepare("SELECT total_changes() n").get().n, changes);
  processMetadataChanges(db);
  assert.equal((await query(db, "DER papers")).total, 0);
  assert.equal((await query(db, "DEA papers")).total, 1);
  assert.equal(
    db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
    source,
  );
  const history = db
    .prepare("SELECT count(*) n FROM metadata_fact_history")
    .get().n;
  db.prepare(
    "UPDATE works SET year=2027,published='2027-01-01' WHERE id=?",
  ).run(id);
  processMetadataChanges(db, {
    resolve: () => {
      throw Error("Date changes must reuse stored identity evidence");
    },
  });
  assert.equal(
    db.prepare("SELECT count(*) n FROM metadata_fact_history").get().n,
    history,
  );
  assert.equal(
    db
      .prepare(
        "SELECT papers n FROM metadata_group_years WHERE group_key='dea' AND directory_status='' AND year=2027",
      )
      .get().n,
    1,
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM metadata_group_years WHERE papers<=0")
      .get().n,
    0,
  );
});

test("new identifier evidence queues only matching source records; name candidates never count as verified", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const a = seed(db, { orcid: null }),
    email = "target@nih.gov";
  const id = add(db, "email", [{ ...a, email }]);
  add(db, "unrelated", [{ name: "Unrelated Author", affiliations: ["NICHD"] }]);
  assert.equal((await query(db, "DER papers")).total, 0);
  db.prepare(
    "INSERT INTO person_identity_keys VALUES ('p','nih_email_sha256',?,'fixture','2026-10-01')",
  ).run(digest(email));
  assert.deepEqual(
    db
      .prepare("SELECT work_id FROM metadata_dirty")
      .all()
      .map((r) => r.work_id),
    [id],
  );
  processMetadataChanges(db);
  assert.equal((await query(db, "DER papers")).total, 1);
  assert.equal(metadataProjectionStatus(db).ready, true);
});

test("a namesake outside the imported people invalidates persisted directory-name matches", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  setSetting(db, "identity-resolution-policy", { enabled: true });
  const a = seed(db, { orcid: null });
  db.exec(
    "UPDATE people SET username='target',last_seen='2026-10-01' WHERE id='p'",
  );
  const id = add(db, "namesake", [a]);
  assert.equal((await query(db, "DER papers")).total, 1);
  db.exec(
    "INSERT INTO directory_name_guards VALUES ('outside','Target Scientist','Target Scientist','full-roster','2026-10-28','Outside namesake')",
  );
  assert.equal((await query(db, "DER papers")).status, "unavailable");
  assert.equal(
    publicWork(db, db.prepare("SELECT * FROM works WHERE id=?").get(id))
      .authors[0].identity.pending,
    true,
  );
  processMetadataChanges(db);
  assert.equal((await query(db, "DER papers")).total, 0);
});

test("failed refresh rolls back facts, histories and aggregates while retaining durable work", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const author = seed(db);
  add(db, "first", [author]);
  add(db, "second", [author]);
  const before = db
    .prepare(
      "SELECT work_id,fact_hash FROM metadata_author_facts ORDER BY work_id",
    )
    .all();
  const history = db
    .prepare("SELECT count(*) n FROM metadata_fact_history")
    .get().n;
  db.exec(
    "UPDATE person_research_role_groups SET group_key='dea' WHERE person_id='p'",
  );
  let calls = 0;
  assert.throws(
    () =>
      processMetadataChanges(db, {
        resolve: (...args) => {
          if (++calls === 2) throw Error("fixture failure");
          return identifyAuthor(...args);
        },
      }),
    /fixture failure/,
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT work_id,fact_hash FROM metadata_author_facts ORDER BY work_id",
      )
      .all(),
    before,
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM metadata_fact_history").get().n,
    history,
  );
  assert.equal(metadataProjectionStatus(db).pending, 2);
  processMetadataChanges(db);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM metadata_paper_groups WHERE group_key='dea' AND directory_status=''",
      )
      .get().n,
    2,
  );
});

test("file-backed maintenance runs in a separate keyless process without blocking readers", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nichd-metadata-worker-")),
    db = openDb(path.join(dir, "library.sqlite"));
  const a = seed(db);
  add(db, "background", [a]);
  db.exec(
    "UPDATE person_research_role_groups SET group_key='dea' WHERE person_id='p'",
  );
  const priorKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "must-not-reach-child";
  const stop = startMetadataWorker(db);
  try {
    const deadline = Date.now() + 15000;
    while (!metadataProjectionStatus(db).ready && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(metadataProjectionStatus(db).ready, true);
    assert.equal((await query(db, "DEA papers")).total, 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    stop();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
