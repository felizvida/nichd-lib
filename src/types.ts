export type SearchEdits = {
  authorMode?: "all" | "any";
  authors?: string[];
  excludedAuthors?: string[];
  preferJoint?: boolean;
  topic?: string;
  yearFrom?: number | null;
  yearTo?: number | null;
  yearSource?: "query" | "filter";
  recency?: "newest" | "five-years";
  scientificMode?: "topic";
  authorGroups?: string[];
  excludedAuthorGroups?: string[];
  authorGroupMode?: "all" | "any";
  authorDirectoryStatus?: "" | "current" | "alumni";
};
export type SearchReceipt = {
  acceptedPlan: unknown;
  query: string;
  contextQuery?: string;
  version: string;
  interpretation: string;
  executedAt: string;
  candidateCount: number;
  rankedCount: number;
  capped: boolean;
  pagePaperIds: string[];
  pageHash: string;
  sourceRevision: unknown;
  sourceRevisionKind: string;
  request: {
    query: string;
    mode: "research" | "literal";
    filters: Record<string, string | string[]>;
    edits: SearchEdits;
  };
};
export type ResearchSearchResult = {
  version: string;
  mode: "metadata" | "hybrid" | "literal";
  status?: "ready" | "clarification" | "unavailable";
  message?: string;
  reason?: "metadata_updating";
  planRef?: string;
  receipt?: SearchReceipt;
  diagnostics?: {
    label: string;
    count: number;
    edits?: SearchEdits;
    clearYear?: boolean;
    clearAccess?: boolean;
  }[];
  total: number;
  candidateCount: number;
  indexedCount: number;
  unindexedCount: number;
  capped: boolean;
  offset: number;
  limit: number;
  items: Paper[];
  plan: {
    query: string;
    authors: { name: string; keys: string[] }[];
    authorMode?: "all" | "any";
    excludedAuthors?: { name: string; keys: string[] }[];
    preferJoint?: boolean;
    sortNewest?: boolean;
    interpretation?: string;
    authorGroups?: string[];
    excludedAuthorGroups?: string[];
    authorGroupMode?: "all" | "any";
    authorDirectoryStatus?: "" | "current" | "alumni";
    authorGroupOptions?: { key: string; label: string }[];
    contextQuery?: string;
    provenance?: unknown[];
    topic: string;
    yearFrom: number | null;
    yearTo: number | null;
    identifiers: { kind: string; value: string }[];
    warnings: string[];
    clarification: {
      kind?: string;
      message: string;
      choices: string[];
      more: number;
      options?: { label: string; edits: SearchEdits }[];
    } | null;
  };
};

