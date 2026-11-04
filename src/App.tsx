import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AUTHOR_ROLE_KEYS, AUTHOR_ROLE_LABELS } from "./lib/author-roles";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowSquareOut,
  BookBookmark,
  Check,
  CircleNotch,
  CalendarBlank,
  Database,
  FileText,
  Fingerprint,
  Flask,
  Graph,
  MagnifyingGlass,
  Moon,
  Sparkle,
  Sun,
  Users,
  X,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { DuplicateReview } from "./components/DuplicateReview";
import { IdentityReviewQueue } from "./components/IdentityReviewQueue";
import { DirectoryReviewQueue } from "./components/DirectoryReviewQueue";
import { CollectionOverview } from "./components/CollectionOverview";
import { ResearchAnswer } from "./components/ResearchAnswer";
import { SearchPlan } from "./components/SearchPlan";
import { LibraryPagination } from "./components/LibraryPagination";
import { Highlights2026 } from "./components/Highlights2026";
import type { SearchEdits, SearchReceipt } from "./types";
import { api, apiIfChanged, download } from "./api";
import {
  buildUrlSearch,
  parseUrlState,
  type UrlState,
  type View,
} from "./lib/url-state";
import type {
  Paper,
  Detail,
  Person,
  Status,
  Analytics,
  AIResult,
  PublicationReport,
  DuplicatePair,
  ResearchSearchResult,
} from "./types";
import "./App.css";

const CollaboratorMap = lazy(() => import("./components/CollaboratorMap"));
// React Flow, d3-force and Recharts load with this tab, not with the Library.
const loadCoauthorNetwork = () => import("./components/CoauthorNetwork");
const CoauthorNetwork = lazy(loadCoauthorNetwork);
const PublicationYears = lazy(() =>
  loadCoauthorNetwork().then((m) => ({ default: m.PublicationYears })),
);

const fmt = (n: number | undefined) => Number(n || 0).toLocaleString();
const PUBLICATION_PAGE_SIZE = 50;
const currentWeek = (day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())) => {
  const date = new Date(day + "T12:00:00Z");
  if (Number.isNaN(date.getTime())) return "";
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
};
const currentMonth = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
  })
    .format(new Date())
    .replace("/", "-")
    .replace(/^(\d{2})-(\d{4})$/, "$2-$1");
// The address bar is the source of the first render's place.
const initialUrl = parseUrlState(window.location.search);
const sourceLabel = (s: string) =>
  ({
    europepmc: "Europe PMC",
    pubmed: "PubMed",
    crossref: "Crossref",
    openalex: "OpenAlex",
    biorxiv: "bioRxiv",
    "biorxiv-jats": "bioRxiv author metadata",
  })[s] || s;
const roleLabel = (s: string) => s?.replaceAll("_", " ") || "Role not recorded";
const promptExamples = [
  "What methods are used to study placental development?",
  "Find research connecting cell trafficking and neurodevelopment.",
  "Which papers discuss developmental disorders?",
];

function AuthorNames({ authors }: { authors: Paper["authors"] }) {
  const introduction = (a: Paper["authors"][number]) =>
    a.identity?.status === "verified" &&
    a.identity.directoryStatus === "current"
      ? a.introduction
      : undefined;
  const name = (author: Paper["authors"][number], index: number) => (
    <span key={index}>
      {index ? ", " : ""}
      <span
        className={
          author.identity?.status === "verified" &&
          author.identity.role !== "unknown"
            ? `nichd-role-${author.identity.role}`
            : ["affiliation", "verified_identity"].includes(
                  author.nichdEvidence?.kind || "",
                )
              ? "nichd-affiliation-unresolved"
              : author.nichdEvidence
                ? "nichd-candidate"
                : undefined
        }
        data-author-evidence={author.nichdEvidence?.kind}
        data-dir-alum={
          author.identity?.status === "verified" && author.identity.dirAlum
            ? "true"
            : undefined
        }
        data-author-role={
          author.identity?.status === "verified"
            ? author.identity.role
            : undefined
        }
        title={introduction(author) || undefined}
        aria-label={
          introduction(author)
            ? `${author.name}: ${introduction(author)}`
            : author.nichdEvidence
              ? `${author.name}: ${author.nichdEvidence.label}${author.identity?.status !== "verified" ? "; identity unverified" : ""}`
              : undefined
        }
      >
        {author.name}
      </span>
    </span>
  );
  return <span>{authors.map(name)}</span>;
}

function AuthorLegend() {
  return (
    <details className="author-key">
      <summary>Author colors</summary>
      <p className="author-legend">
        {AUTHOR_ROLE_KEYS.map((role, index) => (
          <span key={role}>
            {index ? " · " : ""}
            <span className={`nichd-role-${role}`}>
              {AUTHOR_ROLE_LABELS[role]}
            </span>
          </span>
        ))}
        {" · "}
        <span className="nichd-affiliation-unresolved">Affiliation only</span>
        {" · "}
        <span className="nichd-candidate">Pending verification</span>
      </p>
      <p className="muted">
        Colors show the latest recorded role, not the role at publication.
        Dotted names report affiliation without a verified role.
      </p>
    </details>
  );
}

function Answer({
  result,
  onOpen,
}: {
  result: AIResult;
  onOpen: (id: string) => void;
}) {
  if (result.statements)
    return <ResearchAnswer result={result} onOpen={onOpen} />;
  return (
    <div className="answer">
      <Badge variant="outline">
        {result.model ? "AI generated" : "Retrieval result"} ·{" "}
        {(result.sourceScope || "source excerpts").replace(
          /\bfulltext\b/g,
          "full-text excerpts",
        )}
      </Badge>
      {result.insufficient_evidence ? (
        <p className="muted">Insufficient evidence for the requested answer.</p>
      ) : null}
      {result.coverage ? (
        <div className="muted" aria-label="AI evidence coverage">
          <p>Selected excerpts—not a complete-paper review.</p>
          {result.coverage.papers.map((paper) => (
            <p key={paper.workId}>
              {paper.selectedPassages} of {paper.availablePassages} stored
              passages ·{" "}
              {Math.round(
                (100 * paper.selectedCharacters) /
                  Math.max(1, paper.availableCharacters),
              )}
              % of stored text. Sections: {paper.sections.join(", ")}.
              {paper.omittedSections.length
                ? ` Not selected: ${paper.omittedSections.join(", ")}.`
                : ""}
            </p>
          ))}
        </div>
      ) : null}
      <p className="answer-text">{result.answer || result.summary}</p>
      {result.methods?.length ? (
        <p>
          <strong>Methods</strong> {result.methods.join(" · ")}
        </p>
      ) : null}
      {result.limitations?.map((l, i) => (
        <p key={i} className="muted">
          {l}
        </p>
      ))}
      <div className="citations">
        {result.citations.map((c, i) => (
          <button key={i} onClick={() => onOpen(c.workId)}>
            <span>{String(i + 1).padStart(2, "0")}</span>
            <q>{c.quote}</q>
            <ArrowSquareOut />
          </button>
        ))}
      </div>
      <small className="muted">
        {result.model}
        {result.cached ? " · Saved analysis" : ""}
        {result.model
          ? " · Quotations verified; interpretation needs review."
          : " · No model call was made."}
      </small>
    </div>
  );
}

