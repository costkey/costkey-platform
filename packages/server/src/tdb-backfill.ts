import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  BODY_STORE_TDB,
  TranscriptStore,
  TranscriptStoreError,
  configureTranscriptStore,
  hydrateBodies,
  putChunks,
  tdbProject,
  type TranscriptPut,
} from "./transcript-store.js";

/**
 * Move the bodies of calls stored before TDB_URL was set from Postgres to
 * TranscriptDB, or back.
 *
 *   node packages/server/dist/tdb-backfill.js [--project ID]... [--batch 200] [--dry-run]
 *   node packages/server/dist/tdb-backfill.js --to-postgres [--project ID]...
 *   node packages/server/dist/tdb-backfill.js --check-against REFERENCE_URL [--project ID]...
 *   node packages/server/dist/tdb-backfill.js --migrate
 *
 * Reads DATABASE_URL, TDB_URL and TDB_TOKEN. The CostKey server must already
 * run with TDB_URL set to the same TranscriptDB, or moved calls show no bodies.
 *
 * To TranscriptDB (the default): per project, in call order, a batch of rows
 * whose bodies are in Postgres is locked, stored in TranscriptDB, read back and
 * compared, and only then marked `body_store = 'tdb'` with the Postgres copy
 * cleared, in the same transaction. A call TranscriptDB refuses, or that reads
 * back different, keeps its bodies in Postgres and is reported. Stopping and
 * running again is safe: moved calls are skipped, and a put repeated after a
 * crash is a duplicate. `VACUUM FULL events` afterwards returns the space.
 *
 * --to-postgres is the rollback: marked calls get their bodies back from
 * TranscriptDB and lose the mark. The TranscriptDB copies stay.
 *
 * Each batch holds the project's retention lock, so it never interleaves with
 * body retention. Don't delete a project's captured content while it runs.
 *
 * --check-against reads a copy of the database taken before the move: every
 * call with bodies there must read back the same here, through the console's
 * read path (Postgres, or TranscriptDB for marked calls). It only reads.
 *
 * --migrate applies the server's schema and migrations without starting it:
 * no schedulers, notifications or workers. For a copy of a live database.
 */

export type BackfillDirection = "tdb" | "postgres";

export interface BackfillOptions {
  /** "tdb": Postgres to TranscriptDB (default). "postgres": back. */
  direction?: BackfillDirection;
  /** Only these CostKey projects; every project by default. */
  projects?: string[];
  /** Calls per transaction. */
  batchSize?: number;
  /** Count what would move; change nothing. */
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface BackfillFailure {
  projectId: string;
  id: string;
  reason: string;
}

export interface BackfillResult {
  projects: number;
  /** Calls whose bodies moved. */
  moved: number;
  /** Their size: as stored in Postgres to TranscriptDB, as JSON back. */
  bytes: number;
  /** Calls left where they were. */
  failed: number;
  /** Why, for the first 100. */
  failures: BackfillFailure[];
}

interface PendingProject {
  projectId: string;
  calls: number;
  bytes: number;
}

interface Cursor {
  ts: string;
  id: string;
}

const MAX_REPORTED = 100;
const ATTEMPTS = 4;

const PENDING: Record<BackfillDirection, string> = {
  tdb: "body_store IS NULL AND (request_body IS NOT NULL OR response_body IS NOT NULL)",
  postgres: `body_store = '${BODY_STORE_TDB}'`,
};

/** JSON with object keys sorted, to compare bodies regardless of key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Retry what failed for a reason that may pass (unreachable, 5xx, 429); anything else throws. */
async function retrying<T>(what: string, log: (line: string) => void, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const passing = !(error instanceof TranscriptStoreError) || error.status >= 500 || error.status === 429;
      if (!passing || attempt >= ATTEMPTS) throw error;
      log(`  ${what} failed (${errorMessage(error)}); retrying`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
    }
  }
}

async function pendingProjects(pool: pg.Pool, direction: BackfillDirection, projects?: string[]): Promise<PendingProject[]> {
  const result = await pool.query(
    `SELECT project_id, count(*)::bigint AS calls,
            (coalesce(sum(pg_column_size(request_body)), 0) + coalesce(sum(pg_column_size(response_body)), 0))::bigint AS bytes
     FROM events
     WHERE ${PENDING[direction]}${projects ? " AND project_id = ANY($1::text[])" : ""}
     GROUP BY project_id
     ORDER BY project_id`,
    projects ? [projects] : [],
  );
  return result.rows.map((row) => ({ projectId: String(row.project_id), calls: Number(row.calls), bytes: Number(row.bytes) }));
}

