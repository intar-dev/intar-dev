import { useId, useMemo, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  EllipsisVertical,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import { apiErrorMessage } from "@/components/app/lib/api-errors";
import { HttpResponseError } from "@/components/app/lib/http-response-error";
import { usePageChrome } from "@/components/app/shell/page-chrome";
import { Hint } from "@/components/app/patterns/Hint";
import { PageShell } from "@/components/app/patterns/PageShell";
import {
  COLLECTION_PAGE_SIZE,
  PaginatedCollection,
} from "@/components/app/patterns/CollectionPagination";
import { InlineFeedback } from "@/components/app/patterns/InlineFeedback";
import { CardGridSkeleton } from "@/components/app/patterns/Skeletons";
import { EmptyState, ErrorState } from "@/components/app/patterns/StateCard";
import {
  Collapsible,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import { HostOnboardingPanel } from "@/components/app/HostOnboardingPanel";
import { RegistryStorage } from "@/components/app/admin/RegistryStorage";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatLoad,
  formatTimestamp as formatHostTimestamp,
} from "@/components/app/admin/hosts/format";
import { formatRelativeTime } from "@/components/app/lib/format";
import { useHostFleet } from "@/components/app/admin/hosts/useHostFleet";
import type { AgentHostApi } from "@/components/app/admin/hosts/types";

// The host fleet: one calm card per host, with onboarding behind an explicit
// action instead of ambient panels. Scenario runs launch from the scenario
// pages; hosts are infrastructure only.
export function AdminHosts() {
  // A failed refresh reports inside its host's row.
  const [refreshError, setRefreshError] = useState<{
    hostId: string;
    message: string;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<AgentHostApi | null>(null);
  const [removeConfirm, setRemoveConfirm] = useState("");
  const [removedHostIds, setRemovedHostIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [showOnboarding, setShowOnboarding] = useState(false);

  const { hosts, hostRecords, refreshHost, forgetHost } = useHostFleet();
  const activeHostRecords = hostRecords.filter(
    ({ host }) => !host.disabled && !removedHostIds.has(host.id),
  );

  const removeHost = useMutation({
    mutationFn: async (hostId: string) => {
      const response = await fetch(
        `/api/admin/hosts/${encodeURIComponent(hostId)}/revoke`,
        {
          method: "POST",
          credentials: "include",
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw HttpResponseError.fromBody(
          response.status,
          body,
          "The host couldn't be removed. Try again.",
        );
      }
      return (await response.json()) as { ok: boolean; hostId: string };
    },
    onSuccess: (result) => {
      setRemovedHostIds((current) => new Set(current).add(result.hostId));
      forgetHost(result.hostId);
      setRemoveTarget(null);
      setRemoveConfirm("");
      void hosts.refetch();
    },
  });

  const handleRefreshHost = (hostId: string) => {
    const key = `${hostId}:refresh`;
    setBusyKey(key);
    setRefreshError(null);
    void refreshHost(hostId)
      .catch((error) => {
        setRefreshError({
          hostId,
          message:
            apiErrorMessage(error, "Try refreshing again.") ??
            "Try refreshing again.",
        });
      })
      .finally(() => {
        setBusyKey((current) => (current === key ? null : current));
      });
  };

  const panelId = useId();
  usePageChrome({
    action: useMemo(
      () => (
        <Button
          size="sm"
          aria-expanded={showOnboarding}
          aria-controls={showOnboarding ? panelId : undefined}
          onClick={() => setShowOnboarding((current) => !current)}
        >
          <Plus />
          Add host
        </Button>
      ),
      [showOnboarding, panelId],
    ),
  });

  return (
    <PageShell variant="workspace" density="compact">
      <div className="space-y-3 empty:hidden">
        {hosts.error && hostRecords.length ? (
          <Alert>
            <AlertTitle>Host status may be out of date</AlertTitle>
            <AlertDescription>
              The last loaded fleet is shown. It refreshes on its own.
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      <Collapsible open={showOnboarding}>
        <CollapsibleContent id={panelId}>
          <HostOnboardingPanel eyebrow="New host" />
        </CollapsibleContent>
      </Collapsible>

      {hosts.isPending ? (
        <CardGridSkeleton cards={4} cardClassName="h-40" />
      ) : activeHostRecords.length ? (
        <PaginatedCollection
          items={activeHostRecords}
          pageSize={COLLECTION_PAGE_SIZE.cards}
          itemLabel="hosts"
        >
          {(visibleHosts) => (
            <div className="divide-y overflow-hidden rounded-xl border bg-card">
              {visibleHosts.map(({ host, hostVms, archiveTotalCount, capacity }) => {
                const isRemovingThisHost =
                  removeHost.isPending && removeHost.variables === host.id;
                const isRefreshing = busyKey === `${host.id}:refresh`;
                // The removal dialog shows its own failure while it is open.
                const actionProblem =
                  removeHost.error &&
                  removeTarget === null &&
                  removeHost.variables === host.id
                    ? `Could not remove ${host.name}: ${
                        apiErrorMessage(
                          removeHost.error,
                          "The host couldn't be removed. Try again.",
                        ) ?? "The host couldn't be removed. Try again."
                      }`
                    : refreshError?.hostId === host.id
                      ? `Could not refresh ${host.name}: ${refreshError.message}`
                      : null;
                const memorySummary = capacity
                  ? `${capacity.memory_available_mib} / ${capacity.memory_total_mib} MiB`
                  : "—";
                const diskSummary = capacity
                  ? `${capacity.disk_available_mib} / ${capacity.disk_total_mib} MiB`
                  : "—";

                return (
                  <article
                    key={host.id}
                    className="@container/host-card space-y-4 p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={
                              host.status?.connected
                                ? "size-2 rounded-full bg-success"
                                : "size-2 rounded-full bg-muted-foreground/40"
                            }
                            aria-hidden="true"
                          />
                          <h2 className="truncate text-card-title">
                            {host.name}
                          </h2>
                          <Badge
                            variant={
                              host.status?.connected ? "success" : "outline"
                            }
                          >
                            {host.status?.connected ? "Online" : "Offline"}
                          </Badge>
                          {host.actualState?.health === "degraded" ? (
                            <Badge variant="warning">Degraded</Badge>
                          ) : host.actualState?.health === "unknown" ? (
                            <Badge variant="outline">Unknown health</Badge>
                          ) : null}
                          {host.disabled ? (
                            <Badge variant="outline">Disabled</Badge>
                          ) : null}
                        </div>
                        <p className="text-caption">
                          {host.role === "builder" ? "Builder" : "Agent"} ·{" "}
                          <code>{host.id}</code> ·{" "}
                          {hostVms.length} live · {archiveTotalCount} archived
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={
                              <Button
                                size="icon-sm"
                                variant="ghost"
                                aria-label="Host actions"
                              />
                            }
                          >
                            <EllipsisVertical />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              disabled={isRefreshing}
                              onClick={() => handleRefreshHost(host.id)}
                            >
                              <RefreshCw />
                              {isRefreshing ? "Refreshing…" : "Refresh"}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              disabled={isRemovingThisHost}
                              onClick={() => {
                                // Each opening starts clean: a failure of an
                                // earlier removal is not this one's.
                                if (!removeHost.isPending) removeHost.reset();
                                setRemoveTarget(host);
                              }}
                            >
                              <Trash2 />
                              Remove host
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>

                    <dl className={hostMetricsGridClassName}>
                      <HostHeartbeatMetric
                        heartbeatAt={host.status?.lastHeartbeatAt}
                        detail={
                          host.actualState?.health === "degraded"
                            ? "State report overdue"
                            : host.status?.connected
                              ? "Bridge connected"
                              : "No fresh heartbeat"
                        }
                      />
                      <HostMetric
                        label="CPU / load"
                        value={
                          capacity
                            ? `${capacity.committed_cpu_millis} / ${capacity.schedulable_cpu_millis}m`
                            : "Unknown"
                        }
                        detail={
                          capacity
                            ? `${capacity.reserved_cpu_millis}m host reserve · load ${formatLoad(capacity.load_avg_1m)} / ${formatLoad(capacity.load_avg_5m)} / ${formatLoad(capacity.load_avg_15m)}`
                            : "No CPU capacity reported"
                        }
                      />
                      <HostMetric
                        label="Memory"
                        value={memorySummary}
                        detail="Available / total"
                      />
                      <HostMetric
                        label="Disk"
                        value={diskSummary}
                        detail={
                          <>
                            Available / total on{" "}
                            <code>{capacity?.disk_probe_path ?? "/"}</code>
                          </>
                        }
                      />
                      <HostMetric
                        label="Network"
                        value={
                          capacity?.primary_ipv4 ? (
                            <code>{capacity.primary_ipv4}</code>
                          ) : (
                            "—"
                          )
                        }
                        detail={
                          capacity?.primary_ipv6 ? (
                            <code>{capacity.primary_ipv6}</code>
                          ) : (
                            "No IPv6 reported"
                          )
                        }
                      />
                    </dl>
                    {actionProblem ? (
                      <InlineFeedback tone="error">{actionProblem}</InlineFeedback>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </PaginatedCollection>
      ) : hosts.error && !hostRecords.length ? (
        <ErrorState
          title="Could not load hosts"
          description={
            hosts.error instanceof Error
              ? hosts.error.message
              : "Failed to load hosts"
          }
          onRetry={() => {
            void hosts.refetch().catch(() => {});
          }}
        />
      ) : (
        <EmptyState
          icon={<Server />}
          title="No hosts yet"
          description="Generate a bridge config to register your first host."
          action={
            <Button onClick={() => setShowOnboarding(true)}>
              <Plus />
              Add host
            </Button>
          }
        />
      )}

      <RegistryStorage />

      <Dialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveTarget(null);
            setRemoveConfirm("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove this host?</DialogTitle>
            <DialogDescription>
              {removeTarget
                ? `Removing "${removeTarget.name}" (${removeTarget.id}) revokes its access and bootstrap credentials. Its run history remains available.`
                : null}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <label
              htmlFor="remove-host-confirm"
              className="block text-sm font-medium"
            >
              Type <span className="font-semibold">{removeTarget?.name}</span>{" "}
              to confirm
            </label>
            <Input
              id="remove-host-confirm"
              value={removeConfirm}
              onChange={(event) => setRemoveConfirm(event.target.value)}
              autoComplete="off"
            />
          </div>
          {removeHost.error ? (
            <InlineFeedback tone="error">
              {apiErrorMessage(
                removeHost.error,
                "The host couldn't be removed. Try again.",
              )}
            </InlineFeedback>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setRemoveTarget(null)}
              disabled={removeHost.isPending}
            >
              Keep host
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (removeTarget) {
                  removeHost.mutate(removeTarget.id);
                }
              }}
              disabled={
                removeHost.isPending ||
                !removeTarget ||
                removeConfirm !== removeTarget.name
              }
            >
              <Trash2 />
              {removeHost.isPending ? "Removing host…" : "Remove host"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}

// Host cards often sit beside the persistent app navigation. Let their own
// available width choose the grid, rather than letting a wide browser force
// five narrow metric columns. Five columns need a genuinely wide host card.
export const hostMetricsGridClassName =
  "grid grid-cols-1 gap-x-6 gap-y-4 border-t pt-4 @2xl/host-card:grid-cols-2 @4xl/host-card:grid-cols-3 @7xl/host-card:grid-cols-5";

export function HostHeartbeatMetric({
  heartbeatAt,
  detail,
}: {
  heartbeatAt: string | null | undefined;
  detail: string;
}) {
  const timestamp = parseHostTimestamp(heartbeatAt);
  const absoluteTimestamp = timestamp
    ? formatHostTimestamp(heartbeatAt)
    : null;
  const accessibleTimestamp = absoluteTimestamp
    ? `Last heartbeat: ${absoluteTimestamp}`
    : undefined;

  return (
    <HostMetric
      label="Heartbeat"
      value={
        timestamp && absoluteTimestamp ? (
          <Hint
            essential
            label={accessibleTimestamp}
            render={<time dateTime={new Date(timestamp).toISOString()} />}
          >
            {formatRelativeTime(timestamp)}
          </Hint>
        ) : (
          "—"
        )
      }
      detail={detail}
    />
  );
}

export function HostMetric({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-label">{label}</dt>
      <dd className="mt-1 min-w-0 text-sm font-medium tabular-nums [overflow-wrap:anywhere]">
        {value}
      </dd>
      <dd className="mt-0.5 min-w-0 text-metadata leading-5 [overflow-wrap:anywhere]">
        {detail}
      </dd>
    </div>
  );
}

function parseHostTimestamp(value: string | null | undefined) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}
