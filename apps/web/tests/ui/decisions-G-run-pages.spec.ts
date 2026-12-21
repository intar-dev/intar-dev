import { expect, test } from "./fixtures/test";
import { routeCase } from "./routes";

test("the run checks panel heads its lecture with a plain Lecture label", async ({
  page,
  ui,
}) => {
  await ui.open({
    ...routeCase("run-workspace"),
    theme: "light",
    runState: "running",
  });
  const heading = page.getByRole("heading", { name: "Lecture", exact: true });
  await expect(heading).toBeVisible();
  await expect(page.getByText("Lecture theory")).toHaveCount(0);
});

test("landing sections keep 4rem between them", async ({ page, ui }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await ui.open({ ...routeCase("landing"), theme: "light" });

  const rem = await page.evaluate(() =>
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
  );
  // The sponsors sit beside the sign-in on the first page (#258), not
  // between sections, so only the loop section keeps the gap.
  const loop = page.locator('section[aria-labelledby="landing-loop-heading"]');
  expect(
    await loop.evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingTop)),
  ).toBe(4 * rem);
});

test("organizations list is one divided card of link rows", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("organizations"), theme: "light" });

  const list = page.locator("main ul.divide-y");
  await expect(list).toHaveCount(1);
  const row = list.locator("li > a", { hasText: "Platform Repair Crew" });
  await expect(row).toHaveAttribute("href", "/organizations/org-platform");
  // The rows share the list's frame: no card per organization.
  await expect(page.locator('main [data-slot="card"]')).toHaveCount(0);
  await row.click();
  await expect(page).toHaveURL(/\/organizations\/org-platform$/);
});

test("organization overview metrics are DS stat tiles", async ({ page, ui }) => {
  await ui.open({ ...routeCase("organization-detail"), theme: "light" });

  const tile = page.locator("main div.rounded-xl", {
    has: page.getByText("Members", { exact: true }),
  }).filter({ has: page.getByRole("button", { name: "Review access" }) });
  await expect(tile).toBeVisible();
  const label = tile.getByText("Members", { exact: true });
  const value = label.locator("xpath=following-sibling::p[1]");
  expect(
    await label.evaluate((el) => getComputedStyle(el).fontSize),
  ).toBe("12px");
  expect(
    await value.evaluate((el) => {
      const style = getComputedStyle(el);
      return [style.fontSize, style.fontWeight];
    }),
  ).toEqual(["13px", "600"]);
  await tile.getByRole("button", { name: "Review access" }).click();
  await expect(page).toHaveURL(/tab=people/);
});

test("admin tab panels stay mounted so work survives a tab switch", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("admin-people"), theme: "light" });

  const panels = page.locator('[data-slot="tabs-content"]');
  await expect(panels).toHaveCount(3);
  await expect(panels.locator(":scope:visible")).toHaveCount(1);

  const search = page.getByRole("searchbox", { name: "Search users" });
  await search.fill("mina");
  await expect(page.getByRole("link", { name: "Mina Learner" })).toBeVisible();

  await page.getByRole("tab", { name: "Sign-ups" }).click();
  await expect(page.getByRole("tab", { name: "Sign-ups" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(panels).toHaveCount(3);
  await page.getByRole("tab", { name: "Users" }).click();
  await expect(page.getByRole("searchbox", { name: "Search users" })).toHaveValue(
    "mina",
  );
});

test("a scenario's revisions only show: no rollback and no hold to lift", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("admin-scenario-detail"), theme: "light" });
  // The verified candidate was live before, as a rollback target was.
  const scenario = ui.server.state.scenarioRevisions.find((candidate) => candidate.id === "intar/repair-nginx")!;
  const revisions = scenario.revisions as Array<{ rev: string; liveAt: number | null }>;
  revisions.find((revision) => revision.rev === scenario.candidateRev)!.liveAt = revisions.at(-1)!.liveAt;
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/admin/scenario-revisions/")) posts.push(request.url());
  });
  await page.reload();

  const section = page.locator("section", { has: page.getByRole("heading", { name: "Revisions" }) });
  await expect(section.getByText("Last made live").first()).toBeVisible();
  // A bad lab is reverted in its repository (#494).
  for (const name of ["Roll back", "Lift hold"]) await expect(page.getByRole("button", { name })).toHaveCount(0);
  await expect(section.getByText("Held", { exact: true })).toHaveCount(0);
  expect(posts).toEqual([]);
});

