import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  parseNedSearch,
  parseNedProfile,
  createNedClient,
} from "../server/ned-client.mjs";
import {
  collectDirectoryEvidence,
  enqueueDirectoryEvidence,
} from "../server/identity-directory.mjs";
import {
  syncIdentityInventory,
  identityResolutionQueue,
} from "../server/identity-workflow.mjs";
import { normalizeName, digest } from "../server/metadata-utils.mjs";

test("new directory cases and due retries both make progress within a bounded run", async () => {
  const db = openDb(":memory:"),
    seen = [];
  try {
    for (let i = 0; i < 2; i++)
      db.prepare(
        "INSERT INTO directory_lookup_jobs(lookup_key,name,status,retry_at) VALUES (?,?,'not_found','2026-10-01')",
      ).run("retry:" + i, "Retry Scientist " + i);
    for (let i = 0; i < 8; i++)
      db.prepare(
        "INSERT INTO directory_lookup_jobs(lookup_key,name) VALUES (?,?)",
      ).run("pending:" + i, "Pending Scientist " + i);
    const clientFactory = () => ({
      lookup: async ({ name }) => {
        seen.push(name);
        return {
          status: "not_found",
          reason: "confirmed_zero_results",
          profiles: [],
        };
      },
      requests: () => seen.length,
    });
    const report = await collectDirectoryEvidence(db, {
      limit: 5,
      now: "2026-10-27",
      clientFactory,
    });
    assert.equal(report.selected, 5);
    assert.equal(seen.filter((n) => n.startsWith("Pending")).length, 4);
    assert.equal(seen.filter((n) => n.startsWith("Retry")).length, 1);
    seen.length = 0;
    await collectDirectoryEvidence(db, {
      limit: 5,
      now: "2026-10-27",
      clientFactory,
    });
    assert.equal(seen.filter((n) => n.startsWith("Pending")).length, 4);
    assert.equal(seen.filter((n) => n.startsWith("Retry")).length, 1);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM directory_lookup_jobs WHERE status='pending'",
        )
        .get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("large-team directory queue completes under a bounded heap without repeating whole author lists", () => {
  const script = `import {openDb,upsertWork,setSetting} from './server/db.mjs';import {syncIdentityInventory} from './server/identity-workflow.mjs';import {enqueueDirectoryEvidence} from './server/identity-directory.mjs';const db=openDb(':memory:');setSetting(db,'identity-resolution-policy',{enabled:true});const names=Array.from({length:250},(_,i)=>({name:'Expanded '+String.fromCharCode(65+Math.floor(i/26))+String.fromCharCode(65+i%26)+' Researcher',affiliations:['NICHD NIH '+ 'x'.repeat(2000)]}));upsertWork(db,{title:'Large team heap regression',year:2026,authors:names},'fixture');syncIdentityInventory(db);console.log(JSON.stringify(enqueueDirectoryEvidence(db)));db.close();`;
  const output = execFileSync(
    process.execPath,
    ["--max-old-space-size=64", "--input-type=module", "-e", script],
    { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 30000 },
  );
  assert.equal(JSON.parse(output.trim()).enqueued, 250);
});

test("NED parser includes alternating rows, requires a verifiable result state and stable username", () => {
  const html =
    '<table><tr class="GVRow"><td><a href="viewdetails.aspx?x=1">Jane A Scientist</a></td></tr><tr class="GVAlternatingRow"><td><a href="viewdetails.aspx?x=2">Jane B Scientist</a></td></tr></table>';
  assert.equal(parseNedSearch(html).results.length, 2);
  assert.throws(() => parseNedSearch("<p>Maintenance</p>"), /verifiable/);
  assert.equal(
    parseNedSearch("<body>No matching records found</body>").confirmedZero,
    true,
  );
  assert.throws(
    () =>
      parseNedProfile(
        "<table></table>",
        "https://ned.nih.gov/viewdetails.aspx?x=1",
      ),
    /Incomplete/,
  );
  const profile = parseNedProfile(
    '<table><tr><td class="DVHeader">Legal Name:</td><td>Jane A Scientist</td></tr><tr><td class="DVHeader">NIH Login Username:</td><td>scientistja</td></tr></table>',
    "https://ned.nih.gov/viewdetails.aspx?x=1",
  );
  assert.equal(profile.username, "scientistja");
  assert.throws(
    () =>
      parseNedProfile(
        '<table><tr><td class="DVHeader">Legal Name:</td><td>Jane A Scientist</td></tr><tr><td class="DVHeader">NIH Login Username:</td><td>scientistja</td></tr></table>',
        "https://evil.example/",
      ),
    /Unapproved/,
  );
});

test("NED lookup validates exact username and does not treat unavailability as inactivity", async () => {
  const client = createNedClient({
    fetchImpl: async () => new Response("<body>Maintenance</body>"),
    sleep: async () => {},
  });
  await assert.rejects(() => client.lookup({ username: "jane" }), /form state/);
});

test("positive NED profiles import identity only, preserve old status and keep role unresolved", async () => {
  const db = openDb(":memory:"),
    dir = mkdtempSync(path.join(tmpdir(), "identity-ned-test-"));
  try {
    setSetting(db, "identity-resolution-policy", { enabled: true });
    const id = upsertWork(
      db,
      {
        title: "Directory proof",
        year: 2026,
        authors: [{ name: "Jane A Scientist", affiliations: ["NICHD NIH"] }],
      },
      "fixture",
    ).id;
    syncIdentityInventory(db);
    assert.equal(enqueueDirectoryEvidence(db).enqueued, 1);
    const profile = {
      username: "scientistja",
      name: "Jane Anne Scientist",
      ic: "NCI",
      nihEmail: "jane.scientist@nih.gov",
      workEmail: "",
      fields: {},
      links: {},
      sourceUrl: "https://ned.nih.gov/viewdetails.aspx?x=1",
      activeInNed: true,
    };
    const factory = ({ onProfile }) => ({
      lookup: async () => {
        await onProfile(profile, "<html>Private raw profile</html>");
        return { status: "found", reason: "confirmed", profiles: [profile] };
      },
      requests: () => 1,
    });
    const r = await collectDirectoryEvidence(db, {
      limit: 10,
      dataRoot: dir,
      clientFactory: factory,
      now: "2026-10-27",
    });
    assert.equal(r.imported, 1);
    syncIdentityInventory(db, { reconcile: true });
    const a = db.prepare("SELECT * FROM authorships WHERE work_id=?").get(id);
    assert.equal(a.identity_status, "verified");
    assert.equal(a.role, "unknown");
    const p = db.prepare("SELECT * FROM people").get();
    assert.equal(p.is_dir, 0);
    assert.equal(p.role, null);
    assert.equal(p.last_seen, "2026-10-27T00:00:00.000Z");
    assert.equal(
      db.prepare("SELECT value FROM person_identity_keys").get().value,
      digest("jane.scientist@nih.gov"),
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM person_dir_alumni").get().n,
      0,
    );
    db.prepare("UPDATE people SET status='alumni',role='fellow'").run();
    db.prepare("UPDATE directory_lookup_jobs SET status='pending'").run();
    await collectDirectoryEvidence(db, {
      limit: 10,
      dataRoot: dir,
      clientFactory: () => ({
        lookup: async () => ({
          status: "not_found",
          reason: "confirmed_zero_results",
          profiles: [],
        }),
        requests: () => 1,
      }),
      now: "2026-10-28",
    });
    assert.equal(
      db.prepare("SELECT status,role FROM people").get().status,
      "alumni",
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("identity queue is curator-only, stale review forms fail and decisions retain history", async () => {
  const db = openDb(":memory:");
  try {
    setSetting(db, "identity-resolution-policy", { enabled: true });
    db.prepare(
      "INSERT INTO people(id,name,username,status,source_date,last_seen) VALUES ('p','Jane Anne Scientist','scientistja','current','2026-10-27','2026-10-27')",
    ).run();
    db.prepare(
      "INSERT INTO aliases VALUES ('p','Jane Anne Scientist',?,'fixture')",
    ).run(normalizeName("Jane Anne Scientist"));
    const id = upsertWork(
      db,
      {
        title: "Review proof",
        year: 2026,
        authors: [{ name: "J A Scientist", affiliations: ["NICHD NIH"] }],
      },
      "fixture",
    ).id;
    syncIdentityInventory(db);
    const c = identityResolutionQueue(db).items[0];
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
    });
    for (const route of [
      "/identity-resolution",
      "/IDENTITY-RESOLUTION/summary",
    ])
      await request(app)
        .get("/nichd-pub/api" + route)
        .expect(403);
    const q = await request(app)
      .get("/nichd-pub/api/identity-resolution")
      .set("Authorization", "Bearer curator")
      .expect(200);
    assert.equal(q.body.items[0].fingerprint, c.fingerprint);
    await request(app)
      .post(`/nichd-pub/api/identity-resolution/${id}/0/retry`)
      .set("Authorization", "Bearer curator")
      .send({
        sourceHash: c.sourceHash,
        basis: "Check corrected publication metadata independently",
      })
      .expect(400);
    const endpoint = `/nichd-pub/api/works/${id}/authors/0/identity`,
      body = {
        personId: "p",
        decision: "verified",
        basis: "Independent institutional record confirms the identity",
        fingerprint: c.fingerprint,
        sourceHash: c.sourceHash,
      };
    await request(app)
      .post(endpoint)
      .set("Authorization", "Bearer curator")
      .send({ ...body, fingerprint: "0".repeat(64) })
      .expect(409);
    const original = db
      .prepare("SELECT authors FROM works WHERE id=?")
      .get(id).authors;
    const changed = JSON.parse(original);
    changed[0].affiliations = ["Different institution"];
    db.prepare("UPDATE works SET authors=? WHERE id=?").run(
      JSON.stringify(changed),
      id,
    );
    await request(app)
      .post(endpoint)
      .set("Authorization", "Bearer curator")
      .send(body)
      .expect(409);
    assert.equal(
      db.prepare("SELECT count(*) n FROM identity_reviews").get().n,
      0,
    );
    db.prepare("UPDATE works SET authors=? WHERE id=?").run(original, id);
    await request(app)
      .post(endpoint)
      .set("Authorization", "Bearer curator")
      .send(body)
      .expect(200);
    await request(app)
      .post(endpoint)
      .set("Authorization", "Bearer curator")
      .send({
        ...body,
        decision: "rejected",
        basis: "Independent review corrected this mistaken identity",
      })
      .expect(200);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM author_resolution_events WHERE event='curator_identity_review'",
        )
        .get().n,
      2,
    );
    assert.equal(
      db.prepare("SELECT decision FROM identity_reviews").get().decision,
      "rejected",
    );
  } finally {
    db.close();
  }
});

test("established current identities with unknown roles get a role check, while existing roles and inactive status remain intact", async () => {
  const db = openDb(":memory:");
  const root = mkdtempSync(path.join(tmpdir(), "ned-role-refresh-"));
  try {
    setSetting(db, "identity-resolution-policy", { enabled: true });
    db.exec(
      "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES ('sd','Senior Director','sd','current','scientific_director',1,1,'2026-10-26','2026-10-26'),('p','Alex Scientist','alex','current',NULL,0,0,'2026-10-26','2026-10-26')",
    );
    db.exec(
      "INSERT INTO aliases VALUES ('p','Alex Scientist','alex scientist','fixture'); INSERT INTO person_research_role_groups VALUES ('p','unknown','fixture','2026-10-26','Missing reporting path')",
    );
    const id = upsertWork(
      db,
      {
        title: "Role refresh",
        authors: [{ name: "Alex Scientist", affiliations: ["NICHD, NIH"] }],
        year: 2026,
      },
      "fixture",
    ).id;
    syncIdentityInventory(db, { reconcile: true });
    assert.equal(
      db
        .prepare("SELECT status FROM author_resolution_cases WHERE work_id=?")
        .get(id).status,
      "verified_role_unknown",
    );
    assert.equal(enqueueDirectoryEvidence(db).enqueued, 1);
    assert.equal(
      db.prepare("SELECT lookup_key FROM directory_lookup_jobs").get()
        .lookup_key,
      "role:p",
    );
    const profile = {
      username: "alex",
      name: "Alex Scientist",
      title: "Staff Scientist",
      classification: "Employee",
      ic: "NICHD",
      nihEmail: "",
      workEmail: "",
      sourceUrl: "https://ned.nih.gov/viewdetails.aspx?x=1",
      links: {
        Supervisor: { url: "https://ned.nih.gov/viewdetails.aspx?x=2" },
      },
    };
    const clientFactory = () => ({
      lookup: async () => ({
        status: "found",
        profiles: [profile],
        reason: "confirmed",
      }),
      detail: async () => ({
        username: "sd",
        name: "Senior Director",
        title: "Scientific Director",
        classification: "Employee",
        ic: "NICHD",
        links: {},
        sourceUrl: "https://ned.nih.gov/viewdetails.aspx?x=2",
      }),
      requests: () => 2,
    });
    const r = await collectDirectoryEvidence(db, {
      limit: 1,
      dataRoot: root,
      now: "2026-10-27",
      clientFactory,
    });
    assert.equal(r.roleRefreshed, 1);
    assert.equal(
      db.prepare("SELECT role FROM people WHERE id='p'").get().role,
      "staff_scientist",
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM person_research_role_groups WHERE person_id='p'",
        )
        .get().n,
      2,
    );
    syncIdentityInventory(db, { reconcile: true });
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id=?").get(id).role,
      "staff_scientist",
    );
    db.exec(
      "UPDATE directory_lookup_jobs SET status='pending'; UPDATE people SET status='alumni',role='fellow' WHERE id='p'",
    );
    await collectDirectoryEvidence(db, {
      limit: 1,
      dataRoot: root,
      now: "2026-10-28",
      clientFactory,
    });
    const p = db.prepare("SELECT status,role FROM people WHERE id='p'").get();
    assert.equal(p.status, "alumni");
    assert.equal(p.role, "fellow");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
