import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";

test("yearly Word export preserves the calendar year across reload and Back", async ({ page }, testInfo) => {
  await page.goto("/nichd-pub/?view=publications&month=2026-01");
  await page.getByLabel("Publication period").selectOption("year");
  await page.getByLabel("Publication year").fill("2026");
  await expect(page.locator(".publication-row")).toHaveCount(5);
  await expect(page.getByRole("button", { name: "Download PDF", exact: true })).toHaveCount(0);
  const [word] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download Word", exact: true }).click()]);
  expect(word.suggestedFilename()).toBe("nichd-publications-year-2026-publication.docx");
  const parts = unzipSync(await readFile((await word.path())!));
  expect(strFromU8(parts["word/document.xml"])).toContain("Year 2026");
  expect((strFromU8(parts["word/document.xml"]).match(/Synthetic browser test paper \d:/g) || [])).toHaveLength(5);
  expect(strFromU8(parts["word/settings.xml"])).not.toContain("w:updateFields");
  await word.saveAs(testInfo.outputPath("yearly-publications.docx"));
  await page.reload();
  await expect(page.getByLabel("Publication period")).toHaveValue("year");
  await expect(page.getByLabel("Publication year")).toHaveValue("2026");
  await page.getByLabel("Publication year").fill("2025");
  await expect(page.getByText("No publications in this year.")).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel("Publication year")).toHaveValue("2026");
  await expect(page.locator(".publication-row")).toHaveCount(5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("yearly-publications.png"), fullPage: true });
  await page.getByLabel("Publication period").selectOption("month");
  await expect(page.getByLabel("Publication month")).toHaveValue("2026-01");
  await expect(page.getByRole("button", { name: "Download PDF", exact: true })).toBeVisible();
});

test("retired Reading List leaves bookmarks intact and old links show the full Library", async ({ page }, testInfo) => {
  const bookmarks = '["retained-bookmark"]';
  await page.addInitScript((value) => {
    if (localStorage.getItem("nichd-reading-list") === null) localStorage.setItem("nichd-reading-list", value);
  }, bookmarks);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/api/works")) requests.push(request.url());
  });
  await page.goto("/nichd-pub/?list=saved");
  await expect(page.getByRole("heading", { name: /^Library/ })).toBeVisible();
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await expect(page.getByRole("button", { name: /Reading list|Export list|Save to reading list/i })).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).searchParams.get("list")).toBeNull();
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(url => !new URL(url).searchParams.has("ids"))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("library-no-reading-list.png"), fullPage: true });
  await page.locator(".paper-title").first().click();
  await expect(page.locator(".reader-dialog")).toBeVisible();
  await expect(page.locator(".reader-dialog").getByRole("button", { name: /^(Save|Saved)$/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => localStorage.getItem("nichd-reading-list"))).toBe(bookmarks);
  await page.reload();
  expect(await page.evaluate(() => localStorage.getItem("nichd-reading-list"))).toBe(bookmarks);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test("page size and direct jumps survive reload and Back in Library and search", async ({ page }) => {
  const fixture = await page.request.get("/nichd-pub/api/works?limit=1").then((r) => r.json());
  const result = (offset: number, limit: number) => ({ total: 85, items: Array.from({ length: Math.min(limit, 85 - offset) }, (_, i) => ({ ...fixture.items[0], id: `page-${offset + i}`, title: `Pagination fixture ${offset + i + 1}` })) });
  await page.route("**/api/works?*", (route) => { const p = new URL(route.request().url()).searchParams; return route.fulfill({ json: result(Number(p.get("offset")), Number(p.get("limit"))) }); });
  await page.goto("/nichd-pub/");
  await expect(page.locator(".paper-row")).toHaveCount(30);
  await page.getByLabel("Papers per page").selectOption("10");
  await expect(page.locator(".paper-row")).toHaveCount(10);
  await page.getByRole("checkbox", { name: "Select Pagination fixture 1", exact: true }).check();
  await page.getByLabel("Page number").fill("7");
  await page.getByRole("button", { name: "Go", exact: true }).click();
  await expect(page.locator(".paper-title").first()).toHaveText("Pagination fixture 61");
  await page.getByRole("checkbox", { name: "Select Pagination fixture 61", exact: true }).check();
  await expect(page.getByLabel("Paper selection and exports")).toContainText("2 selected");
  await expect(page).toHaveURL(/page=7.*size=10/);
  await page.reload();
  await expect(page.getByLabel("Page number")).toHaveValue("7");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.locator(".paper-title").first()).toHaveText("Pagination fixture 71");
  await page.goBack();
  await expect(page.locator(".paper-title").first()).toHaveText("Pagination fixture 61");
  await page.route("**/api/search", (route) => { const body = route.request().postDataJSON(); return route.fulfill({ json: { ...result(body.offset, body.limit), status: "ready", mode: "metadata", version: "fixture", offset: body.offset, limit: body.limit, plan: { authors: [], topic: body.query, warnings: [], identifiers: [] } } }); });
  await page.getByLabel("Search papers").fill("placenta");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator(".paper-row")).toHaveCount(10);
  await page.getByLabel("Papers per page").selectOption("50");
  await expect(page.locator(".paper-row")).toHaveCount(50);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.locator(".paper-title").first()).toHaveText("Pagination fixture 51");
  await expect(page.locator(".paper-row")).toHaveCount(35);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test("selected papers export exactly to EndNote and a real PDF", async ({ page }, testInfo) => {
  await page.goto("/nichd-pub/");
  const boxes = page.getByRole("checkbox", { name: /^Select Synthetic/ });
  await boxes.nth(0).check();
  await boxes.nth(2).check();
  const bar = page.getByLabel("Paper selection and exports");
  await expect(bar).toContainText("2 selected");
  const [ris] = await Promise.all([page.waitForEvent("download"), bar.getByRole("button", { name: "EndNote (.ris)" }).click()]);
  const text = await readFile((await ris.path())!, "utf8");
  expect(text.match(/^TY  - /gm)).toHaveLength(2);
  expect(text).toContain("Synthetic browser test paper 5:");
  expect(text).toContain("Synthetic browser test paper 3:");
  const [pdf] = await Promise.all([page.waitForEvent("download"), bar.getByRole("button", { name: "Download PDF" }).click()]);
  expect((await readFile((await pdf.path())!)).subarray(0, 5).toString()).toBe("%PDF-");
  await pdf.saveAs(testInfo.outputPath("selected-papers.pdf"));
  await bar.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(bar.getByRole("button", { name: "Download PDF" })).toHaveCount(0);
  await bar.getByRole("button", { name: "Select page" }).click();
  await expect(boxes).toHaveCount(5);
  await expect(bar).toContainText("5 selected");
});

