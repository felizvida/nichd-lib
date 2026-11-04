import { test, expect } from "@playwright/test";

test("independent source checks show checked and conflicting evidence without claiming complete identity coverage", async ({
  page,
}) => {
  await page.route("**/api/identity-resolution?*", async (route) => {
    const response = await route.fetch();
    const result = await response.json();
    if (result.items[0])
      result.items[0].evidence = {
        metadata: { status: "complete" },
        supplementalMetadata: [
          { provider: "crossref", status: "complete" },
          {
            provider: "europepmc",
            status: "conflict",
            reason: "author_count_conflict",
          },
        ],
      };
    await route.fulfill({ response, json: result });
  });
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page
    .getByRole("region", { name: "Author identity review" })
    .getByRole("combobox", { name: "Priority", exact: true })
    .selectOption("all");
  const first = page
    .getByRole("region", { name: "Author identity review" })
    .locator("details")
    .first();
  await first.locator("summary").click();
  await expect(first.getByText("Primary metadata: checked")).toBeVisible();
  await expect(
    first.getByText(
      "Crossref: checked · Europe PMC: conflict (author count conflict)",
    ),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
test("directory selection uses names and clears an old selection when the search changes", async ({
  page,
}) => {
  const name =
    "Test Scientist With An Exceptionally Long Historical Directory Display Name";
  await page.route("**/api/people?q=*", (r) =>
    r.fulfill({
      json: [
        {
          id: "fixture-person",
          name,
          status: "alumni",
          role: "fellow",
          source_date: "2025-01-01",
        },
      ],
    }),
  );
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page
    .getByRole("region", { name: "Author identity review" })
    .getByRole("combobox", { name: "Priority", exact: true })
    .selectOption("all");
  const row = page
    .getByRole("region", { name: "Author identity review" })
    .locator("details")
    .first();
  await row.locator("summary").click();
  await row.getByLabel("Find a directory person").fill("Test");
  const select = row.getByLabel("Directory person", { exact: true });
  await expect(select.locator("option").filter({ hasText: name })).toHaveCount(
    1,
  );
  await select.selectOption("fixture-person");
  await row
    .getByLabel("Evidence and source link")
    .fill("Synthetic independently checked source supports this identity");
  await expect(
    row.getByRole("button", { name: "Verify identity", exact: true }),
  ).toBeEnabled();
  await row.getByLabel("Find a directory person").fill("Other");
  await expect(
    row.getByRole("button", { name: "Verify identity", exact: true }),
  ).toBeDisabled();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
test("identity queue exposes dated evidence, safe review and responsive navigation", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const queue = page.getByRole("region", { name: "Author identity review" });
  await queue
    .getByRole("combobox", { name: "Priority", exact: true })
    .selectOption("all");
  await expect(
    queue.getByRole("heading", { name: "Author identities" }),
  ).toBeVisible();
  await expect(queue.getByText(/source appearances/)).toBeVisible();
  const cases = queue.locator("details");
  expect(await cases.count()).toBeGreaterThan(0);
  await cases.first().locator("summary").click();
  await expect(
    cases.first().getByLabel("Evidence and source link"),
  ).toBeVisible();
  await expect(
    cases.first().getByRole("button", { name: "Verify identity", exact: true }),
  ).toBeDisabled();
  await expect(
    cases.first().getByRole("button", { name: "Request source check" }),
  ).toBeDisabled();
  await queue.getByLabel("Period").selectOption("all");
  await expect(queue.getByText(/source appearances/)).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
  await page.screenshot({
    path: `test-results/identity-review-${test.info().project.name}.png`,
    fullPage: true,
  });
});
