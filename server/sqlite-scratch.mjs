import { accessSync, constants, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";

// SQLite spill files can exceed the hardened container's 64 MiB /tmp.
// Prepare private disk-backed scratch before opening any persistent database.
export function configureSqliteScratch(filename) {
  if (filename === ":memory:") return null;
  const scratch = path.resolve(
    process.env.SQLITE_TMPDIR ||
      path.join(
        process.env.DATA_DIR || path.dirname(filename),
        "scratch",
        "sqlite",
      ),
  );
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const stat = lstatSync(scratch);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0)
    throw Error("SQLite scratch must be a private directory (mode 0700)");
  if (process.getuid && process.getuid() !== 0 && stat.uid !== process.getuid())
    throw Error("SQLite scratch must belong to the application user");
  accessSync(scratch, constants.R_OK | constants.W_OK | constants.X_OK);
  process.env.SQLITE_TMPDIR = scratch;
  return scratch;
}
