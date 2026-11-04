import { test, expect } from "@playwright/test";

test("directory cases show both records, require evidence and retain a saved decision", async ({
  page,
}) => {
  let recorded = false;
  await page.route("**/api/directory-review?*", async (route) => {
    const fixtureURL = new URL(route.request().url());
    fixtureURL.searchParams.set("status", "all");
    const response = await route.fetch({ url: fixtureURL.toString() }),
      data = await response.json();
    if (recorded) {
      data.counts.pending = 0;
      data.counts.same_person = 1;
      if (
        new URL(route.request().url()).searchParams.get("status") === "pending"
      ) {
        data.items = [];
        data.total = 0;
      } else {
        data.items[0].state = "same_person";
        data.items[0].history = [
          {
            id: "fixture-decision",
            decision: "same_person",
            targetName: "Elena Navarro",
            reviewed_by: "Browser reviewer",
            recorded_at: "2026-11-01T12:00:00Z",
            evidence_source: "Synthetic NED name history",
            evidence_date: "2026-10-30",
            rationale:
              "The independently documented name history connects both records.",
            active: 1,
          },
        ];
      }
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/directory-review/*/decision", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.decision).toBe("same_person");
    expect(body.targetPersonId).toBe("appcost:review-fixture");
    expect(body.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(body.evidenceDate).toBe("2026-10-30");
    recorded = true;
    await route.fulfill({
      json: { recorded: true, identityChangesApplied: false },
    });
  });
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const queue = page.getByRole("region", {
    name: "Directory identity conflicts",
  });
  const row = queue.locator(".directory-case").first();
  await row.locator(":scope > summary").click();
  await expect(
    row.getByRole("heading", { name: "AppCost", exact: true }),
  ).toBeVisible();
  await expect(
    row.getByRole("heading", { name: "Library", exact: true }),
  ).toBeVisible();
  const save = row.getByRole("button", {
    name: "Record decision",
    exact: true,
  });
  await expect(save).toBeDisabled();
  await row.getByLabel("Same person", { exact: true }).check();
  await row
    .getByLabel("Matching library identity")
    .selectOption("appcost:review-fixture");
  await row
    .getByLabel("Reason", { exact: true })
    .fill("The independently documented name history connects both records.");
  await row.getByLabel("Reviewer", { exact: true }).fill("Browser reviewer");
  await expect(save).toBeDisabled();
  await row
    .getByLabel("Evidence source", { exact: true })
    .fill("Synthetic NED name history");
  await row
    .getByLabel("Evidence observed on", { exact: true })
    .fill("2026-10-30");
  await expect(save).toBeEnabled();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await queue.screenshot({
    path: `test-results/directory-review-${test.info().project.name}-light.png`,
  });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await queue.screenshot({
    path: `test-results/directory-review-${test.info().project.name}-dark.png`,
  });
  await save.click();
  await expect(
    queue.getByText("Decision recorded. Identity links remain held."),
  ).toBeVisible();
  await expect(queue.getByText("No cases in this view.")).toBeVisible();
  await queue.getByLabel("Directory outcome").selectOption("decided");
  const saved = queue.locator(".directory-case").first();
  await saved.locator(":scope > summary").click();
  await saved.getByText("Decision history (1)", { exact: true }).click();
  await expect(
    saved.getByText("Selected identity: Elena Navarro"),
  ).toBeVisible();
});

test("uncertain decisions need a reason and stale saves leave the form for review", async ({
  page,
}) => {
  await page.route("**/api/directory-review/*/decision", (route) =>
    route.fulfill({
      status: 409,
      json: {
        error:
          "Evidence or a review decision changed. Reload before reviewing.",
      },
    }),
  );
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const queue = page.getByRole("region", {
    name: "Directory identity conflicts",
  });
  const row = queue.locator(".directory-case").first();
  await row.locator(":scope > summary").click();
  await row.getByLabel("Uncertain", { exact: true }).check();
  const save = row.getByRole("button", {
    name: "Record decision",
    exact: true,
  });
  await expect(save).toBeDisabled();
  await row
    .getByLabel("Reason", { exact: true })
    .fill("Independent name-history evidence is still unavailable.");
  await row.getByLabel("Reviewer", { exact: true }).fill("Browser reviewer");
  await save.click();
  await expect(row.getByRole("alert")).toHaveText(/Reload before reviewing/);
  await expect(row.getByLabel("Reason", { exact: true })).toHaveValue(
    "Independent name-history evidence is still unavailable.",
  );
  await expect(
    queue.getByRole("button", { name: "Reload directory cases" }),
  ).toBeVisible();
});

test("readers do not see or request the directory review queue", async ({
  page,
}) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/directory-review"))
      requests.push(request.url());
  });
  await page.route("**/api/status", async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    data.access = { ...data.access, role: "reader", canCurate: false };
    await route.fulfill({ response, json: data });
  });
  await page.goto("/nichd-pub/");
  await expect(
    page.getByRole("button", { name: "Library", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Review", exact: true }),
  ).toHaveCount(0);
  expect(requests).toEqual([]);
});
