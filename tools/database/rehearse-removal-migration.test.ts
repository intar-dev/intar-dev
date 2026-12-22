import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  applyBaselineMigrations,
  comparePreservedTables,
  rehearsalSeedStatements,
  runRehearsal,
  snapshotTables,
  type TableSnapshot,
} from "./rehearse-removal-migration";
import { applyGeneratedMigrations, generatedMigrationBatch } from "./apply-generated-migrations";
import { hostReferences } from "./preserve-host-references";
import type { D1Statement, D1StatementResult } from "./d1-rest-client";
import { BunSqliteD1ReadClient } from "./generated-d1-schema";

/** What production had applied when this baseline was last moved. */
const BASELINE = 58;

describe("pending migration D1 rehearsal", () => {
  test("seeds only the tables and columns the baseline has", () => {
    expect(rehearsalSeedStatements(new Map([["organization", { columns: ["id", "name"] }]]))).toEqual([
      { sql: "INSERT INTO organization (id, name) VALUES ('org-1', 'Org')" },
    ]);
  });

  test("builds the exact committed prefix with the atomic applier", async () => {
    const appliedCount = 14;
    const database = new Database(":memory:", { strict: true });
    const client = new PrefixWriteClient(database);
    try {
      const tags = await applyBaselineMigrations(client, appliedCount);
      expect(tags).toHaveLength(appliedCount);
      // One batch per migration, each ending with its standard ledger marker.
      expect(client.batches).toHaveLength(appliedCount + 1);
      for (const batch of client.batches.slice(1)) {
        expect(batch.at(-1)?.sql).toBe(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        );
      }
      // A generated D1 PRAGMA wrapper stays inside the same batch as its
      // statements.
      const wrappedBatch = client.batches[14];
      expect(wrappedBatch?.[0]?.sql).toBe("PRAGMA defer_foreign_keys=ON;");
      expect(wrappedBatch?.at(-2)?.sql).toBe("PRAGMA defer_foreign_keys=OFF;");
      const markers = database
        .query("SELECT count(*) AS count FROM __drizzle_migrations")
        .get() as { count: number };
      expect(markers.count).toBe(appliedCount);
    } finally {
      database.close(false);
    }
  });

  test("keeps every seeded row byte for byte", async () => {
    const database = new Database(":memory:", { strict: true });
    database.exec("PRAGMA foreign_keys = ON");
    try {
      const evidence = await runRehearsal({
        client: new PrefixWriteClient(database),
        appliedCount: BASELINE,
      });
      expect(evidence.baselineTags).toHaveLength(BASELINE);
      expect(evidence.appliedTags).toEqual(["0058_massive_excalibur", "0059_blushing_joseph"]);
      expect(evidence.appliedMigrationCount).toBe(evidence.committedMigrationCount);
      expect(evidence.foreignKeyViolations).toBe(0);
      expect(evidence.droppedTables).toEqual([]);
      expect(evidence.preservedRows).toBe(rehearsalSeedStatements().length);
    } finally {
      database.close(false);
    }
  });

  test("refuses a rebuild that cascades run data away", async () => {
    for (const [table, lost] of [
      ["scenario_runs", "course_unit_completions"],
      ["runtime_executions", "host_resource_reservations"],
      ["runtime_vms", "runtime_artifact_uploads"],
      ["runtime_artifacts", "runtime_artifact_uploads"],
      ["scenario_run_artifacts", "scenario_run_artifact_uploads"],
    ] as const) {
      const { client, before } = await seededDatabase();
      try {
        await client.batch(rebuildStatements(before, table).map((sql) => ({ sql })));
        const after = await snapshotTables(client);
        // The rebuilt table keeps its rows; the ones that reference it do not.
        expect(after.get(table)?.rows).toHaveLength(1);
        expect(() => comparePreservedTables(before, after)).toThrow(`changed the rows of ${lost}`);
      } finally {
        client.database.close(false);
      }
    }
  });

  test("keeps every host reference when a migration rebuilds agent_hosts", async () => {
    const { client, before } = await seededDatabase();
    try {
      const references = client.database
        .query(
          "SELECT m.name || '.' || f.\"from\" AS reference FROM sqlite_schema m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND f.\"table\" = 'agent_hosts' ORDER BY reference",
        )
        .all() as Array<{ reference: string }>;
      expect(hostReferences("next").map((reference) => reference.join(".")).sort()).toEqual(
        references.map(({ reference }) => reference),
      );
      await client.batch(generatedMigrationBatch({
        tag: "next",
        hash: "f".repeat(64),
        folderMillis: 1,
        statements: rebuildStatements(before, "agent_hosts"),
      }));
      const after = await snapshotTables(client);
      expect([...after].map(([name, { rows }]) => [name, rows])).toEqual(
        [...before].map(([name, { rows }]) => [name, rows]),
      );
      expect(client.database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      client.database.close(false);
    }
  });

  test("refuses a prefix outside the committed stream", async () => {
    const database = new Database(":memory:", { strict: true });
    const client = new PrefixWriteClient(database);
    try {
      await expect(applyBaselineMigrations(client, 0)).rejects.toThrow();
      await expect(applyBaselineMigrations(client, 99)).rejects.toThrow();
      expect(client.batches).toHaveLength(0);
    } finally {
      database.close(false);
    }
  });

  test("refuses a changed row, a changed definition, a dropped column and rows in an added table", () => {
    const table = { sql: "CREATE TABLE t (a)", columns: ["a"], rows: [["'x'"]] };
    const before = new Map([["t", table]]);
    expect(() => comparePreservedTables(before, new Map([["t", { ...table, rows: [["'y'"]] }]]))).toThrow(/rows of t/u);
    expect(() => comparePreservedTables(before, new Map([["t", { ...table, sql: "CREATE TABLE t ( a )" }]]))).toThrow(/definition of t/u);
    expect(() => comparePreservedTables(before, new Map([["t", { ...table, columns: ["b"] }]]))).toThrow(/dropped a column of t/u);
    expect(() => comparePreservedTables(before, new Map([["t", table], ["u", table]]))).toThrow(/new table u/u);
    // An added column and an empty added table are what the additive migrations do.
    const added = { sql: "CREATE TABLE t (a, b)", columns: ["a", "b"], rows: [["'x'", "NULL"]] };
    const empty = { sql: "CREATE TABLE u (c)", columns: ["c"], rows: [] };
    expect(comparePreservedTables(before, new Map([["t", added], ["u", empty]]))).toEqual({
      droppedTables: [],
      preservedTables: 1,
      preservedRows: 1,
    });
  });
});

/** A database at the committed schema that holds the rehearsal's rows. */
async function seededDatabase() {
  const database = new Database(":memory:", { strict: true });
  database.exec("PRAGMA foreign_keys = ON");
  const client = new PrefixWriteClient(database);
  await applyBaselineMigrations(client, BASELINE);
  await applyGeneratedMigrations(client);
  await client.batch(rehearsalSeedStatements());
  return { client, before: await snapshotTables(client) };
}

/** The statements Drizzle Kit generates to rebuild a table. */
function rebuildStatements(tables: ReadonlyMap<string, TableSnapshot>, name: string): string[] {
  const create = tables.get(name)!.sql
    .replace(new RegExp(`^CREATE TABLE [\`"]${name}[\`"]`, "u"), `CREATE TABLE \`__new_${name}\``)
    .replaceAll(`"${name}".`, "");
  return [
    "PRAGMA foreign_keys=OFF;",
    create,
    `INSERT INTO \`__new_${name}\` SELECT * FROM \`${name}\`;`,
    `DROP TABLE \`${name}\`;`,
    `ALTER TABLE \`__new_${name}\` RENAME TO \`${name}\`;`,
    "PRAGMA foreign_keys=ON;",
  ];
}

/** A write client that applies a batch in one transaction. */
class PrefixWriteClient extends BunSqliteD1ReadClient {
  readonly batches: D1Statement[][] = [];

  async batch(
    statements: readonly D1Statement[],
  ): Promise<readonly D1StatementResult[]> {
    this.batches.push([...statements]);
    const results: D1StatementResult[] = [];
    this.database.transaction(() => {
      for (const statement of statements) {
        if (statement.params && statement.params.length > 0) {
          this.database.query(statement.sql).run(...statement.params);
        } else {
          this.database.exec(statement.sql);
        }
        results.push({ rows: [], changes: null });
      }
    })();
    return results;
  }
}
