import { config } from "dotenv";
config({ override: true, quiet: true });
import {
  openDb,
  implausibleDate,
  normalizeDate,
  cleanText,
  indexPassages,
} from "./db.mjs";
import { collect, DEFAULT_QUERY } from "./sources.mjs";
import { archiveWork, extractArticle } from "./archive.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { embed, embedAbstractCorpus, embedAbstracts, generate } from "./ai.mjs";
import { abstractIndexStatus } from "./semantic-index.mjs";
import { syncFamilies } from "./knowledge.mjs";
import { pruneSemanticIndex } from "./semantic-index.mjs";
const [command, ...args] = process.argv.slice(2),
  db = openDb();
try {
  if (command === "collect") {
    const source = args[0] || "europepmc",
      query =
        args[1] ||
        (source === "pubmed"
          ? 'NICHD[ad] OR "National Institute of Child Health and Human Development"[ad]'
          : source === "europepmc"
            ? DEFAULT_QUERY
            : '"National Institute of Child Health and Human Development"');
    console.log(
      JSON.stringify(
        await collect(db, source, query, Math.min(Number(args[2] || 100), 500)),
        null,
        2,
      ),
    );
    console.log({
      families: syncFamilies(db),
      prunedSemanticDocuments: pruneSemanticIndex(db),
    });
  } else if (command === "reindex") {
    const root = path.resolve(process.env.DATA_DIR || "data");
    let count = 0;
    for (const f of db
      .prepare("SELECT * FROM files WHERE media_type='application/xml'")
      .all()) {
      const target = path.resolve(root, f.relative_path);
      if (!target.startsWith(root + path.sep))
        throw new Error("Invalid file path");
      const { text } = extractArticle(readFileSync(target, "utf8"));
      indexPassages(db, f.work_id, text, "fulltext");
      count++;
    }
    console.log({ reindexed: count });
  } else if (command === "quality") {
    let quarantined = 0;
    for (const w of db.prepare("SELECT * FROM works").all()) {
      db.prepare(
        "UPDATE works SET published=?,abstract=?,type=? WHERE id=?",
      ).run(
        normalizeDate(w.published),
        cleanText(w.abstract),
        /preprint|biorxiv|medrxiv|posted-content/i.test(
          [w.type, w.journal].join(" "),
        )
          ? "preprint"
          : w.type,
        w.id,
      );
      if (implausibleDate(w)) {
        db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
          w.id,
        );
        db.prepare(
          "INSERT OR IGNORE INTO exceptions(id,kind,detail) VALUES (?,?,?)",
        ).run(
          `date:${w.id}`,
          "implausible_publication_date",
          JSON.stringify({
            workId: w.id,
            year: w.year,
            published: w.published,
          }),
        );
        quarantined++;
      }
    }
    console.log({ quarantined });
  } else if (command === "archive") {
    const rows = args[0]
      ? [{ id: args[0] }]
      : db
          .prepare(
            "SELECT id FROM works WHERE oa=1 AND pmcid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM files f WHERE f.work_id=works.id) ORDER BY published DESC LIMIT 5",
          )
          .all();
    for (const r of rows) {
      try {
        console.log(
          JSON.stringify({ workId: r.id, ...(await archiveWork(db, r.id)) }),
        );
      } catch (err) {
        console.error(JSON.stringify({ workId: r.id, error: err.message }));
        process.exitCode = 1;
      }
    }
  } else if (command === "embed")
    console.log(await embed(db, Number(args[0] || 40)));
  else if (command === "semantic-status")
    console.log(JSON.stringify(abstractIndexStatus(db), null, 2));
  else if (command === "embed-abstracts")
    console.log(
      JSON.stringify(
        args.includes("--all")
          ? await embedAbstractCorpus(db, Number(args[0] || 128))
          : await embedAbstracts(db, Number(args[0] || 128)),
        null,
        2,
      ),
    );
  else if (command === "summary")
    console.log(await generate(db, { task: "summary", workId: args[0] }));
  else
    throw new Error(
      "Usage: cli.mjs collect [europepmc|pubmed|crossref|openalex] [query] [limit] | archive [work-id] | semantic-status | embed-abstracts [limit] [--all] | summary work-id",
    );
} finally {
  db.close();
}
