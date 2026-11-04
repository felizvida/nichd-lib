import { DatabaseSync, backup } from "node:sqlite";
import {
  mkdirSync,
  cpSync,
  existsSync,
  writeFileSync,
  readFileSync,
  createReadStream,
} from "node:fs";
import path from "node:path";
import { openDb } from "./db.mjs";
import { createHash } from "node:crypto";
async function hashFile(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

export async function createBackup(
  db,
  root = path.resolve(process.env.DATA_DIR || "data"),
) {
  const folder = path.join(
    root,
    "backups",
    new Date().toISOString().replace(/[:.]/g, "-"),
  );
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  await backup(db, path.join(folder, "nichd-pub.sqlite"));
  const files = db.prepare("SELECT relative_path,sha256 FROM files").all();
  for (const file of files) {
    const from = path.resolve(root, file.relative_path);
    if (!from.startsWith(root + path.sep))
      throw new Error("Invalid file path in database");
    const to = path.join(folder, file.relative_path);
    mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    cpSync(from, to);
  }
  writeFileSync(
    path.join(folder, "manifest.json"),
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        databaseSha256: await hashFile(path.join(folder, "nichd-pub.sqlite")),
        files,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return folder;
}
export async function verifyBackup(folder) {
  const manifest = JSON.parse(
    readFileSync(path.join(folder, "manifest.json"), "utf8"),
  );
  if (
    (await hashFile(path.join(folder, "nichd-pub.sqlite"))) !==
    manifest.databaseSha256
  )
    throw new Error("Backup database checksum failed");
  const db = new DatabaseSync(path.join(folder, "nichd-pub.sqlite"), {
    readOnly: true,
  });
  try {
    if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok")
      throw new Error("Backup database integrity check failed");
    if (db.prepare("PRAGMA foreign_key_check").all().length)
      throw new Error("Backup foreign keys failed");
  } finally {
    db.close();
  }
  for (const f of manifest.files) {
    const target = path.resolve(folder, f.relative_path);
    if (
      !target.startsWith(path.resolve(folder) + path.sep) ||
      !existsSync(target) ||
      (await hashFile(target)) !== f.sha256
    )
      throw new Error("Backup file verification failed");
  }
  return { verified: true, files: manifest.files.length };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === "verify") {
    console.log(await verifyBackup(path.resolve(process.argv[3])));
  } else {
    const db = openDb();
    try {
      const folder = await createBackup(db);
      console.log({ folder, ...(await verifyBackup(folder)) });
    } finally {
      db.close();
    }
  }
}
