import { Fragment, useEffect, useMemo, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  Panel,
  type Node,
  type Edge,
} from "@xyflow/react";
import {
  forceSimulation,
  forceLink,
  forceManyBody,
  forceCenter,
  forceCollide,
  forceX,
  forceY,
} from "d3-force";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import { Network, X } from "@phosphor-icons/react";
import { AUTHOR_ROLE_KEYS, AUTHOR_ROLE_LABELS } from "../lib/author-roles";
import { api } from "../api";
import type { Analytics, Paper } from "../types";
import "@xyflow/react/dist/style.css";

type GraphNode = Analytics["nodes"][number];
type GraphEdge = Analytics["edges"][number];
type Crumb = { id: string; label: string };
type Hover = { kind: "node" | "edge"; id: string } | null;

const ACTIVE_DIR_ROLES = new Set([
  "pi",
  "staff_scientist",
  "trainee",
  "special_volunteer",
  "research_support_staff",
  "administrative_staff",
  "contractor",
  "dir_other",
]);
const isActiveDir = (n: GraphNode) =>
  n.id.startsWith("person:") && ACTIVE_DIR_ROLES.has(n.role) && !n.dirAlum;

type Searchable = NonNullable<Analytics["people"]>[number];
const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

// Typeahead over current DIR identities in the filtered corpus.
function GraphSearch({
  people,
  onPick,
}: {
  people: Searchable[];
  onPick: (p: Searchable) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const matches = useMemo(() => {
    const terms = fold(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    return people
      .map((p) => ({ p, name: fold(p.label) }))
      .filter(({ name }) => terms.every((t) => name.includes(t)))
      .sort(
        (a, b) =>
          Number(b.name.startsWith(terms[0])) -
            Number(a.name.startsWith(terms[0])) ||
          b.p.count - a.p.count ||
          a.p.label.localeCompare(b.p.label),
      )
      .slice(0, 8)
      .map(({ p }) => p);
  }, [people, query]);
  const expanded = open && query.trim().length > 0;
  const pick = (p: Searchable) => {
    onPick(p);
    setQuery("");
    setOpen(false);
  };
  return (
    <div className="graph-search nopan nodrag nowheel">
      <input
        type="search"
        role="combobox"
        aria-label="Find a DIR author"
        aria-expanded={expanded}
        aria-controls="graph-search-list"
        aria-autocomplete="list"
        aria-activedescendant={
          expanded && matches[active] ? `graph-search-${active}` : undefined
        }
        placeholder="Find a DIR author"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.max(0, Math.min(i + 1, matches.length - 1)));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter" && matches[active]) {
            e.preventDefault();
            pick(matches[active]);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      />
      {expanded && (
        <ul id="graph-search-list" role="listbox">
          {matches.length ? (
            matches.map((p, i) => (
              <li
                key={p.id}
                id={`graph-search-${i}`}
                role="option"
                aria-selected={i === active}
                className={
                  AUTHOR_ROLE_KEYS.includes(p.role)
                    ? `nichd-role-${p.role}`
                    : undefined
                }
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(p);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <strong>{p.label}</strong>
                <small>
                  {AUTHOR_ROLE_LABELS[p.role]} · {p.count} paper
                  {p.count === 1 ? "" : "s"}
                </small>
              </li>
            ))
          ) : (
            <li className="graph-search-empty" aria-disabled="true">
              No match among verified DIR authors
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// Loaded only when the Coauthor network tab is opened: React Flow, d3-force
// and Recharts stay out of the Library page's critical path.
export default function CoauthorNetwork({
  analytics,
  filters,
  onSelect,
  onOpen,
}: {
  analytics: Analytics | null;
  filters: Record<string, string>;
  onSelect: (node: GraphNode) => void;
  onOpen: (paperId: string) => void;
}) {
  const filterKey = new URLSearchParams(filters).toString();
  // Graph state is keyed to the filters, so changing a filter returns the
  // graph to its default view without an extra reset pass.
  const [trailState, setTrailState] = useState<{
    key: string;
    items: Crumb[];
  }>({ key: filterKey, items: [] });
  const trail = trailState.key === filterKey ? trailState.items : [];
  const focusId = trail.length ? trail[trail.length - 1].id : null;
  const graphKey = `${filterKey}|${focusId ?? ""}`;
  const [egoState, setEgoState] = useState<{
    key: string;
    data: Analytics;
  } | null>(null);
  const ego = egoState?.key === filterKey ? egoState.data : null;
  const [hover, setHover] = useState<Hover>(null);
  const [pairState, setPairState] = useState<{
    key: string;
    id: string;
    edge: GraphEdge;
  } | null>(null);
  const pair = pairState?.key === graphKey ? pairState : null;
  const pairKey = pair ? `${graphKey}|${pair.edge.source}|${pair.edge.target}` : "";
  const pairIds = pair ? pair.edge.workIds.slice(0, 200).join(",") : "";
  const [pairPapersState, setPairPapersState] = useState<{
    key: string;
    items: Paper[];
    total: number;
    error?: boolean;
  } | null>(null);
  const pairPapers =
    pairPapersState?.key === pairKey ? pairPapersState : null;

  const goTo = (items: Crumb[]) => {
    setTrailState({ key: filterKey, items });
    setHover(null);
    setPairState(null);
  };

  useEffect(() => {
    if (!focusId) return;
    let active = true;
    const query = new URLSearchParams(filterKey);
    query.set("focus", focusId);
    api<Analytics>("analytics?" + query)
      .then((r) => {
        if (r.focus !== focusId) throw new Error("Graph focus unavailable");
        if (active)
          setEgoState({ key: filterKey, data: r });
      })
      .catch(() => {
        if (active)
          setTrailState((s) => ({ ...s, items: s.items.slice(0, -1) }));
      });
    return () => {
      active = false;
    };
  }, [focusId, filterKey]);

  useEffect(() => {
    if (!pairKey) return;
    let active = true;
    api<{ items: Paper[]; total: number }>(
      "works?" + new URLSearchParams({ ids: pairIds, limit: "100" }),
    )
      .then((r) => {
        if (active)
          setPairPapersState({ key: pairKey, items: r.items, total: r.total });
      })
      .catch(() => {
        if (active)
          setPairPapersState({ key: pairKey, items: [], total: 0, error: true });
      });
    return () => {
      active = false;
    };
  }, [pairKey, pairIds]);

  // While the next person's view loads, keep the previous step on screen.
  const loading = !!focusId && ego?.focus !== focusId;
  const shown = !focusId
    ? analytics
    : ego && trail.some((t) => t.id === ego.focus)
      ? ego
      : analytics;
  const labelOf = useMemo(
    () => new Map((shown?.nodes ?? []).map((n) => [n.id, n.label])),
    [shown],
  );

  const graph = useMemo(() => {
    if (!shown) return { nodes: [], edges: [] };
    const centerId = shown.focus;
    type LayoutNode = { id: string; x: number; y: number };
    let coordinates: Map<string, { x: number; y: number }>;
    if (centerId) {
      // Ego layout: focus in the middle, strongest coauthors on the inner ring.
      coordinates = new Map([[centerId, { x: 500, y: 250 }]]);
      const others = shown.nodes.filter((n) => n.id !== centerId);
      const inner = Math.min(10, others.length);
      others.forEach((n, i) => {
        const isInner = i < inner;
        const ring = isInner ? i : i - inner;
        const count = isInner ? inner : others.length - inner;
        const angle =
          (ring / Math.max(1, count)) * Math.PI * 2 -
          Math.PI / 2 +
          (isInner ? 0 : Math.PI / Math.max(1, count));
        coordinates.set(n.id, {
          x: 500 + Math.cos(angle) * (isInner ? 300 : 560),
          y: 250 + Math.sin(angle) * (isInner ? 190 : 340),
        });
      });
    } else {
      const positions: LayoutNode[] = shown.nodes.map((n, i) => ({
        id: n.id,
        x: 120 + (i % 5) * 210,
        y: 60 + Math.floor(i / 5) * 130,
      }));
      const links = shown.edges.map((e) => ({
        source: e.source,
        target: e.target,
      }));
      const simulation = forceSimulation(positions)
        .force(
          "link",
          forceLink<
            LayoutNode,
            { source: string | LayoutNode; target: string | LayoutNode }
          >(links)
            .id((n) => n.id)
            .distance(200)
            .strength(0.15),
        )
        .force("charge", forceManyBody().strength(-350))
        .force("center", forceCenter(500, 250))
        .force("collision", forceCollide(92))
        .force("x", forceX(500).strength(0.03))
        .force("y", forceY(250).strength(0.08));
      simulation.stop();
      simulation.tick(240);
      coordinates = new Map(positions.map((p) => [p.id, p]));
    }
    return {
      nodes: shown.nodes.map((n) => ({
        id: n.id,
        className: `author-role-node${AUTHOR_ROLE_KEYS.includes(n.role) ? ` nichd-role-${n.role}` : ""}${n.id === centerId ? " graph-center" : ""}${isActiveDir(n) && n.id !== centerId ? " graph-expandable" : ""}`,
        position: { x: coordinates.get(n.id)!.x, y: coordinates.get(n.id)!.y },
        data: {
          label: (
            <div>
              <strong>{n.label}</strong>
              <small>
                {AUTHOR_ROLE_LABELS[n.role] || "Pending verification"}
                {n.dirAlum ? " · DIR alum" : ""}
              </small>
              <small>
                {n.count} paper{n.count === 1 ? "" : "s"}
                {n.shared !== undefined ? ` · ${n.shared} shared` : ""}
              </small>
            </div>
          ),
        },
      })) as Node[],
      edges: shown.edges.map((e, i) => ({
        id: `edge-${i}`,
        source: e.source,
        target: e.target,
        ariaLabel: `${labelOf.get(e.source)} and ${labelOf.get(e.target)}: ${e.workIds.length} shared paper${e.workIds.length === 1 ? "" : "s"}`,
        style: { strokeWidth: Math.max(1, Math.min(4, e.weight * 2)) },
      })) as Edge[],
    };
  }, [shown, labelOf]);

  // Hovering a person or link fades everything not directly connected to it.
  const lit = useMemo(() => {
    if (!hover || !shown) return null;
    const nodes = new Set<string>(),
      edges = new Set<string>();
    shown.edges.forEach((e, i) => {
      const id = `edge-${i}`;
      const match =
        hover.kind === "edge"
          ? id === hover.id
          : e.source === hover.id || e.target === hover.id;
      if (match) {
        edges.add(id);
        nodes.add(e.source);
        nodes.add(e.target);
      }
    });
    if (hover.kind === "node") nodes.add(hover.id);
    return { nodes, edges };
  }, [hover, shown]);
  const nodes = useMemo(
    () =>
      lit
        ? graph.nodes.map((n) =>
            lit.nodes.has(n.id)
              ? n
              : { ...n, className: `${n.className} graph-dim` },
          )
        : graph.nodes,
    [graph, lit],
  );
  const edges = useMemo(
    () =>
      graph.edges.map((e) => {
        const classes = [
          lit && !lit.edges.has(e.id) ? "graph-dim" : "",
          e.id === pair?.id ? "graph-edge-active" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return classes ? { ...e, className: classes } : e;
      }),
    [graph, lit, pair?.id],
  );

  // Long trails keep the first step and the last three people visible.
  const collapsed = trail.length > 4;
  const visibleTrail = trail
    .map((t, i) => ({ t, i }))
    .filter(({ i }) => !collapsed || i >= trail.length - 3);
  const sharedCount = pairPapers?.total ?? pair?.edge.workIds.length ?? 0;

  return (
    <>
      <div className={`network-canvas${loading ? " is-loading" : ""}`}>
        {graph.nodes.length ? (
          <ReactFlow
            key={shown?.focus ?? "default"}
            nodes={nodes}
            edges={edges}
            fitView
            minZoom={0.15}
            maxZoom={1.4}
            onNodeMouseEnter={(_, n) => setHover({ kind: "node", id: n.id })}
            onNodeMouseLeave={() => setHover(null)}
            onEdgeMouseEnter={(_, e) => setHover({ kind: "edge", id: e.id })}
            onEdgeMouseLeave={() => setHover(null)}
            onNodeClick={(_, n) => {
              const a = shown?.nodes.find((x) => x.id === n.id);
              if (!a) return;
              onSelect(a);
              if (!isActiveDir(a) || a.id === shown?.focus) return;
              const at = trail.findIndex((t) => t.id === a.id);
              goTo(
                at >= 0
                  ? trail.slice(0, at + 1)
                  : [...trail, { id: a.id, label: a.label }],
              );
            }}
            onEdgeClick={(_, e) => {
              const index = Number(e.id.replace("edge-", ""));
              const edge = shown?.edges[index];
              if (edge)
                setPairState(
                  pair?.id === e.id ? null : { key: graphKey, id: e.id, edge },
                );
            }}
          >
            <Background gap={24} />
            <Controls showInteractive={false} />
            {!!analytics?.people?.length && (
              <Panel position="top-right" className="graph-search-panel">
                <GraphSearch
                  people={analytics.people}
                  onPick={(p) => goTo([{ id: p.id, label: p.label }])}
                />
              </Panel>
            )}
            {trail.length > 0 && (
              <Panel position="top-left" className="graph-trail-panel">
                <nav className="graph-trail" aria-label="Coauthor graph path">
                  <button
                    type="button"
                    onClick={() => goTo([])}
                    aria-label="Reset to all coauthors"
                  >
                    All
                  </button>
                  {collapsed && (
                    <>
                      <span aria-hidden="true">›</span>
                      <span aria-hidden="true">…</span>
                    </>
                  )}
                  {visibleTrail.map(({ t, i }) => (
                    <Fragment key={t.id}>
                      <span aria-hidden="true">›</span>
                      {i === trail.length - 1 ? (
                        <span aria-current="true">{t.label}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => goTo(trail.slice(0, i + 1))}
                        >
                          {t.label}
                        </button>
                      )}
                    </Fragment>
                  ))}
                </nav>
              </Panel>
            )}
          </ReactFlow>
        ) : (
          <div className="empty-state">
            <Network size={40} />
            <p>No graph data for these filters.</p>
          </div>
        )}
      </div>
      {pair && (
        <section className="graph-pair" aria-live="polite">
          <header>
            <strong>
              {labelOf.get(pair.edge.source)} · {labelOf.get(pair.edge.target)}
            </strong>
            <span>
              {sharedCount} shared paper{sharedCount === 1 ? "" : "s"}
            </span>
            <button
              type="button"
              aria-label="Close shared papers"
              onClick={() => setPairState(null)}
            >
              <X />
            </button>
          </header>
          {!pairPapers ? (
            <p className="muted">Loading papers…</p>
          ) : pairPapers.error ? (
            <p role="alert">Papers could not load.</p>
          ) : (
            <ul>
              {pairPapers.items.map((p) => (
                <li key={p.id}>
                  <button type="button" onClick={() => onOpen(p.id)}>
                    {p.title}
                  </button>
                  <small>
                    {[p.journal, p.year].filter(Boolean).join(" · ")}
                  </small>
                </li>
              ))}
            </ul>
          )}
          {pairPapers && pairPapers.total > pairPapers.items.length && (
            <p className="muted">
              Showing {pairPapers.items.length} of {pairPapers.total}.
            </p>
          )}
        </section>
      )}
    </>
  );
}

export function PublicationYears({
  years,
}: {
  years: Analytics["years"] | undefined;
}) {
  return (
    <ResponsiveContainer width="100%" height={350}>
      <BarChart data={years}>
        <CartesianGrid vertical={false} strokeDasharray="3 6" />
        <XAxis dataKey="year" axisLine={false} tickLine={false} />
        <YAxis allowDecimals={false} axisLine={false} tickLine={false} />
        <Tooltip
          contentStyle={{
            background: "var(--card)",
            border: "1px solid var(--border)",
          }}
        />
        <Bar dataKey="count" radius={[5, 5, 0, 0]} maxBarSize={64} />
      </BarChart>
    </ResponsiveContainer>
  );
}
