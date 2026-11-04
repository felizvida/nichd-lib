import { test, expect } from "@playwright/test";

test("DIR clusters color authors, legend, reader and coauthor nodes", async ({
  page,
}, testInfo) => {
  await page.goto("/nichd-pub/");
  const roles = [
    "research_support_staff",
    "administrative_staff",
    "contractor",
    "dir_other",
    "der",
    "dea",
    "ncmrr",
    "nichd_other",
    "dir_alumni",
    "alumni",
  ];
  const row = page.locator(".paper-row").first();
  const activeAlum = row.locator("[data-author-role=der]");
  await expect(activeAlum).toHaveAttribute("data-dir-alum", "true");
  // v0.4.38 intentionally removed diagnostic identity/alumni hover text.
  // This fixture has no useful current role/lab introduction.
  await expect(activeAlum).not.toHaveAttribute("title");
  await expect(activeAlum).toHaveAttribute("aria-label", /Verified NICHD author/);
  const colors = new Set<string>();
  for (const role of roles) {
    const author = row.locator(`[data-author-role=${role}]`);
    await expect(author).toBeVisible();
    colors.add(await author.evaluate((e) => getComputedStyle(e).color));
  }
  expect(colors.size).toBe(roles.length);
  await page
    .getByRole("button", { name: "Use dark theme", exact: true })
    .click();
  for (const role of roles) {
    const darkColor = await row
      .locator(`[data-author-role=${role}]`)
      .evaluate((e) => getComputedStyle(e).color);
    expect(colors.has(darkColor)).toBe(false);
  }
  await page
    .getByRole("button", { name: "Use light theme", exact: true })
    .click();
  await page.getByText("Author colors", { exact: true }).click();
  for (const label of [
    "Research support staff",
    "Administrative staff",
    "Contractor",
    "DIR–Other",
    "Volunteer / emeritus",
    "DER",
    "DEA",
    "NCMRR",
    "NICHD-other",
    "DIR alum",
    "Other alum",
  ])
    await expect(
      page.locator(".author-legend").getByText(label, { exact: true }),
    ).toBeVisible();
  await page.screenshot({
    path: `test-results/role-clusters-${testInfo.project.name}-library.png`,
  });
  await row.locator(".paper-title").click();
  for (const role of roles)
    await expect(
      page.getByRole("dialog").locator(`[data-author-role=${role}]`),
    ).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Research atlas", exact: true })
    .click();
  await page
    .getByRole("tab", { name: "Coauthor network", exact: true })
    .click();
  for (const role of roles)
    await expect(
      page.locator(`.react-flow__node.nichd-role-${role}`),
    ).toBeVisible();
  const nodeColors = new Set(
    await page
      .locator(".react-flow__node.author-role-node")
      .evaluateAll((nodes) =>
        nodes.map((node) => getComputedStyle(node).color),
      ),
  );
  expect(nodeColors.size).toBe(14);
  await page.screenshot({
    path: `test-results/role-clusters-${testInfo.project.name}-graph.png`,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