test("weekly report includes the Monday–Sunday date range and downloads PDF", async ({ page }, testInfo) => {
  await page.goto("/nichd-pub/?view=publications&period=week&week=2026-01-02");
  await expect(page.getByLabel("Publication week")).toHaveValue("2025-12-29");
  await expect(page.locator(".publication-row")).toHaveCount(4);
  await expect(page.getByText("December 29, 2025 – January 4, 2026 · 4 publications")).toBeVisible();
  const [pdf] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download PDF", exact: true }).click()]);
  expect(pdf.suggestedFilename()).toBe("nichd-publications-week-2025-12-29-publication.pdf");
  expect((await readFile((await pdf.path())!)).subarray(0, 5).toString()).toBe("%PDF-");
  await pdf.saveAs(testInfo.outputPath("weekly-publications.pdf"));
  const [word] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download Word", exact: true }).click()]);
  expect(word.suggestedFilename()).toBe("nichd-publications-week-2025-12-29-publication.docx");
  const document = strFromU8(unzipSync(await readFile((await word.path())!))["word/document.xml"]);
  expect(document).toContain("Week of Dec 29, 2025");
  expect((document.match(/Synthetic browser test paper \d:/g) || [])).toHaveLength(4);
  expect(document).not.toContain("publication0"); // These fixture records have no DOI/PMID.
  await word.saveAs(testInfo.outputPath("weekly-publications.docx"));
  await page.getByLabel("Publication week").fill("2026-01-05");
  await expect(page.locator(".publication-row")).toHaveCount(1);
  await page.reload();
  await expect(page.getByLabel("Publication period")).toHaveValue("week");
  await expect(page.getByLabel("Publication week")).toHaveValue("2026-01-05");
  await page.screenshot({ path: testInfo.outputPath("weekly-publications.png"), fullPage: true });
});

test("monthly Word download preserves the selected month and reader controls", async ({ page }, testInfo) => {
  await page.goto("/nichd-pub/?view=publications&month=2026-01");
  await expect(page.locator(".publication-row")).toHaveCount(5);
  const [word] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download Word", exact: true }).click()]);
  expect(word.suggestedFilename()).toBe("nichd-publications-2026-01-publication.docx");
  const parts = unzipSync(await readFile((await word.path())!));
  const document = strFromU8(parts["word/document.xml"]);
  expect(document).toContain("Month of January 2026");
  expect((document.match(/Synthetic browser test paper \d:/g) || [])).toHaveLength(5);
  await word.saveAs(testInfo.outputPath("monthly-publications.docx"));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
