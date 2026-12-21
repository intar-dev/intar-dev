import { randomUUID } from "node:crypto";
import type { D1Statement } from "./d1-rest-client";

type HostReference = readonly [table: string, column: string];

const onHostId = (...tables: string[]): HostReference[] =>
  tables.map((table) => [table, "host_id"]);

// The inbound agent_hosts foreign keys at the migrations that already rebuilt
// the table. They are history: a replay needs the tables of that time.
const AT_0023 = onHostId(
  "agent_bootstrap_tokens", "host_actual_state", "host_cpu_reservations",
  "host_desired_state", "host_resource_reservations", "image_builds",
  "runtime_executions", "runtime_vm_actual_state", "scenario_runs",
);
const APPLIED: Readonly<Record<string, readonly HostReference[]>> = {
  "0023_fuzzy_mastermind": AT_0023,
  "0029_powerful_zzzax": [...AT_0023, ...onHostId("personal_image_preparations")],
};

/** Every inbound agent_hosts foreign key of the current schema, for the next rebuild. */
const CURRENT: readonly HostReference[] = [
  ...onHostId(
    "agent_bootstrap_tokens", "host_actual_state", "host_cpu_reservations",
    "host_desired_state", "host_resource_reservations", "machine_builds",
    "personal_image_preparations", "runtime_executions",
    "runtime_vm_actual_state", "scenario_runs",
  ),
  ["scenario_source_commits", "compile_host_id"],
];

export function hostReferences(migrationTag: string): readonly HostReference[] {
  return APPLIED[migrationTag] ?? CURRENT;
}

// Moving the references inside the same deferred transaction prevents DROP
// TABLE from applying CASCADE/SET NULL to the history we must keep. The
// generated schema statements run unchanged, then the exact host IDs are
// restored.
export function preserveHostReferences(statements: readonly string[], references: readonly HostReference[]): D1Statement[] {
  if (!statements.includes("DROP TABLE `agent_hosts`;")) {
    throw new Error("host migration does not contain the expected generated rebuild");
  }
  const prefix = `migration-${randomUUID()}:`;
  return [
    { sql: "PRAGMA defer_foreign_keys=ON;" },
    // Overflow aborts the transaction if a stored host ID could collide with
    // a temporary reference. No host identity is changed, even temporarily.
    { sql: "SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_hosts WHERE substr(id, 1, ?1) = ?2) THEN abs(-9223372036854775808) ELSE 0 END", params: [prefix.length, prefix] },
    ...references.map(([table, column]) => ({
      sql: `UPDATE ${table} SET ${column} = ?1 || ${column} WHERE ${column} IS NOT NULL`,
      params: [prefix],
    })),
    ...statements.filter(sql => !/^PRAGMA defer_foreign_keys=/u.test(sql)).map(sql => ({ sql })),
    ...references.map(([table, column]) => ({
      sql: `UPDATE ${table} SET ${column} = substr(${column}, ?1) WHERE ${column} IS NOT NULL`,
      params: [prefix.length + 1],
    })),
    { sql: "PRAGMA defer_foreign_keys=OFF;" },
  ];
}
