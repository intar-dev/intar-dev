import { useRef, useState, type KeyboardEvent, type TouchEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Download } from "lucide-react";
import catalogShot from "@/assets/desktop-app/catalog.webp";
import runBrokenShot from "@/assets/desktop-app/run-broken.webp";
import runSolvedShot from "@/assets/desktop-app/run-solved.webp";
import solvedShot from "@/assets/desktop-app/solved.webp";
import startingShot from "@/assets/desktop-app/starting.webp";
import { MetaLine } from "@/components/app/patterns/MetaLine";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PublicPage } from "./PublicFrame";
import { desktopReleaseQueryOptions } from "./public-data";

const RELEASES_URL = "https://github.com/intar-dev/intar-dev/releases";
const NOT_YET = "Not available for Windows or Linux yet";

/**
 * The download buttons, shared with the landing page. Windows and Linux are
 * shown and can be focused, so their note is reachable, but they do nothing.
 */
export function DesktopDownloads({
  primary = false,
  noteId,
}: {
  /** The desktop page's own button is the page's main action. */
  primary?: boolean;
  noteId: string;
}) {
  const release = useQuery(desktopReleaseQueryOptions);
  const url = release.data?.url;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-2">
      <a
        // Without a pinned release the releases page is the download.
        href={url ?? RELEASES_URL}
        className={buttonVariants({ variant: primary ? "default" : "outline", size: "lg" })}
      >
        <Download aria-hidden />
        Download for macOS
      </a>
      {["Windows", "Linux"].map((platform) => (
        <Button
          key={platform}
          type="button"
          variant="outline"
          size="lg"
          aria-disabled="true"
          aria-describedby={noteId}
          className="cursor-not-allowed opacity-45 shadow-none hover:border-input hover:bg-card active:translate-y-0 active:scale-100 dark:hover:bg-card"
        >
          <Download aria-hidden />
          {platform}
        </Button>
      ))}
    </div>
  );
}

/** Apple silicon, the pinned version when there is one, and the platform note. */
export function DesktopFacts({ noteId, file = false }: { noteId: string; file?: boolean }) {
  const release = useQuery(desktopReleaseQueryOptions);
  const version = release.data?.version;
  return (
    <MetaLine
      items={[
        "Apple silicon",
        version ? `Version ${version}` : null,
        file && version ? (
          <code key="file" className="rounded-[0.3125rem] border bg-muted px-1.5 py-px font-mono text-[0.8125em]">
            intar-desktop_{version}_macos_arm64.zip
          </code>
        ) : null,
        <span key="note" id={noteId}>
          {NOT_YET}
        </span>,
      ]}
    />
  );
}

const SHOTS = [
  {
    image: catalogShot,
    title: "Pick a lecture",
    text: "Your courses on the left, the lectures in order, and the lecture you picked beside them.",
    alt: "The app catalog: a course list, the lectures of a course, and the first lecture open with a Start scenario button.",
    focus: "object-[22%_0]",
  },
  {
    image: startingShot,
    title: "The machines come to you",
    text: "The images are downloaded once, checked piece by piece, and kept on your computer.",
    alt: "A scenario starting: stage 2 of 4, downloading images, with a progress bar.",
    focus: "object-[0_0]",
  },
  {
    image: runBrokenShot,
    title: "It starts broken",
    text: "A terminal on the machine, with the checks, the lecture and the hints beside it.",
    alt: "A running scenario: the terminal shows a deployment with 0 of 0 replicas, and both checks say Needs repair.",
    focus: "object-[0_0]",
  },
  {
    image: runSolvedShot,
    title: "The checks prove the fix",
    text: "They turn green as the repair lands, and the result is saved to your course as a local run.",
    alt: "The same scenario solved: the deployment has 1 of 1 replicas, and all checks are verified.",
    focus: "object-[100%_0]",
  },
  {
    image: solvedShot,
    title: "Every run keeps its recap",
    text: "Final checks, solve time, hints used, and a replay of the terminal.",
    alt: "A solved run recap: all checks verified, the solve time, the hints used, and a replay.",
    focus: "object-[50%_0]",
  },
] as const;

const shotFrameClassName =
  "overflow-hidden rounded-xl border border-terminal-border bg-terminal-background shadow-(--shadow-overlay)";

/** One real screenshot in the terminal-palette frame, for the landing page. */
export function DesktopShot({ className }: { className?: string }) {
  return (
    <div className={cn(shotFrameClassName, className)}>
      <img
        src={runSolvedShot.src}
        width={runSolvedShot.width}
        height={runSolvedShot.height}
        alt="The Intar desktop app with a solved scenario: a terminal beside the checks, the lecture and the hints."
        loading="lazy"
        className="h-auto w-full"
      />
    </div>
  );
}

