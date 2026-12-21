import { env } from "cloudflare:workers";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { member, scenarioAssignments, scenarioRuns, user } from "@/db/schema";
import {
  bestSolveDuration,
  cellStatus,
  type ProgressStatus,
  type RunFacts,
} from "@/lib/progress-status";
import { inJson } from "@/lib/course-catalogs";
import { listEnabledScenarioTitles } from "@/lib/scenario-runs";
import { requireOrganizationRole } from "@/lib/organizations";

export type { ProgressStatus };

// Instructor read-model: roster × assigned scenarios → per-cell status.

export interface ProgressCell {
  scenarioId: string;
  status: ProgressStatus;
  solveDurationMs: number | null;
  runId: string | null;
  /** Every solve was on the learner's own computer, which intar cannot check. */
  local: boolean;
}

export interface ProgressRow {
  userId: string;
  name: string;
  githubUsername: string | null;
  cells: ProgressCell[];
}

export interface OrganizationProgress {
  scenarios: Array<{ scenarioId: string; title: string | null }>;
  rows: ProgressRow[];
}

export async function getOrganizationProgress(params: {
  organizationId: string;
  userId: string;
}): Promise<OrganizationProgress> {
  await requireOrganizationRole({ ...params, admin: true });

  const db = drizzle(env.DB);

  const [assignments, roster, enabled] = await Promise.all([
    db
      .select({
        scenarioId: scenarioAssignments.scenarioId,
        createdAt: scenarioAssignments.createdAt,
      })
      .from(scenarioAssignments)
      .where(eq(scenarioAssignments.organizationId, params.organizationId))
      .orderBy(scenarioAssignments.createdAt),
    db
      .select({
        userId: member.userId,
        name: user.name,
        githubUsername: user.username,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(eq(member.organizationId, params.organizationId))
      .orderBy(member.createdAt),
    listEnabledScenarioTitles(params.organizationId),
  ]);

  const titles = new Map(
    enabled.map((entry) => [entry.scenarioId, entry.title]),
  );
  const scenarios = assignments.map((assignment) => ({
    scenarioId: assignment.scenarioId,
    title: titles.get(assignment.scenarioId) ?? null,
  }));

  if (!scenarios.length || !roster.length) {
    return { scenarios, rows: [] };
  }

  const runs = await db
    .select({
      runId: scenarioRuns.runId,
      userId: scenarioRuns.userId,
      scenarioId: scenarioRuns.scenarioId,
      activeKey: scenarioRuns.activeKey,
      solvedAt: scenarioRuns.solvedAt,
      solutionAssisted: scenarioRuns.solutionAssisted,
      runtime: scenarioRuns.runtime,
      createdAt: scenarioRuns.createdAt,
    })
    .from(scenarioRuns)
    .where(
      and(
        inJson(
          scenarioRuns.userId,
          roster.map((row) => row.userId),
        ),
        inJson(
          scenarioRuns.scenarioId,
          scenarios.map((row) => row.scenarioId),
        ),
        eq(scenarioRuns.organizationId, params.organizationId),
      ),
    )
    .orderBy(desc(scenarioRuns.createdAt));

  const localRuns = new Set(runs.filter((run) => run.runtime === "local").map((run) => run.runId));
  const factsByCell = new Map<string, RunFacts[]>();
  for (const run of runs) {
    const key = `${run.userId}:${run.scenarioId}`;
    const facts = factsByCell.get(key) ?? [];
    facts.push({
      runId: run.runId,
      active: run.activeKey !== null,
      solvedAt: run.solvedAt,
      solutionAssisted: run.solutionAssisted,
      solveDurationMs:
        run.solvedAt !== null ? run.solvedAt - run.createdAt : null,
      createdAt: run.createdAt,
    });
    factsByCell.set(key, facts);
  }

  const rows: ProgressRow[] = roster.map((entry) => ({
    userId: entry.userId,
    name: entry.name,
    githubUsername: entry.githubUsername,
    cells: scenarios.map((scenario) => {
      const facts =
        factsByCell.get(`${entry.userId}:${scenario.scenarioId}`) ?? [];
      const solvedRuns = facts.filter((run) => run.solvedAt !== null);
      const best = solvedRuns
        .filter((run) => run.solveDurationMs !== null)
        .sort((a, b) => (a.solveDurationMs ?? 0) - (b.solveDurationMs ?? 0))[0];
      return {
        scenarioId: scenario.scenarioId,
        status: cellStatus(facts),
        solveDurationMs: bestSolveDuration(facts),
        runId: best?.runId ?? facts[0]?.runId ?? null,
        local: solvedRuns.length > 0 && solvedRuns.every((run) => localRuns.has(run.runId)),
      };
    }),
  }));

  return { scenarios, rows };
}
