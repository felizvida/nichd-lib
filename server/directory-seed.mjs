import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { openDb, setSetting } from "./db.mjs";
import { importAppcost } from "./import-appcost.mjs";
export function importSeed(db, seed, { contextOnly = false } = {}) {
  const tables = {
    people: 10,
    person_dir_history: 4,
    person_dir_alumni: 4,
    person_affiliation_observations: 6,
    aliases: 4,
    labs: 4,
    memberships: 7,
    person_identity_keys: 5,
    person_role_claims: 7,
    person_research_role_groups: 5,
    directory_name_guards: 6,
    person_status_claims: 6,
    person_role_history_evidence: 8,
    directory_person_context: 4,
    affinity_groups: 5,
    affinity_memberships: 10,
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [table, count] of Object.entries(tables).filter(
      ([table]) =>
        !contextOnly ||
        [
          "directory_person_context",
          "directory_name_guards",
          "affinity_groups",
          "affinity_memberships",
        ].includes(table),
    ))
      for (const row of seed.tables[table] || []) {
        if (row.length !== count) throw Error("Invalid seed row");
        db.prepare(
          `INSERT OR REPLACE INTO ${table} VALUES (${row.map(() => "?").join(",")})`,
        ).run(...row);
      }
    setSetting(
      db,
      contextOnly ? "directory-context" : "directory",
      seed.directory,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
if (import.meta.url === `file://${process.argv[1]}`) {
  if (["import", "import-context"].includes(process.argv[2])) {
    const db = openDb();
    try {
      importSeed(db, JSON.parse(readFileSync(process.argv[3], "utf8")), {
        contextOnly: process.argv[2] === "import-context",
      });
      console.log({ imported: true, plaintextEmailsCopied: false });
    } finally {
      db.close();
    }
  } else {
    const db = openDb(":memory:");
    try {
      const summary = importAppcost(db, process.argv[2]);
      const tables = {};
      for (const t of [
        "people",
        "person_dir_history",
        "person_dir_alumni",
        "person_affiliation_observations",
        "aliases",
        "labs",
        "memberships",
        "person_identity_keys",
        "person_role_claims",
        "person_research_role_groups",
        "directory_name_guards",
        "person_status_claims",
        "person_role_history_evidence",
        "directory_person_context",
        "affinity_groups",
        "affinity_memberships",
      ])
        tables[t] = db
          .prepare(`SELECT * FROM ${t}`)
          .all()
          .map((row) => Object.values(row));
      const seed = {
        directory: JSON.parse(
          db.prepare("SELECT value FROM settings WHERE key='directory'").get()
            .value,
        ),
        tables,
      };
      const out = path.resolve(process.argv[3]);
      mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
      writeFileSync(out, JSON.stringify(seed), { mode: 0o600 });
      console.log({
        ...summary,
        file: out,
        identityKeys: tables.person_identity_keys.length,
        plaintextEmailsCopied: false,
      });
    } finally {
      db.close();
    }
  }
}