export default function App() {
  const aiInFlight = useRef(false);
  const aiRequest = useRef(0);
  const aiResponse = useRef<HTMLDivElement>(null);
  const questionInput = useRef<HTMLTextAreaElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const acceptedSearch = useRef<{ key: string; ref: string } | null>(null);
  const statusEtag = useRef<string | undefined>(undefined);
  const [searchMode, setSearchMode] = useState<"research" | "literal">(
    initialUrl.mode,
  );
  const [activeSearchMode, setActiveSearchMode] = useState<
    "research" | "literal"
  >(initialUrl.mode);
  const [searchEdits, setSearchEdits] = useState<SearchEdits>({});
  const [previousPlanRef, setPreviousPlanRef] = useState<string | undefined>();
  const [refining, setRefining] = useState(false);
  const [searchHistory, setSearchHistory] = useState<SearchReceipt[]>([]);
  const [atlasView, setAtlasView] = useState<string>(initialUrl.atlas);
  const [restoredScope, setRestoredScope] = useState<{
    ids?: string[];
    author?: string;
  }>({});
  const [comparison, setComparison] = useState<Paper[]>([]);
  const [exportBusy, setExportBusy] = useState("");
  const [publicationPeriod, setPublicationPeriod] = useState(initialUrl.period);
  const [publicationYear, setPublicationYear] = useState(initialUrl.publicationYear || currentMonth().slice(0, 4));
  const [publicationWeek, setPublicationWeek] = useState(() => currentWeek(initialUrl.week || undefined));
  const [aiSelection, setAiSelection] = useState<Paper[]>([]);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiFilters, setAiFilters] = useState<Record<string, string | string[]>>(
    {},
  );
  const [aiScope, setAiScope] = useState("Visible collection");
  const [aiSearchScope, setAiSearchScope] = useState<
    | { query: string; mode: "keyword" | "research"; planRef?: string }
    | undefined
  >();
  const [view, setView] = useState<string>(initialUrl.view),
    [status, setStatus] = useState<Status | null>(null),
    [publicationMonth, setPublicationMonth] = useState(
      () => initialUrl.month || currentMonth(),
    ),
    [publicationBasis, setPublicationBasis] = useState(
      initialUrl.basis || "publication",
    ),
    [publicationOffset, setPublicationOffset] = useState(
      (initialUrl.monthPage - 1) * PUBLICATION_PAGE_SIZE,
    ),
    [publicationReport, setPublicationReport] =
      useState<PublicationReport | null>(null),
    [papers, setPapers] = useState<Paper[]>([]),
    [total, setTotal] = useState(0),
    [query, setQuery] = useState(initialUrl.q),
    [search, setSearch] = useState(""),
    [year, setYear] = useState(initialUrl.year),
    [access, setAccess] = useState(initialUrl.access),
    [topic, setTopic] = useState(initialUrl.topic),
    [review, setReview] = useState(initialUrl.review),
    [pageSize, setPageSize] = useState(initialUrl.pageSize),
    [offset, setOffset] = useState((initialUrl.page - 1) * initialUrl.pageSize),
    [people, setPeople] = useState<Person[]>([]),
    [personQuery, setPersonQuery] = useState(initialUrl.peopleQuery),
    [personStatus, setPersonStatus] = useState(
      initialUrl.peopleStatus || "all",
    ),
    [analytics, setAnalytics] = useState<Analytics | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [detail, setDetail] = useState<Detail | null>(null),
    [person, setPerson] = useState<Person | null>(null),
    [aiOpen, setAiOpen] = useState(false),
    [question, setQuestion] = useState(""),
    [aiWork, setAiWork] = useState<string | null>(null),
    [answer, setAnswer] = useState<AIResult | null>(null),
    [aiError, setAiError] = useState(""),
    [semantic, setSemantic] = useState(Boolean(initialUrl.q)),
    [submittedQuery, setSubmittedQuery] = useState(initialUrl.q),
    [searchRun, setSearchRun] = useState(initialUrl.q ? 1 : 0),
    [researchResult, setResearchResult] = useState<ResearchSearchResult | null>(
      null,
    ),
    [dark, setDark] = useState(localStorage.getItem("nichd-dark") === "true"),
    [token, setToken] = useState(""),
    [curatorOpen, setCuratorOpen] = useState(false),
    [curatorError, setCuratorError] = useState(""),
    [reload, setReload] = useState(0),
    [networkPapers, setNetworkPapers] = useState<string[] | null>(
      initialUrl.author ? [] : null,
    ),
    [selectedAuthorId, setSelectedAuthorId] = useState<string | null>(
      initialUrl.author || null,
    ),
    [selectedName, setSelectedName] = useState(initialUrl.name),
    [duplicates, setDuplicates] = useState<DuplicatePair[] | null>(null);
  const canCurate = Boolean(status?.access?.canCurate);
  // Address bar: state → URL after every change, URL → state on back/forward
  // and on first load (paper and person dialogs open from the address too).
  const urlMode = useRef<"replace" | "push">("replace");
  const lastUrlState = useRef<UrlState | null>(null);
  const liveSearch = useRef({ submittedQuery, activeSearchMode, semantic });
  liveSearch.current = { submittedQuery, activeSearchMode, semantic };
  const openIds = useRef({ paper: "", person: "" });
  openIds.current = { paper: detail?.id || "", person: person?.id || "" };
  function applyUrlState(s: UrlState) {
    setView(s.view);
    setAtlasView(s.atlas);
    setYear(s.year);
    setAccess(s.access);
    setTopic(s.topic);
    setReview(s.review);
    setPageSize(s.pageSize);
    setOffset((s.page - 1) * s.pageSize);
    setNetworkPapers(s.author ? [] : null);
    setSelectedAuthorId(s.author || null);
    setSelectedName(s.name);
    setRestoredScope({});
    setError("");
    if (s.q) {
      const live = liveSearch.current;
      setQuery(s.q);
      setSubmittedQuery(s.q);
      setSearchMode(s.mode);
      setActiveSearchMode(s.mode);
      setSemantic(true);
      if (
        !live.semantic ||
        live.submittedQuery !== s.q ||
        live.activeSearchMode !== s.mode
      ) {
        acceptedSearch.current = null;
        setSearchEdits({});
        setPreviousPlanRef(undefined);
        setRefining(false);
        setSearchRun((v) => v + 1);
      }
    } else {
      setQuery("");
      setSubmittedQuery("");
      setSemantic(false);
      setResearchResult(null);
      setSearchEdits({});
      setPreviousPlanRef(undefined);
      setRefining(false);
      acceptedSearch.current = null;
    }
    setPublicationMonth(s.month || currentMonth());
    setPublicationPeriod(s.period);
    setPublicationYear(s.publicationYear || currentMonth().slice(0, 4));
    setPublicationWeek(currentWeek(s.week || undefined));
    setPublicationBasis(s.basis || "publication");
    setPublicationOffset((s.monthPage - 1) * PUBLICATION_PAGE_SIZE);
    setPersonQuery(s.peopleQuery);
    setPersonStatus(s.peopleStatus || "all");
    if (s.paper !== openIds.current.paper)
      if (s.paper) void openPaper(s.paper);
      else setDetail(null);
    if (s.person !== openIds.current.person)
      if (s.person) void openPerson(s.person);
      else setPerson(null);
  }
  useEffect(() => {
    if (initialUrl.paper) void openPaper(initialUrl.paper);
    if (initialUrl.person) void openPerson(initialUrl.person);
    const onPopState = () => {
      urlMode.current = "replace";
      applyUrlState(parseUrlState(window.location.search));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
    // Mount only; applyUrlState reads live values through refs.
  }, []);
  const urlState: UrlState = {
    view: view as View,
    atlas: atlasView === "coauthors" ? "coauthors" : "collaborators",
    q: semantic ? submittedQuery : "",
    mode: activeSearchMode,
    year,
    access,
    topic,
    review,
    page: Math.floor(offset / pageSize) + 1,
    pageSize,
    author: (networkPapers && selectedAuthorId) || "",
    name: networkPapers && selectedAuthorId ? selectedName : "",
    paper: detail?.id || "",
    person: person?.id || "",
    month: publicationMonth === currentMonth() ? "" : publicationMonth,
    period: publicationPeriod,
    publicationYear,
    week: publicationWeek,
    basis: publicationBasis === "discovery" ? "discovery" : "",
    monthPage: Math.floor(publicationOffset / PUBLICATION_PAGE_SIZE) + 1,
    peopleQuery: personQuery,
    peopleStatus: personStatus,
  };
  const urlSearch = buildUrlSearch(urlState);
  const urlStateRef = useRef(urlState);
  urlStateRef.current = urlState;
  useEffect(() => {
    const current = urlStateRef.current;
    if (window.location.search === urlSearch) {
      lastUrlState.current = current;
      urlMode.current = "push";
      return;
    }
    const previous = lastUrlState.current;
    // Typing a people search should not create a history entry per key.
    const onlyTyping =
      previous !== null &&
      Object.keys(current).every(
        (key) =>
          key === "peopleQuery" ||
          current[key as keyof UrlState] === previous[key as keyof UrlState],
      );
    const href = window.location.pathname + urlSearch;
    if (urlMode.current === "replace" || onlyTyping)
      window.history.replaceState(null, "", href);
    else window.history.pushState(null, "", href);
    lastUrlState.current = current;
    urlMode.current = "push";
  }, [urlSearch]);
  useEffect(() => {
    if (!aiOpen || (!answer && !aiError)) return;
    const frame = requestAnimationFrame(() =>
      aiResponse.current?.scrollIntoView({ block: "start", behavior: "auto" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [aiOpen, answer, aiError]);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("nichd-dark", String(dark));
  }, [dark]);
  const previousView = useRef(view);
  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    window.scrollTo({ top: 0, behavior: "auto" });
  }, [view]);
  // Fetch the network and chart code as soon as the atlas opens, off the
  // critical path, so the tab is usually ready before it is clicked.
  useEffect(() => {
    if (view === "atlas") void loadCoauthorNetwork();
  }, [view]);
  // Retired Reading List bookmarks remain untouched in local storage.
  useEffect(() => {
    let active = true;
    apiIfChanged<Status>("status", statusEtag.current)
      .then((result) => {
        if (!active || !result.changed) return;
        statusEtag.current = result.etag;
        const nextStatus = result.body;
        setStatus(nextStatus);
        if (!nextStatus.access?.canCurate) {
          setView((current) =>
            ["people", "review", "collection"].includes(current)
              ? "library"
              : current,
          );
          setPerson(null);
          setPeople([]);
          setDuplicates(null);
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [reload]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") setReload((v) => v + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  const params = useMemo(
    () =>
      new URLSearchParams({
        q: search,
        year,
        access,
        topic,
        review,
        offset: String(offset),
        limit: String(pageSize),
        ...(networkPapers && selectedAuthorId
            ? { author: selectedAuthorId }
            : {}),
      }).toString(),
    [
      search,
      year,
      access,
      topic,
      review,
      offset,
      pageSize,
      networkPapers,
      selectedAuthorId,
    ],
  );
  const lastListParams = useRef(params);
  useEffect(() => {
    if (semantic) return;
    let active = true;
    if (lastListParams.current !== params) {
      // oxlint-disable-next-line react/set-state-in-effect
      setLoading(true);
      lastListParams.current = params;
    }
    api<{ items: Paper[]; total: number }>("works?" + params)
      .then((r) => {
        if (active) {
          if (offset >= r.total && offset > 0) {
            setOffset(Math.max(0, Math.ceil(r.total / pageSize) - 1) * pageSize);
            return;
          }
          setPapers(r.items);
          setTotal(r.total);
          settleList();
        }
      })
      .catch((e) => {
        if (active) failList(e);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [params, reload, semantic, offset, pageSize]);
  useEffect(() => {
    if (!semantic) return;
    let active = true;
    // Network activity follows every search and filter scope change.
    // oxlint-disable-next-line react/set-state-in-effect
    setLoading(true);
    setError("");
    const request = {
      version: "research-plan-v2",
      query: submittedQuery,
      mode: activeSearchMode,
      edits: searchEdits,
      filters: {
        ...restoredScope,
        year,
        access,
        topic,
        review,
        ...(networkPapers && selectedAuthorId
          ? { author: selectedAuthorId }
          : {}),
      },
    };
    const key = JSON.stringify(request);
    api<ResearchSearchResult>("search", {
      ...request,
      offset,
      limit: pageSize,
      previousPlanRef,
      ...(acceptedSearch.current?.key === key
        ? { planRef: acceptedSearch.current.ref }
        : {}),
    })
      .then((result) => {
        if (!active) return;
        if (offset >= result.total && offset > 0 && result.status === "ready") {
          setOffset(Math.max(0, Math.ceil(result.total / pageSize) - 1) * pageSize);
          return;
        }
        setResearchResult(result);
        setPapers(result.items);
        setTotal(result.total);
        acceptedSearch.current = result.planRef
          ? { key, ref: result.planRef }
          : null;
        if (result.receipt) {
          const receipt = result.receipt;
          setSearchHistory((history) =>
            [
              receipt,
              ...history.filter(
                (h) =>
                  JSON.stringify(h.request) !== JSON.stringify(receipt.request),
              ),
            ].slice(0, 8),
          );
        }
      })
      .catch((e) => {
        if (!active) return;
        setResearchResult(null);
        setPapers([]);
        setTotal(0);
        setError((e as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    semantic,
    submittedQuery,
    searchRun,
    activeSearchMode,
    searchEdits,
    previousPlanRef,
    restoredScope,
    offset,
    pageSize,
    year,
    access,
    topic,
    review,
    networkPapers,
    selectedAuthorId,
  ]);
  useEffect(() => {
    if (view !== "atlas" || atlasView !== "coauthors") return;
    let active = true;
    api<Analytics>("analytics?" + new URLSearchParams({ year, topic, review }))
      .then((r) => {
        if (active) {
          setAnalytics(r);
          settleList();
        }
      })
      .catch((e) => {
        if (active) failList(e);
      });
    return () => {
      active = false;
    };
  }, [view, atlasView, year, topic, review, reload]);
  useEffect(() => {
    if (view !== "people" || !canCurate) return;
    let active = true;
    const t = setTimeout(
      () =>
        api<Person[]>(
          "people?" +
            new URLSearchParams({ q: personQuery, status: personStatus }),
        )
          .then((r) => {
            if (active) {
              setPeople(r);
              settleList();
            }
          })
          .catch((e) => {
            if (active) failList(e);
          }),
      200,
    );
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [view, personQuery, personStatus, reload, canCurate]);
  useEffect(() => {
    if (view !== "review" || !canCurate) return;
    let active = true;
    api<DuplicatePair[]>("duplicate-candidates")
      .then((r) => {
        if (active) {
          setDuplicates(r);
          settleList();
        }
      })
      .catch((e) => {
        if (active) failList(e);
      });
    return () => {
      active = false;
    };
  }, [view, reload, canCurate]);
  useEffect(() => {
    if (view !== "publications") return;
    if (publicationPeriod === "year" && (!/^[1-9]\d{3}$/.test(publicationYear) || publicationYear === "9999")) return;
    let active = true;
    const params = new URLSearchParams({
      month: publicationMonth,
      period: publicationPeriod,
      year: publicationYear,
      week: publicationWeek,
      basis: publicationBasis,
      offset: String(publicationOffset),
    });
    api<PublicationReport>("publications?" + params)
      .then((r) => {
        if (active) {
          setPublicationReport(r);
          settleList();
        }
      })
      .catch((e) => {
        if (active) failList(e);
      });
    return () => {
      active = false;
    };
  }, [view, publicationMonth, publicationPeriod, publicationWeek, publicationYear, publicationBasis, publicationOffset, reload]);
  async function exportPapers(format: "ris" | "pdf") {
    setExportBusy(format);
    try { await download("export", `nichd-selected-papers.${format}`, { ids: comparison.map((p) => p.id), format }); }
    catch (e) { setError((e as Error).message); }
    finally { setExportBusy(""); }
  }
  // A listing that recovers clears only the error a listing raised, so a
  // failed paper or person open stays visible until dismissed.
  const listError = useRef(false);
  function failList(e: Error) {
    listError.current = true;
    setError(e.message);
  }
  function settleList() {
    if (!listError.current) return;
    listError.current = false;
    setError("");
  }
  async function openPaper(id: string) {
    try {
      setDetail(await api<Detail>("works/" + encodeURIComponent(id)));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function openPerson(id: string) {
    try {
      setPerson(await api<Person>("people/" + encodeURIComponent(id)));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function ask(workId: string | null = null) {
    if (aiInFlight.current) {
      setAiOpen(true);
      return;
    }
    aiRequest.current++;
    setAiWork(workId);
    setAiSelection([]);
    const scoped = !workId && view === "library";
    if (
      scoped &&
      semantic &&
      (loading || researchResult?.status !== "ready" || !researchResult.planRef)
    ) {
      setError(
        "Complete the search and resolve its choices before asking about these papers.",
      );
      return;
    }
    if (scoped && !loading && total === 0) {
      setError(
        "There are no papers in this search to ask about. Change the search or clear its scope first.",
      );
      return;
    }
    setAiSearchScope(
      scoped && (semantic ? submittedQuery : search).trim()
        ? {
            query: semantic ? submittedQuery : search,
            mode: semantic ? "research" : "keyword",
            ...(semantic && researchResult?.planRef
              ? { planRef: researchResult.planRef }
              : {}),
          }
        : undefined,
    );
    setAiFilters(
      scoped
        ? {
            ...restoredScope,
            year,
            access,
            topic,
            review,
            ...(networkPapers && selectedAuthorId
              ? { author: selectedAuthorId }
              : {}),
          }
        : {},
    );
    setAiScope(
      workId
        ? detail?.title || "Selected paper"
        : scoped
          ? [
              "Visible collection",
              year,
              access === "local"
                ? "Stored full text"
                : access === "open"
                  ? "Open access"
                  : "",
              topic,
              review === "included" ? "Curator included" : "",
              networkPapers ? selectedName : "",
              (semantic ? submittedQuery : search).trim()
                ? `Search: ${semantic ? submittedQuery : search}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ")
          : "Visible collection",
    );
    setAnswer(null);
    setAiError("");
    setQuestion("");
    setAiOpen(true);
  }
  function comparePapers() {
    if (aiInFlight.current) {
      setAiOpen(true);
      return;
    }
    aiRequest.current++;
    setAiWork(null);
    setAiSelection([...comparison]);
    setAiFilters({});
    setAiSearchScope(undefined);
    setAiScope(`${comparison.length} selected papers`);
    setQuestion(
      "Compare the study populations, methods, findings and limitations of these papers.",
    );
    setAnswer(null);
    setAiError("");
    setAiOpen(true);
  }
  async function runAI(task: "answer" | "summary" = "answer") {
    if (aiInFlight.current) return;
    aiInFlight.current = true;
    const request = ++aiRequest.current;
    setAiBusy(true);
    setAnswer(null);
    setAiError("");
    try {
      const result = await api<AIResult>("ai", {
        task: aiSelection.length ? "compare" : task,
        question,
        workId: aiWork,
        ...(aiSelection.length
          ? { workIds: aiSelection.map((p) => p.id) }
          : {}),
        filters: aiFilters,
        searchScope: aiSearchScope,
        evidenceVersion: "source-spans-v1",
      });
      if (request === aiRequest.current) setAnswer(result);
    } catch (e) {
      if (request === aiRequest.current) setAiError((e as Error).message);
    } finally {
      aiInFlight.current = false;
      if (request === aiRequest.current) setAiBusy(false);
    }
  }
  function runSemantic(
    value = query,
    edits: SearchEdits = {},
    mode = searchMode,
    previous?: string,
  ) {
    if (!value.trim()) {
      clearSearch();
      return;
    }
    if (value.trim().length < 2) return;
    acceptedSearch.current = null;
    setSearchEdits(edits);
    setActiveSearchMode(mode);
    setSearchMode(mode);
    setPreviousPlanRef(previous);
    setRefining(false);
    setLoading(true);
    setError("");
    setQuery(value);
    setSubmittedQuery(value);
    setOffset(0);
    setSemantic(true);
    setSearchRun((v) => v + 1);
  }
  function editSearch(
    edits: SearchEdits,
    clearYear = false,
    clearAccess = false,
  ) {
    setResearchResult((current) =>
      current
        ? {
            ...current,
            plan: {
              ...current.plan,
              ...(edits.authorMode !== undefined
                ? { authorMode: edits.authorMode }
                : {}),
              ...(edits.preferJoint !== undefined
                ? { preferJoint: edits.preferJoint }
                : {}),
            },
          }
        : current,
    );
    if (clearYear || edits.yearSource === "query") setYear("");
    if (clearAccess) setAccess("");
    runSemantic(
      submittedQuery,
      { ...searchEdits, ...edits },
      activeSearchMode,
      previousPlanRef,
    );
  }
  async function reviewPaper(id: string, value: string) {
    try {
      await api("works/" + id + "/review", { status: value });
      setDetail((d) => (d ? { ...d, review_status: value } : null));
      setReload((v) => v + 1);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  // The server already scopes the page by filters and author, so the
  // header count, pagination and rows come from the same result.
  const displayed = papers;
  const publicationReady = publicationReport && publicationReport.period === publicationPeriod &&
    publicationReport.basis === publicationBasis && publicationReport.offset === publicationOffset &&
    (publicationPeriod === "year" ? publicationReport.year === publicationYear : publicationPeriod === "week" ? publicationReport.week === publicationWeek : publicationReport.month === publicationMonth);
  const searchIncomplete = semantic && researchResult?.status !== "ready";
  function clearSearch() {
    setQuery("");
    setSearch("");
    setSubmittedQuery("");
    setResearchResult(null);
    setSearchEdits({});
    acceptedSearch.current = null;
    setPreviousPlanRef(undefined);
    setRestoredScope({});
    setRefining(false);
    setSemantic(false);
    setOffset(0);
    setLoading(true);
    setError("");
    setReload((v) => v + 1);
  }
  const reset = () => {
    clearSearch();
    setYear("");
    setTopic("");
    setAccess("");
    setReview("");
    setNetworkPapers(null);
    setSelectedAuthorId(null);
  };
  if (error === "READ_ONLY_UNAVAILABLE")
    return (
      <main className="access-screen">
        <h1>NICHD Research Library</h1>
        <p>Read-only access is temporarily unavailable.</p>
        <Button
          onClick={() => {
            sessionStorage.removeItem("nichd-access-token");
            setError("");
            setReload((v) => v + 1);
          }}
        >
          Retry read-only view
        </Button>
      </main>
    );
  const pageActions = (extra?: ReactNode) => (
    <div className="page-actions">
      {extra}
      {status?.access?.publicRead ? (
        <Button
          variant="ghost"
          onClick={() => {
            if (status.access?.role === "curator") {
              sessionStorage.removeItem("nichd-access-token");
              setStatus(null);
              setReload((v) => v + 1);
            } else {
              setToken("");
              setCuratorError("");
              setCuratorOpen(true);
            }
          }}
        >
          <Fingerprint />
          {status.access.role === "curator"
            ? "Leave curator mode"
            : "Curator access"}
        </Button>
      ) : null}
      <Button variant="outline" onClick={() => ask()}>
        <Sparkle /> Ask the collection
      </Button>
    </div>
  );
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar">
        <button
          className="brand"
          onClick={() => {
            setView("library");
            reset();
          }}
          aria-label="NICHD library home"
        >
          <span className="brand-mark">
            <Flask weight="light" size={24} />
          </span>
          <span>
            NICHD<span className="brand-sub">Research Library</span>
          </span>
        </button>
        <nav>
          {[
            { id: "library", label: "Library", icon: BookBookmark },
            {
              id: "publications",
              label: "Recent publications",
              icon: CalendarBlank,
            },
            { id: "atlas", label: "Research atlas", icon: Graph },
            { id: "highlights", label: "2026 Highlights", icon: Sparkle },
            { id: "people", label: "People & labs", icon: Users },
            { id: "review", label: "Review", icon: Check },
            { id: "collection", label: "Collection", icon: Database },
          ]
            .filter(
              ({ id }) =>
                canCurate || !["people", "review", "collection"].includes(id),
            )
            .map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                className={`nav-item nav-${id}${view === id ? " active" : ""}`}
                aria-current={
                  view === id
                    ? "page"
                    : undefined
                }
                onClick={() => {
                  setView(id);
                  if (id === "library") reset();
                  if (id === "atlas") setAtlasView("collaborators");
                  setError("");
                }}
              >
                <Icon
                  size={20}
                  weight={
                    view === id
                      ? "fill"
                      : "regular"
                  }
                />
                <span>{label}</span>
              </button>
            ))}
        </nav>
        <div className="sidebar-bottom">
          <button
            aria-label={dark ? "Use light theme" : "Use dark theme"}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
      </aside>
      <div className="workspace">
        <main id="main" className="main-content">
          {error && (
            <div role="alert" className="error-banner">
              {error}
              <button aria-label="Dismiss error" onClick={() => setError("")}>
                <X />
              </button>
            </div>
          )}
          {view === "library" && (
            <>
              <section className="library-section">
                <div className="section-heading">
                  <h1 className="view-title">
                    Library{" "}
                    {!searchIncomplete && <span>{fmt(total)}</span>}
                  </h1>
                  {pageActions()}
                </div>
                <form
                  className="search-bar"
                  onSubmit={(e) => {
                    e.preventDefault();
                    runSemantic(
                      query,
                      {},
                      searchMode,
                      refining ? researchResult?.planRef : undefined,
                    );
                  }}
                >
                  <MagnifyingGlass size={21} />
                  <Input
                    ref={searchInput}
                    aria-label="Search papers"
                    placeholder="Search papers"
                    value={query}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (!value.trim()) clearSearch();
                      else setQuery(value);
                    }}
                  />
                  {(query || semantic) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="search-clear"
                      aria-label="Clear search"
                      onClick={() => {
                        clearSearch();
                        searchInput.current?.focus();
                      }}
                    >
                      <X />
                    </Button>
                  )}
                  <select
                    aria-label="Search method"
                    value={searchMode}
                    onChange={(e) =>
                      setSearchMode(e.target.value as "research" | "literal")
                    }
                  >
                    <option value="research">Natural language</option>
                    <option value="literal">Exact words</option>
                  </select>
                  <Button
                    type="submit"
                    variant="ghost"
                    disabled={
                      query.trim().length < 2 ||
                      (loading && query === submittedQuery)
                    }
                  >
                    <MagnifyingGlass /> Search
                  </Button>
                </form>
                {status && !status.ai.semanticReady ? (
                  <p className="muted semantic-status-note">
                    Topic search is unavailable until its abstract index is
                    built; author, year, DOI and PMID searches work.
                  </p>
                ) : null}
                <div className="filters">
                  <select
                    aria-label="Publication year"
                    value={year}
                    onChange={(e) => {
                      setYear(e.target.value);
                      setOffset(0);
                      setLoading(true);
                    }}
                  >
                    <option value="">All years</option>
                    {status?.years.map((y) => (
                      <option key={y}>{y}</option>
                    ))}
                  </select>
                  <select
                    aria-label="Paper access"
                    value={access}
                    onChange={(e) => {
                      setAccess(e.target.value);
                      setOffset(0);
                      setLoading(true);
                    }}
                  >
                    <option value="">All access</option>
                    <option value="local">Stored locally</option>
                    <option value="open">Open access reported</option>
                  </select>
                  <select
                    aria-label="Review status"
                    value={review}
                    onChange={(e) => {
                      setReview(e.target.value);
                      setOffset(0);
                      setLoading(true);
                    }}
                  >
                    <option value="">Discovery collection</option>
                    <option value="included">Curator included</option>
                  </select>
                  {topic && (
                    <button
                      className="topic-filter"
                      onClick={() => setTopic("")}
                    >
                      {topic}
                      <X size={14} />
                    </button>
                  )}
                  <button className="clear-filters" onClick={reset}>
                    Reset
                  </button>
                  {semantic &&
                    researchResult?.mode === "hybrid" &&
                    !researchResult.plan.sortNewest && (
                      <span className="results-sort">By relevance</span>
                    )}
                </div>
                <AuthorLegend />
                {semantic && query !== submittedQuery && (
                  <p className="search-draft-note muted">
                    Showing results for “{submittedQuery}”.
                  </p>
                )}
                {refining && (
                  <p className="search-draft-note">
                    Refining “{submittedQuery}”.{" "}
                    <button
                      className="text-link"
                      onClick={() => setRefining(false)}
                    >
                      New search
                    </button>
                  </p>
                )}
                {semantic && researchResult && (
                  <SearchPlan
                    result={researchResult}
                    busy={loading}
                    onEdit={editSearch}
                    onResearch={() =>
                      runSemantic(submittedQuery, {}, "research")
                    }
                    onRefine={() => {
                      setRefining(true);
                      setQuery("");
                      searchInput.current?.focus();
                    }}
                  />
                )}
                {!!searchHistory.length && (
                  <details className="search-history">
                    <summary>Search history ({searchHistory.length})</summary>
                    <div>
                      {searchHistory.map((record, i) => (
                        <button
                          key={i}
                          disabled={loading}
                          onClick={() => {
                            const f = record.request.filters;
                            setYear(String(f.year || ""));
                            setAccess(String(f.access || ""));
                            setTopic(String(f.topic || ""));
                            setReview(String(f.review || ""));
                            setNetworkPapers(null);
                            setSelectedAuthorId(null);
                            setRestoredScope({
                              ...(Array.isArray(f.ids) ? { ids: f.ids } : {}),
                              ...(typeof f.author === "string" && f.author
                                ? { author: f.author }
                                : {}),
                            });
                            runSemantic(
                              record.request.query,
                              record.request.edits,
                              record.request.mode,
                            );
                          }}
                        >
                          {record.query}
                          <span className="muted">
                            {new Date(record.executedAt).toLocaleTimeString(
                              [],
                              { hour: "2-digit", minute: "2-digit" },
                            )}{" "}
                            · {record.rankedCount} results
                          </span>
                        </button>
                      ))}
                    </div>
                    <button
                      className="text-link"
                      onClick={() => setSearchHistory([])}
                    >
                      Clear history
                    </button>
                  </details>
                )}
                {(restoredScope.ids || restoredScope.author) && (
                  <p className="info-strip">
                    {restoredScope.ids
                      ? `${restoredScope.ids.length} papers from search history`
                      : "Author from search history"}
                    <button
                      onClick={() => {
                        setRestoredScope({});
                        setOffset(0);
                      }}
                    >
                      Clear
                    </button>
                  </p>
                )}
                {networkPapers && (
                  <div className="info-strip">
                    Papers linked to {selectedName}
                    <button onClick={() => setNetworkPapers(null)}>
                      Clear
                    </button>
                  </div>
                )}
                <div className="paper-list">
                  {(displayed.length > 0 || comparison.length > 0) && (
                    <div
                      className="comparison-bar"
                      aria-label="Paper selection and exports"
                    >
                      <span role="status">
                        {comparison.length ? `${comparison.length} selected` : ""}
                      </span>
                      <button disabled={loading || !displayed.length || comparison.length + displayed.filter((p) => !comparison.some((s) => s.id === p.id)).length > 200}
                        onClick={() => setComparison((current) => [...current, ...displayed.filter((p) => !current.some((s) => s.id === p.id))])}>Select page</button>
                      {comparison.length > 0 && <>
                      <Button variant="outline" size="sm" disabled={Boolean(exportBusy)} onClick={() => exportPapers("ris")}>
                        {exportBusy === "ris" ? "Preparing…" : "EndNote (.ris)"}
                      </Button>
                      <Button variant="outline" size="sm" disabled={Boolean(exportBusy)} onClick={() => exportPapers("pdf")}>
                        {exportBusy === "pdf" ? "Typesetting…" : "Download PDF"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={comparison.length < 2 || comparison.length > 5}
                        title="Compare two to five selected papers"
                        onClick={comparePapers}
                      >
                        Compare papers
                      </Button>
                      <button onClick={() => setComparison([])}>Clear</button>
                      </>}
                      {comparison.length === 200 && <span>200-paper export limit</span>}
                    </div>
                  )}
                  {loading ? (
                    Array.from({ length: 4 }, (_, i) => (
                      <div className="paper-loading" key={i}>
                        <Skeleton className="h-5 w-4/5" />
                        <Skeleton className="h-4 w-3/5" />
                        <Skeleton className="h-4 w-full" />
                      </div>
                    ))
                  ) : displayed.length ? (
                    displayed.map((p) => (
                      <article className="paper-row" key={p.id}>
                        <div className="paper-content">
                          <div className="paper-meta">
                            {p.journal && <span className="paper-journal">{p.journal}</span>}
                            <span>{p.published || p.year}</span>
                            {p.files.length ||
                            p.versions?.some((v) => v.has_local) ? (
                              <Badge variant="outline" className="local-badge">
                                Local full text
                              </Badge>
                            ) : p.oa ? (
                              <Badge variant="outline">
                                Open access reported
                              </Badge>
                            ) : null}
                            {p.type === "preprint" && (
                              <Badge variant="outline">Preprint</Badge>
                            )}
                          </div>
                          <button
                            className="paper-title"
                            onClick={() => openPaper(p.id)}
                          >
                            {p.title}
                          </button>
                          <p className="paper-authors">
                            <AuthorNames authors={p.authors} />
                          </p>
                          <p className="paper-excerpt">
                            {p.abstract || "No abstract."}
                          </p>
                          {p.matchReason && (
                            <details className="paper-match-reason">
                              <summary>Why this matched</summary>
                              <p>{p.matchReason.text}</p>
                              <span className="muted">
                                {p.matchReason.source === "authors"
                                  ? "Printed authors"
                                  : p.matchReason.source === "abstract"
                                    ? "Abstract"
                                    : p.matchReason.source === "title"
                                      ? "Title"
                                      : "Source identifier"}
                                {p.matchReason.sourceWorkId &&
                                p.matchReason.sourceWorkId !== p.id
                                  ? " · linked version"
                                  : ""}
                              </span>
                            </details>
                          )}
                        </div>
                        <div className="paper-tools">
                          <label className="compare-selector">
                            <input
                              type="checkbox"
                              aria-label={`Select ${p.title}`}
                              checked={comparison.some(
                                (item) => item.id === p.id,
                              )}
                              disabled={
                                comparison.length >= 200 &&
                                !comparison.some((item) => item.id === p.id)
                              }
                              onChange={() =>
                                setComparison((current) =>
                                  current.some((item) => item.id === p.id)
                                    ? current.filter((item) => item.id !== p.id)
                                    : current.length < 200
                                      ? [...current, p]
                                      : current,
                                )
                              }
                            />
                          </label>
                        </div>
                      </article>
                    ))
                  ) : searchIncomplete ? (
                    <div className="empty-state">
                      <BookBookmark size={36} weight="light" />
                      <h3>
                        {researchResult?.status === "clarification"
                          ? "A search choice is needed"
                          : "Search could not complete"}
                      </h3>
                      <p>
                        {researchResult?.status === "clarification"
                          ? "Resolve the choice above to search the collection."
                          : "Review the message above and edit your search. No result count is available."}
                      </p>
                    </div>
                  ) : (
                    <div className="empty-state">
                      <BookBookmark size={36} weight="light" />
                      <h3>No papers in this view</h3>
                      <Button variant="outline" onClick={reset}>
                        Clear filters
                      </Button>
                    </div>
                  )}
                </div>
                <LibraryPagination offset={offset} pageSize={pageSize} total={total} loading={loading}
                  label={searchIncomplete
                      ? "Search incomplete"
                      : total
                        ? `${offset + 1}–${Math.min(offset + pageSize, total)} of ${fmt(total)}${semantic && researchResult?.capped ? " top-ranked results" : ""}`
                        : "0 results"}
                  onPage={(next) => { if (next !== offset) { setLoading(true); setOffset(next); } }}
                  onPageSize={(size) => { setLoading(true); setPageSize(size); setOffset(0); }} />
              </section>
            </>
          )}
          {view === "atlas" && (
            <>
              <section className="page-intro compact">
                <h1>Research atlas</h1>
                {pageActions()}
              </section>
              <Tabs
                value={atlasView}
                onValueChange={setAtlasView}
                className="atlas-views"
              >
                <TabsList aria-label="Research atlas views">
                  <TabsTrigger value="collaborators">
                    Collaborator map
                  </TabsTrigger>
                  <TabsTrigger
                    value="coauthors"
                    onPointerEnter={() => void loadCoauthorNetwork()}
                    onFocus={() => void loadCoauthorNetwork()}
                  >
                    Coauthor network
                  </TabsTrigger>
                </TabsList>
                <TabsContent value="collaborators">
                  <Suspense fallback={<p className="muted">Loading map…</p>}>
                    <CollaboratorMap onOpen={openPaper} />
                  </Suspense>
                </TabsContent>
                <TabsContent value="coauthors">
                  <div className="atlas-toolbar">
                    <select
                      value={year}
                      onChange={(e) => setYear(e.target.value)}
                      aria-label="Atlas year"
                    >
                      <option value="">All collected years</option>
                      {status?.years.map((y) => (
                        <option key={y}>{y}</option>
                      ))}
                    </select>
                    <select
                      value={review}
                      onChange={(e) => setReview(e.target.value)}
                      aria-label="Atlas corpus"
                    >
                      <option value="">Discovery candidates</option>
                      <option value="included">Curator included</option>
                    </select>
                    <span>{fmt(analytics?.papers)} papers</span>
                  </div>
                  <section className="network-section">
                    <div className="section-heading">
                      <div>
                        <h2>Coauthor connections</h2>
                      </div>
                      <span className="muted">
                        Verified identities · partial coverage
                      </span>
                    </div>
                    <AuthorLegend />
                    <Suspense
                      fallback={
                        <div className="network-canvas">
                          <p className="muted empty-state">Loading network…</p>
                        </div>
                      }
                    >
                      <CoauthorNetwork
                        analytics={analytics}
                        filters={{ year, topic, review }}
                        onOpen={openPaper}
                        onSelect={(a) => {
                          setNetworkPapers(a.workIds);
                          setSelectedAuthorId(a.id);
                          setSelectedName(a.label);
                        }}
                      />
                    </Suspense>
                    {networkPapers && (
                      <div className="graph-selection">
                        <strong>{selectedName}</strong>
                        <span>{networkPapers.length} linked papers</span>
                        <Button
                          size="sm"
                          onClick={() => {
                            setView("library");
                            setOffset(0);
                          }}
                        >
                          View papers
                          <ArrowRight />
                        </Button>
                        <button
                          aria-label="Clear author selection"
                          onClick={() => {
                            setNetworkPapers(null);
                            setSelectedAuthorId(null);
                            setSelectedName("");
                          }}
                        >
                          <X />
                        </button>
                      </div>
                    )}
                    <details className="method-note">
                      <summary>Graph coverage</summary>
                      <p className="chart-note">
                        {analytics?.method.network}{" "}
                        {analytics?.method.consortiumOmitted || 0} papers with
                        more than 30 authors count toward totals but draw no
                        links.
                      </p>
                    </details>
                  </section>
                  <div className="analysis-grid">
                    <section>
                      <h2>Publication years</h2>
                      <p className="muted">
                        Counts describe this bounded sample, not institutional
                        output.
                      </p>
                      <Suspense fallback={null}>
                        <PublicationYears years={analytics?.years} />
                      </Suspense>
                    </section>
                  </div>
                </TabsContent>
              </Tabs>
            </>
          )}
          {view === "people" && canCurate && (
            <>
              <section className="page-intro compact">
                <h1>People & labs</h1>
                {pageActions()}
              </section>
              <div className="people-summary">
                <span>
                  <strong>{fmt(status?.counts.current)}</strong> current in
                  source
                </span>
                <span>
                  <strong>{fmt(status?.counts.dirAlumni)}</strong> DIR alumni
                </span>
                <span>
                  <strong>{fmt(status?.counts.otherAlumni)}</strong> other
                  alumni
                </span>
                <span>
                  <strong>{fmt(status?.counts.unresolved)}</strong> status
                  unresolved
                </span>
              </div>
              <div className="search-bar">
                <MagnifyingGlass size={21} />
                <Input
                  aria-label="Search people"
                  placeholder="Search people"
                  value={personQuery}
                  onChange={(e) => setPersonQuery(e.target.value)}
                />
                <select
                  aria-label="Directory status"
                  value={personStatus}
                  onChange={(e) => setPersonStatus(e.target.value)}
                >
                  <option value="all">All statuses</option>
                  <option value="current">Current in source</option>
                  <option value="alumni">Confirmed alumni</option>
                  <option value="dir_alumni">DIR alumni</option>
                  <option value="other_alumni">Other alumni</option>
                  <option value="unresolved">Unresolved</option>
                </select>
              </div>
              <details className="method-note">
                <summary>
                  Directory snapshot ·{" "}
                  {status?.directory?.asOf || "not imported"}
                </summary>
                <p className="chart-note">
                  Current status is source-derived. Paper matches are
                  candidates, not verified authorships. Up to 300 identities are
                  shown; search to narrow. DIR alumni is a permanent history
                  flag and can overlap current status.
                </p>
              </details>
              <div className="people-grid">
                {people.map((p) => (
                  <button
                    className="person-card"
                    key={p.id}
                    onClick={() => openPerson(p.id)}
                  >
                    <span>
                      <strong>{p.name}</strong>
                      <small>{roleLabel(p.role)}</small>
                      {p.current_ic && (
                        <span className="person-lab">{p.current_ic}</span>
                      )}
                      {p.lab_name && (
                        <span className="person-lab">{p.lab_name}</span>
                      )}
                      <span className="person-tags">
                        {(p.status !== "current" || p.dir_alum === 1) && (
                          <span>
                            {p.dir_alum === 1
                              ? "DIR alum"
                              : p.status === "alumni"
                                ? p.alumni_group === "dir"
                                  ? "DIR alum"
                                  : "Other alum"
                                : "Unresolved status"}
                          </span>
                        )}
                        <small>{p.candidate_papers} candidate papers</small>
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
          {view === "highlights" && <Highlights2026 />}
          {view === "publications" && (
            <>
              <section className="page-intro compact">
                <h1>Recent publications</h1>
                {pageActions()}
              </section>
              <section className="publication-controls">
                <label>Period
                  <select aria-label="Publication period" value={publicationPeriod} onChange={(e) => { setPublicationPeriod(e.target.value as "month" | "week" | "year"); setPublicationOffset(0); }}>
                    <option value="month">Monthly</option><option value="week">Weekly</option><option value="year">Yearly</option>
                  </select>
                </label>
                <label>
                  {publicationPeriod === "year" ? "Year" : publicationPeriod === "week" ? "Week of" : "Month"}
                  <Input
                    aria-label={publicationPeriod === "year" ? "Publication year" : publicationPeriod === "week" ? "Publication week" : "Publication month"}
                    type={publicationPeriod === "year" ? "number" : publicationPeriod === "week" ? "date" : "month"}
                    min={publicationPeriod === "year" ? 1000 : undefined}
                    max={publicationPeriod === "year" ? 9998 : undefined}
                    value={publicationPeriod === "year" ? publicationYear : publicationPeriod === "week" ? publicationWeek : publicationMonth}
                    onChange={(e) => {
                      if (publicationPeriod === "year") { setPublicationYear(e.target.value); setPublicationOffset(0); return; }
                      if (!e.target.value) return;
                      if (publicationPeriod === "week") setPublicationWeek(currentWeek(e.target.value));
                      else setPublicationMonth(e.target.value);
                      setPublicationOffset(0);
                    }}
                  />
                </label>
                <label>
                  Date basis
                  <select
                    aria-label="Publication date basis"
                    value={publicationBasis}
                    onChange={(e) => {
                      setPublicationBasis(e.target.value);
                      setPublicationOffset(0);
                    }}
                  >
                    <option value="publication">Published in this {publicationPeriod}</option>
                    <option value="discovery">Discovered in this {publicationPeriod}</option>
                  </select>
                </label>
              </section>
              {status?.dailyRefresh?.failures?.length ? (
                <p className="chart-note">
                  Needs attention:{" "}
                  {status.dailyRefresh.failures
                    .map((f) => `${f.source}: ${f.error}`)
                    .join(" · ")}
                  .
                </p>
              ) : null}
              <div className="publication-actions">
                {(publicationPeriod === "year" ? ["docx"] as const : ["pdf", "docx", "csv"] as const).map((format) => (
                  <Button
                    key={format}
                    variant="outline"
                    size="sm"
                    disabled={Boolean(exportBusy) || (publicationPeriod === "year" && (!/^[1-9]\d{3}$/.test(publicationYear) || publicationYear === "9999"))}
                    onClick={async () => {
                      setExportBusy(format);
                      try { await download(
                        "publications/export?" +
                          new URLSearchParams({
                            month: publicationMonth,
                            period: publicationPeriod,
                            year: publicationYear,
                            week: publicationWeek,
                            basis: publicationBasis,
                            format,
                          }),
                        `nichd-publications-${publicationPeriod === "year" ? "year-" + publicationYear : publicationPeriod === "week" ? "week-" + publicationWeek : publicationMonth}-${publicationBasis}.${format}`,
                      ); } catch (e) { setError((e as Error).message); } finally { setExportBusy(""); }
                    }}
                  >
                    {exportBusy === format ? format === "pdf" ? "Typesetting…" : "Preparing…" : format === "pdf" ? "Download PDF" : format === "docx" ? "Download Word" : "Export CSV"}
                  </Button>
                ))}
              </div>
              {!publicationReady && !error && <p role="status" className="chart-note">Loading publications…</p>}
              {publicationReady && publicationReport && (
                <>
                  <p className="chart-note">{publicationReport.label} · {fmt(publicationReport.total)} {publicationReport.total === 1 ? "publication" : "publications"}</p>
                  {publicationReport.rows.map((row) => (
                    <article
                      className="paper-row publication-row"
                      key={row.paperId}
                    >
                      <div className="paper-main">
                        <p className="paper-meta">
                          {[row.journal, row.published].filter(Boolean).join(" · ")}
                          {row.stage !== "publication" && (
                            <span>
                              {" · "}
                              {row.stage === "later_version"
                                ? "Later publication version"
                                : row.stage === "preprint"
                                  ? "Preprint · not peer reviewed"
                                  : "Publication"}
                            </span>
                          )}
                        </p>
                        <button
                          className="paper-title"
                          onClick={() => openPaper(row.id)}
                        >
                          {row.title}
                        </button>
                        <p className="publication-authors">
                          <AuthorNames authors={row.authors} />
                        </p>
                      </div>
                    </article>
                  ))}
                  {!publicationReport.total && (
                    <div className="empty-state">
                      <CalendarBlank size={32} />
                      <p>No publications in this {publicationPeriod}.</p>
                    </div>
                  )}
                  <div className="pagination">
                    <span>
                      {publicationReport.total ? publicationOffset + 1 : 0}–
                      {Math.min(
                        publicationOffset + PUBLICATION_PAGE_SIZE,
                        publicationReport.total,
                      )}{" "}
                      of {fmt(publicationReport.total)}
                    </span>
                    <div>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!publicationOffset}
                        onClick={() =>
                          setPublicationOffset((v) =>
                            Math.max(0, v - PUBLICATION_PAGE_SIZE),
                          )
                        }
                      >
                        Previous
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={
                          publicationOffset + PUBLICATION_PAGE_SIZE >=
                          publicationReport.total
                        }
                        onClick={() =>
                          setPublicationOffset((v) => v + PUBLICATION_PAGE_SIZE)
                        }
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                  <details className="publication-scope"><summary>Scope and date coverage</summary><p>{publicationReport.note}</p></details>
                </>
              )}
            </>
          )}
          {view === "review" && canCurate && (
            <>
              <section className="page-intro compact">
                <h1>Review</h1>
                {pageActions()}
              </section>
              <DirectoryReviewQueue />
              <IdentityReviewQueue onReviewed={() => setReload((v) => v + 1)} />
              <section
                className="review-queue"
                aria-label="Unresolved paper pairs"
              >
                <h2>
                  Paper versions{" "}
                  <span className="view-count">
                    {fmt(status?.counts.duplicateReview)}
                  </span>
                </h2>
                {duplicates?.map((pair) => (
                  <DuplicateReview
                    key={pair.left_id + pair.right_id}
                    pair={pair}
                    canCurate={!!status?.access?.canCurate}
                    onReviewed={() => setReload((v) => v + 1)}
                    renderAuthors={(authors) => (
                      <AuthorNames authors={authors} />
                    )}
                  />
                ))}
                {duplicates === null && <Skeleton className="h-24 w-full" />}
                {duplicates?.length === 0 && (
                  <p className="muted">No pending duplicate pairs.</p>
                )}
              </section>
            </>
          )}
          {view === "collection" && canCurate && (
            <CollectionOverview
              status={status}
              onError={setError}
              actions={pageActions()}
            />
          )}
        </main>
      </div>
      <Dialog
        open={!!detail}
        onOpenChange={(v) => {
          if (!v) setDetail(null);
        }}
      >
        <DialogContent className="reader-dialog">
          <DialogHeader>
            <div className="reader-kicker">
              {detail?.review_status !== "candidate" && (
                <Badge variant="outline">{detail?.review_status}</Badge>
              )}
              <span>
                {[detail?.journal, detail?.published]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
            <DialogTitle className="reader-title">{detail?.title}</DialogTitle>
            <DialogDescription>
              {detail ? <AuthorNames authors={detail.authors} /> : null}
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <>
              <div className="reader-actions">
                {answer && !aiOpen && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setDetail(null);
                      setAiOpen(true);
                    }}
                  >
                    <ArrowLeft />
                    Back to answer
                  </Button>
                )}
                <Button size="sm" onClick={() => ask(detail.id)}>
                  <Sparkle />
                  Ask this paper
                </Button>
                {(detail.doi || detail.pmid) && (
                  <Button variant="outline" size="sm" asChild>
                    <a
                      href={
                        detail.doi
                          ? `https://doi.org/${detail.doi}`
                          : `https://pubmed.ncbi.nlm.nih.gov/${detail.pmid}/`
                      }
                      target="_blank"
                      rel="noreferrer"
                    >
                      Source
                      <ArrowSquareOut />
                    </a>
                  </Button>
                )}
                {detail.files.map((f) => (
                  <Button
                    key={f.id}
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      download(
                        "files/" + encodeURIComponent(f.id),
                        `${detail.id}.${f.media_type === "application/pdf" ? "pdf" : "xml"}`,
                      ).catch((e) => setError(e.message))
                    }
                  >
                    <ArrowDown />
                    {/accepted manuscript|author manuscript/i.test(f.version)
                      ? `Accepted manuscript ${f.media_type === "application/pdf" ? "PDF" : "XML"}`
                      : f.media_type === "application/pdf" ? "PDF" : "Source XML"}
                  </Button>
                ))}
              </div>
              {(detail.versions?.length || 0) > 1 ? (
                <details className="version-list">
                  <summary>{detail.versions?.length} versions</summary>
                  {detail.versions?.map((v) => (
                    <button
                      key={v.id}
                      disabled={v.id === detail.id}
                      onClick={() => openPaper(v.id)}
                    >
                      {v.type} · {v.journal || "Source not recorded"} ·{" "}
                      {v.published} {v.has_local ? "· Local full text" : ""} ·{" "}
                      {v.title}
                    </button>
                  ))}
                </details>
              ) : null}
              <Tabs defaultValue="abstract">
                <TabsList>
                  <TabsTrigger value="abstract">Abstract</TabsTrigger>
                  <TabsTrigger value="fulltext">
                    Local full text{" "}
                    {detail.files.length > 0 && <Check size={14} />}
                  </TabsTrigger>
                  <TabsTrigger value="evidence">Evidence</TabsTrigger>
                </TabsList>
                <TabsContent value="abstract">
                  <div className="reading-text">
                    <p>{detail.abstract || "No abstract."}</p>
                  </div>
                </TabsContent>
                <TabsContent value="fulltext">
                  <div className="reading-text">
                    {detail.passages.filter((p) => p.source === "fulltext")
                      .length ? (
                      <>
                        <p className="reading-license">
                          Stored repository text · {detail.files[0]?.license}
                        </p>
                        {detail.passages
                          .filter((p) => p.source === "fulltext")
                          .map((p) => (
                            <p id={p.id} key={p.id}>
                              {p.text}
                            </p>
                          ))}
                      </>
                    ) : (
                      <div className="empty-state">
                        <FileText size={32} />
                        <h3>No local full text</h3>
                        <p>
                          Stored only from permitted sources with a verified
                          license.
                        </p>
                      </div>
                    )}
                  </div>
                </TabsContent>
                <TabsContent value="evidence">
                  <div className="evidence">
                    <h3>Source observations</h3>
                    {detail.observations.map((o, i) => (
                      <div className="evidence-row" key={i}>
                        <strong>
                          {sourceLabel(o.source)} · {o.source_id}
                        </strong>
                        <small>{o.observed_at}</small>
                        <p>{o.query}</p>
                      </div>
                    ))}
                    <h3>Candidate identity matches</h3>
                    {detail.matches.length ? (
                      detail.matches.map((m, i) => (
                        <div key={i}>
                          <strong>{m.name}</strong> · {m.status}
                          <small className="block muted">{m.basis}</small>
                          {status?.access?.canCurate &&
                            m.positions?.map((position) => (
                              <form
                                className="identity-review-form"
                                key={position}
                                onSubmit={async (e) => {
                                  e.preventDefault();
                                  const submitter = (
                                    e.nativeEvent as SubmitEvent
                                  ).submitter as HTMLButtonElement;
                                  const form = new FormData(e.currentTarget);
                                  try {
                                    await api(
                                      `works/${detail.id}/authors/${position}/identity`,
                                      {
                                        personId: m.person_id,
                                        fingerprint:
                                          detail.identityFingerprints?.[
                                            position
                                          ],
                                        sourceHash:
                                          detail.identitySourceHashes?.[
                                            position
                                          ],
                                        decision:
                                          submitter?.value || "verified",
                                        basis: String(form.get("basis")),
                                      },
                                    );
                                    await openPaper(detail.id);
                                    setReload((v) => v + 1);
                                  } catch (error) {
                                    setError((error as Error).message);
                                  }
                                }}
                              >
                                <small>
                                  Author {position + 1}:{" "}
                                  {detail.authors[position]?.name} → {m.name}
                                </small>
                                <Input
                                  name="basis"
                                  required
                                  minLength={12}
                                  aria-label={`Identity evidence for ${m.name}`}
                                  placeholder="ORCID, NIH contact or reviewed profile evidence — not name alone"
                                  disabled={!status?.access?.canCurate}
                                />
                                <div>
                                  <Button
                                    type="submit"
                                    size="sm"
                                    name="decision"
                                    value="verified"
                                    disabled={!status?.access?.canCurate}
                                  >
                                    Verify identity
                                  </Button>{" "}
                                  <Button
                                    type="submit"
                                    size="sm"
                                    name="decision"
                                    value="rejected"
                                    variant="outline"
                                    disabled={!status?.access?.canCurate}
                                  >
                                    Different person
                                  </Button>
                                </div>
                              </form>
                            ))}
                        </div>
                      ))
                    ) : (
                      <p>
                        No exact full-name candidates. Initials are not
                        automatically resolved.
                      </p>
                    )}
                    {status?.access?.canCurate && (
                      <>
                        <h3>Curator inclusion</h3>
                        <p>
                          This changes the paper’s collection status. It does
                          not verify individual author matches.
                        </p>
                        <div className="reader-actions">
                          <Button
                            size="sm"
                            onClick={() => reviewPaper(detail.id, "included")}
                          >
                            Include paper
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => reviewPaper(detail.id, "candidate")}
                          >
                            Keep as candidate
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => reviewPaper(detail.id, "excluded")}
                          >
                            Exclude
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                </TabsContent>
              </Tabs>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={curatorOpen} onOpenChange={setCuratorOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Curator access</DialogTitle>
            <DialogDescription>Enter the curator token.</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              sessionStorage.setItem("nichd-access-token", token);
              try {
                await api("auth/curator", {});
                setCuratorOpen(false);
                setReload((v) => v + 1);
              } catch {
                sessionStorage.removeItem("nichd-access-token");
                setCuratorError("Curator token was not recognized.");
              }
            }}
          >
            <Input
              aria-label="Curator token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button type="submit">Enter curator mode</Button>
          </form>
          {curatorError ? <p role="alert">{curatorError}</p> : null}
        </DialogContent>
      </Dialog>
      <Dialog open={aiOpen} onOpenChange={setAiOpen}>
        <DialogContent className="assistant-dialog research-workspace">
          <DialogHeader>
            <DialogTitle>
              {aiSelection.length
                ? "Compare papers"
                : aiWork
                  ? "Read with AI"
                  : "Ask the collection"}
            </DialogTitle>
            <DialogDescription>{aiScope}</DialogDescription>
          </DialogHeader>
          {!!aiSelection.length && (
            <ol className="research-selection" aria-label="Selected papers">
              {aiSelection.map((paper) => (
                <li key={paper.id}>
                  <span>{paper.title}</span>
                  <small>
                    {paper.year}
                    {paper.type === "preprint" ? " · Preprint" : ""}
                  </small>
                </li>
              ))}
            </ol>
          )}
          {status?.access?.canUseAI === false ? (
            <div className="ai-pending">
              <h3>AI tools require curator access.</h3>
              <p>
                Reading and keyword search remain available. The restricted
                pilot reserves paid AI actions for curators.
              </p>
            </div>
          ) : !status?.ai.enabled || !status.ai.configured ? (
            <div className="ai-pending">
              <span className="ai-orb">
                <Sparkle size={32} weight="light" />
              </span>
              <h3>AI is not configured</h3>
            </div>
          ) : (
            <>
              {!aiWork && !aiSelection.length && !answer && !question && (
                <div className="prompt-examples">
                  {promptExamples.map((p) => (
                    <button
                      disabled={aiBusy}
                      key={p}
                      onClick={() => {
                        setQuestion(p);
                        setAnswer(null);
                        questionInput.current?.focus();
                      }}
                    >
                      {p}
                      <ArrowRight />
                    </button>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runAI();
                }}
              >
                <label htmlFor="ai-question" className="sr-only">
                  Your research question
                </label>
                <textarea
                  ref={questionInput}
                  id="ai-question"
                  value={question}
                  disabled={aiBusy}
                  onChange={(e) => {
                    setQuestion(e.target.value);
                    setAnswer(null);
                    setAiError("");
                  }}
                  placeholder="Ask about the evidence…"
                  maxLength={1500}
                />
                <div className="reader-actions">
                  <Button disabled={aiBusy || question.trim().length < 2}>
                    {aiBusy ? <CircleNotch className="spin" /> : <Sparkle />}
                    {aiSelection.length ? "Compare" : "Ask"}
                  </Button>
                  {aiWork && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={aiBusy}
                      onClick={() => runAI("summary")}
                    >
                      Summarize this paper
                    </Button>
                  )}
                </div>
              </form>
              {aiBusy && (
                <div
                  className="research-loading"
                  role="status"
                  aria-live="polite"
                >
                  <p>Reading the selected evidence…</p>
                  <Skeleton className="h-4 w-4/5" />
                  <Skeleton className="h-4 w-3/5" />
                </div>
              )}
              <details className="method-note">
                <summary>Retrieval method</summary>
                <p className="chart-note">
                  Collection questions search the displayed scope and quote
                  excerpts from up to five papers. Paper questions and
                  comparisons use only the selected papers. Missing evidence
                  stays a gap.
                </p>
              </details>
            </>
          )}
          {(aiError || answer) && (
            <div ref={aiResponse}>
              {aiError && (
                <p role="alert" className="error-banner">
                  {aiError}
                </p>
              )}
              {answer && (
                <>
                  {answer.clarification && (
                    <div
                      className="search-name-choices"
                      aria-label="Choose an author"
                    >
                      {answer.clarification.choices.map((name) => (
                        <Button
                          key={name}
                          variant="outline"
                          onClick={() => {
                            setQuestion(`author:"${name}"`);
                            setAnswer(null);
                          }}
                        >
                          {name}
                        </Button>
                      ))}
                    </div>
                  )}
                  <Answer
                    result={answer}
                    onOpen={(id) => {
                      setAiOpen(false);
                      void openPaper(id);
                    }}
                  />
                </>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={canCurate && !!person}
        onOpenChange={(v) => {
          if (!v) setPerson(null);
        }}
      >
        <DialogContent className="profile-dialog">
          <DialogHeader>
            <DialogTitle>{person?.name}</DialogTitle>
            <DialogDescription>
              {roleLabel(person?.role || "")} · {person?.status}{" "}
              {person?.dir_alum === 1
                ? "· DIR alum"
                : person?.status === "alumni"
                  ? person.alumni_group === "dir"
                    ? "DIR alum"
                    : "Other alum"
                  : ""}{" "}
              · directory snapshot {person?.source_date}
            </DialogDescription>
          </DialogHeader>
          {person?.current_ic && <p className="muted">{person.current_ic}</p>}
          <h3>Lab relationship observations</h3>
          <p className="muted">
            These are source relationship dates, not verified employment or
            service dates.
          </p>
          {person?.memberships?.map((m) => (
            <div className="evidence-row" key={m.id}>
              <strong>{m.name}</strong>
              <small>
                {m.observed_from} —{" "}
                {m.observed_to || "no closing date in source"}
              </small>
              <p>{m.basis}</p>
            </div>
          ))}
          <h3>Candidate publications</h3>
          {person?.papers?.length ? (
            person.papers.map((p) => (
              <button
                className="profile-paper"
                key={p.id}
                onClick={() => {
                  setPerson(null);
                  void openPaper(p.id);
                }}
              >
                {p.title}
                <ArrowSquareOut />
              </button>
            ))
          ) : (
            <p>
              No exact full-name matches in this bounded collection. This is not
              evidence of no publications.
            </p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
