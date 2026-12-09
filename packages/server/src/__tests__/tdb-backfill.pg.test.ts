import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import pg from "pg";
import { initDatabase, shutdownDatabase } from "../db.js";
import { createApp } from "../index.js";
import { backfillBodies, checkAgainst } from "../tdb-backfill.js";
import { configureTranscriptStore, TranscriptStore, type StoredBodies } from "../transcript-store.js";

/**
 * Moving bodies stored before TDB_URL was set into TranscriptDB and back, with
 * a real `tdb server` (TDB_BIN) and Postgres (ACCOUNTING_TEST_DATABASE_URL).
 */
const connectionString = process.env["ACCOUNTING_TEST_DATABASE_URL"];
const tdbBin = process.env["TDB_BIN"];
const canRun = Boolean(connectionString && tdbBin);
const JWT_SECRET = "costkey-test-only-secret";
const TDB_TOKEN = "tdb-test-token";

const suffix = randomBytes(5).toString("hex");
const orgId = `org_bf_${suffix}`;
const projectId = `proj_bf_${suffix}`;
const ownerId = `u_bf_owner_${suffix}`;
const authKey = `ck_bf_${suffix}`;

let pool: pg.Pool;
let app: Server;
let baseUrl = "";
let tdbUrl = "";
let tdbProcess: ChildProcess | null = null;
let tdbRoot = "";
let reference: pg.Pool | null = null;
const referenceName = `bf_ref_${suffix}`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address !== "string" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const store = () => new TranscriptStore({ url: tdbUrl, token: TDB_TOKEN });
const cookie = () => `ck_token=${jwt.sign({ userId: ownerId, orgId, role: "owner" }, JWT_SECRET, { expiresIn: "1h" })}`;

async function get(path: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, { headers: { Cookie: cookie() } });
  return { status: response.status, body: await response.json() };
}

async function ingest(events: unknown[]): Promise<void> {
  const response = await fetch(`${baseUrl}/api/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${authKey}` },
    body: JSON.stringify({ sdkVersion: "0.7.2", events }),
  });
  const body = await response.json() as { rejected?: unknown[] };
  assert.equal(response.status, 202, JSON.stringify(body));
  assert.deepEqual(body.rejected ?? [], []);
}

/** An agent turn: the request carries the conversation so far, the response the next step. */
function call(id: string, options: { trace?: string; secondsAgo: number; turn: number }): Record<string, unknown> {
  const messages: unknown[] = [{ role: "user", content: "Find the failing test and fix it." }];
  for (let index = 0; index < options.turn; index++) {
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", id: `tu_${index}`, name: "Bash", input: { command: "npm test" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${index}`, content: `run ${index}: 1 failing` }] },
    );
  }
  return {
    id,
    timestamp: new Date(Date.now() - options.secondsAgo * 1000).toISOString(),
    durationMs: 800, provider: "anthropic", model: "claude-sonnet-4-5", statusCode: 200,
    url: "https://api.anthropic.com/v1/messages",
    usage: { inputTokens: 100 + options.turn, outputTokens: 20, totalTokens: 120 + options.turn },
    ...(options.trace ? { traceId: options.trace } : {}),
    requestBody: { model: "claude-sonnet-4-5", max_tokens: 1024, system: "You fix tests.", messages },
    responseBody: {
      id: `msg_${id}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: `tu_${options.turn}`, name: "Bash", input: { command: "npm test" } }],
      usage: { input_tokens: 100 + options.turn, output_tokens: 20 },
    },
  };
}

async function rows(): Promise<Map<string, Record<string, unknown>>> {
  const result = await pool.query(
    "SELECT id, request_body, response_body, body_store FROM events WHERE project_id = $1",
    [projectId],
  );
  return new Map(result.rows.map((row) => [String(row.id), row as Record<string, unknown>]));
}

const trace = `trace_bf_${suffix}`;
const sent = [
  call(`evt_1_${suffix}`, { trace, secondsAgo: 50, turn: 0 }),
  call(`evt_2_${suffix}`, { trace, secondsAgo: 40, turn: 1 }),
  call(`evt_3_${suffix}`, { trace, secondsAgo: 30, turn: 2 }),
  call(`evt_alone_${suffix}`, { secondsAgo: 20, turn: 0 }),
  // A call with a response and no request body.
  { ...call(`evt_noreq_${suffix}`, { secondsAgo: 10, turn: 0 }), requestBody: undefined },
];
const ids = sent.map((event) => String(event["id"]));

before(async () => {
  if (!canRun) return;
  tdbRoot = mkdtempSync(join(tmpdir(), "costkey-bf-"));
  const port = await freePort();
  tdbUrl = `http://127.0.0.1:${port}`;
  tdbProcess = spawn(tdbBin!, ["server", "--root", tdbRoot, "--bind", `127.0.0.1:${port}`, "--token", TDB_TOKEN], { stdio: "ignore" });
  let up = false;
  for (let attempt = 0; attempt < 100 && !up; attempt++) {
    try {
      up = (await fetch(`${tdbUrl}/health`)).ok;
    } catch { /* not up yet */ }
    if (!up) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(up, "tdb server did not start");

  await initDatabase();
  pool = new pg.Pool({ connectionString, max: 8 });
  const runtime = createApp({ pool, includeDashboard: false, initialize: false, startSchedulers: false });
  await runtime.initialize();
  app = createServer(runtime);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", () => resolve()));
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  const setup = await pool.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("INSERT INTO orgs(id, name, slug) VALUES ($1, 'Backfill', $2)", [orgId, `bf-${suffix}`]);
    await setup.query("INSERT INTO users(id, email, password_hash, name, org_id, role) VALUES ($1, $2, 'x', 'Owner', $3, 'owner')", [ownerId, `${ownerId}@bf.test`, orgId]);
    await setup.query("COMMIT");
  } finally {
    setup.release();
  }
  await pool.query("INSERT INTO projects(id, name, org_id, auth_key) VALUES ($1, 'Agents', $2, $3)", [projectId, orgId, authKey]);
  await pool.query(
    `INSERT INTO project_settings(project_id, capture_mode, body_capture_enabled, redaction_enabled, body_retention_days, metadata_retention_days, aggregate_retention_days, source_access_enabled)
     VALUES ($1, 'text', TRUE, TRUE, 7, 30, 395, TRUE) ON CONFLICT (project_id) DO NOTHING`,
    [projectId],
  );
  // Calls stored before TDB_URL was set: their bodies are in Postgres.
  configureTranscriptStore(null);
  await ingest(sent);
});

