import { parseHTML } from "linkedom";
import { cleanText, normalizeName } from "./metadata-utils.mjs";
import { compatibleDirectoryName } from "./author-names.mjs";

const HOME = "https://ned.nih.gov/";
const whitespace = (s) => cleanText(s).replace(/\s+/g, " ").trim();
const allowedUrl = (href) => {
  const url = new URL(href, HOME);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "ned.nih.gov" ||
    url.username ||
    url.password
  )
    throw Error("Unapproved directory URL");
  return url.href;
};
export function parseNedSearch(html) {
  const { document } = parseHTML(html),
    found = new Map();
  for (const a of document.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href");
    if (!/viewdetails\.aspx\?/i.test(href || "")) continue;
    const row = a.closest("tr");
    if (!row || !/GV/i.test(row.getAttribute("class") || "")) continue;
    const url = allowedUrl(href);
    found.set(url, { url, name: whitespace(a.textContent) });
  }
  const text = whitespace(
    document.body?.textContent || document.documentElement?.textContent || "",
  );
  const zero =
    /no\s+(?:matching\s+)?(?:record|match|result)s?(?:\s+were)?\s+(?:found|returned)|0\s+(?:record|match|result)s?\s+(?:found|returned)/i.test(
      text,
    );
  if (!found.size && !zero)
    throw Error("Directory search returned no verifiable result state");
  return { results: [...found.values()], confirmedZero: !found.size && zero };
}
export function parseNedProfile(html, url) {
  const { document } = parseHTML(html),
    fields = {},
    links = {};
  for (const tr of document.querySelectorAll("tr")) {
    const td = tr.querySelector("td.DVHeader");
    if (!td) continue;
    const label = whitespace(td.textContent).replace(/:$/, "").trim(),
      value = td.nextElementSibling;
    if (!value) continue;
    fields[label] = whitespace(value.textContent);
    const a = value.querySelector('a[href*="viewdetails.aspx"]');
    if (a)
      links[label] = {
        name: whitespace(a.textContent),
        url: allowedUrl(a.getAttribute("href")),
      };
  }
  const field = (...names) => {
    for (const name of names) {
      const key = Object.keys(fields).find(
        (k) => k.toLowerCase() === name.toLowerCase(),
      );
      if (key && fields[key]) return fields[key];
    }
    return "";
  };
  const username = field("NIH Login Username").toLowerCase();
  const name = field("Legal Name", "Name").replace(
    /^(?:Dr|Mr|Ms|Mrs)\.?\s+/i,
    "",
  );
  if (!username || !/^[a-z0-9_.-]+$/i.test(username) || !name)
    throw Error("Incomplete NED detail identity");
  const profile = {
    username,
    name,
    workEmail: field("Work Email").toLowerCase(),
    nihEmail: field("NIH Email").toLowerCase(),
    ic: field("IC"),
    organization: field("Organization"),
    classification: field("Classification"),
    ipd: field("IPD"),
    title: field("Organizational Title"),
    fields,
    links,
    sourceUrl: allowedUrl(url),
    activeInNed: true,
  };
  return profile;
}
function formBody(html, extra) {
  const { document } = parseHTML(html),
    body = new URLSearchParams();
  for (const input of document.querySelectorAll('input[type="hidden"][name]'))
    body.set(input.getAttribute("name"), input.getAttribute("value") || "");
  if (!body.has("__VIEWSTATE")) throw Error("NED form state unavailable");
  for (const [key, value] of Object.entries(extra)) body.set(key, value);
  return body;
}
export function createNedClient({
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 15000,
  minIntervalMs = 500,
  onProfile = async () => {},
} = {}) {
  const pages = new Map(),
    profiles = new Map();
  let last = 0,
    requests = 0;
  const request = async (url, body) => {
    const wait = Math.max(0, minIntervalMs - (Date.now() - last));
    if (wait) await sleep(wait);
    last = Date.now();
    const response = await fetchImpl(allowedUrl(url), {
      method: body ? "POST" : "GET",
      headers: {
        "User-Agent": "NICHD-Research-Library/directory-resolution",
        ...(body
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
      },
      ...(body ? { body: body.toString() } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    requests++;
    if (!response.ok) throw Error(`NED HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > 2_000_000)
      throw Error("NED response too large");
    const reader = response.body?.getReader();
    if (!reader) throw Error("NED response has no body");
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        size += r.value.byteLength;
        if (size > 2_000_000) {
          await reader.cancel();
          throw Error("NED response too large");
        }
        chunks.push(r.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  };
  const home = async () => {
    if (!pages.has("home")) pages.set("home", await request(HOME));
    return pages.get("home");
  };
  const detail = async (url) => {
    url = allowedUrl(url);
    if (profiles.has(url)) return profiles.get(url);
    const html = await request(url),
      p = parseNedProfile(html, url);
    profiles.set(url, p);
    await onProfile(p, html);
    return p;
  };
  const lookup = async ({ name, username }) => {
    let html;
    if (username) {
      if (!pages.has("username"))
        pages.set(
          "username",
          await request(
            HOME,
            formBody(await home(), {
              "ctl00$ContentPlaceHolder$ibUsername.x": "10",
              "ctl00$ContentPlaceHolder$ibUsername.y": "10",
            }),
          ),
        );
      html = await request(
        HOME,
        formBody(pages.get("username"), {
          ctl00$ContentPlaceHolder$txtUsername: username,
          "ctl00$ContentPlaceHolder$btnSearchUsername.x": "10",
          "ctl00$ContentPlaceHolder$btnSearchUsername.y": "10",
        }),
      );
    } else {
      const h = await home(),
        { document } = parseHTML(h),
        names = normalizeName(name).split(" ").filter(Boolean);
      if (names.length < 2 || names[0].length < 2)
        throw Error("Expanded name is required for directory search");
      const all = [
        ...document.querySelectorAll('select[name$="$ddlIC"] option'),
      ].find((x) => /all/i.test(x.textContent));
      if (!all) throw Error("All-IC directory search unavailable");
      html = await request(
        HOME,
        formBody(h, {
          ctl00$ContentPlaceHolder$txtLastName: names.at(-1),
          ctl00$ContentPlaceHolder$txtFirstName: names[0],
          ctl00$ContentPlaceHolder$ddlIC: all.getAttribute("value") || "",
          "ctl00$ContentPlaceHolder$btnSearchName.x": "10",
          "ctl00$ContentPlaceHolder$btnSearchName.y": "10",
        }),
      );
    }
    const search = parseNedSearch(html);
    if (search.confirmedZero)
      return {
        status: "not_found",
        profiles: [],
        reason: "confirmed_zero_results; employment status is not inferred",
      };
    if (search.results.length > 50)
      return {
        status: "ambiguous",
        profiles: [],
        reason: "directory_result_limit",
      };
    const possible = username
      ? search.results
      : search.results.filter((r) => compatibleDirectoryName(name, r.name));
    if (possible.length > 10)
      return {
        status: "ambiguous",
        profiles: [],
        reason: "too_many_compatible_directory_records",
      };
    const matches = [];
    for (const r of possible) {
      const p = await detail(r.url);
      if (
        username
          ? p.username === username.toLowerCase()
          : compatibleDirectoryName(name, p.name)
      )
        matches.push(p);
    }
    const unique = [...new Map(matches.map((p) => [p.username, p])).values()];
    return {
      status:
        unique.length === 1
          ? "found"
          : unique.length > 1
            ? "ambiguous"
            : "not_confirmed",
      profiles: unique,
      reason:
        unique.length === 1
          ? "stable_username_and_profile_confirmed"
          : "profile_identity_not_unique_or_incompatible",
    };
  };
  return { lookup, detail, requests: () => requests };
}
