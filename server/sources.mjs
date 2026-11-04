import { XMLParser } from "fast-xml-parser";
import { upsertWork } from "./db.mjs";

export const DEFAULT_QUERY =
  'AFF:NICHD OR AFF:"Child Health and Human Development" OR AFF:"nichd.nih.gov"';
const array = (value) =>
  value == null ? [] : Array.isArray(value) ? value : [value];
export async function request(url, format = "json") {
  const target = new URL(url);
  if (target.protocol !== "https:")
    throw new Error("Source endpoints must use HTTPS");
  for (let i = 0; i < 3; i++) {
    const response = await fetch(url, {
      headers: {
        "User-Agent": `NICHD-publication-pilot/0.1${process.env.CONTACT_EMAIL ? ` (${process.env.CONTACT_EMAIL})` : ""}`,
      },
      signal: AbortSignal.timeout(60000),
    });
    if (response.ok)
      return format === "json" ? response.json() : response.text();
    if ((response.status === 429 || response.status >= 500) && i < 2) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
      continue;
    }
    throw new Error(`Source HTTP ${response.status} (${target.hostname})`);
  }
}
export function europeRecord(r) {
  const authors = array(r.authorList?.author)
    .map((a) => ({
      name:
        [a.firstName, a.lastName].filter(Boolean).join(" ") ||
        a.fullName ||
        a.collectiveName ||
        "",
      affiliations: array(
        a.authorAffiliationDetailsList?.authorAffiliation,
      ).map((x) => x.affiliation),
      orcid: array(a.authorId).find((i) => i.type === "ORCID")?.value || null,
    }))
    .filter((a) => a.name);
  return {
    sourceId: `${r.source}:${r.id}`,
    pmid: r.pmid || (r.source === "MED" ? r.id : null),
    doi: r.doi,
    pmcid: r.pmcid,
    title: r.title,
    abstract: r.abstractText,
    journal: r.journalInfo?.journal?.title || r.journalTitle,
    published: r.firstPublicationDate,
    year: Number(r.pubYear) || null,
    authors,
    topics: [
      ...array(r.meshHeadingList?.meshHeading).map((m) => m.descriptorName),
      ...array(r.keywordList?.keyword),
    ].filter((x) => typeof x === "string"),
    oa: r.isOpenAccess === "Y",
    type: r.source === "PPR" ? "preprint" : "article",
    raw: r,
  };
}
export async function europeSearch(query, limit = 100) {
  let cursor = "*",
    records = [];
  while (records.length < limit) {
    const url = new URL(
      "https://www.ebi.ac.uk/europepmc/webservices/rest/search",
    );
    url.search = new URLSearchParams({
      query,
      format: "json",
      resultType: "core",
      pageSize: String(Math.min(100, limit - records.length)),
      cursorMark: cursor,
      sort: "FIRST_PDATE_D desc",
    }).toString();
    const data = await request(url);
    records.push(...(data.resultList?.result || []).map(europeRecord));
    if (
      !data.nextCursorMark ||
      data.nextCursorMark === cursor ||
      !data.resultList?.result?.length
    )
      break;
    cursor = data.nextCursorMark;
  }
  return records;
}
export async function pubmedSearch(query, limit = 100) {
  const params = {
    db: "pubmed",
    term: query,
    retmode: "json",
    retmax: String(Math.min(limit, 500)),
  };
  if (process.env.NCBI_API_KEY) params.api_key = process.env.NCBI_API_KEY;
  const search = await request(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?${new URLSearchParams(params)}`,
  );
  const ids = search.esearchresult?.idlist || [];
  if (!ids.length) return [];
  const xml = await request(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?${new URLSearchParams({ db: "pubmed", id: ids.join(","), retmode: "xml", ...(process.env.NCBI_API_KEY ? { api_key: process.env.NCBI_API_KEY } : {}) })}`,
    "text",
  );
  return parsePubmed(xml);
}
export function parsePubmed(xml) {
  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    stopNodes: ["*.ArticleTitle", "*.AbstractText"],
  }).parse(xml);
  const text = (v) =>
    String(typeof v === "object" ? v?.["#text"] || "" : v || "");
  const articles = array(parsed.PubmedArticleSet?.PubmedArticle);
  const books = array(parsed.PubmedArticleSet?.PubmedBookArticle).map((p) => {
    const b = p.BookDocument || {};
    const lists = array(b.AuthorList).filter(
      (x) => !x["@_Type"] || x["@_Type"] === "authors",
    );
    return {
      MedlineCitation: {
        PMID: b.PMID,
        Article: {
          ...b,
          ArticleTitle: b.ArticleTitle || b.Book?.BookTitle,
          ArticleDate: b.ContributionDate,
          Journal: {
            Title: text(b.Book?.BookTitle),
            JournalIssue: { PubDate: b.Book?.PubDate },
          },
          AuthorList: { Author: lists.flatMap((x) => array(x.Author)) },
        },
      },
      PubmedData: {
        ArticleIdList: {
          ArticleId: [
            ...array(b.ArticleIdList?.ArticleId),
            ...array(p.PubmedBookData?.ArticleIdList?.ArticleId),
          ],
        },
      },
      bookRecord: true,
      // EFetch can embed a chapter body. Retain metadata, not unlicensed book text.
      metadataRaw: {
        BookDocument: { ...b, Sections: undefined, ReferenceList: undefined },
        PubmedBookData: p.PubmedBookData,
      },
    };
  });
  return [...articles, ...books].map((p) => {
    const a = p.MedlineCitation?.Article || {},
      date = array(a.ArticleDate)[0] || a.Journal?.JournalIssue?.PubDate || {};
    const identifiers = array(p.PubmedData?.ArticleIdList?.ArticleId),
      find = (k) => text(identifiers.find((x) => x["@_IdType"] === k));
    return {
      sourceId: text(p.MedlineCitation?.PMID),
      pmid: text(p.MedlineCitation?.PMID),
      doi: find("doi") || null,
      pmcid: find("pmc") || null,
      title: text(a.ArticleTitle),
      abstract: array(a.Abstract?.AbstractText).map(text).join("\n\n"),
      journal: a.Journal?.Title,
      type: p.bookRecord ? "book-chapter" : "article",
      published: date.Year
        ? [date.Year, date.Month, date.Day].filter(Boolean).map(text).join("-")
        : text(date.MedlineDate).match(/\d{4}/)?.[0] || "",
      year:
        Number(date.Year || text(date.MedlineDate).match(/\d{4}/)?.[0]) || null,
      authors: array(a.AuthorList?.Author).map((x) => ({
        name:
          [
            text(x.ForeName) ||
              text(x.Initials)
                .replace(/[^\p{L}]/gu, "")
                .split("")
                .join(" "),
            text(x.LastName),
          ]
            .filter(Boolean)
            .join(" ") ||
          x.CollectiveName ||
          "",
        affiliations: array(x.AffiliationInfo).map((y) => text(y.Affiliation)),
        orcid:
          text(
            array(x.Identifier).find(
              (v) => String(v["@_Source"]).toUpperCase() === "ORCID",
            ),
          ) || null,
      })),
      topics: array(p.MedlineCitation?.MeshHeadingList?.MeshHeading).map((x) =>
        text(x.DescriptorName),
      ),
      raw: p.metadataRaw || p,
    };
  });
}
export async function crossrefSearch(query, limit = 50) {
  const params = new URLSearchParams({
    query,
    rows: String(Math.min(limit, 100)),
    ...(process.env.CONTACT_EMAIL ? { mailto: process.env.CONTACT_EMAIL } : {}),
  });
  const result = await request(`https://api.crossref.org/works?${params}`);
  return (result.message?.items || []).map((r) => ({
    sourceId: r.DOI,
    doi: r.DOI,
    title: r.title?.[0],
    abstract: r.abstract,
    journal: r["container-title"]?.[0],
    published: (r.published?.["date-parts"]?.[0] || []).join("-"),
    year: r.published?.["date-parts"]?.[0]?.[0],
    authors: (r.author || []).map((a) => ({
      name: [a.given, a.family].filter(Boolean).join(" "),
      affiliations: (a.affiliation || []).map((x) => x.name),
      orcid: a.ORCID,
    })),
    topics: r.subject || [],
    type: r.type,
    raw: r,
  }));
}
export async function openalexSearch(query, limit = 50) {
  const params = new URLSearchParams({
    search: query,
    "per-page": String(Math.min(limit, 100)),
    sort: "publication_date:desc",
    ...(process.env.OPENALEX_API_KEY
      ? { api_key: process.env.OPENALEX_API_KEY }
      : {}),
  });
  const result = await request(`https://api.openalex.org/works?${params}`);
  return (result.results || []).map((r) => {
    const words = [];
    for (const [word, positions] of Object.entries(
      r.abstract_inverted_index || {},
    ))
      for (const p of positions) words[p] = word;
    return {
      sourceId: r.id,
      doi: r.doi?.replace("https://doi.org/", ""),
      pmid: r.ids?.pmid?.split("/").pop(),
      pmcid: r.ids?.pmcid?.split("/").pop(),
      title: r.title,
      abstract: words.join(" "),
      journal: r.primary_location?.source?.display_name,
      published: r.publication_date,
      year: r.publication_year,
      authors: (r.authorships || []).map((a) => ({
        name: a.author.display_name,
        orcid: a.author.orcid,
        affiliations: a.raw_affiliation_strings || [],
      })),
      topics: (r.topics || []).map((t) => t.display_name),
      oa: r.open_access?.is_oa,
      type: r.type,
      raw: r,
    };
  });
}
export async function collect(db, source, query, limit = 100) {
  const adapters = {
    europepmc: europeSearch,
    pubmed: pubmedSearch,
    crossref: crossrefSearch,
    openalex: openalexSearch,
  };
  if (!adapters[source]) throw new Error("Unknown source");
  const run = db
    .prepare(
      "INSERT INTO collection_runs(source,query,status) VALUES (?,?,'running')",
    )
    .run(source, query).lastInsertRowid;
  try {
    const records = await adapters[source](query, limit);
    let created = 0,
      conflicts = 0;
    for (const r of records) {
      const result = upsertWork(db, r, source, query);
      if (result.created) created++;
      if (result.conflict) conflicts++;
    }
    db.prepare(
      "UPDATE collection_runs SET finished_at=CURRENT_TIMESTAMP,status='complete',records=? WHERE id=?",
    ).run(records.length, run);
    return { source, received: records.length, created, conflicts, query };
  } catch (err) {
    db.prepare(
      "UPDATE collection_runs SET finished_at=CURRENT_TIMESTAMP,status='failed',error=? WHERE id=?",
    ).run(err.message, run);
    throw err;
  }
}
