import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { digest, indexPassages, getSetting } from "./db.mjs";
import { decode } from "html-entities";
import { request } from "./sources.mjs";

export function extractArticle(xml) {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    trimValues: true,
  });
  const doc = parser.parse(xml);
  const licenseBlock = xml.match(/<license\b[\s\S]*?<\/license>/i)?.[0] || "";
  const licenseUrl = licenseBlock.match(
    /https?:\/\/creativecommons\.org\/(?:licenses\/[a-z-]+\/[\d.]+|publicdomain\/(?:zero|mark)\/[\d.]+)\/?/i,
  )?.[0];
  if (!licenseUrl)
    throw new Error(
      "No recognized Creative Commons license in article XML; curator review required",
    );
  const texts = [];
  const article = doc.article;
  if (!article?.body) throw new Error("Article has no readable body");
  // Preserve the order of mixed inline XML (gene symbols, superscripts, etc.).
  const plain = (fragment) =>
    String(fragment || "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(
        /<\/?(?:title|p|sec|list-item|tr|abstract|body|title-group)\b[^>]*>/g,
        "\n\n",
      )
      .replace(/<[^>]*>/g, "");
  texts.push(
    plain(xml.match(/<title-group\b[^>]*>([\s\S]*?)<\/title-group>/)?.[1]),
    plain(xml.match(/<abstract\b[^>]*>([\s\S]*?)<\/abstract>/)?.[1]),
    plain(xml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/)?.[1]),
  );
  const text = decode(texts.filter(Boolean).join("\n\n"));
  if (text.length < 200) throw new Error("Full text is unexpectedly short");
  return { text, license: licenseUrl };
}

export async function archiveWork(
  db,
  id,
  root = path.resolve(process.env.DATA_DIR || "data"),
) {
  const work = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  if (!work) throw new Error("Unknown paper");
  const existing = db
    .prepare(
      "SELECT * FROM files WHERE work_id=? AND media_type='application/xml'",
    )
    .get(id);
  if (existing && existsSync(path.join(root, existing.relative_path)))
    return { id: existing.id, cached: true };
  if (getSetting(db, "archive-policy")?.paused)
    throw new Error(
      "Full-text archiving is paused by owner instruction; explicit approval is required to resume",
    );
  let url,
    version = "repository full-text XML";
  if (work.oa && /^PMC\d+$/.test(work.pmcid || "")) {
    url = `https://www.ebi.ac.uk/europepmc/webservices/rest/${work.pmcid}/fullTextXML`;
  } else {
    const observation = db
      .prepare(
        "SELECT raw_json FROM observations WHERE work_id=? AND source='biorxiv' ORDER BY observed_at DESC LIMIT 1",
      )
      .get(id);
    if (!observation)
      throw new Error(
        "Requires an open-access record with a valid PMCID or bioRxiv source XML",
      );
    const raw = JSON.parse(observation.raw_json),
      target = new URL(raw.jatsxml || "");
    if (
      target.protocol !== "https:" ||
      !["www.biorxiv.org", "biorxiv.org"].includes(target.hostname) ||
      !target.pathname.endsWith(".xml")
    )
      throw new Error("Unapproved bioRxiv full-text endpoint");
    url = target.href;
    version = `bioRxiv preprint v${raw.version || 1} full-text XML`;
  }
  const xml = await request(url, "text");
  if (Buffer.byteLength(xml) > 20_000_000)
    throw new Error("Article XML exceeds the pilot size limit");
  const { text, license } = extractArticle(xml),
    sha = digest(xml),
    relative = path.join("papers", id, `${sha}.xml`);
  mkdirSync(path.dirname(path.join(root, relative)), {
    recursive: true,
    mode: 0o700,
  });
  writeFileSync(path.join(root, relative), xml, { mode: 0o600 });
  db.exec("BEGIN IMMEDIATE");
  try {
    const fileId = `file:${sha}`;
    db.prepare("INSERT OR IGNORE INTO files VALUES (?,?,?,?,?,?,?,?,?)").run(
      fileId,
      id,
      relative,
      sha,
      "application/xml",
      url,
      license,
      version,
      new Date().toISOString(),
    );
    indexPassages(db, id, text, "fulltext");
    db.exec("COMMIT");
    return { id: fileId, cached: false, characters: text.length, license };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
