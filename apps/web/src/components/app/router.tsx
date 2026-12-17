import {
  createRootRoute,
  createRoute,
  createRouter,
  HeadContent,
  Link,
  lazyRouteComponent,
  notFound,
  Outlet,
  redirect,
  rootRouteId,
  type ErrorComponentProps,
  type ParsedLocation,
} from "@tanstack/react-router";
import { CircleAlert, LoaderCircle, SearchX } from "lucide-react";
import { BrandMark } from "./patterns/BrandMark";
import { Button } from "@/components/ui/button";
import { MarketingShell } from "./shell/MarketingShell";
import { AppShell } from "./shell/AppShell";
import { validateSearch as validateCatalogSearch } from "./pages/learn/catalog-search";
import { validateScenarioRegistrySearch } from "./pages/admin/scenario-registry-search";
import {
  validateAdminPeopleSearch,
  validateOrganizationDetailSearch,
} from "./pages/tab-search";
import {
  appBootstrapQueryOptions,
  appQueryClient,
} from "@/lib/app-bootstrap";
import { isAdminUser } from "@/lib/authz";
import { supportPage, validateSupportSearch, type SupportSearch } from "@/lib/support-types";

const rootRoute = createRootRoute({
  component: RootRouteLayout,
  pendingComponent: FullPageRoutePending,
  errorComponent: RouteError,
  notFoundComponent: RouteNotFound,
  head: () => routeHead("Systems repair courses", DEFAULT_DESCRIPTION),
});

/* -------------------------------------------------------------------------- */
/* Marketing surface (public, light)                                          */
/* -------------------------------------------------------------------------- */

const marketingLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "marketing",
  component: MarketingShell,
});

const indexRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "/",
  head: () => routeHead("Systems repair courses", DEFAULT_DESCRIPTION),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(() => import("./pages/Landing"), "Landing"),
});

const publicCatalogRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "catalog",
  head: () =>
    routeHead(
      "Courses",
      "The public Intar courses: lectures that teach the idea, and scenarios to apply it in.",
    ),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(
    () => import("./pages/public/PublicCatalog"),
    "PublicCatalog",
  ),
});

// A badge is shared on purpose, but it names its owner: keep it out of search.
const publicBadgeRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "badges/$badgeId",
  head: () =>
    routeHead("Badge", "An Open Badge for a completed Intar course.", { noindex: true }),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(
    () => import("./pages/public/PublicBadge"),
    "PublicBadge",
  ),
});

const publicCourseRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "catalog/$courseId",
  head: () =>
    routeHead(
      "Course",
      "What an Intar course covers, its lectures, and an excerpt from the first one.",
    ),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(
    () => import("./pages/public/PublicCourse"),
    "PublicCourse",
  ),
});

const desktopAppRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "desktop",
  head: () =>
    routeHead(
      "Desktop app",
      "Run Intar scenarios on your own Mac with the desktop app.",
    ),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(
    () => import("./pages/public/DesktopApp"),
    "DesktopApp",
  ),
});

const imprintRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "imprint",
  head: () => routeHead("Legal notice", "Legal notice (Impressum) for intar.dev."),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(() => import("./pages/public/Legal"), "Imprint"),
});

const privacyRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "privacy",
  head: () => routeHead("Privacy policy", "How intar.dev processes personal data."),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(() => import("./pages/public/Legal"), "Privacy"),
});

const oauthConsentRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "oauth/consent",
  head: () =>
    routeHead(
      "Authorize access",
      "Review and authorize an application request for your intar.dev account.",
    ),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(
    () => import("./pages/OAuthConsent"),
    "OAuthConsent",
  ),
});

const organizationSignInRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "organization-sign-in",
  head: () =>
    routeHead(
      "Organization sign-in",
      "Sign in or create your account through your organization's identity provider.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/OrganizationSignIn"),
    "OrganizationSignIn",
  ),
});

const organizationDirectSignInRoute = createRoute({
  getParentRoute: () => marketingLayoutRoute,
  path: "organizations/$organizationSlug/sign-in",
  head: () =>
    routeHead(
      "Organization sign-in",
      "Sign in or create your account through your organization's identity provider.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/OrganizationSignIn"),
    "OrganizationSignIn",
  ),
});

/* -------------------------------------------------------------------------- */
/* Shared run (public, no sign-in). Its own page, outside both layouts.       */
/* -------------------------------------------------------------------------- */

// A share link is a secret: the page stays out of search results.
const sharedRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "watch",
  head: () =>
    routeHead(
      "Live run",
      "Watch a learner work through a scenario run live.",
      { noindex: true },
    ),
  pendingComponent: FullPageRoutePending,
  component: lazyRouteComponent(() => import("./pages/SharedRun"), "SharedRun"),
});

