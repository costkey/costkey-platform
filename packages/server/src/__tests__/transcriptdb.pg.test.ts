import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import pg from "pg";
import { initDatabase, shutdownDatabase } from "../db.js";
import { createApp } from "../index.js";
import { runRetention } from "../retention.js";
import { loadRunTranscript } from "../quality-checks/transcript.js";
import { configureTranscriptStore, TranscriptStore } from "../transcript-store.js";

/**
 * Bodies in TranscriptDB, through the real app: SDK ingest, the console's call,
 * run and list endpoints, the fallback to Postgres, body retention, and
 * deleting captured content.
 *
 * With TDB_BIN set to a `tdb` binary (cargo build --release in the
 * TranscriptDB repository) the test runs against a real `tdb server`;
 * otherwise against a small in-process stand-in for its HTTP API.
 */
const connectionString = process.env["ACCOUNTING_TEST_DATABASE_URL"];
const tdbBin = process.env["TDB_BIN"];
const canRun = Boolean(connectionString);
const JWT_SECRET = "costkey-test-only-secret";
const TDB_TOKEN = "tdb-test-token";

const suffix = randomBytes(5).toString("hex");
const orgId = `org_tdb_${suffix}`;
const projectId = `proj_tdb_${suffix}`;
const ownerId = `u_tdb_owner_${suffix}`;
const authKey = `ck_tdb_${suffix}`;

let pool: pg.Pool;
let app: Server;
let baseUrl = "";
let tdbUrl = "";
let tdbProcess: ChildProcess | null = null;
let tdbStub: Server | null = null;
let tdbRoot = "";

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

/** Enough of `tdb server`'s HTTP API for these tests, in memory. */
function startStub(): Promise<Server> {
  type Stored = { id: string; session: string; time: string; meta: unknown; body?: unknown; body_text?: string; response?: unknown };
  const projects = new Map<string, Map<string, Stored>>();
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${TDB_TOKEN}`) { send(res, 401, { error: "unauthorized" }); return; }
      const parts = (req.url ?? "").split("?")[0]!.split("/").filter(Boolean).map(decodeURIComponent);
      const [v1, p, project, action, arg] = parts;
      if (v1 !== "v1" || p !== "p" || !project) { send(res, 404, { error: "no such path" }); return; }
      const body = raw ? JSON.parse(raw) : null;
      if (req.method === "POST" && action === "put") {
        const store = projects.get(project) ?? new Map<string, Stored>();
        projects.set(project, store);
        send(res, 200, { results: (body as Stored[]).map((item) => {
          if (store.has(item.id)) return { duplicate: "0" };
          store.set(item.id, { ...item, session: item.session || item.id });
          return { stored: "0" };
        }) });
        return;
      }
      const store = projects.get(project);
      if (!store) { send(res, 404, { error: "no such project" }); return; }
      const out = (item: Stored) => ({ id: item.id, session: item.session, agent: "", time: item.time, ref: "0", meta: item.meta,
        ...("body" in item ? { body: item.body } : { body_text: item.body_text }), response: item.response ?? null });
      if (req.method === "POST" && action === "requests" && arg === "get") {
        send(res, 200, { requests: (body.ids as string[]).map((id) => (store.has(id) ? out(store.get(id)!) : null)) });
      } else if (req.method === "GET" && action === "sessions" && arg) {
        const items = [...store.values()].filter((item) => item.session === arg).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
        if (items.length === 0) send(res, 404, { error: "no such session" });
        else send(res, 200, { session: arg, agent: "", requests: items.map(out) });
      } else if (req.method === "POST" && action === "drop") {
        const sessions = new Map<string, number>();
        for (const item of store.values()) sessions.set(item.session, Math.max(sessions.get(item.session) ?? 0, Date.parse(item.time)));
        const gone = new Set(body.before
          ? [...sessions].filter(([, newest]) => newest < Date.parse(body.before)).map(([session]) => session)
          : (body.sessions as Array<string | { session: string }>).map((item) => (typeof item === "string" ? item : item.session)));
        let requests = 0;
        for (const [id, item] of store) if (gone.has(item.session)) { store.delete(id); requests += 1; }
        send(res, 200, { sessions: gone.size, requests, dead_bytes: requests });
      } else if (req.method === "POST" && action === "vacuum") {
        send(res, 200, { pieces_removed: 0 });
      } else if (req.method === "DELETE" && !action) {
        projects.delete(project);
        send(res, 200, { ok: true });
      } else {
        send(res, 404, { error: "no such path" });
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function startTranscriptDB(): Promise<void> {
  if (!tdbBin) {
    tdbStub = await startStub();
    const address = tdbStub.address();
    assert.ok(address && typeof address !== "string");
    tdbUrl = `http://127.0.0.1:${address.port}`;
    return;
  }
  tdbRoot = mkdtempSync(join(tmpdir(), "costkey-tdb-"));
  const port = await freePort();
  tdbUrl = `http://127.0.0.1:${port}`;
  tdbProcess = spawn(tdbBin, ["server", "--root", tdbRoot, "--bind", `127.0.0.1:${port}`, "--token", TDB_TOKEN], { stdio: "ignore" });
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(`${tdbUrl}/health`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("tdb server did not start");
}

