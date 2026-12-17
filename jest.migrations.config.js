// Jest config for the migration integration tests (tests/migrations/integration).
//
// These tests apply real migrations to a real PostgreSQL database and verify
// dry-run behaviour plus rollback of every migration, so they are run
// separately from the main unit-test suite:
//
//   npm run test:migrations
//
// They require a reachable PostgreSQL at DATABASE_URL (defaults to the same
// localhost:5432/test_db used by CI and docker-compose).
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  setupFiles: ["<rootDir>/tests/jest.setup.ts"],
  roots: ["<rootDir>/tests/migrations"],
  testMatch: ["**/*.integration.test.ts"],
  // The per-migration rollback suite executes every migration up to three
  // times, so allow generous timeouts.
  testTimeout: 900000,
  moduleNameMapper: {
    "^(\\.\\.?\\/.+)\\.js$": "$1",
  },
  transform: {
    "^.+\\.ts$": ["ts-jest", { diagnostics: false }],
  },
  maxWorkers: 1,
  verbose: true,
};
```

```ts
// tests/migrations/rollback.integration.test.ts
//
// Automated rollback test suite for SQL migrations (issue #1077).
//
// For every migration pair in migrations/ (*.sql + *.down.sql) this suite:
//   1. applies the up migration,
//   2. snapshots the schema (tables, columns, indexes, triggers, functions),
//   3. runs the matching .down.sql,
//   4. re-applies the up migration,
//   5. asserts the post-round-trip schema snapshot is identical to the original.
//
// It also fails if an up migration has no matching down migration, or if a
// rollback leaves residual objects behind.
//
// Run with:  npm run test:migrations

import * as fs from "fs";
import * as path from "path";
import { Client } from "pg";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../migrations");

interface MigrationPair {
  /** Base name of the migration, e.g. "001_create_users" */
  name: string;
  /** Absolute path to the up migration */
  up: string;
  /** Absolute path to the down migration (may be undefined if missing) */
  down?: string;
}

interface SchemaSnapshot {
  tables: string[];
  columns: string[];
  indexes: string[];
  triggers: string[];
  functions: string[];
}

/**
 * Discover migration pairs by scanning the migrations directory for
 * `*.sql` and `*.down.sql` files.
 */