export type DuplicatePair = {
  left_id: string;
  right_id: string;
  left_title: string;
  right_title: string;
  basis: string;
  blocker?: string;
  reviewHint?: string;
};
export type VersionComparison = {
  pair: DuplicatePair & { status: string };
  versions: (Paper & {
    publicationKind: string;
    publicationTypes: string[];
    sourceRelations: { kind: string; pmid: string; source: string }[];
  })[];
};
export type Paper = {
  id: string;
  title: string;
  abstract: string;
  journal: string;
  published: string;
  year: number;
  doi: string | null;
  pmid: string | null;
  pmcid: string | null;
  type: string;
  funding?: {
    nichdFunded: boolean;
    evidence: {
      source: string;
      source_id: string;
      award_id: string | null;
      evidence: string;
    }[];
  };
  authors: {
    name: string;
    introduction?: string | null;
    position?: number;
    affiliations?: string[];
    identity?: {
      personId: string | null;
      status: string;
      basis: string;
      role:
        | "pi"
        | "staff_scientist"
        | "trainee"
        | "special_volunteer"
        | "research_support_staff"
        | "administrative_staff"
        | "contractor"
        | "dir_other"
        | "der"
        | "dea"
        | "ncmrr"
        | "nichd_other"
        | "alumni"
        | "dir_alumni"
        | "unknown";
      roleAsOf: string | null;
      personName: string | null;
      dirAlum?: boolean;
      directoryStatus?: string | null;
      currentIC?: string | null;
      latestDirectoryRole?: string | null;
      latestDirectoryGroup?: string | null;
      affiliationReported: boolean;
    };
    nichdEvidence?: {
      kind: "affiliation" | "directory_candidate" | "verified_identity";
      label: string;
      note: string;
    } | null;
  }[];
  topics: string[];
  oa: number;
  review_status: string;
  files: { id: string; media_type: string; license: string; version: string }[];
  sources: string[];
  paperId?: string;
  versions?: {
    id: string;
    title: string;
    type: string;
    journal: string;
    published: string;
    doi: string | null;
    has_local?: number;
  }[];
  score?: number;
  matchReason?: {
    text: string;
    source: string;
    sourceWorkId?: string;
    start?: number;
    end?: number;
    sourceHash?: string;
  } | null;
};
export type Passage = {
  id: string;
  work_id: string;
  position: number;
  text: string;
  source: string;
};
export type AIResult = {
  task?: "answer" | "summary" | "compare";
  answer?: string;
  summary?: string;
  insufficient_evidence?: boolean;
  evidenceVersion?: string;
  statements?: {
    id: string;
    text: string;
    category: string;
    span_ids: string[];
  }[];
  papers?: {
    id: string;
    title: string;
    year: number;
    type: string;
    evidenceAvailable: boolean;
    cited?: boolean;
  }[];
  clarification?: { message: string; choices: string[]; more: number };
  retrieval?: {
    method: string;
    selected?: number;
    candidateCount?: number;
    rankedCount?: number;
    capped?: boolean;
    unindexedCount?: number;
    warnings?: string[];
  };
  citations: {
    id?: string;
    passage_id: string;
    quote: string;
    workId: string;
    title?: string;
    source?: string;
    start?: number;
    end?: number;
    sourceHash?: string;
  }[];
  sourceScope?: string;
  model?: string;
  methods?: string[];
  limitations?: string[];
  cached?: boolean;
  coverage?: {
    excerptsOnly: boolean;
    selectionMethod: string;
    sectionBasis: string;
    papers: {
      workId: string;
      selectedPassages: number;
      availablePassages: number;
      selectedCharacters: number;
      availableCharacters: number;
      sections: string[];
      omittedSections: string[];
    }[];
  };
};
export type Detail = Paper & {
  identityFingerprints?: string[];
  identitySourceHashes?: string[];
  passages: Passage[];
  observations: {
    source: string;
    source_id: string;
    query: string;
    observed_at: string;
  }[];
  matches: {
    name: string;
    author_name: string;
    person_id: string;
    status: string;
    basis: string;
    positions?: number[];
  }[];
  summaries: AIResult[];
};
export type Person = {
  id: string;
  name: string;
  status: string;
  alumni_group?: "dir" | "other" | null;
  dir_alum?: number;
  current_ic?: string | null;
  role: string;
  is_pi: number;
  is_dir: number;
  source_date: string;
  lab_name?: string;
  candidate_papers: number;
  memberships?: {
    id: string;
    name: string;
    observed_from: string;
    observed_to: string | null;
    basis: string;
  }[];
  papers?: Paper[];
};
export type Status = {
  dailyLastSuccess?: { day: string; finished_at: string } | null;
  dailyRefresh?: {
    status: string;
    day?: string;
    finishedAt?: string;
    newRecords?: number;
    failures?: { source: string; error: string }[];
  } | null;
  dailySchedule?: {
    enabled: boolean;
    timezone: string;
    hour: number;
    mode: string;
  } | null;
  archivePolicy?: { paused: boolean; status: string } | null;
  access?: {
    role: "reader" | "curator";
    canCurate: boolean;
    canUseAI: boolean;
    publicRead?: boolean;
  };
  directory: { asOf: string; count: number } | null;
  counts: {
    papers: number;
    excluded: number;
    people: number;
    current: number;
    alumni: number;
    dirAlumni: number;
    otherAlumni: number;
    unresolved: number;
    local: number;
    included: number;
    pendingMatches: number;
    versions?: number;
    verifiedAuthors?: number;
    unresolvedAuthorships?: number;
    duplicateReview?: number;
  };
  ai: {
    configured: boolean;
    enabled: boolean;
    model: string | null;
    embeddingModel: string;
    embeddingCount: number;
    compatibleEmbeddingCount: number;
    semanticReady: boolean;
    semanticIndex: {
      stage: string;
      schemaVersion: string;
      model: string;
      dimensions: number;
      eligible: number;
      indexed: number;
      remaining: number;
      titleOnly: number;
      stale: number;
      estimatedInputCharacters: number;
      estimatedInputTokens: number;
      estimatedVectorBytes: number;
      estimatedInputUSD: number;
      ready: boolean;
      complete: boolean;
    };
    usedTokens: number;
    abstractEmbeddingTokens: number;
    monthlyTokenLimit: number;
    budget: {
      limitUSD: number;
      estimatedSpentAndReservedUSD: number;
      remainingUSD: number;
    };
  };
  sources: { source: string; lastRun: string; received: number }[];
  years: number[];
  metadataDatabases?: {
    createdAt: string;
    exportId: string;
    files: Record<string, { bytes: number; sha256: string }>;
    counts: { papers: Record<string, number>; authors: Record<string, number> };
  } | null;
  harvest?: {
    scope: string;
    tasks: {
      source: string;
      year: number;
      status: string;
      expected: number | null;
      scanned: number;
      retained: number;
      created: number;
      conflicts: number;
      error: string | null;
      updated_at: string;
    }[];
    years: { year: number; papers: number; preprints: number }[];
    archive: { status: string; papers: number }[];
  };
};

export type PublicationReport = {
  month: string;
  period: "month" | "week" | "year";
  year?: string;
  week: string;
  start: string;
  end: string;
  label: string;
  basis: string;
  cohort: string;
  generatedAt: string;
  total: number;
  offset: number;
  limit: number;
  counts: {
    supported: number;
    review: number;
    included: number;
    all: number;
    withoutPublicationMonth: number;
  };
  note: string;
  rows: {
    id: string;
    paperId: string;
    title: string;
    journal: string;
    published: string;
    discovered: string;
    doi: string | null;
    type: string;
    stage: string;
    funding?: Paper["funding"];
    evidence: string;
    authors: Paper["authors"];
  }[];
  drafts: { id: string; generated_at: string }[];
};
export type Analytics = {
  papers: number;
  focus?: string;
  people?: { id: string; label: string; role: string; count: number }[];
  years: { year: number; count: number }[];
  nodes: {
    dirAlum?: boolean;
    id: string;
    label: string;
    role: string;
    count: number;
    shared?: number;
    workIds: string[];
  }[];
  edges: {
    source: string;
    target: string;
    weight: number;
    workIds: string[];
  }[];
  method: { network: string; consortiumOmitted: number };
};