test("a scenario says what its source's job is doing, and offers no by-hand verify or promote", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("admin-scenario-detail"), theme: "light" });
  const scenario = ui.server.state.scenarioRevisions.find((candidate) => candidate.id === "intar/repair-nginx")!;
  scenario.sourceJob = { rev: scenario.candidateRev!, driving: true, failed: false, note: "waiting for its arm64 images" };
  await page.reload();

  const section = page.locator("section", { has: page.getByRole("heading", { name: "Revisions" }) });
  await expect(section.getByText("Its source checks this commit and puts each lab that passes live.")).toBeVisible();
  await expect(section.getByText("Source: waiting for its arm64 images")).toBeVisible();
  // Checking and putting labs live are the job's alone (#494).
  for (const name of ["Verify", "Promote", "Publish catalog", "Check snapshot start", "Withdraw snapshot start"]) {
    await expect(section.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
  if (process.env.SOURCE_CARD_SHOTS) await section.screenshot({ path: `${process.env.SOURCE_CARD_SHOTS}/driven.png` });

  // Given up on this lab while the commit goes on for others.
  scenario.sourceJob = { rev: scenario.candidateRev!, driving: true, failed: true, note: "its checks did not pass in 2 verify runs" };
  await page.reload();
  await expect(section.getByText("Its source is not working on this lab")).toBeVisible();
  await expect(section.getByText("Source: gave up, its checks did not pass in 2 verify runs")).toBeVisible();
  if (process.env.SOURCE_CARD_SHOTS) await section.screenshot({ path: `${process.env.SOURCE_CARD_SHOTS}/not-driven.png` });
});

test("the builder's surfaces are out of sight unless the operator flag shows them", async ({ page, ui }) => {
  await ui.open({ ...routeCase("admin-hosts"), theme: "light" });
  const nav = page.getByRole("navigation").first();
  // Shown: the builds page in the navigation, the builder role in enrollment.
  await expect(nav.getByRole("link", { name: "Builds" })).toBeVisible();
  await page.getByRole("button", { name: "Add host" }).first().click();
  await expect(page.getByRole("group", { name: "Host role" })).toBeVisible();

  ui.server.state.builderOperations = false;
  await page.reload();
  await expect(nav.getByRole("link", { name: "Hosts" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Builds" })).toHaveCount(0);
  await page.getByRole("button", { name: "Add host" }).first().click();
  await expect(page.getByRole("heading", { name: "Host enrollment" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Host role" })).toHaveCount(0);
  if (process.env.SOURCE_CARD_SHOTS) await page.screenshot({ path: `${process.env.SOURCE_CARD_SHOTS}/operator-off.png` });

  // The page itself stays reachable.
  await page.goto("/admin/builds");
  await expect(page.getByRole("heading", { name: "Build queue" })).toBeVisible();
});

test("a failed host refresh reports inside its host row", async ({ page, ui }) => {
  await ui.open({ ...routeCase("admin-hosts"), theme: "light" });
  const card = page.locator("article", { hasText: "agent-eu-1" });
  await expect(card).toBeVisible();

  // The next fleet read fails, so Refresh reports it.
  let failures = 0;
  await page.route("**/api/admin/fleet-snapshot**", (route) => {
    failures += 1;
    ui.server.expectedUnavailable += 1;
    return route.fulfill({
      status: 503,
      json: { error: "The fleet is unreachable." },
    });
  });
  await card.getByRole("button", { name: "Host actions" }).click();
  await page.getByRole("menuitem", { name: "Refresh" }).click();

  await expect(card.getByRole("alert")).toContainText(
    "Could not refresh agent-eu-1: The fleet is unreachable.",
  );
  expect(failures).toBeGreaterThan(0);
});

test("a revisit to the hosts page shows cached rows and refreshes quietly", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("admin-hosts"), theme: "light" });
  await expect(page.locator("article", { hasText: "agent-eu-1" })).toBeVisible();

  await page.getByRole("link", { name: "Scenarios", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/scenarios$/);
  // The URL changes before the lazy page does: wait until the hosts page is gone.
  await expect(page.locator("article", { hasText: "agent-eu-1" })).toHaveCount(0);

  // The refresh is slow: the cached rows must not wait for it.
  let refreshRequests = 0;
  await page.route("**/api/admin/fleet-snapshot**", async (route) => {
    refreshRequests += 1;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fallback();
  });
  await page.getByRole("link", { name: "Hosts", exact: true }).click();

  const card = page.locator("article", { hasText: "agent-eu-1" });
  await expect(card).toBeVisible({ timeout: 1000 });
  await expect(page.locator('[role="status"][aria-busy="true"]')).toHaveCount(0);
  await expect.poll(() => refreshRequests).toBeGreaterThan(0);
});

test("the registry groups scenarios by course and opens a course, then a scenario's history", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("admin-scenarios"), theme: "light" });
  await page.getByRole("link", { name: /Linux service repair/ }).click();
  await expect(page).toHaveURL(/\/admin\/scenarios\?course=public%3Alinux-services$/);
  await expect(page.getByText("Verifying", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Repair a broken nginx service", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/scenarios\/intar\/repair-nginx$/);
  await expect(page.getByRole("heading", { name: "Revisions" })).toBeVisible();
});