after(async () => {
  configureTranscriptStore(undefined);
  if (!canRun) return;
  await new Promise<void>((resolve) => app.close(() => resolve()));
  for (const table of ["events", "traces", "spans", "call_site_stats", "project_settings"]) {
    await pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]).catch(() => undefined);
  }
  await pool.query("DELETE FROM projects WHERE id = $1", [projectId]).catch(() => undefined);
  await pool.query("DELETE FROM users WHERE org_id = $1", [orgId]).catch(() => undefined);
  await pool.query("DELETE FROM orgs WHERE id = $1", [orgId]).catch(() => undefined);
  if (reference) {
    await reference.end();
    await pool.query(`DROP DATABASE IF EXISTS ${referenceName}`).catch(() => undefined);
  }
  await pool.end();
  await shutdownDatabase();
  if (tdbProcess) {
    tdbProcess.kill("SIGTERM");
    await new Promise((resolve) => tdbProcess!.once("exit", resolve));
  }
  if (tdbRoot) rmSync(tdbRoot, { recursive: true, force: true });
});

test("a dry run counts the calls and changes nothing", { skip: !canRun }, async () => {
  const result = await backfillBodies(pool, store(), { projects: [projectId], dryRun: true });
  assert.equal(result.moved, 0);
  for (const row of (await rows()).values()) assert.equal(row["body_store"], null);
});

test("when TranscriptDB is unreachable, nothing moves", { skip: !canRun }, async () => {
  const down = new TranscriptStore({ url: `http://127.0.0.1:${await freePort()}`, token: TDB_TOKEN, timeoutMs: 500 });
  await assert.rejects(backfillBodies(pool, down, { projects: [projectId] }));
  const stored = await rows();
  for (const event of sent) {
    const row = stored.get(String(event["id"]))!;
    assert.equal(row["body_store"], null);
    assert.deepEqual(row["response_body"], event["responseBody"]);
  }
});

test("a call that reads back different stays in Postgres", { skip: !canRun }, async () => {
  const target = ids[3]!;
  // A store that loses a message of one call on the way back.
  class Lossy extends TranscriptStore {
    override async getMany(project: string, wanted: string[], parts?: { request?: boolean; response?: boolean }): Promise<Map<string, StoredBodies>> {
      const found = await super.getMany(project, wanted, parts);
      const hit = found.get(target);
      if (hit) found.set(target, { ...hit, requestBody: { ...(hit.requestBody as object), messages: [] } });
      return found;
    }
  }
  const result = await backfillBodies(pool, new Lossy({ url: tdbUrl, token: TDB_TOKEN }), { projects: [projectId], batchSize: 2 });
  assert.equal(result.moved, ids.length - 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.failures, [{ projectId, id: target, reason: "read back different" }]);
  const row = (await rows()).get(target)!;
  assert.equal(row["body_store"], null);
  assert.deepEqual(row["request_body"], sent[3]!["requestBody"]);
});