/* -------------------------------------------------------------------------- */
/* App surface (signed-in, dark). Guard lives here, once.                     */
/* -------------------------------------------------------------------------- */

const appLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: requireSignedInRoute,
  pendingComponent: FullPageRoutePending,
  component: AppShell,
  // Renders inside AppShell's <main>, whose bar already owns the h1 — the
  // root RouteNotFound would nest a second main/h1 here.
  notFoundComponent: AppRouteNotFound,
});

const supportForumRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "support",
  head: () => routeHead("Forum", "Report bugs, ask for help, and share feedback."),
  validateSearch: (search: Record<string, unknown>): Partial<SupportSearch> => validateSupportSearch(search),
  component: lazyRouteComponent(() => import("./pages/support/SupportForum"), "SupportForum"),
});

const supportNewTopicRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "support/new",
  head: () => routeHead("New topic", "Start a community support topic."),
  component: lazyRouteComponent(() => import("./pages/support/SupportNewTopic"), "SupportNewTopic"),
});

const supportTopicRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "support/$topicId",
  head: () => routeHead("Support topic", "Read and discuss this support topic."),
  validateSearch: (search: Record<string, unknown>): { page?: number } => ({ page: supportPage(search.page) }),
  component: lazyRouteComponent(() => import("./pages/support/SupportTopic"), "SupportTopic"),
});

const courseCatalogRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "courses",
  head: () =>
    routeHead(
      "Courses",
      "Learn the theory, then apply it in a systems repair scenario.",
    ),
  validateSearch: validateCatalogSearch,
  component: lazyRouteComponent(
    () => import("./pages/learn/CourseCatalog"),
    "PublicCourseCatalog",
  ),
});

const courseDetailRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "courses/$courseId",
  validateSearch: validateCatalogSearch,
  head: () =>
    routeHead(
      "Course",
      "Follow the theory-first curriculum in its published order.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/CourseCatalog"),
    "PublicCourseDetail",
  ),
});

const courseLectureRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "courses/$courseId/lectures/$lectureId",
  head: () =>
    routeHead(
      "Lecture",
      "Read the theory before you apply it in a scenario.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/Lecture"),
    "PublicLecture",
  ),
});

const scenarioRunStartRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  // A splat, so a namespaced id keeps its slash: /runs/start/intar/<slug>.
  path: "runs/start/$",
  validateSearch: validateScenarioRunStartSearch,
  // An old play link is not found: without this, a reload of a tab on
  // it would start the scenario as a course run nobody asked for.
  beforeLoad: ({ location }) => {
    if ((location.search as Record<string, unknown>).source === "play") throw notFound({ routeId: rootRouteId });
  },
  head: () =>
    routeHead(
      "Starting run",
      "Reserve capacity and prepare the scenario workspace.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/ScenarioRun"),
    "ScenarioRunStart",
  ),
});

const scenarioRunRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "runs/$runId",
  head: () =>
    routeHead(
      "Run workspace",
      "Repair the live system, follow checks, and verify your resolution.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/ScenarioRun"),
    "ScenarioRun",
  ),
});

const runsListRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "runs",
  head: () =>
    routeHead("My runs", "Resume active work or review your run archive."),
  component: lazyRouteComponent(() => import("./pages/RunsList"), "RunsList"),
});

const organizationsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations",
  head: () =>
    routeHead(
      "Organizations",
      "Open your organization workspace and private course catalog.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/Organizations"),
    "Organizations",
  ),
});

const organizationDetailRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations/$orgId",
  validateSearch: validateOrganizationDetailSearch,
  head: () =>
    routeHead(
      "Organization workspace",
      "Manage identity, private courses, runners, people, and progress.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/OrganizationDetail"),
    "OrganizationDetail",
  ),
});

const organizationCoursesRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations/$orgId/courses",
  validateSearch: validateCatalogSearch,
  head: () =>
    routeHead(
      "Organization courses",
      "Browse public and private systems repair courses for this organization.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/CourseCatalog"),
    "OrganizationCourseCatalog",
  ),
});

const organizationPublicCourseRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations/$orgId/courses/public/$courseId",
  validateSearch: validateCatalogSearch,
  head: () =>
    routeHead(
      "Organization course",
      "Follow a public course with organization-run scenario environments.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/CourseCatalog"),
    "OrganizationPublicCourseCatalog",
  ),
});

const organizationPrivateCourseRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations/$orgId/courses/private/$courseId",
  validateSearch: validateCatalogSearch,
  head: () =>
    routeHead(
      "Organization course",
      "Follow this organization's private repair curriculum.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/CourseCatalog"),
    "OrganizationPrivateCourseCatalog",
  ),
});

const organizationPublicCourseLectureRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations/$orgId/courses/public/$courseId/lectures/$lectureId",
  head: () =>
    routeHead(
      "Lecture",
      "Read the theory before you apply it in a scenario.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/Lecture"),
    "OrganizationPublicLecture",
  ),
});

const organizationPrivateCourseLectureRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "organizations/$orgId/courses/private/$courseId/lectures/$lectureId",
  head: () =>
    routeHead(
      "Lecture",
      "Read the theory before you apply it in a scenario.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/learn/Lecture"),
    "OrganizationPrivateLecture",
  ),
});

const profileRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "profile",
  head: () =>
    routeHead(
      "Profile",
      "Manage your identity and optional native SSH keys.",
    ),
  component: lazyRouteComponent(() => import("./pages/Profile"), "Profile"),
});

/* Admin routes — additionally require the admin role. */

const adminOverviewRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin",
  head: () =>
    routeHead(
      "Operations overview",
      "Monitor platform exceptions, live work, and scenario availability.",
    ),
  beforeLoad: requireAdminRoute,
  component: lazyRouteComponent(() => import("./pages/Dashboard"), "Dashboard"),
});

const adminHostsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin/hosts",
  head: () =>
    routeHead("Hosts", "Inspect host health, capacity, and recovery actions."),
  beforeLoad: requireAdminRoute,
  component: lazyRouteComponent(
    () => import("./pages/admin/Hosts"),
    "AdminHosts",
  ),
});

const adminBuildsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin/builds",
  head: () =>
    routeHead("Builds", "Monitor scenario machine builds and their logs."),
  // Organization owners and admins see their own builds here too; the API
  // decides what each caller may read.
  component: lazyRouteComponent(
    () => import("./pages/AdminBuilds"),
    "AdminBuilds",
  ),
});

const adminScenariosRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin/scenarios",
  validateSearch: validateScenarioRegistrySearch,
  head: () =>
    routeHead(
      "Scenario registry",
      "Follow scenario revisions as their sources put them live, and roll them back.",
    ),
  // Organization owners and admins manage their own scenarios here too; the
  // API decides what each caller may read and change.
  component: lazyRouteComponent(
    () => import("./pages/admin/ScenarioRegistry"),
    "ScenarioRegistry",
  ),
});

const adminScenarioDetailsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin/scenarios/$namespace/$slug",
  head: () =>
    routeHead(
      "Scenario record",
      "Inspect a scenario's revisions and their verify runs.",
    ),
  component: lazyRouteComponent(
    () => import("./pages/admin/ScenarioDetails"),
    "ScenarioDetails",
  ),
});

const adminPeopleRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin/people",
  validateSearch: validateAdminPeopleSearch,
  head: () =>
    routeHead(
      "People and access",
      "Manage users, access, the sign-up limit, and platform organizations.",
    ),
  beforeLoad: requireAdminRoute,
  component: lazyRouteComponent(
    () => import("./pages/AdminPeople"),
    "AdminPeople",
  ),
});

const adminUserDetailsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "admin/people/$userId",
  head: () =>
    routeHead(
      "User details",
      "See how a person signs in, their organizations, access, and access history.",
    ),
  beforeLoad: requireAdminRoute,
  component: lazyRouteComponent(
    () => import("./pages/admin/UserDetails"),
    "AdminUserDetails",
  ),
});

const routeTree = rootRoute.addChildren([
  marketingLayoutRoute.addChildren([
    indexRoute,
    publicCatalogRoute,
    publicCourseRoute,
    publicBadgeRoute,
    desktopAppRoute,
    imprintRoute,
    privacyRoute,
    oauthConsentRoute,
    organizationSignInRoute,
    organizationDirectSignInRoute,
  ]),
  appLayoutRoute.addChildren([
    supportForumRoute,
    supportNewTopicRoute,
    supportTopicRoute,
    courseCatalogRoute,
    courseDetailRoute,
    courseLectureRoute,
    scenarioRunStartRoute,
    scenarioRunRoute,
    runsListRoute,
    organizationsRoute,
    organizationDetailRoute,
    organizationCoursesRoute,
    organizationPublicCourseRoute,
    organizationPrivateCourseRoute,
    organizationPublicCourseLectureRoute,
    organizationPrivateCourseLectureRoute,
    profileRoute,
    adminOverviewRoute,
    adminHostsRoute,
    adminBuildsRoute,
    adminScenariosRoute,
    adminScenarioDetailsRoute,
    adminPeopleRoute,
    adminUserDetailsRoute,
  ]),
  sharedRunRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
  defaultPendingMinMs: 150,
  defaultPendingComponent: RoutePending,
  defaultNotFoundComponent: RouteNotFound,
});

