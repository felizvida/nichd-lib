import { readFileSync, statSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { directorySchema, validateDirectoryPackage } from "./directory-contract.mjs";
import { previewDirectoryFile } from "./directory-preview.mjs";
import { exportAppcostFile, publishDirectoryPackage } from "./directory-appcost-export.mjs";
import { directoryMergePlanFile, applyDirectoryMerge, directoryMergeStatusFile } from "./directory-merge.mjs";

try {
  const [command, packageFile, databaseFile, ...extra] = process.argv.slice(2);
  if (command === "schema" && !packageFile) {
    console.log(JSON.stringify(z.toJSONSchema(directorySchema), null, 2));
  } else if (command === "status" && packageFile && !databaseFile && !extra.length) {
    console.log(JSON.stringify(directoryMergeStatusFile(packageFile)));
  } else if ((command === "plan" && extra.length === 1) || (command === "apply" && extra.length === 2)) {
    if (!packageFile || !databaseFile || statSync(packageFile).size > 32 * 1024 * 1024) throw Error("Invalid merge arguments");
    const doc = validateDirectoryPackage(JSON.parse(readFileSync(packageFile, "utf8")));
    if (command === "plan") {
      const plan = directoryMergePlanFile(databaseFile, doc);
      writeFileSync(extra[0], JSON.stringify(plan, null, 2), { mode: 0o600, flag: "wx" });
      console.log(JSON.stringify({ planId: plan.planId, counts: plan.counts, reviewedSelectionRequired: true }));
    } else {
      if (statSync(extra[0]).size > 1024 * 1024) throw Error("Approval file too large");
      console.log(JSON.stringify(await applyDirectoryMerge(databaseFile, doc, JSON.parse(readFileSync(extra[0], "utf8")), extra[1])));
    }
  } else if (command === "export" && packageFile && databaseFile && !extra.length) {
    const doc = exportAppcostFile(packageFile);
    publishDirectoryPackage(databaseFile, doc);
    console.log(JSON.stringify({ exported: true, schemaVersion: doc.schemaVersion, counts: doc.counts }));
  } else {
    if (!["validate", "preview"].includes(command) || !packageFile || extra.length || (command === "validate" && databaseFile))
      throw Error("Usage: directory-sync schema | export APPCOST_DB OUTPUT | validate PACKAGE | preview PACKAGE LIBRARY_DB");
    if (statSync(packageFile).size > 32 * 1024 * 1024) throw Error("Directory package exceeds 32 MiB");
    const input = JSON.parse(readFileSync(packageFile, "utf8"));
    const doc = validateDirectoryPackage(input);
    if (command === "validate") console.log(JSON.stringify({ valid: true, schemaVersion: doc.schemaVersion, snapshotId: doc.snapshot.id, counts: doc.counts }));
    else {
      if (!databaseFile) throw Error("Preview requires an existing library database");
      const plan = previewDirectoryFile(databaseFile, doc);
      // stdout contains aggregate results only. Detailed plans stay on the host via a separate API caller.
      console.log(JSON.stringify({ previewOnly: true, applySupported: false, planId: plan.planId, counts: plan.counts }));
    }
  }
} catch (error) {
  // Parsing/SQLite errors can contain private input or paths. Do not echo them to logs.
  const codes = new Map([
    ["Stale plan; preview again", "STALE_PLAN"],
    ["Directory changed during backup; preview again", "STALE_PLAN"],
    ["Backup does not match approved directory state", "STALE_BACKUP"],
    ["Daily refresh lease active", "REFRESH_ACTIVE"],
    ["Active AI reservation; retry after completion", "AI_ACTIVE"],
    ["Explicit reviewed operation selection required", "REVIEW_REQUIRED"],
    ["Unknown operation or unapproved dependency", "INVALID_SELECTION"],
    ["Snapshot ID reused with different directory content", "SNAPSHOT_CONTENT_CHANGED"],
    ["Existing guard context differs; fresh snapshot required", "GUARD_CONTEXT_STALE"],
    ["Unsupported AppCost source schema; adapter update required", "SOURCE_SCHEMA_UNSUPPORTED"],
    ["Invalid directory format, required field, or supported version", "FORMAT_UNSUPPORTED"],
    ["Directory checksum mismatch", "CHECKSUM_MISMATCH"],
  ]);
  const code = codes.get(error.message) || (error.message.startsWith("Unsupported AppCost ")
    ? "SOURCE_SCHEMA_UNSUPPORTED" : error.code === "EEXIST" ? "OUTPUT_EXISTS"
      : error.killed ? "BACKUP_TIMEOUT" : "DIRECTORY_SYNC_FAILED");
  process.stderr.write(JSON.stringify({ error: code }) + "\n");
  process.exitCode = 1;
}
