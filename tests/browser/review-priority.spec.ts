import { test, expect } from "@playwright/test";
test("a priority case is shown with its evidence and retained backlog counts",async({page})=>{
  await page.route('**/api/identity-resolution?*',async route=>{
    const url=new URL(route.request().url());url.searchParams.set('triage','all');
    const response=await route.fetch({url:url.toString()}),data=await response.json();
    data.items=data.items.slice(0,1);data.total=1;data.triageSummary={attention:1,evidence:4,roles:0,total:5};
    data.items[0].status='needs_identity_review';data.items[0].reason='ambiguous_directory_name';data.items[0].label='Identity evidence needs review';
    await route.fulfill({response,json:data});
  });
  await page.goto('/nichd-pub/');await page.getByRole('button',{name:'Review',exact:true}).click();
  const queue=page.getByRole('region',{name:'Author identity review'});
  await expect(queue.getByRole('combobox',{name:'Priority',exact:true})).toHaveValue('attention');
  await expect(queue.getByText(/1 cases in this view · 5 recorded review appearances/)).toBeVisible();
  await queue.locator('details').first().locator('summary').click();
  await expect(queue.getByLabel('Evidence and source link')).toBeVisible();
  await queue.screenshot({path:`test-results/review-priority-${test.info().project.name}.png`});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test("an older backend cannot silently show the full backlog as priority decisions",async({page})=>{
  await page.route('**/api/identity-resolution?*',async route=>{
    const response=await route.fetch(),data=await response.json();delete data.triageSummary;
    await route.fulfill({response,json:data});
  });
  await page.goto('/nichd-pub/');await page.getByRole('button',{name:'Review',exact:true}).click();
  const queue=page.getByRole('region',{name:'Author identity review'});
  await expect(queue.getByRole('alert')).toHaveText('Priority filtering is unavailable on this server. Reload the page.');
  await expect(queue.locator('details')).toHaveCount(0);
});
test("Review opens on identity decisions while evidence and all records remain accessible", async ({
  page,
}) => {
  const priorities: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/identity-resolution?"))
      priorities.push(new URL(r.url()).searchParams.get("triage") || "all");
  });
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const queue = page.getByRole("region", { name: "Author identity review" });
  await expect(
    queue.getByRole("combobox", { name: "Priority", exact: true }),
  ).toHaveValue("attention");
  await expect(queue.getByText(/No priority identity cases/)).toBeVisible();
  await queue
    .getByRole("combobox", { name: "Priority", exact: true })
    .selectOption("evidence");
  await expect(queue.locator("details").first()).toBeVisible();
  await expect(
    queue.getByRole("combobox", { name: "Outcome", exact: true }),
  ).toHaveCount(0);
  await queue
    .getByRole("combobox", { name: "Priority", exact: true })
    .selectOption("all");
  await expect(
    queue.getByRole("combobox", { name: "Outcome", exact: true }),
  ).toBeVisible();
  expect(priorities[0]).toBe("attention");
  expect(priorities).toContain("evidence");
  expect(priorities).toContain("all");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