/** Lock the project's next batch of pending calls, in call order after `cursor`. */
async function lockBatch(
  client: pg.PoolClient,
  direction: BackfillDirection,
  projectId: string,
  cursor: Cursor | null,
  batchSize: number,
): Promise<Array<Record<string, unknown>>> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`retention:${projectId}`]);
  const columns = direction === "tdb"
    ? `, trace_id, timestamp, provider, model, request_body, response_body,
         coalesce(pg_column_size(request_body), 0) + coalesce(pg_column_size(response_body), 0) AS bytes`
    : "";
  const result = await client.query(
    `SELECT id, timestamp::text AS cursor_ts${columns}
     FROM events
     WHERE project_id = $1 AND ${PENDING[direction]}
       ${cursor ? "AND (timestamp, id) > ($3::timestamptz, $4::text)" : ""}
     ORDER BY timestamp, id
     LIMIT $2
     FOR UPDATE`,
    cursor ? [projectId, batchSize, cursor.ts, cursor.id] : [projectId, batchSize],
  );
  return result.rows;
}

/** Store, read back and compare a batch; mark and clear the calls that match. Returns bytes moved. */
async function toTranscriptDB(
  client: pg.PoolClient,
  store: TranscriptStore,
  projectId: string,
  rows: Array<Record<string, unknown>>,
  fail: (id: string, reason: string) => void,
  log: (line: string) => void,
): Promise<{ moved: number; bytes: number }> {
  const project = tdbProject(projectId);
  const items: TranscriptPut[] = rows.map((row) => ({
    id: String(row["id"]),
    session: row["trace_id"] ? String(row["trace_id"]) : String(row["id"]),
    time: new Date(row["timestamp"] as string | Date).toISOString(),
    meta: { provider: row["provider"] ?? null, model: row["model"] ?? null },
    body: row["request_body"],
    response: row["response_body"],
  }));
  const taken: TranscriptPut[] = [];
  for (const chunk of putChunks(items)) {
    const results = await retrying(`put of ${chunk.length} call(s)`, log, () => store.put(project, chunk));
    for (const [index, item] of chunk.entries()) {
      const result = results[index];
      if (result && ("stored" in result || "duplicate" in result)) taken.push(item);
      else fail(item.id, result && "error" in result ? `refused: ${result.error}` : "no result");
    }
  }
  if (taken.length === 0) return { moved: 0, bytes: 0 };
  const back = await retrying(`read back of ${taken.length} call(s)`, log, () => store.getMany(project, taken.map((item) => item.id)));
  const verified: string[] = [];
  for (const item of taken) {
    const stored = back.get(item.id);
    if (!stored) fail(item.id, "not found after storing");
    else if (canonical(stored.requestBody) !== canonical(item.body) || canonical(stored.responseBody) !== canonical(item.response)) {
      fail(item.id, "read back different");
    } else verified.push(item.id);
  }
  if (verified.length === 0) return { moved: 0, bytes: 0 };
  await client.query(
    `UPDATE events SET request_body = NULL, response_body = NULL, body_store = $3
     WHERE project_id = $1 AND id = ANY($2::text[])`,
    [projectId, verified, BODY_STORE_TDB],
  );
  const ok = new Set(verified);
  const bytes = rows.reduce((sum, row) => sum + (ok.has(String(row["id"])) ? Number(row["bytes"]) : 0), 0);
  return { moved: verified.length, bytes };
}

/** Write a batch's bodies back from TranscriptDB and clear the mark. Returns bytes moved. */
async function toPostgres(
  client: pg.PoolClient,
  store: TranscriptStore,
  projectId: string,
  rows: Array<Record<string, unknown>>,
  fail: (id: string, reason: string) => void,
  log: (line: string) => void,
): Promise<{ moved: number; bytes: number }> {
  const ids = rows.map((row) => String(row["id"]));
  const found = await retrying(`read of ${ids.length} call(s)`, log, () => store.getMany(tdbProject(projectId), ids));
  const back: Array<{ id: string; request: string | null; response: string | null }> = [];
  for (const id of ids) {
    const stored = found.get(id);
    if (!stored) {
      fail(id, "not in TranscriptDB");
      continue;
    }
    back.push({
      id,
      request: stored.requestBody == null ? null : JSON.stringify(stored.requestBody),
      response: stored.responseBody == null ? null : JSON.stringify(stored.responseBody),
    });
  }
  if (back.length === 0) return { moved: 0, bytes: 0 };
  await client.query(
    `UPDATE events e
     SET request_body = f.request_body::jsonb, response_body = f.response_body::jsonb, body_store = NULL
     FROM unnest($2::text[], $3::text[], $4::text[]) AS f(id, request_body, response_body)
     WHERE e.project_id = $1 AND e.id = f.id`,
    [projectId, back.map((b) => b.id), back.map((b) => b.request), back.map((b) => b.response)],
  );
  return { moved: back.length, bytes: back.reduce((sum, b) => sum + (b.request?.length ?? 0) + (b.response?.length ?? 0), 0) };
}

