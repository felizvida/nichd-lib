import { config } from "dotenv";
config({ override: true, quiet: true });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
const base = "http://127.0.0.1:8787";
const headers = (token) => ({ Authorization: `Bearer ${token}` });
assert.equal((await fetch(base + "/health")).status, 200);
assert.equal((await fetch(base + "/nichd-pub/")).status, 200);
const publicRead = process.env.APP_PUBLIC_READ === "true";
const publicAI = publicRead && process.env.APP_PUBLIC_AI === "true";
assert.equal(
  (await fetch(base + "/nichd-pub/api/people")).status,
  publicRead ? 403 : 401,
);
const reader = await (
  await fetch(base + "/nichd-pub/api/status", {
    headers: headers(process.env.APP_ACCESS_TOKEN),
  })
).json();
assert.equal(reader.access.role, "reader");
assert.equal(reader.access.canUseAI, publicAI);
const curator = await (
  await fetch(base + "/nichd-pub/api/status", {
    headers: headers(process.env.APP_CURATOR_TOKEN),
  })
).json();
assert.equal(curator.access.role, "curator");
for (const route of [
  "/people",
  "/PEOPLE",
  "/duplicate-candidates",
  "/Duplicate-Candidates",
]) {
  assert.equal(
    (await fetch(base + "/nichd-pub/api" + route)).status,
    publicRead ? 403 : 401,
  );
  assert.equal(
    (
      await fetch(base + "/nichd-pub/api" + route, {
        headers: headers(process.env.APP_ACCESS_TOKEN),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + "/nichd-pub/api" + route, {
        headers: headers(process.env.APP_CURATOR_TOKEN),
      })
    ).status,
    200,
  );
}
for (const route of ["/works/no-such-work/review", "/auth/curator"])
  assert.equal(
    (
      await fetch(base + "/nichd-pub/api" + route, {
        method: "POST",
        headers: {
          ...headers(process.env.APP_ACCESS_TOKEN),
          "Content-Type": "application/json",
        },
        body: "{}",
      })
    ).status,
    403,
  );
for (const route of ["/ai", "/semantic"]) {
  const body =
    route === "/ai" ? { task: "invalid_permission_probe" } : { query: "" };
  assert.equal(
    (
      await fetch(base + "/nichd-pub/api" + route, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(publicRead ? {} : headers(process.env.APP_ACCESS_TOKEN)),
        },
        body: JSON.stringify(body),
      })
    ).status,
    publicAI ? 400 : 403,
  );
}
const root = process.env.DATA_DIR || "data";
const db = new DatabaseSync(path.join(root, "nichd-pub.sqlite"), {
  readOnly: true,
});
assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
let files = 0;
for (const file of db.prepare("SELECT relative_path,sha256 FROM files").all()) {
  const target = path.resolve(root, file.relative_path);
  assert.ok(target.startsWith(path.resolve(root) + path.sep));
  assert.equal(
    createHash("sha256").update(readFileSync(target)).digest("hex"),
    file.sha256,
  );
  files++;
}
assert.equal(
  curator.counts.papers,
  db
    .prepare(
      "SELECT count(*) n FROM works w WHERE review_status!='excluded' AND NOT EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=w.id AND f.canonical_work_id!=w.id)",
    )
    .get().n,
);
assert.equal(
  curator.counts.people,
  db.prepare("SELECT count(*) n FROM people").get().n,
);
assert.equal(curator.counts.local, files);
db.close();
console.log(
  JSON.stringify(
    {
      verified: true,
      publicReading: publicRead,
      publicAI,
      readerWritesDenied: true,
      rolesSeparate: true,
      databaseIntegrity: true,
      filesVerified: files,
      counts: curator.counts,
      ai: curator.ai,
      paidCallsByVerification: 0,
    },
    null,
    2,
  ),
);
