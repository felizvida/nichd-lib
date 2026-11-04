// Dedicated bounded worker: a fresh read-only connection, no application imports.
import { DatabaseSync, backup } from "node:sqlite";
import { lstatSync } from "node:fs";
const [source, target] = process.argv.slice(2);
if (!source || !target) process.exit(1);
const reserved = lstatSync(target);
if (!reserved.isFile() || reserved.isSymbolicLink() || reserved.size !== 0) process.exit(1);
const db = new DatabaseSync(source, { readOnly: true });
try { await backup(db, target, { rate: 4096 }); }
finally { db.close(); }
