import { test, expect } from "@playwright/test";

test("pending stored metadata offers retry without presenting a zero result or changing the topic", async ({
  page,
}) => {
  let first = true;
  await page.route("**/api/search", async (route) => {
    if (!first) return route.continue();
    first = false;
    const response = await route.fetch(),
      result = await response.json();
    await route.fulfill({
      json: {
        ...result,
        status: "unavailable",
        reason: "metadata_updating",
        message:
          "Author metadata is being updated. Try this search again shortly.",
        total: 0,
        items: [],
      },
    });
  });
  await page.goto("/nichd-pub/");
  const input = page.getByLabel("Search papers"),
    plan = page.getByRole("region", { name: "Search interpretation" });
  await input.fill("DER papers");
  await input.press("Enter");
  await expect(
    plan.getByRole("button", { name: "Retry search" }),
  ).toBeVisible();
  await expect(plan).not.toContainText("No papers matched");
  await expect(plan.getByRole("button", { name: "Edit topic" })).toHaveCount(0);
  await plan.getByRole("button", { name: "Retry search" }).click();
  await expect(page.locator(".paper-row")).toHaveCount(5);
});

test("natural metadata requests expose editable groups, preserve pagination scope and use no AI", async ({
  page,
}, info) => {
  let ai = 0;
  const requests: Record<string, unknown>[] = [];
  await page.route("**/api/ai", (route) => {
    ai++;
    return route.abort();
  });
  await page.route("**/api/search", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.continue();
  });
  await page.goto("/nichd-pub/");
  const input = page.getByLabel("Search papers"),
    plan = page.getByRole("region", { name: "Search interpretation" });
  await input.fill("find all DER papers");
  await input.press("Enter");
  await expect(plan).toContainText("Verified authors (every group): DER");
  await expect(plan).toContainText("not roles at publication");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.locator(".paper-match-reason summary").first().click();
  await expect(page.locator(".paper-match-reason").first()).toContainText(
    "Verified author groups",
  );
  await plan.getByText("Search details", { exact: true }).click();
  await page
    .getByLabel("Verified author groups", { exact: true })
    .selectOption(["dea", "trainee"]);
  await plan.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(plan).toContainText("Trainee · DEA");
  await page.getByLabel("Author group relationship").selectOption("any");
  await expect(plan).toContainText("Verified authors (any group)");
  await page
    .getByLabel("Excluded author groups", { exact: true })
    .selectOption(["pi"]);
  await plan.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(plan).toContainText("Without verified: PI / research leader");
  await expect(plan).toContainText("No papers matched this scope");
  await page
    .getByLabel("Verified author groups", { exact: true })
    .selectOption([]);
  await page
    .getByLabel("Excluded author groups", { exact: true })
    .selectOption([]);
  await plan.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(plan).toContainText("All papers");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await input.fill("papers by postdocs");
  await input.press("Enter");
  await expect(
    plan.getByRole("button", { name: "Use the Trainee group" }),
  ).toBeVisible();
  await plan.getByRole("button", { name: "Use the Trainee group" }).click();
  await expect(plan).toContainText("Verified authors (every group): Trainee");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await plan.screenshot({
    path: `test-results/research-metadata-${info.project.name}.png`,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  expect(requests[0].query).toBe("find all DER papers");
  expect(ai).toBe(0);
});