function discoverMigrationPairs(dir: string = MIGRATIONS_DIR): MigrationPair[] {
  if (!fs.existsSync(dir)) {
    throw new Error(`Migrations directory not found: ${dir}`);
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const downFiles = new Set(files.filter((f) => f.endsWith(".down.sql")));
  const upFiles = files.filter((f) => !f.endsWith(".down.sql"));

  const pairs: MigrationPair[] = upFiles.map((upFile) => {
    const name = upFile.replace(/\.sql$/, "");
    const downFile = `${name}.down.sql`;
    return {
      name,
      up: path.join(dir, upFile),
      down: downFiles.has(downFile) ? path.join(dir, downFile) : undefined,
    };
  });

  // Fail fast if any down migration has no matching up migration.
  const upNames = new Set(pairs.map((p) => p.name));
  for (const downFile of downFiles) {
    const name = downFile.replace(/\.down\.sql$/, "");
    if (!upNames.has(name)) {
      throw new Error(
        `Orphan down migration without matching up migration: ${downFile}`
      );
    }
  }

  return pairs;
}

function getDatabaseUrl(): string {
  return (
    process.env.DATABASE_URL ||
    process.env.TEST_DATABASE_URL ||
    "postgres://postgres:postgres@localhost:5432/test_db"
  );
}

async function createClient(): Promise<Client> {
  const client = new Client({ connectionString: getDatabaseUrl() });
  await client.connect();
  return client;
}

/**
 * Drop and recreate the public schema so each test run starts from a clean
 * database state.
 */
async function resetDatabase(client: Client): Promise<void> {
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("CREATE SCHEMA public");
  await client.query("GRANT ALL ON SCHEMA public TO CURRENT_USER");
  await client.query("GRANT ALL ON SCHEMA public TO public");
}

/**
 * Capture a deterministic snapshot of the schema objects relevant to
 * migrations: tables, columns, indexes, triggers and functions.
 */
async function snapshotSchema(client: Client): Promise<SchemaSnapshot> {
  const tablesRes = await client.query<{ table_name: string }>(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);

  const columnsRes = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(`
    SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `);

  const indexesRes = await client.query<{
    tablename: string;
    indexname: string;
    indexdef: string;
  }>(`
    SELECT tablename, indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
    ORDER BY tablename, indexname
  `);

  const triggersRes = await client.query<{
    event_object_table: string;
    trigger_name: string;
    event_manipulation: string;
    action_timing: string;
    action_statement: string;
  }>(`
    SELECT event_object_table, trigger_name, event_manipulation,
           action_timing, action_statement
    FROM information_schema.triggers
    WHERE trigger_schema = 'public'
    ORDER BY event_object_table, trigger_name, event_manipulation
  `);

  const functionsRes = await client.query<{
    routine_name: string;
    routine_type: string;
    data_type: string;
  }>(`
    SELECT routine_name, routine_type, data_type
    FROM information_schema.routines
    WHERE routine_schema = 'public'
    ORDER BY routine_name, routine_type
  `);

  return {
    tables: tablesRes.rows.map((r) => r.table_name),
    columns: columnsRes.rows.map(
      (r) =>
        `${r.table_name}.${r.column_name}:${r.data_type}:${r.is_nullable}:${
          r.column_default ?? ""
        }`
    ),
    indexes: indexesRes.rows.map(
      (r) => `${r.tablename}.${r.indexname}:${r.indexdef}`
    ),
    triggers: triggersRes.rows.map(
      (r) =>
        `${r.event_object_table}.${r.trigger_name}:${r.action_timing}:${r.event_manipulation}:${r.action_statement}`
    ),
    functions: functionsRes.rows.map(
      (r) => `${r.routine_name}:${r.routine_type}:${r.data_type}`
    ),
  };
}

function isEmptySnapshot(snapshot: SchemaSnapshot): boolean {
  return (
    snapshot.tables.length === 0 &&
    snapshot.columns.length === 0 &&
    snapshot.indexes.length === 0 &&
    snapshot.triggers.length === 0 &&
    snapshot.functions.length === 0
  );
}

async function runSqlFile(client: Client, filePath: string): Promise<void> {
  const sql = fs.readFileSync(filePath, "utf8");
  if (!sql.trim()) {
    return;
  }
  await client.query(sql);
}

describe("Migration rollback integration tests", () => {
  let client: Client;
  let pairs: MigrationPair[];

  beforeAll(async () => {
    pairs = discoverMigrationPairs();
    client = await createClient();
  });

  afterAll(async () => {
    if (client) {
      await client.end();
    }
  });

  beforeEach(async () => {
    await resetDatabase(client);
  });

  it("discovers migration pairs and every up migration has a down migration", () => {
    expect(pairs.length).toBeGreaterThan(0);
    const missingDown = pairs.filter((p) => !p.down).map((p) => p.name);
    expect(missingDown).toEqual([]);
  });

  it("rolls back every migration cleanly (up -> down -> up round trip)", async () => {
    // Apply all migrations in order first so that later migrations can depend
    // on earlier ones.
    const applied: MigrationPair[] = [];

    for (const pair of pairs) {
      // 1. Apply the up migration.
      await runSqlFile(client, pair.up);
      applied.push(pair);

      // 2. Snapshot the schema after the up migration.
      const originalSnapshot = await snapshotSchema(client);

      // 3. Run the matching down migration.
      if (!pair.down) {
        throw new Error(`Missing down migration for ${pair.name}`);
      }
      await runSqlFile(client, pair.down);

      // 4. Re-apply the up migration.
      await runSqlFile(client, pair.up);

      // 5. Assert the post-round-trip schema is identical to the original.
      const roundTripSnapshot = await snapshotSchema(client);
      expect(roundTripSnapshot).toEqual(originalSnapshot);
    }

    // Roll everything back in reverse order and verify no residual objects
    // remain.
    for (let i = applied.length - 1; i >= 0; i--) {
      const pair = applied[i];
      if (!pair.down) {
        throw new Error(`Missing down migration for ${pair.name}`);
      }
      await runSqlFile(client, pair.down);
    }

    const finalSnapshot = await snapshotSchema(client);
    if (!isEmptySnapshot(finalSnapshot)) {
      throw new Error(
        `Rollback left residual objects behind:\n${JSON.stringify(
          finalSnapshot,
          null,
          2
        )}`
      );
    }
    expect(isEmptySnapshot(finalSnapshot)).toBe(true);
  });
});