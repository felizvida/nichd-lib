import { parsePubmed } from "./sources.mjs";
import { cleanText, normalizeDoi } from "./metadata-utils.mjs";

async function boundedText(response, maxBytes = 10_000_000) {
  if (Number(response.headers.get("content-length")) > maxBytes)
    throw Error("metadata_too_large");
  const reader = response.body?.getReader();
  if (!reader) throw Error("metadata_response_has_no_body");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw Error("metadata_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

// PubMed bibliographic metadata only. Never fetch a full-text XML/PDF or use
// ORCID search results as an identity assertion. Keys/contact parameters are
// omitted from retained URLs and error messages.
export async function fetchPubmedIdentityMetadata(
  works,
  { fetchImpl = fetch, timeoutMs = 30000 } = {},
) {
  const ids = [
    ...new Set(
      works.map((w) => String(w.pmid || "")).filter((x) => /^\d+$/.test(x)),
    ),
  ];
  if (!ids.length)
    return {
      records: [],
      attempt: { source: "pubmed", reason: "missing_pmid" },
    };
  if (ids.length > 100)
    throw Error("PubMed metadata batch exceeds 100 records");
  const params = new URLSearchParams({
    db: "pubmed",
    id: ids.join(","),
    retmode: "xml",
    tool: "NICHDResearchLibrary",
  });
  const publicUrl =
    "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?" + params;
  if (process.env.NCBI_API_KEY) params.set("api_key", process.env.NCBI_API_KEY);
  if (process.env.CONTACT_EMAIL) params.set("email", process.env.CONTACT_EMAIL);
  const response = await fetchImpl(
    "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?" + params,
    {
      headers: {
        Accept: "application/xml",
        "User-Agent": "NICHD-Research-Library/identity-metadata",
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!response.ok)
    return {
      records: [],
      attempt: {
        source: "pubmed",
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
      },
    };
  const records = parsePubmed(await boundedText(response));
  const seen = new Set();
  const result = [];
  for (const r of records) {
    if (!ids.includes(String(r.pmid)) || seen.has(String(r.pmid)))
      throw Error("ambiguous_pubmed_metadata_response");
    seen.add(String(r.pmid));
    result.push({
      source: "pubmed-author-metadata",
      pmid: String(r.pmid),
      doi: normalizeDoi(r.doi) || null,
      title: cleanText(r.title),
      authors: r.authors.map((a) => ({
        name: cleanText(a.name),
        affiliations: (a.affiliations || []).map(cleanText).filter(Boolean),
        orcid: a.orcid || null,
      })),
      sourceUrl: `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/`,
    });
  }
  return {
    records: result,
    attempt: {
      source: "pubmed",
      status: 200,
      requested: ids.length,
      received: result.length,
      sourceUrl: publicUrl,
    },
  };
}