function ShotCarousel() {
  const [index, setIndex] = useState(0);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const count = SHOTS.length;
  const go = (next: number) => setIndex((next + count) % count);
  const shot = SHOTS[index] ?? SHOTS[0];

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      go(index - 1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      go(index + 1);
    }
  };
  const onTouchStart = (event: TouchEvent) => {
    const point = event.touches[0];
    touch.current = point ? { x: point.clientX, y: point.clientY } : null;
  };
  const onTouchEnd = (event: TouchEvent) => {
    const start = touch.current;
    const end = event.changedTouches[0];
    touch.current = null;
    if (!start || !end) return;
    const dx = end.clientX - start.x;
    const dy = end.clientY - start.y;
    // A swipe is mostly sideways; a scroll that drifts is not one.
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) go(index + (dx < 0 ? 1 : -1));
  };

  return (
    <section
      aria-roledescription="carousel"
      aria-label="The desktop app, screen by screen"
      className="mx-auto w-full max-w-7xl px-[var(--page-inset)] pb-16 sm:pb-20"
    >
      {/* Every shot is in the page, so a change of slide never waits for a
          download. On phones each is cropped to the part that matters. */}
      <div
        tabIndex={0}
        role="group"
        aria-label={`${shot.title}, screenshot ${index + 1} of ${count}. Use the left and right arrow keys to change it.`}
        onKeyDown={onKeyDown}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onTouchCancel={() => {
          touch.current = null;
        }}
        className={cn(
          shotFrameClassName,
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        )}
      >
        {SHOTS.map((candidate, position) => (
          <img
            key={candidate.title}
            src={candidate.image.src}
            width={candidate.image.width}
            height={candidate.image.height}
            alt={candidate.alt}
            hidden={position !== index}
            className={cn(
              "h-auto w-full max-sm:aspect-square max-sm:object-cover",
              candidate.focus,
            )}
          />
        ))}
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
        <div aria-live="polite" className="min-h-12 min-w-0 flex-[1_1_20rem] space-y-0.5">
          <p className="text-card-title">{shot.title}</p>
          <p className="text-support text-muted-foreground">
            {shot.text}{" "}
            <a
              href={shot.image.src}
              target="_blank"
              rel="noreferrer"
              className="rounded-sm text-brand-text underline underline-offset-4"
            >
              Open full size
            </a>
          </p>
        </div>
        <div className="flex items-center gap-2 max-sm:w-full max-sm:justify-between">
          <span className="mr-1 shrink-0 text-metadata whitespace-nowrap tabular-nums">
            {index + 1} of {count}
          </span>
          <Button type="button" variant="outline" size="icon" aria-label="Previous screenshot" onClick={() => go(index - 1)}>
            <ArrowLeft aria-hidden />
          </Button>
          <div role="group" aria-label="Choose a screenshot" className="flex items-center">
            {SHOTS.map((candidate, position) => (
              <button
                key={candidate.title}
                type="button"
                aria-label={candidate.title}
                aria-pressed={position === index}
                onClick={() => go(position)}
                className="group/dot flex h-(--control-standard) w-6 cursor-pointer items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:h-11 pointer-coarse:w-9"
              >
                <span
                  className={cn(
                    "block h-2 rounded-full transition-[width,background-color] duration-(--duration-moderate) ease-enter",
                    position === index
                      ? "w-4 bg-primary"
                      : "w-2 bg-border-strong group-hover/dot:bg-foreground",
                  )}
                />
              </button>
            ))}
          </div>
          <Button type="button" variant="outline" size="icon" aria-label="Next screenshot" onClick={() => go(index + 1)}>
            <ArrowRight aria-hidden />
          </Button>
        </div>
      </div>
    </section>
  );
}

const FACTS = [
  {
    title: "It starts the machines for you",
    body: (
      <>
        The app downloads the scenario's machine images once, keeps them on your computer, and
        starts them under the QEMU it ships with. It never runs a QEMU from your{" "}
        <code className="rounded-[0.3125rem] border bg-muted px-1.5 py-px font-mono text-[0.8125em]">PATH</code>.
      </>
    ),
  },
  {
    title: "The same checks, hints and replays",
    body: "Checks, hints, solutions and replays are the ones the website shows. The result counts toward your course and is marked as a local run.",
  },
  {
    title: "Sign-in stays in the keychain",
    body: "Your sign-in is kept in the macOS keychain and never written to disk.",
  },
  {
    title: "It updates itself",
    body: "New versions come from the app's releases on GitHub.",
  },
] as const;

const STEPS = [
  { title: "Download and unzip", body: "The download is a zip file with the app in it." },
  { title: "Move Intar to Applications", body: "Then open it like any other app." },
  { title: "Sign in and pick a lecture", body: "The first start of a scenario downloads its machine images." },
] as const;

const COMPARISON = [
  ["Where the machines run", "On an Intar host", "On your Mac"],
  ["What you need", "A browser", "A Mac with Apple silicon"],
  ["Where you type", "The web terminal, or your own terminal over SSH", "The app's terminal"],
  ["Checks, hints, solutions, replays", "Included", "The same ones"],
] as const;

