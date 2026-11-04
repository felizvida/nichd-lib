import { createHash } from "node:crypto";
import { decode } from "html-entities";
export const digest = (value) =>
  createHash("sha256")
    .update(
      typeof value === "string" || Buffer.isBuffer(value)
        ? value
        : JSON.stringify(value),
    )
    .digest("hex");
export const normalizeName = (value) =>
  decode(String(value || ""))
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\b(phd|ph|md|dr|dphil)\b/g, "")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export const cleanText = (value) =>
  decode(String(value || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
export const normalizeDoi = (value) =>
  String(value || "")
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .toLowerCase();
export function normalizeOrcid(value) {
  const id = String(value || "")
    .replace(/^https?:\/\/(?:www\.)?orcid.org\//i, "")
    .trim()
    .toUpperCase();
  if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id)) return null;
  const digits = id.replaceAll("-", "");
  let total = 0;
  for (const c of digits.slice(0, 15)) total = (total + Number(c)) * 2;
  const result = (12 - (total % 11)) % 11;
  return (result === 10 ? "X" : String(result)) === digits[15] ? id : null;
}
export function isNichdAffiliation(value) {
  const institution =
    /\bNICHD\b|\b(?:National|Natl\.?)\s+Inst(?:itute|itutes|\.)?\s+(?:(?:of|for)\s+)?Child Health\s*(?:and|&)\s*Human Develop(?:ment|\.)?|\bnichd\.nih\.gov\b/i;
  return String(value || "")
    .split(/[;\n]/)
    .some((part) => {
      const match = institution.exec(part);
      if (!match) return false;
      const before = part.slice(0, match.index);
      const after = part.slice(match.index + match[0].length);
      // Funding acknowledgments and named research networks are not author
      // institutions. Evaluate their position relative to the NICHD name so a
      // real affiliation is not discarded merely because a later clause also
      // records an NIH grant.
      if (
        /\b(?:supported|funded|funding|grants?|awards?|network|consortium)\b[^.;]{0,100}$/i.test(
          before,
        )
      )
        return false;
      if (
        /^\s*(?:[,:(-]\s*)*(?:\(\s*NICHD\s*\)\s*)?(?:NIH\s+)?(?:supported|funded|funding|grants?|awards?|network|consortium)\b/i.test(
          after,
        )
      )
        return false;
      if (/\b(?:network|consortium)\b/i.test(after.slice(0, 120))) return false;
      return true;
    });
}