test("the rest moves on the next run, and the console reads every call from TranscriptDB", { skip: !canRun }, async () => {
  const result = await backfillBodies(pool, store(), { projects: [projectId] });
  assert.deepEqual({ moved: result.moved, failed: result.failed }, { moved: 1, failed: 0 });
  for (const row of (await rows()).values()) {
    assert.equal(row["body_store"], "tdb");
    assert.equal(row["request_body"], null);
    assert.equal(row["response_body"], null);
  }

  configureTranscriptStore(store());
  for (const event of sent) {
    const detail = await get(`/api/v1/projects/${projectId}/events/${event["id"]}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.event.request_body, event["requestBody"] ?? null);
    assert.deepEqual(detail.body.event.response_body, event["responseBody"]);
  }
  const run = await get(`/api/v1/projects/${projectId}/traces/${trace}`);
  assert.deepEqual(run.body.events.map((event: any) => event.id), ids.slice(0, 3));

  // The trace is one session in TranscriptDB, in call order.
  const session = await fetch(`${tdbUrl}/v1/p/${projectId}/sessions/${trace}`, { headers: { authorization: `Bearer ${TDB_TOKEN}` } });
  const sessionBody = await session.json() as { requests: Array<{ id: string }> };
  assert.deepEqual(sessionBody.requests.map((request) => request.id), ids.slice(0, 3));

  const again = await backfillBodies(pool, store(), { projects: [projectId] });
  assert.equal(again.moved, 0);
});

/** A copy of the calls as they were before the move, in their own database. */
async function makeReference(): Promise<pg.Pool> {
  await pool.query(`CREATE DATABASE ${referenceName}`);
  const url = new URL(connectionString!);
  url.pathname = `/${referenceName}`;
  const copy = new pg.Pool({ connectionString: url.toString(), max: 2 });
  await copy.query("CREATE TABLE events (id text, project_id text, timestamp timestamptz, request_body jsonb, response_body jsonb)");
  for (const event of sent) {
    await copy.query("INSERT INTO events VALUES ($1, $2, $3, $4, $5)", [
      event["id"], projectId, event["timestamp"],
      event["requestBody"] === undefined ? null : JSON.stringify(event["requestBody"]),
      JSON.stringify(event["responseBody"]),
    ]);
  }
  return copy;
}

test("a check against a copy from before the move passes, and finds a lost or changed call", { skip: !canRun }, async () => {
  configureTranscriptStore(store());
  reference = await makeReference();
  const ok = await checkAgainst(pool, reference, { projects: [projectId], batchSize: 2 });
  assert.deepEqual(ok, { calls: ids.length, fromTranscriptDB: ids.length, fromPostgres: 0, failed: 0, failures: [] });

  const lost = `evt_lost_${suffix}`;
  await reference.query("INSERT INTO events VALUES ($1, $2, now(), '{\"model\": \"m\"}', NULL)", [lost, projectId]);
  await reference.query(`UPDATE events SET response_body = jsonb_set(response_body, '{stop_reason}', '"end_turn"') WHERE id = $1`, [ids[1]]);
  const bad = await checkAgainst(pool, reference, { projects: [projectId] });
  assert.equal(bad.failed, 2);
  assert.deepEqual(
    bad.failures.map((failure) => `${failure.id} ${failure.reason}`).sort(),
    [`${ids[1]} response body different`, `${lost} missing`].sort(),
  );
  await reference.query("DELETE FROM events WHERE id = $1", [lost]);
  await reference.query(`UPDATE events SET response_body = jsonb_set(response_body, '{stop_reason}', '"tool_use"') WHERE id = $1`, [ids[1]]);
});

test("--to-postgres puts every body back", { skip: !canRun }, async () => {
  const result = await backfillBodies(pool, store(), { projects: [projectId], direction: "postgres", batchSize: 3 });
  assert.deepEqual({ moved: result.moved, failed: result.failed }, { moved: ids.length, failed: 0 });
  const stored = await rows();
  for (const event of sent) {
    const row = stored.get(String(event["id"]))!;
    assert.equal(row["body_store"], null);
    assert.deepEqual(row["request_body"], event["requestBody"] ?? null);
    assert.deepEqual(row["response_body"], event["responseBody"]);
  }
  configureTranscriptStore(null);
  const detail = await get(`/api/v1/projects/${projectId}/events/${ids[1]}`);
  assert.deepEqual(detail.body.event.request_body, sent[1]!["requestBody"]);
  const check = await checkAgainst(pool, reference!, { projects: [projectId] });
  assert.deepEqual({ fromPostgres: check.fromPostgres, failed: check.failed }, { fromPostgres: ids.length, failed: 0 });
});
