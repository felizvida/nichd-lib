import * as d3 from "d3";
import * as topo from "topojson-client";
import usTopology from "us-atlas/states-10m.json?raw";
import type { Topology, GeometryCollection } from "topojson-specification";

interface AtlasNode {
  id: string;
  label: string;
  kind: string;
  country?: string;
  city?: string;
  lat: number;
  lng: number;
  papers: number;
  years: Record<string, number>;
}
interface AtlasEdge {
  source: string;
  target: string;
  papers: number;
  years: Record<string, number>;
}
export interface MapSnapshot {
  revision: string;
  updatedAt: string | null;
  meta: {
    mappedPapers: number;
    nodes: number;
    sourcePapers: number;
    corpus: number;
    minYear: number;
    maxYear: number;
    mappedYears?: Record<string, number>;
  };
  nodes: AtlasNode[];
  edges: AtlasEdge[];
}
interface MapPoint extends d3.SimulationNodeDatum {
  id: string;
  label: string;
  kind: string;
  ax: number;
  ay: number;
  x: number;
  y: number;
  r: number;
  papers?: number;
}
interface CountryPoint extends MapPoint {
  dx: number;
  dy: number;
  angle: number;
}
interface MarkDatum {
  node: AtlasNode;
  count: number;
  pos: MapPoint;
}
interface MapState {
  model: Record<string, unknown>;
  private: Record<string, unknown>;
}

