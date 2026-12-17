import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import hetznerLogo from "@/assets/hetzner-logo.webp";
import hosttechLogo from "@/assets/hosttech-logo.svg?url";
import hosttechLogoLight from "@/assets/hosttech-logo-light.svg?url";
import namespaceLogo from "@/assets/namespace-logo.png";
import seibertLogoDark from "@/assets/seibert-logo-dark.svg?url";
import seibertLogoLight from "@/assets/seibert-logo-light.svg?url";
import { InlineFeedback } from "../patterns/InlineFeedback";
import { MetaLine } from "../patterns/MetaLine";
import { useCallbackErrorCode } from "../hooks/useCallbackErrorCode";
import { useMyRunsSummary } from "../hooks/useMyRuns";
import { useSessionAccess } from "../hooks/useSession";
import { useSignOut } from "../hooks/useSignOut";
import { useSignupStatus } from "../hooks/useSignupStatus";
import { RunLoop } from "./landing/RunLoop";
import { DesktopDownloads, DesktopFacts, DesktopShot } from "./public/DesktopApp";
import { PublicCourseList } from "./public/PublicCatalog";
import { PublicFooter, PublicHeader } from "./public/PublicFrame";
import { publicCoursesQueryOptions } from "./public/public-data";
import { RunPreview } from "./landing/RunPreview";
import { signupSpotsLine } from "./landing/signup-spots";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { startGithubSignIn } from "@/lib/auth-client";
import { githubCallbackMessage } from "./sign-in-helpers";

