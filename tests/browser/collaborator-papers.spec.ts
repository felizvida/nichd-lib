import { test, expect } from "@playwright/test";

test("node papers stay under the map, follow its years, paginate, open details and update without AI", async ({
  page,
}, info) => {
  await page.clock.install();
  const rows = (await (await page.request.get("/nichd-pub/api/works")).json())
    .items;
  let revision = 1,
    ai = 0,
    evidenceRequests = 0;
  const paperQueries: URL[] = [];
  const tags: (string | undefined)[] = [];
  await page.route("**/api/ai", (route) => {
    ai++;
    return route.abort();
  });
  await page.route("**/api/collaborators/map", (route) => {
    tags.push(route.request().headers()["if-none-match"]);
    return route.fulfill({
      headers: { ETag: `"map-${revision}"` },
      json: {
        revision: String(revision),
        updatedAt: "2026-10-28",
        meta: {
          corpus: 200,
          sourcePapers: 200,
          mappedPapers: 200,
          nodes: 2,
          minYear: 1966,
          maxYear: revision === 1 ? 2026 : 2027,
          mappedYears: { 2025: 100, 2026: 100 },
        },
        nodes: [
          {
            id: "org:alpha",
            label: "Alpha University",
            kind: "university",
            country: "United States",
            city: "Baltimore",
            lat: 39,
            lng: -76,
            papers: 199 + revision,
            years: {
              2025: 100,
              2026: 100,
              ...(revision > 1 ? { 2027: 1 } : {}),
            },
          },
          {
            id: "country:GB",
            label: "United Kingdom",
            kind: "country",
            country: "United Kingdom",
            city: "",
            lat: 52,
            lng: 0,
            papers: 150,
            years: { 2026: 150 },
          },
        ],
        edges: [],
      },
    });
  });
  await page.route("**/api/collaborators/papers?*", (route) => {
    const url = new URL(route.request().url());
    paperQueries.push(url);
    const offset = Number(url.searchParams.get("offset"));
    const total = revision === 1 ? 35 : 36;
    const items = Array.from(
      { length: Math.min(30, total - offset) },
      (_, i) => ({
        ...rows[i % rows.length],
        id: i === 0 && offset === 0 ? rows[0].id : `ui-paper-${offset + i}`,
        title: `${offset + i === 0 ? "Selected" : "Linked"} paper ${offset + i + 1}`,
      }),
    );
    return route.fulfill({
      json: { items, total, offset, limit: 30, revision: String(revision) },
    });
  });
  await page.route("**/api/collaborators/papers/*/evidence?*", (route) => {
    evidenceRequests++;
    return route.fulfill({
      json: {
        items: [
          {
            author: "Source Author",
            affiliation: "Alpha University, Baltimore, United States",
            method: "Local ROR organization match",
            organization: {
              id: "https://ror.org/fixture",
              label: "Alpha University",
            },
            referenceVersion: "2.14",
          },
        ],
      },
    });
  });
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "Research atlas", exact: true })
    .click();
  const map = page.locator("#collab-atlas");
  await expect(map).toHaveAttribute("aria-busy", "false");
  const alpha = map.locator('circle[data-node-id="org:alpha"]');
  await alpha.focus();
  await page.keyboard.press("Enter");
  await expect(alpha).toHaveAttribute("aria-pressed", "true");
  const papers = map.getByRole("region", {
    name: "Papers for selected destination",
  });
  await expect(
    papers.getByRole("heading", { name: "Alpha University" }),
  ).toBeVisible();
  await expect(papers.locator("li")).toHaveCount(30);
  expect(evidenceRequests).toBe(0);
  await papers.locator("summary").first().click();
  await expect(papers).toContainText("Source Author");
  await expect(papers).toContainText(
    "Alpha University, Baltimore, United States",
  );
  expect(evidenceRequests).toBe(1);
  expect((await papers.boundingBox())!.y).toBeGreaterThan(
    (await map.locator(".ca-frame-scroll").boundingBox())!.y,
  );
  expect(paperQueries.at(-1)!.searchParams.get("node")).toBe("org:alpha");
  await papers.getByRole("button", { name: "Next", exact: true }).click();
  await expect(papers.locator("li")).toHaveCount(5);
  await papers.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(papers.locator("li")).toHaveCount(30);
  await papers
    .getByRole("button", { name: "Selected paper 1", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await map.locator("#ca-from").focus();
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() => paperQueries.at(-1)?.searchParams.get("from"))
    .toBe("1967");
  revision = 2;
  await page.clock.fastForward(31000);
  await expect(alpha).toHaveAttribute("aria-label", /201 papers/);
  await expect(papers).toContainText("36 papers");
  expect(tags.at(-1)).toBe('"map-1"');
  await expect(map.locator("#ca-from")).toHaveValue("1967");
  await expect(map.locator("#ca-through")).toHaveValue("2027");
  await expect
    .poll(() => paperQueries.at(-1)?.searchParams.get("through"))
    .toBe("2027");
  await map.locator('circle[data-node-id="country:GB"]').click();
  await expect(
    papers.getByRole("heading", { name: "United Kingdom" }),
  ).toBeVisible();
  await expect
    .poll(() => paperQueries.at(-1)?.searchParams.get("node"))
    .toBe("country:GB");
  await papers.getByRole("heading").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: `test-results/collaborator-papers-${info.project.name}.png`,
    fullPage: false,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  await papers.getByRole("button", { name: "Clear selection" }).click();
  await expect(papers).toHaveCount(0);
  await alpha.click();
  await expect(papers).toBeVisible();
  await map.locator("#ca-through").focus();
  await page.keyboard.press("Home");
  await expect(papers).toHaveCount(0);
  expect(ai).toBe(0);
});

test("switching nodes ignores a late paper response", async ({ page }) => {
  let release!: () => void,
    started = false;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/collaborators/map", (route) =>
    route.fulfill({
      json: {
        revision: "race",
        meta: {
          corpus: 200,
          sourcePapers: 200,
          mappedPapers: 200,
          nodes: 2,
          minYear: 1966,
          maxYear: 2026,
          mappedYears: { 2026: 200 },
        },
        nodes: [
          {
            id: "org:alpha",
            label: "Alpha University",
            kind: "university",
            country: "United States",
            lat: 39,
            lng: -76,
            papers: 200,
            years: { 2026: 200 },
          },
          {
            id: "country:GB",
            label: "United Kingdom",
            kind: "country",
            country: "United Kingdom",
            lat: 52,
            lng: 0,
            papers: 150,
            years: { 2026: 150 },
          },
        ],
        edges: [],
      },
    }),
  );
  await page.route("**/api/collaborators/papers?*", async (route) => {
    const alpha =
      new URL(route.request().url()).searchParams.get("node") === "org:alpha";
    if (alpha) {
      started = true;
      await held;
    }
    await route.fulfill({
      json: {
        items: [
          {
            id: "race",
            title: alpha ? "Late Alpha paper" : "Current UK paper",
            journal: "Fixture",
            published: "2026",
          },
        ],
        total: 1,
      },
    });
  });
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "Research atlas", exact: true })
    .click();
  const map = page.locator("#collab-atlas"),
    papers = map.getByRole("region", {
      name: "Papers for selected destination",
    });
  await expect(map).toHaveAttribute("aria-busy", "false");
  await map.locator('circle[data-node-id="org:alpha"]').click();
  await expect.poll(() => started).toBe(true);
  await map.locator('circle[data-node-id="country:GB"]').click();
  await expect(papers).toContainText("Current UK paper");
  release();
  await expect(papers).not.toContainText("Late Alpha paper");
});
