import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { bibliographyTeX, bibliographyRIS, renderBibliographyPDF } from "../server/bibliography.mjs";

const row = { title: "α-Synuclein & β-cell signaling: H₂O and café naïve", authors: [{ name: "Jane Álvarez" }, { name: "John O’Connor" }], journal: "Development", published: "2026-10-28", doi: "10.1234/example_test" };
test("bibliography data cannot inject TeX commands or RIS records", () => {
  const malicious = { ...row, title: "\\input{/etc/passwd} % $ # & _ ~ ^\nER  - injected" };
  const tex = bibliographyTeX({ rows: [malicious] });
  assert.ok(!tex.includes("\\input{"));
  assert.ok(tex.includes("\\textbackslash{}input\\{"));
  const ris = bibliographyRIS([malicious]);
  assert.equal(ris.split("\r\n").filter((line) => line.startsWith("ER  -")).length, 1);
  assert.match(ris, /AU  - Jane Álvarez/);
});

test("selected exports are reader-accessible, exact, ordered and limited to visible papers", async () => {
  const db = openDb(":memory:");
  try {
    const first = upsertWork(db, { ...row, sourceId: "one" }, "test");
    const second = upsertWork(db, { ...row, doi: "10.1234/second", sourceId: "two", title: "Second paper" }, "test");
    let captured;
    const app = createApp(db, { accessToken: "reader-test", curatorToken: "curator-test", publicRead: true,
      pdfRenderer: async (document) => { captured = document; return Buffer.from("%PDF-test"); } });
    const pdf = await request(app).post("/nichd-pub/api/export").send({ ids: [second.id, first.id, second.id], format: "pdf" }).expect(200);
    assert.match(pdf.headers["content-type"], /application\/pdf/);
    assert.deepEqual(captured.rows.map((w) => w.id), [second.id, first.id]);
    await request(app).post("/nichd-pub/api/export").send({ ids: Array(201).fill(first.id) }).expect(400);
    await request(app).post("/nichd-pub/api/export").send({ ids: [first.id, "missing"] }).expect(404);
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(second.id);
    await request(app).get(`/nichd-pub/api/export?ids=${second.id}`).expect(404);
    await request(app).post("/nichd-pub/api/export").set("Origin", "https://outside.invalid").send({ ids: [first.id] }).expect(403);
    await request(app).post(`/nichd-pub/api/works/${first.id}/review`).send({ status: "included" }).expect(403);
    const weekly = await request(app).get("/nichd-pub/api/publications/export?period=week&week=2026-10-31").expect(200);
    assert.match(weekly.headers["content-disposition"], /week-2026-10-26-publication.pdf/);
    assert.match(captured.subtitle, /October 26, 2026 – November 1, 2026/);
    assert.equal(captured.rows.length, 0);
  } finally { db.close(); }
});

// Enabled for release checks; ordinary unit runs do not require a TeX installation.
test("XeLaTeX produces a real PDF with scientific Unicode and escaped source text", { skip: process.env.TEST_LATEX !== "true" }, async () => {
  const pdf = await renderBibliographyPDF({ title: "Typesetting test", rows: [row, { ...row, title: "Literal \\input{secrets} $ # % _ ~ ^" }] });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.length > 10000);
});
