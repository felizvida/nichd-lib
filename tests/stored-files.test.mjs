import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb, upsertWork, digest } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";

test("stored PDF and XML downloads preserve content, format, and access boundary", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "stored-files-"));
  const db = openDb(":memory:");
  try {
    const work = upsertWork(db, { sourceId: "file-test", title: "File fixture" }, "test");
    const app = createApp(db, { dataRoot: root, accessToken: "reader", curatorToken: "curator", publicRead: false });
    for (const [extension, media, content] of [
      ["pdf", "application/pdf", "%PDF-1.7\nfixture bytes"],
      ["xml", "application/xml", "<article><body>fixture</body></article>"],
    ]) {
      const id = `file:${digest(content)}`;
      writeFileSync(path.join(root, `fixture.${extension}`), content);
      db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?)").run(
        id, work.id, `fixture.${extension}`, digest(content), media,
        "https://example.org/article", "fixture", "fixture", new Date().toISOString(),
      );
      const route = "/nichd-pub/api/files/" + encodeURIComponent(id);
      await request(app).get(route).expect(401);
      const response = await request(app).get(route).set("Authorization", "Bearer reader").expect(200);
      assert.match(response.headers["content-type"], new RegExp(media));
      assert.ok(response.headers["content-disposition"].includes(`${work.id}.${extension}`));
      assert.equal(response.text ?? response.body.toString(), content);
    }
    await request(app).get("/nichd-pub/api/files/missing").set("Authorization", "Bearer reader").expect(404);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
