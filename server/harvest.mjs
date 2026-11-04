import { config } from "dotenv";
import {
  openDb,
  digest,
  upsertWork,
  normalizeName,
  isNichdAffiliation,
  getSetting,
  setSetting,
} from "./db.mjs";
import {
  request,
  DEFAULT_QUERY,
  europeRecord,
  parsePubmed,
} from "./sources.mjs";
import { archiveWork } from "./archive.mjs";
import { XMLParser } from "fast-xml-parser";
import { statfsSync } from "node:fs";
import path from "node:path";

export const PUBMED_QUERY =
  'NICHD[ad] OR "Child Health and Human Development"[ad] OR "nichd.nih.gov"[ad]';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const array = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const emit = (obj) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));
export function planHarvest(db, endYear = new Date().getUTCFullYear()) {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO harvest_tasks(id,source,year,query) VALUES (?,?,?,?)",
  );
  // Include the pre-institute interval as well: no arbitrary recent-history cutoff.
  for (const source of ["europepmc", "pubmed"]) {
    for (const year of [
      1900,
      ...Array.from({ length: endYear - 1962 + 1 }, (_, i) => 1962 + i),
    ]) {
      const from = year === 1900 ? "1800-01-01" : `${year}-01-01`;
      const to = year === 1900 ? "1961-12-31" : `${year}-12-31`;
      const query =
        source === "europepmc"
          ? `(${DEFAULT_QUERY}) AND FIRST_PDATE:[${from} TO ${to}]`
          : `(${PUBMED_QUERY}) AND ("${from.replaceAll("-", "/")}"[dp] : "${to.replaceAll("-", "/")}"[dp])`;
      insert.run(
        `${source}:${year}:${digest(query).slice(0, 12)}`,
        source,
        year,
        query,
      );
    }
  }
  for (let year = 2013; year <= endYear; year++) {
    const query = `${year}-01-01/${year}-12-31`;
    insert.run(`biorxiv:${year}:v1`, "biorxiv", year, query);
  }
  return db
    .prepare(
      "SELECT source,status,count(*) tasks FROM harvest_tasks GROUP BY source,status",
    )
    .all();
}

