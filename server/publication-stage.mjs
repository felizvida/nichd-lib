import { cleanText } from "./metadata-utils.mjs";
export function isPreprintManifestation(work) {
  return (
    work.type === "preprint" ||
    /biorxiv|medrxiv|arxiv|research\s*square|\bpreprints?\b|\bssrn\b/i.test(
      work.journal || "",
    )
  );
}
const array = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const value = (x) => cleanText(typeof x === "object" ? x?.["#text"] : x);
export function loadPublicationContext(db, ids = null) {
  const result = new Map();
  const where = ids ? ` AND work_id IN (${ids.map(() => "?").join(",")})` : "";
  if (ids && !ids.length) return result;
  for (const row of db
    .prepare(
      `SELECT work_id,field,value_json,source FROM paper_metadata_fields
    WHERE field IN ('publication_types','corrections')${where}`,
    )
    .all(...(ids || []))) {
    if (!result.has(row.work_id))
      result.set(row.work_id, { types: [], relations: [] });
    const entry = result.get(row.work_id),
      raw = JSON.parse(row.value_json);
    if (row.field === "publication_types")
      entry.types.push(
        ...array(raw.PublicationType || raw.pubType || raw).map(value),
      );
    else {
      for (const r of array(raw.CommentsCorrections || raw.commentCorrection)) {
        const kind = value(r["@_RefType"] || r.type)
          .toLowerCase()
          .replace(/[^a-z]/g, "");
        const pmid = value(r.PMID || (r.source === "MED" ? r.id : null));
        if (kind && pmid)
          entry.relations.push({ kind, pmid, source: row.source });
      }
    }
  }
  return result;
}
export function publicationKind(work, context = new Map()) {
  const data = context.get(work.id) || { types: [], relations: [] };
  if (data.types.some((t) => /retracted publication/i.test(t)))
    return "retracted";
  if (
    data.types.some((t) =>
      /published erratum|retraction of publication/i.test(t),
    ) ||
    /^(?:(?:author|publisher)\s+)?correction\s*:|^errat(?:um|a)\b|^corrigendum\b|^retraction\s*:/i.test(
      work.title,
    )
  )
    return "notice";
  if (
    data.types.some((t) =>
      /^(?:abstract|meeting abstract|congress|poster|conference paper)$/i.test(
        t,
      ),
    ) ||
    /conference|proceeding|meeting|poster|abstract/i.test(work.type || "")
  )
    return "abstract";
  if (
    isPreprintManifestation(work) ||
    data.types.some((t) => /^preprint$/i.test(t))
  )
    return "preprint";
  if (data.relations.some((r) => r.kind === "commenton")) return "commentary";
  return work.type === "book-chapter" ? "chapter" : "article";
}
export function publicationRank(work, context) {
  return {
    article: 6,
    chapter: 6,
    preprint: 4,
    commentary: 2,
    abstract: 1,
    notice: 0,
    retracted: -1,
  }[publicationKind(work, context)];
}
