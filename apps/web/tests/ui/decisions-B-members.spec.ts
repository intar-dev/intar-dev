import { day } from "./fixtures/data/shared";
import { FIXED_NOW } from "./fixtures/data";
import { expect, test } from "./fixtures/test";
import { routeCase } from "./routes";

test("member and removed-member rows show initials and never load a photo", async ({
  page,
  ui,
}) => {
  // A photo URL would send the viewer's IP address to its host (see /privacy).
  const photoRequests: string[] = [];
  await page.route("https://img.test/**", (route) => {
    photoRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/api/organizations/org-platform", (route) => {
    const detail = ui.server.state.organizationDetail as {
      members: Array<{ userId: string }>;
    };
    return route.fulfill({
      json: {
        organization: {
          ...detail,
          members: detail.members.map((entry) =>
            entry.userId === "user-learner"
              ? { ...entry, image: "https://img.test/mina.png" }
              : entry,
          ),
          removedMembers: [
            {
              userId: "user-removed",
              name: "Rita Removed",
              email: "rita@platform.example",
              githubUsername: null,
              image: "https://img.test/rita.png",
              removedAt: FIXED_NOW - day,
            },
          ],
        },
      },
    });
  });
  await ui.open({
    ...routeCase("organization-detail"),
    path: "/organizations/org-platform?tab=people",
  });

  for (const name of ["Mina Learner", "Owen Owner", "Rita Removed"]) {
    const row = page.locator("li", { hasText: name });
    await expect(row.locator('[data-slot="avatar-fallback"]')).toHaveText(name.slice(0, 1));
    await expect(row.locator("img")).toHaveCount(0);
  }
  expect(photoRequests).toEqual([]);
});