export function biorxivRecord(r) {
  if (!/^10\.\d{4,9}\//i.test(r.doi || "") || !r.title)
    throw new Error("Invalid bioRxiv record");
  const listedAuthors = String(r.authors || "")
    .split(";")
    .map((name) => name.trim())
    .filter(Boolean);
  const nameKey = (value) => {
    const raw = String(value || "").trim();
    const comma = raw.indexOf(",");
    const normalized = normalizeName(raw);
    const parts = normalized.split(" ").filter(Boolean);
    if (!parts.length) return null;
    const surname =
      comma >= 0 ? normalizeName(raw.slice(0, comma)) : parts.at(-1);
    const given =
      comma >= 0
        ? normalizeName(raw.slice(comma + 1))
            .split(" ")
            .filter(Boolean)
        : parts.slice(0, -1);
    return { surname, firstInitial: given[0]?.[0] || "" };
  };
  const corresponding = nameKey(r.author_corresponding);
  const correspondingMatches = corresponding
    ? listedAuthors
        .map((name, index) => ({ index, key: nameKey(name) }))
        .filter(
          ({ key }) =>
            key?.surname === corresponding.surname &&
            key.firstInitial === corresponding.firstInitial,
        )
    : [];
  const correspondingIndex =
    correspondingMatches.length === 1 ? correspondingMatches[0].index : -1;
  const authors = listedAuthors.map((listedName, index) => ({
    // The details API commonly lists "Surname, I. M." while separately
    // providing the corresponding author's full name. Preserve that richer
    // source name when surname + first initial identify exactly one author.
    name:
      index === correspondingIndex && r.author_corresponding
        ? String(r.author_corresponding).trim()
        : listedName,
    affiliations:
      index === correspondingIndex && r.author_corresponding_institution
        ? [r.author_corresponding_institution]
        : [],
  }));
  // The API only assigns the corresponding institution to its corresponding author.
  return {
    sourceId: `${r.doi}:v${r.version || 1}`,
    doi: r.doi,
    title: r.title,
    abstract: r.abstract,
    journal: "bioRxiv",
    published: r.date,
    year: Number(String(r.date).slice(0, 4)),
    authors,
    topics: r.category ? [r.category.trim()] : [],
    type: "preprint",
    oa: true,
    raw: r,
  };
}
export function candidateNames(db) {
  const names = new Set(
    db
      .prepare("SELECT normalized FROM aliases")
      .all()
      .map((r) => r.normalized),
  );
  for (const row of db
    .prepare("SELECT authors FROM works WHERE review_status!='excluded'")
    .all())
    for (const a of JSON.parse(row.authors))
      if (a.affiliations?.some(isNichdAffiliation))
        names.add(normalizeName(a.name));
  return new Set(
    [...names].filter((n) => {
      const p = n.split(" ");
      return p.length >= 2 && p[0].length > 1 && p.at(-1).length > 1;
    }),
  );
}
export function relevantBiorxiv(r, names) {
  return (
    isNichdAffiliation(r.author_corresponding_institution) ||
    String(r.authors || "")
      .split(";")
      .some((n) => names.has(normalizeName(n)))
  );
}

export function jatsAuthors(xml) {
  const doc = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
  }).parse(xml);
  const article = doc.article,
    meta = article?.front?.["article-meta"];
  if (!meta) return [];
  const plain = (x) =>
    typeof x === "object" ? x?.["#text"] || "" : String(x || "");
  const strip = (x) =>
    String(x)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const affiliations = new Map();
  for (const m of xml.matchAll(
    /<aff\b[^>]*\bid=["']([^"']+)["'][^>]*>([\s\S]*?)<\/aff>/g,
  ))
    affiliations.set(m[1], strip(m[2]));
  return array(meta["contrib-group"])
    .flatMap((group) => array(group.contrib))
    .filter((a) => a.name)
    .map((a) => ({
      name: [plain(a.name["given-names"]), plain(a.name.surname)]
        .filter(Boolean)
        .join(" "),
      affiliations: array(a.xref)
        .filter((x) => x["@_ref-type"] === "aff")
        .flatMap((x) =>
          String(x["@_rid"] || "")
            .split(/\s+/)
            .map((id) => affiliations.get(id)),
        )
        .filter(Boolean),
      orcid:
        array(a["contrib-id"]).find(
          (x) => x["@_contrib-id-type"] === "orcid",
        )?.["#text"] || null,
    }));
}