const cookie = () => `ck_token=${jwt.sign({ userId: ownerId, orgId, role: "owner" }, JWT_SECRET, { expiresIn: "1h" })}`;

async function get(path: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, { headers: { Cookie: cookie() } });
  return { status: response.status, body: await response.json() };
}

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { Cookie: cookie(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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

/** A synthetic agent turn: the request carries the conversation so far, the response the next step. */
function call(id: string, options: { trace?: string; secondsAgo: number; turn: number }): Record<string, unknown> {
  const messages = [{ role: "user", content: "Find the failing test and fix it." }];
  for (let index = 0; index < options.turn; index++) {
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", id: `tu_${index}`, name: "Bash", input: { command: "npm test" } }] } as never,
      { role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${index}`, content: `run ${index}: 1 failing` }] } as never,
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

async function row(id: string): Promise<Record<string, unknown>> {
  const result = await pool.query(
    "SELECT request_body, response_body, body_store, content_status FROM events WHERE project_id = $1 AND id = $2",
    [projectId, id],
  );
  assert.ok(result.rows[0], `event ${id} stored`);
  return result.rows[0] as Record<string, unknown>;
}

const store = () => new TranscriptStore({ url: tdbUrl, token: TDB_TOKEN });

before(async () => {
  if (!canRun) return;
  await startTranscriptDB();
  await initDatabase();
  pool = new pg.Pool({ connectionString, max: 8 });
  const runtime = createApp({ pool, includeDashboard: false, initialize: false, startSchedulers: false });
  await runtime.initialize();
  app = createServer(runtime);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", () => resolve()));
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  // The org and its owner together: other test files check every workspace has an owner.
  const setup = await pool.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("INSERT INTO orgs(id, name, slug) VALUES ($1, 'TDB', $2)", [orgId, `tdb-${suffix}`]);
    await setup.query("INSERT INTO users(id, email, password_hash, name, org_id, role) VALUES ($1, $2, 'x', 'Owner', $3, 'owner')", [ownerId, `${ownerId}@tdb.test`, orgId]);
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
});

after(async () => {
  configureTranscriptStore(undefined);
  if (!canRun) return;
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await pool.query("DELETE FROM dataset_items WHERE project_id = $1", [projectId]).catch(() => undefined);
  await pool.query("DELETE FROM datasets WHERE project_id = $1", [projectId]).catch(() => undefined);
  for (const table of ["events", "traces", "spans", "call_site_stats", "project_settings"]) {
    await pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]).catch(() => undefined);
  }
  await pool.query("DELETE FROM projects WHERE id = $1", [projectId]).catch(() => undefined);
  await pool.query("DELETE FROM users WHERE org_id = $1", [orgId]).catch(() => undefined);
  await pool.query("DELETE FROM orgs WHERE id = $1", [orgId]).catch(() => undefined);
  await pool.end();
  await shutdownDatabase();
  if (tdbStub) await new Promise<void>((resolve) => tdbStub!.close(() => resolve()));
  if (tdbProcess) {
    tdbProcess.kill("SIGTERM");
    await new Promise((resolve) => tdbProcess!.once("exit", resolve));
  }
  if (tdbRoot) rmSync(tdbRoot, { recursive: true, force: true });
});

const trace = `trace_fix_${suffix}`;
const ids = { first: `evt_1_${suffix}`, second: `evt_2_${suffix}`, alone: `evt_alone_${suffix}` };

test("with TDB_URL, ingest stores bodies in TranscriptDB and the console reads them back", { skip: !canRun }, async () => {
  configureTranscriptStore(store());
  const sent = [
    call(ids.first, { trace, secondsAgo: 30, turn: 0 }),
    call(ids.second, { trace, secondsAgo: 20, turn: 1 }),
    call(ids.alone, { secondsAgo: 10, turn: 0 }),
  ];
  await ingest(sent);

  // Postgres keeps the call and a mark, not the bodies.
  for (const id of Object.values(ids)) {
    const stored = await row(id);
    assert.equal(stored.request_body, null);
    assert.equal(stored.response_body, null);
    assert.equal(stored.body_store, "tdb");
    assert.equal(stored.content_status, "captured");
  }

  // TranscriptDB holds them by trace: the run is one session, in order; a call without a trace is its own.
  const session = await fetch(`${tdbUrl}/v1/p/${projectId}/sessions/${trace}?bodies=1`, { headers: { authorization: `Bearer ${TDB_TOKEN}` } });
  assert.equal(session.status, 200);
  const sessionBody = await session.json() as { requests: Array<{ id: string; body: unknown; meta: unknown }> };
  assert.deepEqual(sessionBody.requests.map((request) => request.id), [ids.first, ids.second]);
  assert.deepEqual(sessionBody.requests[1]!.body, sent[1]!["requestBody"]);
  assert.deepEqual(sessionBody.requests[0]!.meta, { provider: "anthropic", model: "claude-sonnet-4-5" });
  const alone = await fetch(`${tdbUrl}/v1/p/${projectId}/sessions/${ids.alone}`, { headers: { authorization: `Bearer ${TDB_TOKEN}` } });
  assert.equal(alone.status, 200);

  // The call page.
  const detail = await get(`/api/v1/projects/${projectId}/events/${ids.second}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.deepEqual(detail.body.event.request_body, sent[1]!["requestBody"]);
  assert.deepEqual(detail.body.event.response_body, sent[1]!["responseBody"]);
  assert.equal("body_store" in detail.body.event, false);

  // The run page.
  const run = await get(`/api/v1/projects/${projectId}/traces/${trace}`);
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.deepEqual(run.body.events.map((event: any) => event.id), [ids.first, ids.second]);
  assert.deepEqual(run.body.events.map((event: any) => event.response_body), [sent[0]!["responseBody"], sent[1]!["responseBody"]]);

  // The call list.
  const list = await get(`/api/v1/projects/${projectId}/events?limit=10`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const listed = (list.body.events as any[]).find((event) => event.id === ids.alone);
  assert.deepEqual(listed.request_body, sent[2]!["requestBody"]);
  assert.equal("body_store" in listed, false);

  // A dataset item copies the call's bodies.
  const dataset = await post(`/api/v1/projects/${projectId}/datasets`, { name: `Fixes ${suffix}` });
  assert.equal(dataset.status, 201, JSON.stringify(dataset.body));
  const item = await post(`/api/v1/projects/${projectId}/datasets/${dataset.body.dataset.id}/items`, { eventId: ids.second, label: "good" });
  assert.equal(item.status, 201, JSON.stringify(item.body));
  const copied = await pool.query("SELECT input, output FROM dataset_items WHERE id = $1", [item.body.item.id]);
  assert.deepEqual(copied.rows[0].input, sent[1]!["requestBody"]);
  assert.deepEqual(copied.rows[0].output, sent[1]!["responseBody"]);

  // Quality checks read the run's transcript.
  const transcript = await loadRunTranscript(pool, projectId, trace);
  assert.equal(transcript?.question, "Find the failing test and fix it.");
  assert.ok(transcript?.steps.some((step) => step.includes("run 0: 1 failing")), JSON.stringify(transcript));
});

test("when TranscriptDB is unreachable, ingest keeps the bodies in Postgres", { skip: !canRun }, async () => {
  configureTranscriptStore(new TranscriptStore({ url: `http://127.0.0.1:${await freePort()}`, token: TDB_TOKEN, timeoutMs: 2000 }));
  const id = `evt_down_${suffix}`;
  const sent = call(id, { trace: `trace_down_${suffix}`, secondsAgo: 5, turn: 0 });
  await ingest([sent]);
  const stored = await row(id);
  assert.equal(stored.body_store, null);
  assert.deepEqual(stored.request_body, sent["requestBody"]);
  assert.deepEqual(stored.response_body, sent["responseBody"]);
  const detail = await get(`/api/v1/projects/${projectId}/events/${id}`);
  assert.deepEqual(detail.body.event.response_body, sent["responseBody"]);
});

test("without TDB_URL, ingest stores bodies in Postgres as before", { skip: !canRun }, async () => {
  configureTranscriptStore(null);
  const id = `evt_pg_${suffix}`;
  const sent = call(id, { secondsAgo: 4, turn: 0 });
  await ingest([sent]);
  const stored = await row(id);
  assert.equal(stored.body_store, null);
  assert.deepEqual(stored.request_body, sent["requestBody"]);
  const detail = await get(`/api/v1/projects/${projectId}/events/${id}`);
  assert.deepEqual(detail.body.event.request_body, sent["requestBody"]);
  assert.equal("body_store" in detail.body.event, false);
});

test("body retention clears the mark and drops the sessions from TranscriptDB", { skip: !canRun }, async () => {
  configureTranscriptStore(store());
  const result = await runRetention(pool, new Date(Date.now() + 8 * 86_400_000), orgId);
  assert.ok((result.droppedTranscripts ?? 0) >= 3, JSON.stringify(result));
  for (const id of Object.values(ids)) {
    const stored = await row(id);
    assert.equal(stored.body_store, null);
    assert.equal(stored.content_status, "expired");
  }
  assert.equal((await store().getMany(projectId, Object.values(ids))).size, 0);
  const detail = await get(`/api/v1/projects/${projectId}/events/${ids.first}`);
  assert.equal(detail.body.event.request_body, null);
});

test("deleting captured content deletes the project's bodies in TranscriptDB", { skip: !canRun }, async () => {
  configureTranscriptStore(store());
  const id = `evt_delete_${suffix}`;
  await ingest([call(id, { trace: `trace_delete_${suffix}`, secondsAgo: 3, turn: 0 })]);
  assert.equal((await store().getMany(projectId, [id])).size, 1);
  const response = await fetch(`${baseUrl}/api/v1/projects/${projectId}/privacy/delete-content`, {
    method: "POST",
    headers: { Cookie: cookie(), "content-type": "application/json" },
    body: JSON.stringify({ confirmProjectId: projectId }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(await store().deleteProject(projectId), false, "the project is gone from TranscriptDB");
  const stored = await row(id);
  assert.equal(stored.body_store, null);
  assert.equal(stored.content_status, "redacted");
});
