import { test, expect } from "@playwright/test";

test("Enter and the search button retain author constraints when a year filter changes", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const input = page.getByRole("textbox", { name: "Search papers" });
  await input.fill("Test Scientist");
  await input.press("Enter");
  const interpretation = page.getByRole("region", {
    name: "Search interpretation",
  });
  await expect(interpretation).toContainText("Author: Test Scientist");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  const pending = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/search") &&
      request.postDataJSON().filters.year === "2026",
  );
  await page
    .getByLabel("Publication year", { exact: true })
    .selectOption("2026");
  expect((await pending).postDataJSON().query).toBe("Test Scientist");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await expect(interpretation).toContainText("Author: Test Scientist");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
});

test("author results keep their complete total and next-page navigation", async ({
  page,
}, testInfo) => {
  const fixture = await page.request
    .get("/nichd-pub/api/works?limit=1")
    .then((r) => r.json());
  await page.route("**/api/search", async (route) => {
    const body = route.request().postDataJSON();
    const offset = body.offset || 0;
    await route.fulfill({
      json: {
        version: "synthetic-browser-fixture",
        status: "ready",
        mode: "metadata",
        total: 241,
        candidateCount: 241,
        indexedCount: 0,
        unindexedCount: 0,
        capped: false,
        offset,
        limit: 30,
        plan: {
          query: body.query,
          authors: [{ name: "Cuilin Zhang", keys: ["cuilin zhang"] }],
          topic: "",
          yearFrom: null,
          yearTo: null,
          identifiers: [],
          warnings: [
            "Author matches use printed publication names; identical names do not establish the same person.",
          ],
          clarification: null,
        },
        items: Array.from({ length: Math.min(30, 241 - offset) }, (_, i) => ({
          ...fixture.items[0],
          id: `synthetic-search-${offset + i}`,
          title: `Synthetic author result ${offset + i + 1}`,
          authors: [{ name: "Cuilin Zhang" }],
        })),
      },
    });
  });
  await page.goto("/nichd-pub/");
  await page
    .getByRole("textbox", { name: "Search papers" })
    .fill("Cuilin Zhang");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Library 241" }),
  ).toBeVisible();
  await expect(page.locator(".pagination")).toContainText("1–30 of 241");
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(page.locator(".pagination")).toContainText("31–60 of 241");
  await expect(page.locator(".paper-title").first()).toHaveText(
    "Synthetic author result 31",
  );
  await page.screenshot({
    path: `test-results/research-search-${testInfo.project.name}.png`,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
});

test("an old search response cannot overwrite a newer author query", async ({
  page,
}) => {
  let releaseOld: () => void = () => {};
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let oldStarted = false;
  await page.route("**/api/search", async (route) => {
    if (route.request().postDataJSON().query !== "Test Scientist")
      return route.continue();
    oldStarted = true;
    await oldGate;
    await route.fulfill({
      json: {
        version: "delayed-fixture",
        mode: "metadata",
        total: 0,
        items: [],
        plan: {
          authors: [{ name: "STALE RESPONSE" }],
          topic: "",
          yearFrom: null,
          yearTo: null,
          identifiers: [],
          warnings: [],
          clarification: null,
        },
      },
    });
  });
  await page.goto("/nichd-pub/");
  const input = page.getByRole("textbox", { name: "Search papers" });
  await input.fill("Test Scientist");
  await input.press("Enter");
  await expect.poll(() => oldStarted).toBe(true);
  await input.fill("Example Collaborator");
  await input.press("Enter");
  const interpretation = page.getByRole("region", {
    name: "Search interpretation",
  });
  await expect(interpretation).toContainText("Author: Example Collaborator");
  const completed = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/search") &&
      r.request().postDataJSON().query === "Test Scientist",
  );
  releaseOld();
  await completed;
  await expect(interpretation).toContainText("Author: Example Collaborator");
  await expect(page.locator(".paper-row")).toHaveCount(5);
});

test("a surname offers source-name choices instead of silently choosing a person", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const input = page.getByRole("textbox", { name: "Search papers" });
  await input.fill("Scientist");
  await input.press("Enter");
  const interpretation = page.getByRole("region", {
    name: "Search interpretation",
  });
  await expect(interpretation).toContainText("Use a full author name");
  await interpretation
    .getByRole("button", { name: "Test Scientist", exact: true })
    .click();
  await expect(interpretation).toContainText("Author: Test Scientist");
  await expect(page.locator(".paper-row")).toHaveCount(5);
});
