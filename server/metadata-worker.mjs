import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processMetadataChanges } from "./metadata-projector.mjs";
import { metadataProjectionStatus } from "./metadata-state.mjs";
import { refreshLeaseHeld } from "./db.mjs";
const workers = new WeakMap();
export function scheduleMetadataUpdates(db) {
  if (!db.isOpen || db.isTransaction || workers.has(db)) return;
  // The daily refresh writes the same tables and drains this queue itself
  // before releasing its lease; running alongside it only contends for the
  // database lock. The 5 s poll resumes the worker once the lease is gone.
  if (refreshLeaseHeld(db)) return;
  const state = metadataProjectionStatus(db);
  if (!state.enabled || (!state.pending && !state.global)) return;
  const job = { timer: null, child: null, stopped: false };
  workers.set(db, job);
  const done = (code) => {
    if (job.stopped) return;
    if (!db.isOpen) {
      workers.delete(db);
      return;
    }
    if (code !== 0) {
      workers.delete(db);
      console.warn(JSON.stringify({ event: "stored_metadata_update_pending" }));
      return;
    }
    const state = metadataProjectionStatus(db);
    if (state.pending || state.global) job.timer = setTimeout(run, 10);
    else workers.delete(db);
  };
  const run = () => {
    if (job.stopped) return;
    if (!db.isOpen) {
      workers.delete(db);
      return;
    }
    if (db.isTransaction) {
      job.timer = setTimeout(run, 250);
      return;
    }
    if (refreshLeaseHeld(db)) {
      workers.delete(db);
      return;
    }
    try {
      const file = db
        .prepare("PRAGMA database_list")
        .all()
        .find((d) => d.name === "main")?.file;
      if (!file) {
        processMetadataChanges(db, { limit: 5, batchSize: 1 });
        done(0);
        return;
      }
      // Heavy work runs outside the HTTP event loop, with no inherited AI key.
      const env = {
        PATH: process.env.PATH,
        NODE_ENV: process.env.NODE_ENV || "production",
        DATA_DIR: path.dirname(file),
        AI_ENABLED: "false",
      };
      if (process.env.SQLITE_TMPDIR)
        env.SQLITE_TMPDIR = process.env.SQLITE_TMPDIR;
      job.child = spawn(
        process.execPath,
        [
          "--max-old-space-size=512",
          fileURLToPath(new URL("./metadata-worker-cli.mjs", import.meta.url)),
          file,
        ],
        { env, stdio: "ignore" },
      );
      job.child.once("error", () => done(1));
      job.child.once("exit", (code) => {
        job.child = null;
        done(code === 0 ? 0 : 1);
      });
    } catch {
      done(1);
    }
  };
  job.timer = setTimeout(run, 0);
}
export function stopMetadataUpdates(db) {
  const job = workers.get(db);
  if (job) {
    job.stopped = true;
    clearTimeout(job.timer);
    job.child?.kill("SIGTERM");
    workers.delete(db);
  }
}
export function startMetadataWorker(db) {
  scheduleMetadataUpdates(db);
  const timer = setInterval(() => scheduleMetadataUpdates(db), 5000);
  timer.unref();
  return () => {
    clearInterval(timer);
    stopMetadataUpdates(db);
  };
}