export function Landing() {
  // Sign-in and app-authorization failures land here with a code.
  const [errorCode, clearErrorCode] = useCallbackErrorCode();
  const errorMessage = errorCode
    ? (githubCallbackMessage(errorCode) ??
      "Could not complete sign-in. Try again.")
    : null;
  const { access } = useSessionAccess();
  const runs = useMyRunsSummary({ enabled: access === "active" });
  // Signing out a stranded session answers the refusal that brought it here.
  const signOut = useSignOut({ onSignedOut: clearErrorCode });
  const signups = useSignupStatus();
  const activeRunId = runs.data?.activeRunId ?? null;

  const signIn = useMutation({
    mutationFn: () =>
      startGithubSignIn({
        callbackURL: `${window.location.origin}/courses`,
        errorCallbackURL: `${window.location.origin}/`,
      }),
    onMutate: clearErrorCode,
  });

  return (
    // The safe-area insets keep the header, sections and footer clear of a
    // landscape notch and the home indicator; the page inset sits inside them.
    <div className="landing-pages relative isolate flex min-h-dvh flex-col overflow-clip bg-canvas pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
      {/* The page scrolls as snapped screens: the header and page one, the
          workspace, the run loop, then the courses and the desktop app, each
          as tall as its content, and the footer. */}
      <PublicHeader home className="snap-start" />

      <main className="flex flex-1 flex-col">
        <div className="flex min-h-[calc(100dvh-3.5rem)] snap-end flex-col justify-center pb-10 sm:min-h-[calc(100dvh-4.75rem)]">
          {errorMessage ? (
            <div className="mx-auto w-full max-w-7xl px-[var(--page-inset)] pt-4">
              <Alert variant="destructive">
                <AlertTitle>Could not sign in</AlertTitle>
                <AlertDescription>{errorMessage}</AlertDescription>
              </Alert>
            </div>
          ) : null}

          <section className="mx-auto flex w-full max-w-7xl flex-col items-center px-[var(--page-inset)] pt-10 text-center sm:pt-14 lg:pt-16">
            <div className="flex flex-col items-center gap-6 sm:gap-8">
              <p className="inline-flex items-center gap-2 text-label text-muted-foreground">
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-primary"
                />
                Early access
              </p>

              <div className="space-y-5 sm:space-y-6">
                <h1 className="text-display text-balance">
                  <span className="block">Repair real systems.</span>
                  <span className="block text-display-italic text-faint-foreground">
                    Prove the fix.
                    {/* The underscore cursor from the brand mark. */}
                    <span
                      aria-hidden="true"
                      className="ml-[0.08em] inline-block h-[0.085em] w-[0.5em] bg-primary motion-safe:animate-caret"
                    />
                  </span>
                </h1>
                <p className="mx-auto max-w-2xl text-[1.0625rem] leading-relaxed text-balance text-muted-foreground sm:text-lg lg:text-xl">
                  Diagnose a live sandbox, repair it in the shell, and watch the
                  checks turn green.
                </p>
              </div>

              {/* The spots line sits with the sign-in actions it describes. */}
              <div className="flex w-full flex-col items-center gap-3 sm:w-auto">
                <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:justify-center sm:gap-3">
                  {access === "stranded" ? (
                    <Button
                      size="lg"
                      className="w-full sm:w-auto"
                      onClick={() => signOut.mutate()}
                      disabled={signOut.isPending}
                    >
                      {signOut.isPending ? "Signing out…" : "Sign out"}
                    </Button>
                  ) : access === "active" ? (
                    <Button
                      size="lg"
                      className="w-full sm:w-auto"
                      disabled={runs.isLoading}
                      render={
                        runs.isLoading ? undefined : (
                          <Link
                            to={activeRunId ? "/runs/$runId" : "/courses"}
                            params={activeRunId ? { runId: activeRunId } : {}}
                          />
                        )
                      }
                    >
                      {runs.isLoading
                        ? "Finding your work…"
                        : activeRunId
                          ? "Resume run"
                          : "Browse courses"}
                      {!runs.isLoading ? (
                        <ArrowRight className="size-4" />
                      ) : null}
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="lg"
                        className="w-full sm:w-auto"
                        onClick={() => signIn.mutate()}
                        disabled={signIn.isPending}
                      >
                        {signIn.isPending
                          ? "Opening GitHub…"
                          : "Sign in with GitHub"}
                        {!signIn.isPending ? (
                          <ArrowRight className="size-4" />
                        ) : null}
                      </Button>
                      <Button
                        size="lg"
                        variant="outline"
                        className="w-full sm:w-auto"
                        render={<Link to="/organization-sign-in" />}
                      >
                        Organization sign-in
                      </Button>
                    </>
                  )}
                </div>

                {access === "stranded" ? (
                  <p className="text-caption text-muted-foreground">
                    This session can no longer be used. Sign out, then sign in
                    again.
                  </p>
                ) : access === "signed-out" && signups.isSuccess ? (
                  <MetaLine items={signupSpotsLine(signups.data)} />
                ) : null}
              </div>

              {signIn.error ? (
                <InlineFeedback tone="error">
                  {signIn.error instanceof Error
                    ? signIn.error.message
                    : "GitHub sign-in could not be started."}
                </InlineFeedback>
              ) : signOut.error ? (
                <InlineFeedback tone="error">
                  {signOut.error.message}
                </InlineFeedback>
              ) : null}
            </div>
          </section>

          <SponsorMarks />
        </div>

        <div className="flex min-h-dvh snap-start items-center">
          <div className="relative mx-auto w-full max-w-7xl px-[var(--page-inset)] py-10">
            <div
              aria-hidden="true"
              className="dot-grid pointer-events-none absolute -inset-x-20 -top-6 -bottom-20 -z-10 hidden [--dot-grid-mask:radial-gradient(ellipse_60%_56%_at_50%_46%,#000_32%,transparent_78%)] lg:block"
            />
            <RunPreview className="landing-settle h-[30rem] sm:h-[32rem] lg:h-[34rem]" />
          </div>
        </div>

        {/* A little under a full screen, so the next section shows below it. */}
        <div className="flex min-h-[calc(100dvh-5rem)] snap-start flex-col justify-center pb-12">
          <RunLoop />
        </div>

        <LandingCourses />

        <section
          aria-labelledby="landing-desktop-heading"
          className="mx-auto grid w-full max-w-7xl snap-start items-center gap-10 px-[var(--page-inset)] py-16 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16 lg:py-24"
        >
          <div className="space-y-5">
            <div className="max-w-[44rem] space-y-3">
              <p className="text-label">Desktop app</p>
              <h2 id="landing-desktop-heading" className="text-feature-title text-balance">
                The same scenarios, on your own Mac.
              </h2>
              <p className="text-lede">
                The app downloads a scenario's machine images, starts them on your computer, and
                opens a terminal to them. Checks, hints, solutions and replays are the ones the
                website shows.
              </p>
            </div>
            <div className="space-y-3">
              <DesktopDownloads noteId="landing-platform-note" />
              <DesktopFacts noteId="landing-platform-note" />
              <Link
                to="/desktop"
                className="group inline-flex min-h-(--control-standard) items-center gap-2 text-sm font-semibold text-brand-text pointer-coarse:min-h-11"
              >
                About the desktop app
                <ArrowRight
                  className="size-4 transition-transform duration-(--duration-moderate) ease-enter group-hover:translate-x-(--move-nudge)"
                  aria-hidden
                />
              </Link>
            </div>
          </div>
          <DesktopShot />
        </section>
      </main>

      <PublicFooter className="snap-end" />
    </div>
  );
}

