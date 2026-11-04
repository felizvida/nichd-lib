import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const normalize = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const references = new Map();
export function localCollaboratorMatcher(referenceUrl = new URL("./data/collaborator-ror.sqlite", import.meta.url)) {
  let reference = references.get(referenceUrl.href);
  if (reference) return reference;
  if (!existsSync(referenceUrl)) {
    console.warn("Geographic matching unavailable: build the optional ROR reference and restart the service.");
    reference = () => ({ status: "reference_unavailable" });
    reference.available = false;
    references.set(referenceUrl.href, reference);
    return reference;
  }
  const db = new DatabaseSync(
    referenceUrl.href + "?immutable=1",
    { readOnly: true },
  );
  db.exec("PRAGMA cache_size=-8192; PRAGMA query_only=ON");
  const referenceVersion = db.prepare("SELECT version FROM provenance LIMIT 1").get()?.version || "user-supplied";
  const countries = new Map(
    db
      .prepare("SELECT code,record FROM countries")
      .all()
      .map((r) => [r.code, JSON.parse(r.record)]),
  );
  const aliases = db.prepare(
      "SELECT DISTINCT a.id,a.words,a.alias FROM aliases a JOIN json_each(?) q ON a.alias=q.value",
    ),
    organization = db.prepare("SELECT record FROM organizations WHERE id=?");
  reference = (label) => {
    if (label.length > 10000) return { status: "too_long" };
    const text = normalize(label),
      words = text.split(/\s+/).filter(Boolean),
      phrases = [];
    for (let i = 0; i < words.length; i++)
      for (let length = 2; length <= 12 && i + length <= words.length; length++)
        phrases.push(words.slice(i, i + length).join(" "));
    let hits = aliases.all(JSON.stringify([...new Set(phrases)]));
    if (hits.length) {
      const best = Math.max(...hits.map((h) => h.words));
      hits = hits.filter((h) => h.words === best);
    } else
      hits = aliases.all(JSON.stringify(words.filter((w) => w.length >= 6)));
    let candidates = [...new Set(hits.map((h) => h.id))].map((id) => ({
      id,
      ...JSON.parse(organization.get(id).record),
    }));
    const padded = " " + text + " ",
      contains = (value) => {
        const normalized = normalize(value);
        return normalized.length > 3 && padded.includes(" " + normalized + " ");
      };
    const explicit = new Set(
      candidates.map((o) => normalize(o.country)).filter(contains),
    );
    if (explicit.size === 1)
      candidates = candidates.filter((o) => explicit.has(normalize(o.country)));
    if (candidates.length > 1) {
      const cities = new Set(
        candidates
          .flatMap((o) => o.locations.map((l) => normalize(l.name)))
          .filter(contains),
      );
      if (cities.size === 1)
        candidates = candidates.filter((o) =>
          o.locations.some((l) => cities.has(normalize(l.name))),
        );
    }
    if (candidates.length === 1) {
      const o = candidates[0];
      const organization = {
        id: o.id,
        label: o.name,
        country: o.country,
        countryCode: o.cc,
        registryLocations: o.locations,
        types: o.types,
        referenceVersion: o.referenceVersion || referenceVersion,
        locationMeaning:
          "Registry locations; not a dated author employment or laboratory location",
      };
      const matchedAliases = [...new Set(hits.map((h) => h.alias))];
      if (!o.locations.length)
        return { status: "noGeo", organization, matchedAliases };
      if (
        /national institutes of health|national institute of child health|eunice kennedy shriver/.test(
          o.name.toLowerCase(),
        )
      )
        return { status: "internal", organization, matchedAliases };
      if (o.cc !== "US") {
        const c = countries.get(o.cc);
        return c
          ? {
              status: "matched",
              organization,
              matchedAliases,
              method: "local_ror_alias",
              node: {
                id: "country:" + o.cc,
                label: c.name,
                kind: "country",
                country: c.name,
                city: "",
                lat: c.lat,
                lng: c.lng,
              },
            }
          : { status: "noGeo", organization, matchedAliases };
      }
      const location = o.locations[0],
        kind =
          o.types.includes("healthcare") ||
          /hospital|clinic|medical center|medical centre|health system|infirmary/.test(
            o.name.toLowerCase(),
          )
            ? "hospital"
            : o.types.includes("education") ||
                /university|college|polytechnic|school of medicine/.test(
                  o.name.toLowerCase(),
                )
              ? "university"
              : "institute";
      return {
        status: "matched",
        organization,
        matchedAliases,
        method: "local_ror_alias",
        node: {
          id: "org:" + o.id,
          label: o.name,
          kind,
          country: o.country,
          city: location.name || "",
          lat: location.lat,
          lng: location.lng,
        },
      };
    }
    if (candidates.length > 1)
      return {
        status: "ambiguous",
        candidateOrganizationIds: candidates.map((o) => o.id),
        matchedAliases: [...new Set(hits.map((h) => h.alias))],
      };
    const found = [...countries].filter(
      ([cc, c]) =>
        cc !== "US" &&
        c.aliases.some((a) => a && padded.includes(" " + a + " ")),
    );
    if (found.length !== 1) return { status: "none" };
    const [cc, c] = found[0];
    return {
      status: "country",
      referenceVersion,
      method: "explicit_reported_country",
      node: {
        id: "country:" + cc,
        label: c.name,
        kind: "country",
        country: c.name,
        city: "",
        lat: c.lat,
        lng: c.lng,
      },
    };
  };
  references.set(referenceUrl.href, reference);
  return reference;
}
