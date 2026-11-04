import { useState } from "react";
import { ArrowLeft, ArrowRight } from "@phosphor-icons/react";
import { Button } from "./ui/button";

export function LibraryPagination({ offset, pageSize, total, loading, label, onPage, onPageSize }: {
  offset: number; pageSize: number; total: number; loading: boolean; label: string;
  onPage: (offset: number) => void; onPageSize: (size: number) => void;
}) {
  const page = Math.floor(offset / pageSize) + 1;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const [jump, setJump] = useState("");
  return <nav className="pagination library-pagination" aria-label="Library pages">
    <span aria-live="polite">{label}</span>
    <div className="pagination-controls">
      <label>Per page <select aria-label="Papers per page" value={pageSize} disabled={loading}
        onChange={(e) => { setJump(""); onPageSize(Number(e.target.value)); }}>
        {[10, 30, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
      </select></label>
      <Button variant="outline" size="sm" aria-label="Previous page" disabled={page <= 1 || loading}
        onClick={() => { setJump(""); onPage(Math.max(0, offset - pageSize)); }}><ArrowLeft /></Button>
      <form onSubmit={(e) => { e.preventDefault(); const n = Number(jump || page); if (Number.isInteger(n) && n >= 1 && n <= pages) { setJump(""); onPage((n - 1) * pageSize); } }}>
        <label>Page <input aria-label="Page number" type="number" min={1} max={pages} value={jump || page}
          disabled={loading} onChange={(e) => setJump(e.target.value)} /></label>
        <span>of {pages.toLocaleString()}</span>
        <Button variant="outline" size="sm" type="submit" disabled={loading || !total}>Go</Button>
      </form>
      <Button variant="outline" size="sm" aria-label="Next page" disabled={page >= pages || loading}
        onClick={() => { setJump(""); onPage(offset + pageSize); }}><ArrowRight /></Button>
    </div>
  </nav>;
}
