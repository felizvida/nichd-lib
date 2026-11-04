import test from "node:test";
import assert from "node:assert/strict";
import {
  openDb,
  refreshLeaseHeld,
  DEFAULT_BUSY_TIMEOUT_MS,
} from "../server/db.mjs";
import {
  acquireRefreshLease,
  SCHEDULER_BUSY_TIMEOUT_MS,
} from "../server/daily.mjs";
import { scheduleMetadataUpdates } from "../server/metadata-worker.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import { metadataProjectionStatus } from "../server/metadata-state.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dirty = (db) =>
  db.prepare("SELECT count(*) n FROM metadata_dirty").get().n;
const busyTimeout = (db) => db.prepare("PRAGMA busy_timeout").get().timeout;
function addWork(db, id) {
  db.prepare(
    "INSERT INTO works(id,title,published,year,authors) VALUES (?,?,'2026-01-01',2026,?)",
  ).run(
    id,
    `Paper ${id}`,
    JSON.stringify([{ name: "Pat Example", affiliations: ["NICHD"] }]),
  );
}

test("openDb keeps the 5 s busy timeout by default and accepts a longer one for the scheduler", (t) => {
  const app = openDb(":memory:");
  t.after(() => app.close());
  assert.equal(busyTimeout(app), DEFAULT_BUSY_TIMEOUT_MS);
  const scheduler = openDb(":memory:", {
    busyTimeoutMs: SCHEDULER_BUSY_TIMEOUT_MS,
  });
  t.after(() => scheduler.close());
  assert.equal(busyTimeout(scheduler), SCHEDULER_BUSY_TIMEOUT_MS);
  assert.ok(SCHEDULER_BUSY_TIMEOUT_MS >= 60_000);
  assert.throws(
    () => openDb(":memory:", { busyTimeoutMs: 10 }),
    /busyTimeoutMs/,
  );
  assert.throws(
    () => openDb(":memory:", { busyTimeoutMs: 5.5 }),
    /busyTimeoutMs/,
  );
});

test("refreshLeaseHeld follows the daily-refresh lease, including expiry and release", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.equal(refreshLeaseHeld(db), false);
  const now = Date.now();
  assert.ok(acquireRefreshLease(db, "scheduler-a", now));
  assert.equal(refreshLeaseHeld(db, now), true);
  assert.equal(refreshLeaseHeld(db, now + 15 * 60 * 1000 - 1), true);
  assert.equal(refreshLeaseHeld(db, now + 15 * 60 * 1000), false);
  // Another owner cannot take a live lease; the holder renews it.
  assert.equal(acquireRefreshLease(db, "scheduler-b", now + 1000), false);
  assert.ok(acquireRefreshLease(db, "scheduler-a", now + 1000));
  db.prepare("DELETE FROM update_lease WHERE id='daily-refresh'").run();
  assert.equal(refreshLeaseHeld(db, now), false);
});

test("the app's metadata worker stands down while the lease is held and resumes once it is released", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  addWork(db, "w1");
  const queued = dirty(db);
  assert.ok(queued > 0, "a new work queues stored-metadata work");
  assert.equal(metadataProjectionStatus(db).ready, false);
  assert.ok(acquireRefreshLease(db, "scheduler"));
  scheduleMetadataUpdates(db);
  await sleep(60);
  assert.equal(dirty(db), queued, "no metadata work while the lease is held");
  assert.equal(metadataProjectionStatus(db).ready, false);
  db.prepare("DELETE FROM update_lease WHERE id='daily-refresh'").run();
  scheduleMetadataUpdates(db);
  const deadline = Date.now() + 5000;
  while (!metadataProjectionStatus(db).ready && Date.now() < deadline)
    await sleep(20);
  assert.equal(dirty(db), 0, "the queue drains after the lease is released");
  assert.equal(metadataProjectionStatus(db).ready, true);
});

test("a chained worker pass stops when a lease appears between batches", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  for (const id of ["a1", "a2", "a3"]) addWork(db, id);
  assert.equal(dirty(db), 3);
  let checks = 0;
  processMetadataChanges(db, {
    batchSize: 1,
    stopWhen: () => {
      checks++;
      acquireRefreshLease(db, "scheduler");
      return refreshLeaseHeld(db);
    },
  });
  assert.equal(
    checks,
    1,
    "the hook runs between batches, not before the first",
  );
  assert.equal(dirty(db), 2, "remaining rows stay queued for the next pass");
  // The scheduler drains the rest itself before releasing its lease.
  processMetadataChanges(db, { batchSize: 1 });
  assert.equal(dirty(db), 0);
});
