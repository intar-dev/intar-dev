import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Award } from "lucide-react";
import { apiErrorMessage } from "@/components/app/lib/api-errors";
import { AsyncLabel } from "@/components/app/patterns/AsyncLabel";
import { InlineFeedback } from "@/components/app/patterns/InlineFeedback";
import { Button, buttonVariants } from "@/components/ui/button";
import { claimCourseBadge, fetchCourseBadge } from "./course-wire";

/** "Claim badge" or "View badge" on a completed public course. */
export function CourseBadgeAction({ courseId }: { courseId: string }) {
  const queryClient = useQueryClient();
  const queryKey = ["course-badge", courseId];
  const badge = useQuery({ queryKey, queryFn: () => fetchCourseBadge(courseId) });
  const claim = useMutation({
    mutationFn: () => claimCourseBadge(courseId),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
  });

  const badgeId = badge.data?.badgeId;
  if (badgeId) {
    return (
      <Link to="/badges/$badgeId" params={{ badgeId }} className={buttonVariants()}>
        <Award aria-hidden />
        View badge
      </Link>
    );
  }
  if (!badge.data) return null;
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        onClick={() => claim.mutate()}
        disabled={claim.isPending}
        aria-busy={claim.isPending}
        focusableWhenDisabled
      >
        <Award aria-hidden />
        <AsyncLabel state={claim.isPending ? "pending" : "idle"} idle="Claim badge" pending="Signing…" />
      </Button>
      {claim.isError ? (
        <InlineFeedback tone="error">
          {apiErrorMessage(claim.error, "The badge could not be issued. Try again in a moment.")}
        </InlineFeedback>
      ) : null}
    </div>
  );
}