/** Count a call left behind, keeping the reason for the first few. */
function recorder(result: { failed: number; failures: BackfillFailure[] }, projectId: string): (id: string, reason: string) => void {
  return (id, reason) => {
    result.failed++;
    if (result.failures.length < MAX_REPORTED) result.failures.push({ projectId, id, reason });
  };
}

function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

export async function backfillBodies(pool: pg.Pool, store: TranscriptStore, options: BackfillOptions = {}): Promise<BackfillResult> {
  const direction = options.direction ?? "tdb";
  const batchSize = Math.max(1, options.batchSize ?? 200);
  const log = options.log ?? (() => undefined);
  const result: BackfillResult = { projects: 0, moved: 0, bytes: 0, failed: 0, failures: [] };
  const pending = await pendingProjects(pool, direction, options.projects);
  const target = direction === "tdb" ? "TranscriptDB" : "Postgres";
  const total = pending.reduce((sum, p) => sum + p.calls, 0);
  log(`${total} call(s) in ${pending.length} project(s) to move to ${target}${direction === "tdb" ? `, ${megabytes(pending.reduce((sum, p) => sum + p.bytes, 0))} in Postgres` : ""}`);
  if (options.dryRun) {
    for (const p of pending) log(`  ${p.projectId}: ${p.calls} call(s)${direction === "tdb" ? `, ${megabytes(p.bytes)}` : ""}`);
    return result;
  }
  const move = direction === "tdb" ? toTranscriptDB : toPostgres;
  for (const { projectId, calls } of pending) {
    result.projects++;
    const fail = recorder(result, projectId);
    const started = Date.now();
    let lastLog = started;
    let done = 0;
    let cursor: Cursor | null = null;
    for (;;) {
      const client = await pool.connect();
      let rows: Array<Record<string, unknown>>;
      try {
        await client.query("BEGIN");
        rows = await lockBatch(client, direction, projectId, cursor, batchSize);
        if (rows.length > 0) {
          const moved = await move(client, store, projectId, rows, fail, log);
          result.moved += moved.moved;
          result.bytes += moved.bytes;
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      if (rows.length === 0) break;
      done += rows.length;
      const last = rows[rows.length - 1]!;
      cursor = { ts: String(last["cursor_ts"]), id: String(last["id"]) };
      if (Date.now() - lastLog > 10_000) {
        lastLog = Date.now();
        log(`  ${projectId}: ${done}/${calls} call(s), ${Math.round(done / ((lastLog - started) / 1000))}/s`);
      }
    }
    log(`  ${projectId}: ${done} call(s) done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  return result;
}

export interface CheckResult {
  /** Calls with bodies in the reference database. */
  calls: number;
  /** Calls that read back the same, from TranscriptDB and from Postgres. */
  fromTranscriptDB: number;
  fromPostgres: number;
  /** Calls missing, without bodies, or different. */
  failed: number;
  /** Why, for the first 100. */
  failures: BackfillFailure[];
}

/**
 * Every call with bodies in `reference` (a copy taken before the move) must read
 * back the same from `pool`, through the console's read path. Reads only; uses
 * the configured TranscriptDB (configureTranscriptStore or TDB_URL).
 */
export async function checkAgainst(
  pool: pg.Pool,
  reference: pg.Pool,
  options: { projects?: string[]; batchSize?: number; log?: (line: string) => void } = {},
): Promise<CheckResult> {
  const batchSize = Math.max(1, options.batchSize ?? 500);
  const log = options.log ?? (() => undefined);
  const result: CheckResult = { calls: 0, fromTranscriptDB: 0, fromPostgres: 0, failed: 0, failures: [] };
  const withBodies = "(request_body IS NOT NULL OR response_body IS NOT NULL)";
  const projects = (await reference.query(
    `SELECT DISTINCT project_id FROM events
     WHERE ${withBodies}${options.projects ? " AND project_id = ANY($1::text[])" : ""}
     ORDER BY project_id`,
    options.projects ? [options.projects] : [],
  )).rows.map((row) => String(row.project_id));
  for (const projectId of projects) {
    const fail = recorder(result, projectId);
    let checked = 0;
    let cursor: Cursor | null = null;
    for (;;) {
      const expected = (await reference.query(
        `SELECT id, timestamp::text AS cursor_ts, request_body, response_body
         FROM events
         WHERE project_id = $1 AND ${withBodies}
           ${cursor ? "AND (timestamp, id) > ($3::timestamptz, $4::text)" : ""}
         ORDER BY timestamp, id
         LIMIT $2`,
        cursor ? [projectId, batchSize, cursor.ts, cursor.id] : [projectId, batchSize],
      )).rows as Array<Record<string, unknown>>;
      if (expected.length === 0) break;
      const actual = (await pool.query(
        "SELECT id, request_body, response_body, body_store FROM events WHERE project_id = $1 AND id = ANY($2::text[])",
        [projectId, expected.map((row) => String(row["id"]))],
      )).rows as Array<Record<string, unknown>>;
      const marked = new Set(actual.filter((row) => row["body_store"] === BODY_STORE_TDB).map((row) => String(row["id"])));
      await hydrateBodies(projectId, actual);
      const byId = new Map(actual.map((row) => [String(row["id"]), row]));
      for (const want of expected) {
        result.calls++;
        const id = String(want["id"]);
        const got = byId.get(id);
        if (!got) fail(id, "missing");
        else if (got["request_body"] == null && got["response_body"] == null) fail(id, marked.has(id) ? "not in TranscriptDB" : "bodies gone");
        else if (canonical(got["request_body"]) !== canonical(want["request_body"])) fail(id, "request body different");
        else if (canonical(got["response_body"]) !== canonical(want["response_body"])) fail(id, "response body different");
        else if (marked.has(id)) result.fromTranscriptDB++;
        else result.fromPostgres++;
      }
      checked += expected.length;
      const last = expected[expected.length - 1]!;
      cursor = { ts: String(last["cursor_ts"]), id: String(last["id"]) };
    }
    log(`  ${projectId}: ${checked} call(s) checked`);
  }
  return result;
}

/** The server's schema and migrations, without starting it: no schedulers, notifications or workers. */
async function migrate(): Promise<void> {
  // Loading the server checks for a session signing key; migrating signs nothing.
  process.env["COSTKEY_JWT_SECRET"] ||= randomBytes(32).toString("hex");
  const { initDatabase, shutdownDatabase } = await import("./db.js");
  const { createApp } = await import("./index.js");
  await initDatabase();
  const runtime = createApp({ includeDashboard: false, initialize: false, startSchedulers: false });
  await runtime.initialize();
  runtime.stopSchedulers();
  await shutdownDatabase();
}

interface Args {
  options: BackfillOptions;
  migrate: boolean;
  checkAgainst?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { options: {}, migrate: false };
  const options = args.options;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--project") (options.projects ??= []).push(argv[++index] ?? "");
    else if (arg === "--batch") options.batchSize = Number(argv[++index]);
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--to-postgres") options.direction = "postgres";
    else if (arg === "--check-against") args.checkAgainst = argv[++index] ?? "";
    else if (arg === "--migrate") args.migrate = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.batchSize !== undefined && !(options.batchSize >= 1)) throw new Error("--batch takes a positive number");
  if (args.checkAgainst === "") throw new Error("--check-against takes a database URL");
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const options = args.options;
  const databaseUrl = process.env["DATABASE_URL"];
  if (args.migrate) {
    if (!databaseUrl) {
      console.error("DATABASE_URL is required");
      return 1;
    }
    await migrate();
    console.log("schema and migrations applied");
    return 0;
  }
  const url = process.env["TDB_URL"]?.trim();
  if (!databaseUrl || !url) {
    console.error("DATABASE_URL and TDB_URL are required");
    return 1;
  }
  const store = new TranscriptStore({ url, token: process.env["TDB_TOKEN"]?.trim(), timeoutMs: 120_000 });
  await store.health();
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const column = await pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'events' AND column_name = 'body_store'
       ) AS available`,
    );
    if (!column.rows[0]?.available) {
      console.error("events.body_store is missing: run with --migrate, or start a CostKey server with TranscriptDB support once");
      return 1;
    }
    if (args.checkAgainst) {
      const reference = new pg.Pool({ connectionString: args.checkAgainst, max: 2 });
      try {
        configureTranscriptStore(store);
        const result = await checkAgainst(pool, reference, { projects: options.projects, log: (line) => console.log(line) });
        console.log(`checked ${result.calls} call(s): ${result.fromTranscriptDB} from TranscriptDB and ${result.fromPostgres} from Postgres read back the same; ${result.failed} did not`);
        for (const failure of result.failures) console.log(`  ${failure.projectId} ${failure.id}: ${failure.reason}`);
        return result.failed === 0 ? 0 : 2;
      } finally {
        await reference.end();
      }
    }
    const result = await backfillBodies(pool, store, { ...options, log: (line) => console.log(line) });
    if (options.dryRun) return 0;
    console.log(`moved ${result.moved} call(s) (${megabytes(result.bytes)}) in ${result.projects} project(s); ${result.failed} left in place`);
    for (const failure of result.failures) console.log(`  ${failure.projectId} ${failure.id}: ${failure.reason}`);
    return result.failed === 0 ? 0 : 2;
  } finally {
    await pool.end();
  }
}

const isMainModule = process.argv[1]
  ? path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
  : false;

if (isMainModule) {
  main().then((code) => process.exit(code), (error: unknown) => {
    console.error(errorMessage(error));
    process.exit(1);
  });
}