const DEFAULT_DESCRIPTION =
  "Learn systems theory and repair real infrastructure in guided scenarios.";

function routeHead(
  title: string,
  description: string,
  options: { noindex?: boolean } = {},
) {
  return {
    meta: [
      { title: `${title} · intar.dev` },
      { name: "description", content: description },
      ...(options.noindex
        ? [{ name: "robots", content: "noindex, nofollow" }]
        : []),
    ],
  };
}

function validateScenarioRunStartSearch(search: Record<string, unknown>) {
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const scope =
    search.scope === "public" ||
    search.scope === "organization-public" ||
    search.scope === "organization-private"
      ? search.scope
      : undefined;
  return {
    scope,
    organizationId: text(search.organizationId),
    courseId: text(search.courseId),
    lectureId: text(search.lectureId),
  };
}

function RootRouteLayout() {
  return (
    <>
      <HeadContent />
      <Outlet />
    </>
  );
}

function RoutePending() {
  return (
    <div
      role="status"
      className="flex min-h-64 items-center justify-center gap-2 p-8 text-muted-foreground"
    >
      <LoaderCircle className="size-5 motion-safe:animate-spin" />
      <span>Preparing the workspace…</span>
    </div>
  );
}

function FullPageRoutePending() {
  return (
    <main className="flex min-h-dvh items-center justify-center p-8 text-muted-foreground">
      <div role="status" className="flex items-center gap-2">
        <LoaderCircle className="size-5 motion-safe:animate-spin" />
        <span>Preparing the workspace…</span>
      </div>
    </main>
  );
}

function RouteError({ reset }: ErrorComponentProps) {
  return (
    <>
      <title>Workspace error · intar.dev</title>
      <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-6 px-[var(--page-inset)] py-16 text-center">
        <span className="flex size-12 items-center justify-center rounded-xl bg-destructive-subtle text-destructive">
          <CircleAlert className="size-6" />
        </span>
        <div className="space-y-1">
          <h1 className="text-page-title">This workspace did not load</h1>
          <p className="text-body text-muted-foreground">
            The route failed before it could prepare your controls. Try loading
            it again.
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={reset}>Try again</Button>
          <Button variant="outline" render={<Link to="/" />}>
            Return home
          </Button>
        </div>
      </main>
    </>
  );
}

function AppRouteNotFound() {
  return (
    <>
      <title>Page not found · intar.dev</title>
      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center gap-4 px-[var(--page-inset)] py-16 text-center">
        <div className="space-y-1">
          <p className="text-label">Unknown work order</p>
          <p className="text-page-title">That route is not in the manual</p>
          <p className="text-sm leading-6 text-muted-foreground">
            Check the address, or return to the course catalog to choose your
            next repair.
          </p>
        </div>
        <Button render={<Link to="/courses" />}>Browse courses</Button>
      </div>
    </>
  );
}

function RouteNotFound() {
  return (
    <>
      <title>Page not found · intar.dev</title>
      <meta
        name="description"
        content="This intar.dev work order could not be found."
      />
      <main className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-6 px-[var(--page-inset)] py-16 text-center">
        <BrandMark />
        <span className="flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <SearchX className="size-6" />
        </span>
        <div className="space-y-1">
          <p className="text-label">Unknown work order</p>
          <h1 className="text-page-title">That route is not in the manual</h1>
          <p className="text-body text-muted-foreground">
            Check the address, or return to the course catalog to choose your
            next repair.
          </p>
        </div>
        <Button render={<Link to="/courses" />}>Browse courses</Button>
      </main>
    </>
  );
}

async function requireAdminRoute() {
  const { session } = await loadAppBootstrap();
  if (!session?.user || !isAdminUser(session.user)) {
    throw redirect({ to: "/" });
  }
}

async function requireSignedInRoute({
  location,
}: {
  location: ParsedLocation;
}) {
  const { access, session } = await loadAppBootstrap();
  if (!session?.user) {
    // Connect GitHub may return to Profile with a code after the session
    // ended; the landing page explains it.
    const error = new URLSearchParams(location.searchStr).get("error");
    throw redirect({ to: "/", search: error ? { error } : {} });
  }
  if (access !== "active") {
    throw redirect({ to: "/", search: { error: "access_revoked" } });
  }
}

async function loadAppBootstrap() {
  return appQueryClient.query(appBootstrapQueryOptions());
}

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