export interface CollaboratorSelection {
  id: string;
  label: string;
  from: number;
  through: number;
}
export function mountCollaboratorMap(
  root: HTMLElement,
  data: MapSnapshot,
  onSelect: (selection: CollaboratorSelection | null) => void,
  initialSelection?: string,
) {
  const events = new AbortController();
  let clearSelection = () => {};
  let selectedId: string | null = initialSelection || null;
  let disposed = false,
    disposeMap = () => {};
  const initialize = async () => {
    const fail = function (message: string) {
      if (disposed) return;
      root.setAttribute("aria-busy", "false");
      const p = document.createElement("p");
      p.className = "ca-error";
      p.setAttribute("role", "alert");
      p.textContent = message;
      root.append(p);
    };
    const parseState = (value: unknown): Record<string, unknown> | null => {
      if (typeof value === "string") {
        try {
          const parsed: unknown = JSON.parse(value);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      }
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    };
    const readMapState = (value: unknown): MapState | null => {
      const state = parseState(value);
      if (!state) return null;
      return {
        model: parseState(state.modelContent) || {},
        private: parseState(state.privateContent) || {},
      };
    };
    let pendingMapState: MapState | null = null;
    let restoringState = false;
    let restoreMapState: (state: MapState) => void = () => {};
    try {
      pendingMapState = readMapState(
        localStorage.getItem("nichd:collaborator-map:v1"),
      );
    } catch {}
    try {
      if (disposed) return;
      const us = JSON.parse(usTopology) as Topology<{
        states: GeometryCollection;
        nation: GeometryCollection;
      }>;
      const meta = data.meta,
        nodes = data.nodes,
        edges = data.edges;
      const from = root.querySelector<HTMLInputElement>("#ca-from")!,
        through = root.querySelector<HTMLInputElement>("#ca-through")!,
        threshold = root.querySelector<HTMLInputElement>("#ca-threshold")!;
      for (const input of [from, through]) {
        input.min = String(meta.minYear);
        input.max = String(meta.maxYear);
      }
      // A refreshed snapshot remounts the map; keep a window the reader set.
      const keepYear = (input: HTMLInputElement, fallback: number) => {
        const value = input.dataset.userSet ? Number(input.value) : NaN;
        return String(
          value >= meta.minYear && value <= meta.maxYear ? value : fallback,
        );
      };
      from.value = keepYear(from, meta.minYear);
      through.value = keepYear(through, meta.maxYear);
      threshold.max = String(Math.max(281, ...edges.map((e) => e.papers)));
      const thresholdOut =
          root.querySelector<HTMLElement>("#ca-threshold-out")!,
        yearsOut = root.querySelector<HTMLElement>("#ca-years-out")!,
        summaryLeft = root.querySelector<HTMLElement>("#ca-summary-left")!,
        summaryRight = root.querySelector<HTMLElement>("#ca-summary-right")!,
        yearRange = root.querySelector<HTMLElement>("#ca-year-range")!;
      const frame = root.querySelector<HTMLElement>(".ca-frame")!;
      const W = 1480,
        H = 760,
        hub: AtlasNode = {
          id: "nichd",
          label: "NICHD",
          kind: "hub",
          lat: 38.98067,
          lng: -77.10026,
          papers: meta.mappedPapers,
          years: meta.mappedYears || {},
        };
      const geoSvg = d3.select(
          root.querySelector<SVGSVGElement>(".ca-geography")!,
        ),
        markSvg = d3.select(root.querySelector<SVGSVGElement>(".ca-marks")!);
      const usShapes = topo.feature(us, us.objects.states),
        nation = topo.feature(us, us.objects.nation).features[0];
      const usCollection = usShapes;
      const usProjection = d3.geoAlbersUsa().fitExtent(
          [
            [250, 145],
            [1200, 690],
          ],
          usCollection,
        ),
        usPath = d3.geoPath(usProjection);
      geoSvg
        .select("#ca-us-geo")
        .selectAll("path.ca-state")
        .data(usShapes.features)
        .join("path")
        .attr("class", "ca-state")
        .attr("d", usPath);
      geoSvg
        .select("#ca-us-geo")
        .append("path")
        .datum(topo.mesh(us, us.objects.states, (a, b) => a !== b))
        .attr("class", "ca-state-borders")
        .attr("d", usPath);
      geoSvg
        .select("#ca-us-geo")
        .append("path")
        .datum(nation)
        .attr("class", "ca-state-borders")
        .attr("stroke-width", 1.4)
        .attr("d", usPath);
      const usGeo = geoSvg.select("#ca-us-geo");
      usGeo
        .append("text")
        .attr("class", "ca-panel-label")
        .attr("x", 42)
        .attr("y", 54)
        .text("UNITED STATES");
      usGeo
        .append("text")
        .attr("class", "ca-panel-note")
        .attr("x", 42)
        .attr("y", 72)
        .text("Institution points at ROR-listed locations");
      geoSvg
        .append("text")
        .attr("class", "ca-panel-note")
        .attr("x", 740)
        .attr("y", 88)
        .attr("text-anchor", "middle")
        .text("FOREIGN COUNTRIES · DIRECTION ONLY · SPACING NOT TO SCALE");
      const canvas = root.querySelector<HTMLCanvasElement>(".ca-flow")!,
        ctx = canvas.getContext("2d")!,
        layout = new Map<string, { us: MapPoint }>();
      function radius(n: AtlasNode, count: number) {
        return n.kind === "hub"
          ? 10
          : Math.max(
              2.4,
              Math.min(8.2, 2 + Math.sqrt(Math.max(1, count)) * 0.28),
            );
      }
      function spread(items: AtlasNode[], projection: d3.GeoProjection) {
        const plotted: MapPoint[] = [];
        for (const n of items) {
          const p = projection([n.lng, n.lat]);
          if (!p) continue;
          plotted.push({
            id: n.id,
            label: n.label,
            kind: n.kind,
            ax: p[0],
            ay: p[1],
            x: p[0],
            y: p[1],
            papers: n.papers,
            fx: n.kind === "hub" ? p[0] : null,
            fy: n.kind === "hub" ? p[1] : null,
            r: radius(n, n.papers),
          });
        }
        if (plotted.length) {
          const sim = d3
            .forceSimulation<MapPoint>(plotted)
            .force("x", d3.forceX<MapPoint>((d) => d.ax).strength(0.74))
            .force("y", d3.forceY<MapPoint>((d) => d.ay).strength(0.74))
            .force(
              "collide",
              d3
                .forceCollide<MapPoint>((d) =>
                  d.kind === "hub" ? 13 : d.r + 2,
                )
                .iterations(3),
            )
            .stop();
          for (let i = 0; i < 150; i++) sim.tick();
        }
        for (const p of plotted) layout.set(p.id, { us: p });
        return plotted;
      }
      const usItems = nodes.filter((n) => n.kind !== "country");
      spread([...usItems, hub], usProjection);
      const perimeterCenter: [number, number] = [
          (250 + 1200) / 2,
          (145 + 690) / 2,
        ],
        bearingOrigin = usProjection.invert!(perimeterCenter)!;
      const boundary = { left: 232, right: 1218, top: 127, bottom: 708 },
        countryStep = 18.5,
        tangentOffsets = [0, 18, -18, 36, -36, 54, -54, 72, -72];
      function countryAnchor(n: AtlasNode) {
        const dLng = ((n.lng - bearingOrigin[0] + 540) % 360) - 180,
          mean = (((n.lat + bearingOrigin[1]) / 2) * Math.PI) / 180;
        let dx = dLng * Math.cos(mean),
          dy = -(n.lat - bearingOrigin[1]),
          len = Math.hypot(dx, dy) || 1;
        dx /= len;
        dy /= len;
        const hits: Array<{ t: number }> = [];
        if (dx > 0)
          hits.push({ t: (boundary.right - perimeterCenter[0]) / dx });
        else if (dx < 0)
          hits.push({ t: (boundary.left - perimeterCenter[0]) / dx });
        if (dy > 0)
          hits.push({ t: (boundary.bottom - perimeterCenter[1]) / dy });
        else if (dy < 0)
          hits.push({ t: (boundary.top - perimeterCenter[1]) / dy });
        const hit = hits.filter((d) => d.t > 0).sort((a, b) => a.t - b.t)[0];
        return {
          x: perimeterCenter[0] + dx * hit.t,
          y: perimeterCenter[1] + dy * hit.t,
          dx,
          dy,
          angle: Math.atan2(dy, dx),
        };
      }
      const countries = nodes
          .filter((n) => n.kind === "country")
          .map((n) => {
            const p = countryAnchor(n);
            return {
              id: n.id,
              label: n.label,
              kind: n.kind,
              ax: p.x,
              ay: p.y,
              x: p.x,
              y: p.y,
              dx: p.dx,
              dy: p.dy,
              angle: p.angle,
              r: radius(n, n.papers),
            };
          })
          .sort((a, b) => a.angle - b.angle),
        placedCountries: CountryPoint[] = [];
      for (const country of countries) {
        let placed = false;
        for (let layer = 0; layer < 40 && !placed; layer++)
          for (const tangent of tangentOffsets) {
            const x =
                country.ax +
                country.dx * layer * countryStep -
                country.dy * tangent,
              y =
                country.ay +
                country.dy * layer * countryStep +
                country.dx * tangent;
            if (x < 10 || x > 1470 || y < 44 || y > 750) continue;
            if (
              placedCountries.some(
                (d) => Math.hypot(d.x - x, d.y - y) < d.r + country.r + 2,
              )
            )
              continue;
            const point = { ...country, x, y };
            placedCountries.push(point);
            layout.set(country.id, { us: point });
            placed = true;
            break;
          }
      }
      let usTransform = d3.zoomIdentity,
        activeEdges: Array<{ source: string; target: string; count: number }> =
          [],
        hubLinks: Array<{ id: string; kind: string; count: number }> = [],
        flow = 0,
        lastFrame = 0;
      let saveStateTimer = 0;
      function saveMapState() {
        if (restoringState || disposed) return;
        clearTimeout(saveStateTimer);
        saveStateTimer = window.setTimeout(() => {
          try {
            localStorage.setItem(
              "nichd:collaborator-map:v1",
              JSON.stringify({
                modelContent: {
                  minimumPapers: +threshold.value,
                  yearStart: +from.value,
                  yearEnd: +through.value,
                  yearStartAtMinimum: from.value === from.min,
                  yearEndAtMaximum: through.value === through.max,
                },
                privateContent: {
                  zoom: {
                    x: usTransform.x,
                    y: usTransform.y,
                    k: usTransform.k,
                  },
                },
              }),
            );
          } catch {}
        }, 180);
      }
      function inWindow(yearMap: Record<string, number>) {
        let count = 0;
        for (let y = +from.value; y <= +through.value; y++)
          count += yearMap[y] || 0;
        return count;
      }
      function mapPoint(id: string) {
        return layout.get(id)?.us;
      }
      function bezier(
        context: CanvasRenderingContext2D,
        a: MapPoint | undefined,
        b: MapPoint | undefined,
        count: number,
        stroke: string,
        k: number,
        animate: boolean,
      ) {
        if (!a || !b) return;
        const dx = b.x - a.x,
          dy = b.y - a.y,
          dist = Math.hypot(dx, dy);
        if (dist < 1) return;
        const curve = Math.min(74, Math.max(7, dist * 0.17)),
          side = (a.x + b.x + a.y + b.y) % 2 ? 1 : -1,
          cx = (a.x + b.x) / 2 - (dy / dist) * curve * side,
          cy = (a.y + b.y) / 2 + (dx / dist) * curve * side;
        context.strokeStyle = stroke;
        context.globalAlpha = Math.min(0.48, 0.12 + Math.log1p(count) * 0.07);
        context.lineWidth = (0.55 + Math.log1p(count) * 0.28) / k;
        context.setLineDash([2.1 / k, 4.3 / k]);
        context.lineDashOffset = animate ? -flow / k : 0;
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.quadraticCurveTo(cx, cy, b.x, b.y);
        context.stroke();
      }
      function drawArcs() {
        const box = frame.getBoundingClientRect(),
          dpr = window.devicePixelRatio || 1;
        if (!box.width || !box.height) return;
        const pixelWidth = Math.round(box.width * dpr),
          pixelHeight = Math.round(box.height * dpr);
        if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
        if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
        ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
        ctx.clearRect(0, 0, W, H);
        ctx.lineCap = "round";
        const styles = getComputedStyle(root),
          nichd = styles.getPropertyValue("--ca-nichd").trim(),
          peer = styles.getPropertyValue("--ca-peer").trim();
        const animate = activeEdges.length < 18000;
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 35, 1480, 690);
        ctx.clip();
        ctx.translate(usTransform.x, usTransform.y);
        ctx.scale(usTransform.k, usTransform.k);
        for (const n of hubLinks)
          bezier(
            ctx,
            mapPoint("nichd"),
            mapPoint(n.id),
            n.count,
            nichd,
            usTransform.k,
            animate,
          );
        for (const e of activeEdges) {
          bezier(
            ctx,
            mapPoint(e.source),
            mapPoint(e.target),
            e.count,
            peer,
            usTransform.k,
            animate,
          );
        }
        ctx.restore();
      }
      function renderMarks(
        group: string,
        items: Array<{ node: AtlasNode; count: number }>,
      ) {
        const points = items
          .filter((d) => d.count > 0 && mapPoint(d.node.id))
          .map((d) => ({
            node: d.node,
            count: d.count,
            pos: mapPoint(d.node.id)!,
          }));
        const g = d3.select(root.querySelector<SVGGElement>(group)!),
          leaders = points.filter(
            (d) => Math.hypot(d.pos.x - d.pos.ax, d.pos.y - d.pos.ay) > 3,
          );
        g.selectAll<SVGLineElement, MarkDatum>("line.ca-leader")
          .data(leaders, (d) => d.node.id)
          .join("line")
          .attr("class", "ca-leader")
          .attr("x1", (d) => d.pos.ax)
          .attr("y1", (d) => d.pos.ay)
          .attr("x2", (d) => d.pos.x)
          .attr("y2", (d) => d.pos.y);
        g.selectAll<SVGCircleElement, MarkDatum>("circle.ca-node")
          .data(points, (d) => d.node.id)
          .join("circle")
          .attr("class", (d) => "ca-node " + d.node.kind)
          .attr("cx", (d) => d.pos.x)
          .attr("cy", (d) => d.pos.y)
          .attr("r", (d) => radius(d.node, d.count))
          .attr("tabindex", 0)
          .attr("role", "button")
          .attr("data-node-id", (d) => d.node.id)
          .attr("aria-pressed", (d) => String(d.node.id === selectedId))
          .attr("aria-label", (d) => pointInfo(d.node))
          .attr("data-tooltip", (d) => pointInfo(d.node))
          .on("pointerenter", (event, d) =>
            showPointTip(event.currentTarget as SVGCircleElement, d.node),
          )
          .on("pointerleave", hidePointTip)
          .on("focus", (event, d) =>
            showPointTip(event.currentTarget as SVGCircleElement, d.node),
          )
          .on("blur", hidePointTip)
          .on("click", (event, d) => {
            showPointTip(event.currentTarget as SVGCircleElement, d.node);
            selectNode(d.node);
          })
          .on("keydown", (event, d) => {
            if (event.key === "Escape") hidePointTip();
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              showPointTip(event.currentTarget as SVGCircleElement, d.node);
              selectNode(d.node);
            }
          });
        const hubPoint = points.find((d) => d.node.kind === "hub");
        g.selectAll<SVGTextElement, MarkDatum>("text.ca-hub-label")
          .data(hubPoint ? [hubPoint] : [])
          .join("text")
          .attr("class", "ca-hub-label")
          .attr("x", (d) => d.pos.x + 11)
          .attr("y", (d) => d.pos.y - 8)
          .text("NICHD");
      }
      function selectNode(node: AtlasNode | null) {
        selectedId = node?.id || null;
        d3.select(root)
          .selectAll<SVGCircleElement, MarkDatum>("circle.ca-node")
          .attr("aria-pressed", (d) => String(d.node.id === selectedId));
        onSelect(
          node
            ? {
                id: node.id,
                label: node.label,
                from: +from.value,
                through: +through.value,
              }
            : null,
        );
      }
      clearSelection = () => selectNode(null);
      function pointInfo(node: AtlasNode) {
        const count = inWindow(node.years),
          period = from.value + "–" + through.value,
          loc =
            node.kind === "country"
              ? node.country
              : [node.city, node.country].filter(Boolean).join(", ");
        return node.kind === "hub"
          ? node.label +
              " · Bethesda, Maryland · " +
              count.toLocaleString() +
              " mapped papers"
          : node.label +
              " · " +
              (node.kind === "country" ? "country aggregate" : node.kind) +
              " · " +
              count.toLocaleString() +
              " papers · " +
              period +
              (loc ? " · " + loc : "");
      }
      const tooltip = root.querySelector<HTMLElement>("#ca-point-tooltip")!;
      function showPointTip(target: Element, node: AtlasNode) {
        tooltip.textContent = pointInfo(node);
        tooltip.hidden = false;
        const base = root.getBoundingClientRect(),
          anchor = target.getBoundingClientRect(),
          box = tooltip.getBoundingClientRect();
        const left = Math.max(
          8,
          Math.min(
            base.width - box.width - 8,
            anchor.left - base.left + anchor.width / 2 - box.width / 2,
          ),
        );
        let top = anchor.top - base.top - box.height - 10;
        if (top < 8) top = anchor.bottom - base.top + 10;
        tooltip.style.left = left + "px";
        tooltip.style.top = top + "px";
      }
      function hidePointTip() {
        tooltip.hidden = true;
      }
      root.addEventListener(
        "pointerdown",
        (event) => {
          if (!(event.target as Element).closest(".ca-node")) hidePointTip();
        },
        { signal: events.signal },
      );
      function windowSummary() {
        return activeEdges.length > 18000
          ? "Flow motion reduced at this density"
          : "";
      }
      function updateYearRange() {
        const min = +from.min,
          max = +from.max,
          span = Math.max(1, max - min);
        yearRange.style.setProperty(
          "--ca-range-start",
          ((+from.value - min) / span) * 100 + "%",
        );
        yearRange.style.setProperty(
          "--ca-range-end",
          ((+through.value - min) / span) * 100 + "%",
        );
      }
      function update() {
        hidePointTip();
        let lo = +from.value,
          hi = +through.value;
        if (lo > hi) {
          if (document.activeElement === from) from.value = String(hi);
          else through.value = String(lo);
          lo = +from.value;
          hi = +through.value;
        }
        updateYearRange();
        const min = +threshold.value;
        thresholdOut.textContent =
          min.toLocaleString() + " " + (min === 1 ? "paper" : "papers");
        yearsOut.textContent = lo + " — " + hi;
        const periodNodes = nodes
          .map((n) => ({ node: n, count: inWindow(n.years) }))
          .filter((d) => d.count > 0);
        hubLinks = periodNodes
          .filter((d) => d.count >= min)
          .map((d) => ({ id: d.node.id, kind: d.node.kind, count: d.count }));
        activeEdges = [];
        for (const e of edges) {
          const count = inWindow(e.years);
          if (count >= min)
            activeEdges.push({ source: e.source, target: e.target, count });
        }
        const visibleIds = new Set();
        for (const n of hubLinks) visibleIds.add(n.id);
        for (const e of activeEdges) {
          visibleIds.add(e.source);
          visibleIds.add(e.target);
        }
        const visible = periodNodes.filter((d) => visibleIds.has(d.node.id));
        const destinations = visible.filter((d) => d.node.kind !== "hub");
        renderMarks("#ca-map-marks", [
          ...(hubLinks.length
            ? [{ node: hub, count: inWindow(hub.years) }]
            : []),
          ...destinations,
        ]);
        if (selectedId)
          selectNode(
            selectedId === "nichd" && hubLinks.length
              ? hub
              : destinations.find((d) => d.node.id === selectedId)?.node ||
                  null,
          );
        drawArcs();
        summaryLeft.innerHTML =
          "<strong>" +
          hubLinks.length.toLocaleString() +
          "</strong> NICHD arches · <strong>" +
          activeEdges.length.toLocaleString() +
          "</strong> shared-collaborator arches";
        summaryRight.textContent = windowSummary();
        root.querySelector<HTMLElement>("#ca-destination-total")!.textContent =
          destinations.length.toLocaleString();
      }
      const mapHit = d3.select(
        root.querySelector<SVGRectElement>("#ca-map-hit")!,
      );
      const zoom = d3
        .zoom<SVGRectElement, unknown>()
        .scaleExtent([1, 9])
        .on("zoom", (event) => {
          usTransform = event.transform;
          geoSvg.select("#ca-us-geo").attr("transform", usTransform.toString());
          markSvg
            .select("#ca-map-marks")
            .attr("transform", usTransform.toString());
          hidePointTip();
          drawArcs();
          saveMapState();
        });
      mapHit.call(zoom);
      for (const input of [threshold, from, through])
        input.addEventListener(
          "input",
          () => {
            input.dataset.userSet = "1";
            update();
            saveMapState();
          },
          { signal: events.signal },
        );
      root
        .querySelector<HTMLButtonElement>("#ca-reset")!
        .addEventListener(
          "click",
          () =>
            mapHit
              .transition()
              .duration(250)
              .call(zoom.transform, d3.zoomIdentity),
          { signal: events.signal },
        );
      restoreMapState = (state) => {
        const model = state?.model || {},
          privateState = state?.private || {},
          bounded = (value: unknown, input: HTMLInputElement) => {
            const n = Number(value);
            return Number.isFinite(n)
              ? Math.max(+input.min, Math.min(+input.max, Math.round(n)))
              : null;
          };
        const min = bounded(model.minimumPapers, threshold),
          start = bounded(model.yearStart, from),
          end = bounded(model.yearEnd, through);
        restoringState = true;
        if (min !== null) threshold.value = String(min);
        if (start !== null)
          from.value = String(
            model.yearStartAtMinimum === true ||
              (model.yearStartAtMinimum === undefined &&
                model.yearStart === 1966)
              ? from.min
              : start,
          );
        if (end !== null)
          through.value = String(
            model.yearEndAtMaximum === true ||
              (model.yearEndAtMaximum === undefined && model.yearEnd === 2026)
              ? through.max
              : end,
          );
        if (+from.value > +through.value) from.value = through.value;
        update();
        const savedZoom = privateState.zoom as
            Record<string, unknown> | undefined,
          k = Number(savedZoom?.k),
          x = Number(savedZoom?.x),
          y = Number(savedZoom?.y);
        if (Number.isFinite(k) && Number.isFinite(x) && Number.isFinite(y))
          mapHit.call(
            zoom.transform,
            d3.zoomIdentity.translate(x, y).scale(Math.max(1, Math.min(9, k))),
          );
        restoringState = false;
      };
      if (pendingMapState) restoreMapState(pendingMapState);
      else update();
      root.querySelector<HTMLElement>("#ca-coverage")!.textContent =
        meta.nodes.toLocaleString() +
        " destinations · " +
        meta.sourcePapers.toLocaleString() +
        " papers with external affiliation text · " +
        meta.mappedPapers.toLocaleString() +
        " confidently geolocated (" +
        (meta.sourcePapers
          ? Math.round((meta.mappedPapers / meta.sourcePapers) * 100)
          : 0) +
        "%).";
      root.querySelector<HTMLElement>("#ca-source")!.textContent =
        "Current NICHD Research Library. " +
        meta.corpus.toLocaleString() +
        " eligible NICHD-linked papers were reviewed; " +
        meta.sourcePapers.toLocaleString() +
        " included an external author affiliation. Paper-to-destination links update locally when library metadata changes, using the Research Organization Registry (ROR) v2.14, released October 6, 2026. No AI or online geocoding is used. Ambiguous and unlocated affiliations stay omitted. Arches count distinct papers; co-occurring affiliations do not establish direct person-to-person relationships. Country perimeter placement is directional and schematic.";
      const resize = new ResizeObserver(drawArcs);
      resize.observe(frame);
      window.addEventListener("resize", drawArcs, { signal: events.signal });
      const theme = new MutationObserver(drawArcs);
      theme.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
      root.setAttribute("aria-busy", "false");
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      let animationFrame = 0;
      function animate(t: number) {
        if (disposed) return;
        if (t - lastFrame > 180) {
          lastFrame = t;
          flow += 0.8;
          drawArcs();
        }
        if (!reduced) animationFrame = requestAnimationFrame(animate);
      }
      if (!reduced) animationFrame = requestAnimationFrame(animate);
      disposeMap = () => {
        resize.disconnect();
        theme.disconnect();
        cancelAnimationFrame(animationFrame);
        clearTimeout(saveStateTimer);
        mapHit.on(".zoom", null);
        d3.select(window).on(".zoom", null);
        root.querySelector("#ca-map-marks")?.replaceChildren();
        root.querySelector("#ca-us-geo")?.replaceChildren();
        geoSvg.selectAll("defs").remove();
        markSvg.selectAll("defs").remove();
      };
    } catch (error) {
      if (!disposed) {
        fail("The map could not load. Reload to try again.");
        console.error(error);
      }
    }
  };
  void initialize();
  return {
    clearSelection: () => clearSelection(),
    dispose: () => {
      disposed = true;
      events.abort();
      disposeMap();
    },
  };
}
