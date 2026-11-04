import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import express from "express";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { compressResponses } from "../server/http-compression.mjs";

const large = { text: "placental development ".repeat(200) };
const raw = (res, callback) => {
  const chunks = [];
  res.on("data", (c) => chunks.push(c));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
};
// The HTTP client may already have decoded the body; accept either form.
const decode = (buffer, encoding) => {
  try {
    return (
      encoding === "br" ? brotliDecompressSync(buffer) : gunzipSync(buffer)
    ).toString();
  } catch {
    return buffer.toString();
  }
};
// Raw socket bytes, without any client-side decoding.
const fetchRaw = (app, pathname, headers) =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      http
        .get(
          {
            host: "127.0.0.1",
            port: server.address().port,
            path: pathname,
            headers,
          },
          (res) =>
            raw(res, (_e, body) => {
              server.close();
              resolve({ headers: res.headers, body });
            }),
        )
        .on("error", (error) => {
          server.close();
          reject(error);
        });
    });
  });

test("Compression follows Accept-Encoding, skips small, pre-encoded, no-transform and 304 replies", async () => {
  const app = express();
  app.use(compressResponses());
  app.get("/json", (_req, res) => res.json(large));
  app.get("/ris", (_req, res) =>
    res
      .type("application/x-research-info-systems")
      .send("TY  - JOUR\nTI  - Placenta\nER  - \n\n".repeat(60)),
  );
  app.get("/small", (_req, res) => res.json({ ok: true }));
  // Pre-encoded like the cached collaborator map: must not be encoded twice.
  app.get("/encoded", (_req, res) =>
    res
      .set("Content-Encoding", "gzip")
      .type("json")
      .send(gzipSync(JSON.stringify(large))),
  );
  app.get("/raw", (_req, res) =>
    res.set("Cache-Control", "no-transform").json(large),
  );
  app.get("/binary", (_req, res) =>
    res.type("image/png").send(Buffer.alloc(4096, 1)),
  );
  app.get("/etag", (req, res) => {
    res.set("ETag", '"same"');
    if (req.get("if-none-match") === '"same"') return res.status(304).end();
    res.json(large);
  });
  app.get("/stream", (_req, res) => {
    res.type("text/plain");
    for (let i = 0; i < 50; i++) res.write("chunked text line\n");
    res.end();
  });
  const gz = await request(app)
    .get("/json")
    .set("Accept-Encoding", "gzip")
    .buffer(true)
    .parse(raw)
    .expect(200);
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.match(gz.headers.vary, /Accept-Encoding/i);
  assert.equal(gz.headers["content-length"], undefined);
  assert.deepEqual(JSON.parse(decode(gz.body, "gzip")), large);
  const wire = await fetchRaw(app, "/json", { "accept-encoding": "gzip" });
  assert.equal(wire.headers["content-encoding"], "gzip");
  assert.deepEqual(wire.body.subarray(0, 2), Buffer.from([0x1f, 0x8b]));
  assert.ok(wire.body.length < JSON.stringify(large).length / 4);
  assert.deepEqual(JSON.parse(gunzipSync(wire.body).toString()), large);
  const brWire = await fetchRaw(app, "/json", { "accept-encoding": "br" });
  assert.equal(brWire.headers["content-encoding"], "br");
  assert.deepEqual(
    JSON.parse(brotliDecompressSync(brWire.body).toString()),
    large,
  );
  const br = await request(app)
    .get("/json")
    .set("Accept-Encoding", "br, gzip")
    .buffer(true)
    .parse(raw)
    .expect(200);
  assert.equal(br.headers["content-encoding"], "br");
  assert.deepEqual(JSON.parse(decode(br.body, "br")), large);
  const ris = await request(app)
    .get("/ris")
    .set("Accept-Encoding", "gzip")
    .buffer(true)
    .parse(raw)
    .expect(200);
  assert.equal(ris.headers["content-encoding"], "gzip");
  assert.match(decode(ris.body, "gzip"), /^TY {2}- JOUR/);
  const plain = await request(app)
    .get("/json")
    .set("Accept-Encoding", "identity")
    .expect(200);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.deepEqual(plain.body, large);
  for (const route of ["/small", "/raw", "/binary"]) {
    const res = await request(app)
      .get(route)
      .set("Accept-Encoding", "gzip, br")
      .expect(200);
    assert.equal(res.headers["content-encoding"], undefined, route);
  }
  const encoded = await request(app)
    .get("/encoded")
    .set("Accept-Encoding", "gzip, br")
    .buffer(true)
    .parse(raw)
    .expect(200);
  assert.equal(encoded.headers["content-encoding"], "gzip");
  assert.deepEqual(JSON.parse(decode(encoded.body, "gzip")), large);
  const head = await request(app)
    .head("/json")
    .set("Accept-Encoding", "gzip")
    .expect(200);
  assert.equal(head.headers["content-encoding"], undefined);
  const notModified = await request(app)
    .get("/etag")
    .set("Accept-Encoding", "gzip")
    .set("If-None-Match", '"same"')
    .expect(304);
  assert.equal(notModified.headers["content-encoding"], undefined);
  const stream = await request(app)
    .get("/stream")
    .set("Accept-Encoding", "gzip")
    .buffer(true)
    .parse(raw)
    .expect(200);
  assert.equal(stream.headers["content-encoding"], "gzip");
  assert.equal(decode(stream.body, "gzip"), "chunked text line\n".repeat(50));
});

