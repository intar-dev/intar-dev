import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { BadgeCheck, CircleAlert, Download, ExternalLink, SearchX } from "lucide-react";
import { MetaLine } from "@/components/app/patterns/MetaLine";
import { EmptyState, ErrorState } from "@/components/app/patterns/StateCard";
import { HttpResponseError } from "@/components/app/lib/http-response-error";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchPublicBadge, type PublicBadge as Badge } from "../learn/course-wire";
import { PublicPage } from "./PublicFrame";

function linkedInUrl(badge: Badge): string {
  const issued = new Date(badge.issuedAt);
  const params = new URLSearchParams({
    startTask: "CERTIFICATION_NAME",
    name: badge.courseTitle,
    organizationName: "intar",
    issueYear: String(issued.getUTCFullYear()),
    issueMonth: String(issued.getUTCMonth() + 1),
    certUrl: window.location.href,
    certId: badge.badgeId,
  });
  return `https://www.linkedin.com/profile/add?${params}`;
}

function BadgeBody({ badge }: { badge: Badge }) {
  const issued = new Date(badge.issuedAt).toLocaleDateString(undefined, { dateStyle: "long" });
  return (
    <div className="surface-raised grid gap-8 rounded-xl border bg-background p-6 sm:grid-cols-[16rem_minmax(0,1fr)] lg:p-8">
      <img
        src={badge.imageUrl}
        alt={`${badge.courseTitle} badge`}
        width={256}
        height={256}
        className="mx-auto size-64"
      />
      <div className="min-w-0 space-y-5">
        <header className="space-y-2">
          <p className="text-label">Open Badge</p>
          <h1 className="text-content-title text-balance [overflow-wrap:anywhere]">
            {badge.courseTitle}
          </h1>
          <p className="text-lede">
            Awarded to {badge.recipientName} for completing every lecture and lab of
            this intar course.
          </p>
          <MetaLine items={[`Issued ${issued}`, "Issued by intar"]} />
        </header>
        {badge.verified ? (
          <p className="flex items-center gap-2 text-sm font-semibold text-success">
            <BadgeCheck className="size-4" aria-hidden />
            Signature verified (Open Badges 3.0)
          </p>
        ) : (
          <p className="flex items-center gap-2 text-sm font-semibold text-destructive">
            <CircleAlert className="size-4" aria-hidden />
            The signature could not be verified
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <a href={linkedInUrl(badge)} target="_blank" rel="noreferrer" className={buttonVariants()}>
            <ExternalLink aria-hidden />
            Add to LinkedIn
          </a>
          <a
            href={badge.imageUrl}
            download={`intar-${badge.courseId}-badge.svg`}
            className={buttonVariants({ variant: "outline" })}
          >
            <Download aria-hidden />
            Download badge
          </a>
          <a href={badge.credentialUrl} className={buttonVariants({ variant: "ghost" })}>
            Credential JSON
          </a>
        </div>
        <p className="max-w-[36em] text-support text-muted-foreground">
          The downloaded image carries the signed credential, so wallets and badge
          platforms such as Credly can import and check it.{" "}
          <Link to="/catalog/$courseId" params={{ courseId: badge.courseId }} className="text-brand-text">
            See the course
          </Link>
          .
        </p>
      </div>
    </div>
  );
}

export function PublicBadge() {
  const { badgeId } = useParams({ strict: false }) as { badgeId: string };
  const badge = useQuery({
    queryKey: ["public-badge", badgeId],
    queryFn: () => fetchPublicBadge(badgeId),
    retry: (count, error) => !(error instanceof HttpResponseError && error.status === 404) && count < 2,
  });

  return (
    <PublicPage>
      <div className="mx-auto w-full max-w-5xl px-[var(--page-inset)] pt-2 pb-16 sm:pt-4">
        {badge.data ? (
          <BadgeBody badge={badge.data} />
        ) : (
          <>
            <h1 className="sr-only">Badge</h1>
            {badge.error instanceof HttpResponseError && badge.error.status === 404 ? (
              <EmptyState
                icon={<SearchX />}
                title="This badge does not exist"
                description="It may have been removed with its owner's account."
              />
            ) : badge.isError ? (
              <ErrorState
                title="The badge could not be loaded"
                description="Intar may be under maintenance. Try again in a moment."
                onRetry={() => badge.refetch()}
              />
            ) : (
              <div className="surface-raised flex gap-8 rounded-xl border bg-background p-6 lg:p-8" aria-hidden="true">
                <Skeleton className="size-64 rounded-full" />
                <div className="flex-1 space-y-4">
                  <Skeleton className="h-9 w-80 max-w-full" />
                  <Skeleton className="h-6 w-full max-w-xl" />
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </PublicPage>
  );
}
