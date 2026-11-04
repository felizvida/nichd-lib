import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureSqliteScratch } from "../server/sqlite-scratch.mjs";

test("SQLite uses private data-disk scratch and rejects shared or linked directories", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nichd-sqlite-"));
  const previous = {
    SQLITE_TMPDIR: process.env.SQLITE_TMPDIR,
    DATA_DIR: process.env.DATA_DIR,
  };
  try {
    delete process.env.SQLITE_TMPDIR;
    process.env.DATA_DIR = root;
    assert.equal(configureSqliteScratch(":memory:"), null);
    assert.equal(process.env.SQLITE_TMPDIR, undefined);
    const scratch = configureSqliteScratch(path.join(root, "db.sqlite"));
    assert.equal(scratch, path.join(root, "scratch", "sqlite"));
    assert.equal(lstatSync(scratch).mode & 0o777, 0o700);
    const shared = path.join(root, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    process.env.SQLITE_TMPDIR = shared;
    assert.throws(
      () => configureSqliteScratch("db.sqlite"),
      /private directory/,
    );
    const linked = path.join(root, "linked");
    symlinkSync(scratch, linked);
    process.env.SQLITE_TMPDIR = linked;
    assert.throws(
      () => configureSqliteScratch("db.sqlite"),
      /private directory/,
    );
    process.env.SQLITE_TMPDIR = path.join(root, "custom");
    assert.equal(
      configureSqliteScratch("db.sqlite"),
      process.env.SQLITE_TMPDIR,
    );
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
});
