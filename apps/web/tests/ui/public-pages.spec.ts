import { expect, test } from "./fixtures/test";
import { routeCase } from "./routes";
import { expectNoHorizontalOverflow } from "./support/layout";

// The pages a visitor sees without signing in: the course catalog, one course,
// and the desktop app. Their data is the public catalog fixture in mock-api.ts.

test("the landing page lists the public courses and leads to the catalog", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("landing"), theme: "light" });

  const courses = page.getByRole("region", {
    name: "Learn the idea first, then apply it in a scenario.",
  });
  await expect(courses.getByRole("link", { name: /Linux operations/ })).toBeVisible();
  expect(ui.server.requests).toContain("GET /api/public/courses");

  await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Courses" }).click();
  await expect(page).toHaveURL(/\/catalog$/);
  await expect(page.getByRole("heading", { level: 1, name: "Courses" })).toBeVisible();
});

test("the catalog searches its courses and says when none match", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("public-catalog"), theme: "light" });

  const rows = page.getByRole("main").getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(page.getByText("4 lectures")).toBeVisible();

  const search = page.getByRole("searchbox", { name: "Search courses" });
  await search.fill("network");
  await expect(rows).toHaveCount(1);

  await search.fill("no such course");
  await expect(page.getByRole("heading", { name: "No courses match your filters" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(rows).toHaveCount(2);
});

test("a course page shows the excerpt and offers no way to start the course", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("public-catalog"), theme: "light" });
  await page.getByRole("link", { name: /Network basics/ }).click();

  await expect(page).toHaveURL(/\/catalog\/network-basics$/);
  await expect(page.getByRole("heading", { level: 1, name: "Network basics" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Names and addresses" })).toBeVisible();
  await expect(page.getByText("getent hosts intar.example")).toBeVisible();
  await expect(page.getByText("The excerpt ends here.")).toBeVisible();
  await expect(
    page.getByRole("complementary", { name: "Course lectures" }).getByRole("listitem"),
  ).toHaveCount(4);

  const main = page.getByRole("main");
  await expect(main.getByRole("button", { name: /start|sign in/i })).toHaveCount(0);
  await expect(main.getByRole("link", { name: /start|sign in/i })).toHaveCount(0);
});

test("a course the public catalog does not have says so", async ({ page, ui }) => {
  await ui.open({ path: "/catalog/not-published", sessionRole: "anonymous", theme: "light" });

  await expect(
    page.getByRole("heading", { name: "This course is not in the public catalog" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "All courses" })).toBeVisible();
});

test("the desktop page downloads the pinned release and shows other platforms as unavailable", async ({
  page,
  ui,
}) => {
  await ui.open({ ...routeCase("desktop-app"), theme: "light" });

  await expect(page.getByRole("link", { name: "Download for macOS" })).toHaveAttribute(
    "href",
    "https://github.com/intar-dev/intar-dev/releases/download/desktop%2Fv0.8.0/intar-desktop_0.8.0_macos_arm64.zip",
  );
  await expect(page.getByText("Version 0.8.0")).toBeVisible();
  for (const platform of ["Windows", "Linux"]) {
    const button = page.getByRole("button", { name: platform, exact: true });
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await expect(button).toHaveAccessibleDescription("Not available for Windows or Linux yet");
  }
});

test("the screenshot carousel moves by button, dot and arrow key", async ({ page, ui }) => {
  await ui.open({ ...routeCase("desktop-app"), theme: "light" });

  const carousel = page.getByRole("region", { name: "The desktop app, screen by screen" });
  const caption = carousel.locator("[aria-live]");
  await expect(caption).toContainText("Pick a lecture");
  await expect(carousel.getByText("1 of 5")).toBeVisible();

  await carousel.getByRole("button", { name: "Next screenshot" }).click();
  await expect(caption).toContainText("The machines come to you");
  await carousel.getByRole("button", { name: "Previous screenshot" }).click();
  await carousel.getByRole("button", { name: "Previous screenshot" }).click();
  await expect(caption).toContainText("Every run keeps its recap");

  await carousel.getByRole("button", { name: "It starts broken" }).click();
  await expect(carousel.getByText("3 of 5")).toBeVisible();
  await expect(carousel.getByRole("button", { name: "It starts broken" })).toHaveAttribute("aria-pressed", "true");

  const frame = carousel.getByRole("group", { name: /screenshot 3 of 5/ });
  await frame.focus();
  await page.keyboard.press("ArrowRight");
  await expect(caption).toContainText("The checks prove the fix");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(caption).toContainText("The machines come to you");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  // One shot is shown at a time; the others wait in the page.
  await expect(carousel.locator("img:visible")).toHaveCount(1);
  await expect(caption).toContainText("The checks prove the fix");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const id of ["landing", "public-catalog", "public-course", "desktop-app"] as const) {
    test(`${id} fits the screen and folds its links into a menu`, async ({ page, ui }) => {
      await ui.open({ ...routeCase(id), theme: "light" });

      await expectNoHorizontalOverflow(page);
      await page.getByLabel("Menu").click();
      const link = page
        .getByRole("navigation", { name: "Site" })
        .getByRole("link", { name: "Desktop app" });
      await expect(link).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(link).toBeHidden();
    });
  }
});

test("a badge page shows the verified badge and how to share it", async ({ page, ui }) => {
  await ui.open({ path: "/badges/badge-network-basics", sessionRole: "anonymous", theme: "light" });

  await expect(page.getByRole("heading", { level: 1, name: "Network basics" })).toBeVisible();
  await expect(page.getByText("Awarded to Ada Learner")).toBeVisible();
  await expect(page.getByText("Signature verified (Open Badges 3.0)")).toBeVisible();
  await expect(page.getByRole("img", { name: "Network basics badge" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Add to LinkedIn" })).toHaveAttribute(
    "href",
    /^https:\/\/www\.linkedin\.com\/profile\/add\?startTask=CERTIFICATION_NAME&name=Network\+basics/,
  );
  await expect(page.getByRole("link", { name: "Download badge" })).toHaveAttribute(
    "href",
    "/api/public/badges/badge-network-basics/image",
  );
  await expectNoHorizontalOverflow(page);
});