export async function harvestPage(task, names = new Set(), fetcher = request) {
  if (task.source === "europepmc") {
    const url = new URL(
      "https://www.ebi.ac.uk/europepmc/webservices/rest/search",
    );
    url.search = new URLSearchParams({
      query: task.query,
      format: "json",
      resultType: "core",
      pageSize: "250",
      cursorMark: task.cursor || "*",
      sort: "FIRST_PDATE_D asc",
    });
    const data = await fetcher(url);
    if (!Number.isFinite(data.hitCount) || data.errMsg)
      throw new Error("Invalid Europe PMC search response");
    const raw = data.resultList?.result || [],
      count = task.scanned + raw.length;
    const complete = count >= data.hitCount;
    if (
      !complete &&
      (!raw.length ||
        !data.nextCursorMark ||
        data.nextCursorMark === (task.cursor || "*"))
    )
      throw new Error("Europe PMC cursor stopped before reported total");
    return {
      records: raw.map(europeRecord),
      scanned: raw.length,
      expected: data.hitCount,
      cursor: data.nextCursorMark || "",
      complete,
    };
  }
  if (task.source === "pubmed") {
    const offset = Number(task.cursor || 0);
    const params = new URLSearchParams({
      db: "pubmed",
      term: task.query,
      retmode: "json",
      retmax: "250",
      retstart: String(offset),
      sort: "pub date",
      ...(process.env.NCBI_API_KEY
        ? { api_key: process.env.NCBI_API_KEY }
        : {}),
    });
    const data = await fetcher(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?${params}`,
    );
    if (
      data.error ||
      data.esearchresult?.ERROR ||
      !/^\d+$/.test(data.esearchresult?.count || "")
    )
      throw new Error("Invalid PubMed search response");
    const expected = Number(data.esearchresult.count),
      ids = data.esearchresult.idlist || [];
    if (expected > 9999)
      throw new Error(
        "PubMed interval exceeds 9999 results; split the interval before continuing",
      );
    if (!ids.length && offset < expected)
      throw new Error("PubMed stopped before reported total");
    if (!ids.length)
      return {
        records: [],
        scanned: 0,
        expected,
        cursor: String(offset),
        complete: true,
      };
    await wait(400);
    const xml = await fetcher(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?${new URLSearchParams({ db: "pubmed", id: ids.join(","), retmode: "xml", ...(process.env.NCBI_API_KEY ? { api_key: process.env.NCBI_API_KEY } : {}) })}`,
      "text",
    );
    const records = parsePubmed(xml);
    const seen = new Set(records.map((r) => r.pmid));
    // Do not silently mark skipped book/malformed records as collected.
    if (ids.some((id) => !seen.has(id)))
      throw new Error(
        `PubMed parser missed ${ids.filter((id) => !seen.has(id)).length} requested records`,
      );
    return {
      records,
      scanned: ids.length,
      expected,
      cursor: String(offset + ids.length),
      complete: offset + ids.length >= expected,
    };
  }
  if (task.source === "biorxiv") {
    const offset = Number(task.cursor || 0);
    const data = await fetcher(
      `https://api.biorxiv.org/details/biorxiv/${task.query}/${offset}/json`,
    );
    const m = data.messages?.[0];
    if (m?.status !== "ok" || !Number.isFinite(Number(m.total)))
      throw new Error(
        `Invalid bioRxiv response: ${m?.status || "missing metadata"}`,
      );
    const raw = data.collection || [],
      expected = Number(m.total),
      cursor = offset + raw.length;
    if (!raw.length && offset < expected)
      throw new Error("bioRxiv stopped before reported total");
    const records = raw
      .filter((r) => relevantBiorxiv(r, names))
      .map(biorxivRecord);
    return {
      records,
      scanned: raw.length,
      expected,
      cursor: String(cursor),
      complete: cursor >= expected,
    };
  }
  throw new Error("Unknown harvest source");
}

export function saveHarvestPage(db, task, page) {
  let created = 0,
    conflicts = 0;
  for (const record of page.records) {
    const result = upsertWork(db, record, task.source, task.query);
    if (result.created) created++;
    if (result.conflict) conflicts++;
    if (
      task.source === "biorxiv" &&
      result.id &&
      /^10\.\d{4,9}\//.test(record.raw?.published || "")
    )
      db.prepare("INSERT OR IGNORE INTO work_relations VALUES (?,?,?,?)").run(
        result.id,
        record.raw.published.toLowerCase(),
        "published_as",
        "bioRxiv API published DOI; preprint kept separate",
      );
  }
  db.prepare(
    "UPDATE harvest_tasks SET status=?,cursor=?,expected=?,scanned=scanned+?,retained=retained+?,created=created+?,conflicts=conflicts+?,error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?",
  ).run(
    page.complete ? "complete" : "running",
    page.cursor,
    page.expected,
    page.scanned,
    page.records.length,
    created,
    conflicts,
    task.id,
  );
  return { created, conflicts };
}

export async function runSource(db, source) {
  // Old bioRxiv years first, independent of PubMed/Europe PMC indexing coverage.
  const tasks = db
    .prepare(
      `SELECT id FROM harvest_tasks WHERE source=? AND status!='complete' ORDER BY year ${source === "biorxiv" ? "ASC" : "DESC"}`,
    )
    .all(source);
  let names = candidateNames(db),
    pages = 0;
  for (const { id } of tasks) {
    let failed = false;
    while (true) {
      const task = db.prepare("SELECT * FROM harvest_tasks WHERE id=?").get(id);
      if (task.status === "complete") break;
      try {
        if (source === "biorxiv" && pages % 30 === 0)
          names = candidateNames(db);
        let page;
        // Network failures retry without advancing the durable cursor.
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            page = await harvestPage(task, names);
            break;
          } catch (error) {
            if (attempt === 3) throw error;
            await wait(2000 * 2 ** attempt);
          }
        }
        const saved = saveHarvestPage(db, task, page);
        emit({
          source,
          year: task.year,
          scanned: task.scanned + page.scanned,
          expected: page.expected,
          retained: task.retained + page.records.length,
          ...saved,
          status: page.complete ? "complete" : "running",
        });
        pages++;
        await wait(source === "pubmed" ? 500 : 400);
        if (page.complete) break;
      } catch (error) {
        db.prepare(
          "UPDATE harvest_tasks SET status='failed',error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        ).run(error.message, id);
        emit({
          source,
          year: task.year,
          status: "failed",
          error: error.message,
        });
        failed = true;
        break;
      }
    }
    // Continue other years; a failed interval remains visible and resumable.
    if (failed) await wait(2000);
  }
}