/** How many courses the landing page lists before it sends on to the catalog. */
const LANDING_COURSES = 3;

// The catalog is an extra here: while it loads, or when it cannot be loaded
// (a maintenance window fences the API), the landing page simply has no list.
function LandingCourses() {
  const catalog = useQuery(publicCoursesQueryOptions);
  const courses = catalog.data ?? [];
  if (!courses.length) return null;
  return (
    <section
      aria-labelledby="landing-courses-heading"
      className="snap-start border-y bg-background"
    >
      <div className="mx-auto w-full max-w-7xl px-[var(--page-inset)] py-16 lg:py-24">
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
          <div className="max-w-[44rem] space-y-3">
            <p className="text-label">Courses</p>
            <h2 id="landing-courses-heading" className="text-feature-title text-balance">
              Learn the idea first, then apply it in a scenario.
            </h2>
          </div>
          <Link
            to="/catalog"
            className="group inline-flex min-h-(--control-standard) items-center gap-2 text-sm font-semibold text-brand-text pointer-coarse:min-h-11"
          >
            {courses.length > LANDING_COURSES
              ? `All ${courses.length} courses`
              : "All courses"}
            <ArrowRight
              className="size-4 transition-transform duration-(--duration-moderate) ease-enter group-hover:translate-x-(--move-nudge)"
              aria-hidden
            />
          </Link>
        </div>
        <div className="mt-10">
          <PublicCourseList courses={courses.slice(0, LANDING_COURSES)} />
        </div>
      </div>
    </section>
  );
}

function SponsorMarks() {
  return (
    <aside
      aria-labelledby="landing-sponsors-heading"
      className="mx-auto flex w-full max-w-7xl flex-col items-center gap-4 px-[var(--page-inset)] pt-10 sm:pt-12"
    >
      <p id="landing-sponsors-heading" className="text-label">
        Sponsors
      </p>
      <div className="flex flex-wrap items-center justify-center gap-x-10 gap-y-3">
        <a
          href="https://www.hetzner.com/?mtm_campaign=intar-dev&mtm_medium=referral&mtm_content=sponsoring_link"
          target="_blank"
          rel="noreferrer"
          className={sponsorLinkClassName}
        >
          <img
            src={hetznerLogo.src}
            width={hetznerLogo.width}
            height={hetznerLogo.height}
            alt="Hetzner"
            className="h-9 w-auto rounded-md"
          />
        </a>
        <a
          href="https://namespace.so"
          target="_blank"
          rel="noreferrer"
          className={sponsorLinkClassName}
        >
          <img
            src={namespaceLogo.src}
            width={namespaceLogo.width}
            height={namespaceLogo.height}
            alt="namespace"
            className="h-7 w-auto dark:invert"
          />
        </a>
        <a
          href="https://www.hosttech.eu"
          target="_blank"
          rel="noreferrer"
          className={sponsorLinkClassName}
        >
          <img
            src={hosttechLogoLight}
            width={1000}
            height={195.1}
            alt="hosttech"
            className="h-6 w-auto dark:hidden"
          />
          <img
            src={hosttechLogo}
            width={1000}
            height={195.1}
            alt="hosttech"
            className="hidden h-6 w-auto dark:block"
          />
        </a>
        <a
          href="https://gpt.seibert.ai/"
          target="_blank"
          rel="noreferrer"
          className={sponsorLinkClassName}
        >
          <img
            src={seibertLogoLight}
            width={154}
            height={40}
            alt="Seibert"
            className="h-7 w-auto dark:hidden"
          />
          <img
            src={seibertLogoDark}
            width={154}
            height={40}
            alt="Seibert"
            className="hidden h-7 w-auto dark:block"
          />
        </a>
      </div>
    </aside>
  );
}

const sponsorLinkClassName =
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-1 opacity-80 transition-opacity duration-200 hover:opacity-100 focus-visible:opacity-100";