const sectionClassName = "mx-auto w-full max-w-7xl px-[var(--page-inset)] py-16 lg:py-24";

function SectionHeading({ id, label, title, lede }: { id: string; label: string; title: string; lede?: string }) {
  return (
    <div className="max-w-[44rem] space-y-3">
      <p className="text-label">{label}</p>
      <h2 id={id} className="text-feature-title text-balance">
        {title}
      </h2>
      {lede ? <p className="text-lede">{lede}</p> : null}
    </div>
  );
}

export function DesktopApp() {
  return (
    <PublicPage>
      <section className="mx-auto flex w-full max-w-7xl flex-col gap-7 px-[var(--page-inset)] pt-10 pb-12 sm:pt-14">
        <div className="max-w-3xl space-y-4">
          <p className="text-label">Desktop app</p>
          <h1 className="text-display text-balance">Run the scenario on your own Mac.</h1>
          <p className="text-lede">
            The desktop app runs a scenario's machines on your computer instead of on an Intar
            host. Sign in, pick a lecture, and repair the system in the app's terminal.
          </p>
        </div>
        <div className="space-y-3">
          <DesktopDownloads primary noteId="desktop-platform-note" />
          <DesktopFacts noteId="desktop-platform-note" file />
          <p className="max-w-2xl text-support text-muted-foreground">
            You need an Intar account to use the app, and early access has a limited number of
            spots.
          </p>
        </div>
      </section>

      <ShotCarousel />

      <section aria-labelledby="desktop-what-heading" className="border-y bg-background">
        <div className={sectionClassName}>
          <SectionHeading
            id="desktop-what-heading"
            label="What it does"
            title="Your machine runs the scenario. The course stays the same."
          />
          <ul className="mt-10 grid gap-x-12 md:grid-cols-2">
            {FACTS.map((fact) => (
              <li key={fact.title} className="space-y-1 border-t py-5">
                <h3 className="text-card-title">{fact.title}</h3>
                <p className="text-support text-muted-foreground text-pretty">{fact.body}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section aria-labelledby="desktop-install-heading" className={sectionClassName}>
        <SectionHeading
          id="desktop-install-heading"
          label="Install"
          title="Three steps to the first scenario."
          lede="The app is signed and notarized, so macOS opens it without a warning."
        />
        <ol className="mt-10 grid gap-4 md:grid-cols-3">
          {STEPS.map((step, index) => (
            <li key={step.title} className="surface-raised flex items-start gap-3 rounded-xl border bg-card px-5 py-4">
              <span
                aria-hidden="true"
                className="flex size-9 shrink-0 items-center justify-center rounded-[0.5625rem] bg-secondary text-sm font-semibold tabular-nums text-muted-foreground"
              >
                {index + 1}
              </span>
              <span className="min-w-0 space-y-1">
                <span className="block text-card-title">{step.title}</span>
                <span className="block text-support text-muted-foreground">{step.body}</span>
              </span>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="desktop-compare-heading" className="border-t bg-background">
        <div className={sectionClassName}>
          <SectionHeading
            id="desktop-compare-heading"
            label="Two ways to run a scenario"
            title="In the browser, or on your Mac."
          />
          <div className="surface-raised mt-8 overflow-x-auto rounded-xl border bg-card">
            <table className="w-full border-collapse text-left text-support">
              <thead>
                <tr className="text-label">
                  <th scope="col" className="px-4 py-3 font-medium">
                    <span className="sr-only">Question</span>
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">In the browser</th>
                  <th scope="col" className="px-4 py-3 font-medium">Desktop app</th>
                </tr>
              </thead>
              <tbody>
                {COMPARISON.map(([question, browser, desktop]) => (
                  <tr key={question} className="border-t align-top">
                    <th scope="row" className="w-[30%] px-4 py-3 font-medium text-muted-foreground">{question}</th>
                    <td className="px-4 py-3">{browser}</td>
                    <td className="px-4 py-3">{desktop}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-5 max-w-2xl text-support text-muted-foreground">
            macOS on Apple silicon is the only platform the app ships for so far. On Windows,
            Linux or anything else, run the scenario in the browser.
          </p>
          <div className="mt-2 flex flex-wrap gap-x-6">
            <Link
              to="/catalog"
              className="group inline-flex min-h-(--control-standard) items-center gap-2 text-sm font-semibold text-brand-text pointer-coarse:min-h-11"
            >
              See the courses
              <ArrowRight
                className="size-4 transition-transform duration-(--duration-moderate) ease-enter group-hover:translate-x-(--move-nudge)"
                aria-hidden
              />
            </Link>
            <a
              href={RELEASES_URL}
              className="inline-flex min-h-(--control-standard) items-center text-sm font-semibold text-muted-foreground hover:text-foreground pointer-coarse:min-h-11"
            >
              All releases on GitHub
            </a>
          </div>
        </div>
      </section>
    </PublicPage>
  );
}