export async function enrichBiorxiv(db) {
  const rows = db
    .prepare(
      "SELECT w.id,o.raw_json FROM works w JOIN observations o ON o.work_id=w.id WHERE o.source='biorxiv' GROUP BY w.id",
    )
    .all();
  let done = 0,
    failed = 0;
  for (const row of rows) {
    if (getSetting(db, `jats-authors:${row.id}`)) continue;
    try {
      const raw = JSON.parse(row.raw_json),
        url = new URL(raw.jatsxml || "");
      if (
        url.protocol !== "https:" ||
        !["www.biorxiv.org", "biorxiv.org"].includes(url.hostname)
      )
        throw new Error("Unapproved bioRxiv XML metadata endpoint");
      const xml = await request(url, "text");
      if (Buffer.byteLength(xml) > 20_000_000)
        throw new Error("bioRxiv XML too large");
      const authors = jatsAuthors(xml);
      if (!authors.length) throw new Error("No JATS authors returned");
      upsertWork(
        db,
        {
          ...biorxivRecord(raw),
          authors,
          raw: { doi: raw.doi, authors, jatsxml: url.href },
        },
        "biorxiv-jats",
        "Per-author affiliations from linked bioRxiv JATS",
      );
      // This is metadata extraction only, not permission to retain the entire paper.
      setSetting(db, `jats-authors:${row.id}`, {
        at: new Date().toISOString(),
        authors: authors.length,
      });
      done++;
    } catch (error) {
      failed++;
      emit({
        source: "biorxiv-jats",
        workId: row.id,
        status: "unavailable",
        error: error.message,
      });
    }
    await wait(400);
  }
  emit({ source: "biorxiv-jats", done, failed });
}

export function repairBiorxivCorrespondingAuthors(db) {
  const rows = db
    .prepare(
      `SELECT o.query,o.raw_json
       FROM observations o
       JOIN (
         SELECT work_id,max(observed_at) observed_at
         FROM observations
         WHERE source='biorxiv'
         GROUP BY work_id
       ) latest ON latest.work_id=o.work_id AND latest.observed_at=o.observed_at
       WHERE o.source='biorxiv'`,
    )
    .all();
  let repaired = 0;
  for (const row of rows) {
    const raw = JSON.parse(row.raw_json);
    if (!raw.author_corresponding || !raw.author_corresponding_institution)
      continue;
    const result = upsertWork(db, biorxivRecord(raw), "biorxiv", row.query);
    if (!result.conflict) repaired++;
  }
  const summary = { source: "biorxiv", scanned: rows.length, repaired };
  emit({ event: "corresponding_author_repair", ...summary });
  return summary;
}