test("Library pages are compressed for clients that accept it and stay uncompressed otherwise", async () => {
  const db = openDb(":memory:");
  try {
    for (let i = 0; i < 6; i++)
      upsertWork(
        db,
        {
          sourceId: `w${i}`,
          title: `Paper ${i}`,
          abstract: "Placental development in human cells. ".repeat(20),
          published: `2024-0${i + 1}-01`,
          authors: [{ name: `Author ${i}` }],
        },
        "test",
      );
    const app = createApp(db, { accessToken: "" });
    const compressed = await request(app)
      .get("/nichd-pub/api/works")
      .set("Accept-Encoding", "gzip")
      .expect(200);
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.equal(compressed.headers["cache-control"], "no-store");
    assert.equal(compressed.body.total, 6);
    assert.equal(compressed.body.items.length, 6);
    const plain = await request(app)
      .get("/nichd-pub/api/works")
      .set("Accept-Encoding", "identity")
      .expect(200);
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.deepEqual(plain.body, compressed.body);
    const health = await request(app)
      .get("/health")
      .set("Accept-Encoding", "gzip")
      .expect(200);
    assert.equal(health.headers["content-encoding"], undefined);
  } finally {
    db.close();
  }
});

test("Hashed build assets are immutable while the HTML shell is revalidated", async (t) => {
  const assets = path.resolve("dist/assets");
  if (!existsSync(assets)) return t.skip("No local build output");
  const script = readdirSync(assets).find((f) => /^index-.*\.js$/.test(f));
  if (!script) return t.skip("No hashed entry script in build output");
  const db = openDb(":memory:");
  try {
    const app = createApp(db, { accessToken: "" });
    const asset = await request(app)
      .get(`/nichd-pub/assets/${script}`)
      .set("Accept-Encoding", "gzip")
      .buffer(true)
      .parse(raw)
      .expect(200);
    assert.match(asset.headers["cache-control"], /immutable/);
    assert.match(asset.headers["cache-control"], /max-age=31536000/);
    assert.equal(asset.headers["content-encoding"], "gzip");
    assert.ok(decode(asset.body, "gzip").length > 1024);
    const shell = await request(app)
      .get("/nichd-pub/")
      .set("Accept-Encoding", "gzip")
      .expect(200);
    assert.equal(shell.headers["cache-control"], "no-cache");
    assert.match(shell.headers["content-type"], /text\/html/);
    assert.match(shell.text, /<div id="root">/);
    const revalidated = await request(app)
      .get(`/nichd-pub/assets/${script}`)
      .set("If-None-Match", asset.headers.etag)
      .set("Accept-Encoding", "gzip")
      .expect(304);
    assert.equal(revalidated.headers["content-encoding"], undefined);
  } finally {
    db.close();
  }
});
