// The address bar carries the reader's place: view, search, filters, page,
// author scope and the open paper or person. Defaults are
// omitted so a plain /nichd-pub/ stays the Library.
export const VIEWS = [
  "library",
  "publications",
  "highlights",
  "atlas",
  "people",
  "review",
  "collection",
] as const;
export type View = (typeof VIEWS)[number];

export type UrlState = {
  view: View;
  atlas: "collaborators" | "coauthors";
  q: string;
  mode: "research" | "literal";
  year: string;
  access: string;
  topic: string;
  review: string;
  page: number;
  pageSize: number;
  author: string;
  name: string;
  paper: string;
  person: string;
  month: string;
  period: "month" | "week" | "year";
  publicationYear: string;
  week: string;
  basis: string;
  monthPage: number;
  peopleQuery: string;
  peopleStatus: string;
};

const positive = (value: string | null) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 1 ? n : 1;
};

export function parseUrlState(search: string): UrlState {
  const p = new URLSearchParams(search);
  const get = (key: string) => (p.get(key) || "").slice(0, 1500);
  const view = get("view");
  return {
    view: (VIEWS as readonly string[]).includes(view)
      ? (view as View)
      : "library",
    atlas: get("atlas") === "coauthors" ? "coauthors" : "collaborators",
    q: get("q").trim(),
    mode: get("mode") === "literal" ? "literal" : "research",
    year: /^\d{4}$/.test(get("year")) ? get("year") : "",
    access: ["local", "open"].includes(get("access")) ? get("access") : "",
    topic: get("topic").slice(0, 300),
    review: get("review") === "included" ? "included" : "",
    page: positive(p.get("page")),
    pageSize: [10, 30, 50, 100].includes(Number(get("size"))) ? Number(get("size")) : 30,
    author: get("author").slice(0, 150),
    name: get("name").slice(0, 200),
    paper: get("paper").slice(0, 100),
    person: get("person").slice(0, 100),
    month: /^\d{4}-(0[1-9]|1[0-2])$/.test(get("month")) ? get("month") : "",
    period: get("period") === "year" ? "year" : get("period") === "week" ? "week" : "month",
    publicationYear: /^[1-9]\d{3}$/.test(get("year")) && get("year") !== "9999" ? get("year") : "",
    week: /^\d{4}-\d{2}-\d{2}$/.test(get("week")) ? get("week") : "",
    basis: get("basis") === "discovery" ? "discovery" : "",
    monthPage: positive(p.get("mpage")),
    peopleQuery: get("pq").slice(0, 200),
    peopleStatus: get("pstatus").slice(0, 40),
  };
}

export function buildUrlSearch(s: UrlState): string {
  const p = new URLSearchParams();
  if (s.view !== "library") p.set("view", s.view);
  if (s.view === "atlas" && s.atlas === "coauthors")
    p.set("atlas", "coauthors");
  if (s.view === "library") {
    if (s.q) {
      p.set("q", s.q);
      if (s.mode === "literal") p.set("mode", "literal");
    }
    if (s.author) {
      p.set("author", s.author);
      if (s.name) p.set("name", s.name);
    }
    if (s.page > 1) p.set("page", String(s.page));
    if (s.pageSize !== 30) p.set("size", String(s.pageSize));
  }
  if (["library", "atlas"].includes(s.view)) {
    if (s.year) p.set("year", s.year);
    if (s.topic) p.set("topic", s.topic);
    if (s.review) p.set("review", s.review);
  }
  if (s.view === "library" && s.access) p.set("access", s.access);
  if (s.view === "publications") {
    if (s.month) p.set("month", s.month);
    if (s.period === "week") {
      p.set("period", "week");
      if (s.week) p.set("week", s.week);
    }
    if (s.period === "year") {
      p.set("period", "year");
      if (s.publicationYear) p.set("year", s.publicationYear);
    }
    if (s.basis) p.set("basis", s.basis);
    if (s.monthPage > 1) p.set("mpage", String(s.monthPage));
  }
  if (s.view === "people") {
    if (s.peopleQuery) p.set("pq", s.peopleQuery);
    if (s.peopleStatus && s.peopleStatus !== "all")
      p.set("pstatus", s.peopleStatus);
  }
  if (s.paper) p.set("paper", s.paper);
  if (s.person) p.set("person", s.person);
  const out = p.toString();
  return out ? "?" + out : "";
}