export async function archiveAvailable(db) {
  if (getSetting(db, "archive-policy")?.paused)
    return { eligible: 0, stored: 0, failed: 0, paused: true };
  const root = path.resolve(process.env.DATA_DIR || "data");
  let stored = 0,
    failed = 0;
  const rows = db
    .prepare(
      "SELECT w.id FROM works w WHERE w.review_status!='excluded' AND w.oa=1 AND (w.pmcid IS NOT NULL OR EXISTS(SELECT 1 FROM observations o WHERE o.work_id=w.id AND o.source='biorxiv')) AND NOT EXISTS(SELECT 1 FROM files f WHERE f.work_id=w.id) AND NOT EXISTS(SELECT 1 FROM archive_attempts a WHERE a.work_id=w.id) ORDER BY w.published DESC",
    )
    .all();
  for (const { id } of rows) {
    if (getSetting(db, "archive-policy")?.paused) break;
    const free = statfsSync(root);
    if (Number(free.bavail) * Number(free.bsize) < 3_000_000_000) {
      emit({ source: "archive", status: "storage_guard", stored, failed });
      break;
    }
    try {
      const result = await archiveWork(db, id, root);
      db.prepare(
        "INSERT OR REPLACE INTO archive_attempts VALUES (?,'stored',NULL,CURRENT_TIMESTAMP)",
      ).run(id);
      stored++;
      if (stored % 25 === 0) emit({ source: "archive", stored, failed });
      if (result.cached) continue;
    } catch (error) {
      db.prepare(
        "INSERT OR REPLACE INTO archive_attempts VALUES (?,'unavailable',?,CURRENT_TIMESTAMP)",
      ).run(id, error.message);
      failed++;
    }
    await wait(400);
  }
  emit({
    source: "archive",
    status: "finished_pass",
    eligible: rows.length,
    stored,
    failed,
  });
  return { eligible: rows.length, stored, failed };
}

export function harvestStatus(db) {
  return {
    scope:
      "Affiliation-index search exhaustion, not a verified complete NICHD bibliography. bioRxiv scans all date-range metadata and retains reported NICHD corresponding institutions or exact full-name candidates. Missing affiliations, initials-only names and unknown alumni can still be missed.",
    tasks: db
      .prepare(
        "SELECT source,year,status,expected,scanned,retained,created,conflicts,error,updated_at FROM harvest_tasks ORDER BY source,year DESC",
      )
      .all(),
    years: db
      .prepare(
        "SELECT year,count(*) papers,sum(type='preprint') preprints FROM works WHERE review_status!='excluded' GROUP BY year ORDER BY year DESC",
      )
      .all(),
    archive: db
      .prepare(
        "SELECT status,count(*) papers FROM archive_attempts GROUP BY status",
      )
      .all(),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  config({ override: true, quiet: true });
  const db = openDb(),
    mode = process.argv[2] || "all";
  try {
    if (mode === "status")
      console.log(JSON.stringify(harvestStatus(db), null, 2));
    else if (mode === "archive") await archiveAvailable(db);
    else if (mode === "archive-live") {
      const deadline = Date.now() + 12 * 60 * 60 * 1000;
      do {
        const pass = await archiveAvailable(db);
        if (pass.paused) break;
        setSetting(db, "archive-worker", {
          at: new Date().toISOString(),
          status: "watching_this_backfill",
          ...pass,
        });
        if (
          !db
            .prepare(
              "SELECT count(*) n FROM harvest_tasks WHERE status IN ('pending','running')",
            )
            .get().n
        )
          break;
        const disk = statfsSync(path.resolve(process.env.DATA_DIR || "data"));
        if (Number(disk.bavail) * Number(disk.bsize) < 3_000_000_000) break;
        await wait(30000);
      } while (Date.now() < deadline);
      setSetting(db, "archive-worker", {
        ...getSetting(db, "archive-worker"),
        status: "stopped",
        stoppedAt: new Date().toISOString(),
      });
    } else if (mode === "enrich-biorxiv") await enrichBiorxiv(db);
    else if (mode === "repair-biorxiv-corresponding")
      repairBiorxivCorrespondingAuthors(db);
    else {
      emit({ event: "planned", tasks: planHarvest(db) });
      const sources = ["all", "metadata"].includes(mode)
        ? ["europepmc", "pubmed"]
        : [mode];
      if (sources.some((s) => !["europepmc", "pubmed", "biorxiv"].includes(s)))
        throw new Error("Unknown harvest mode");
      await Promise.all(sources.map((source) => runSource(db, source)));
      if (mode === "all") await runSource(db, "biorxiv");
      emit({
        event: "metadata_finished",
        tasks: db
          .prepare(
            "SELECT source,status,count(*) tasks,sum(retained) retained FROM harvest_tasks GROUP BY source,status",
          )
          .all(),
      });
      if (
        db
          .prepare(
            "SELECT count(*) n FROM harvest_tasks WHERE source IN (" +
              sources.map(() => "?").join(",") +
              ") AND status='failed'",
          )
          .get(...sources).n
      )
        process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
