import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { initDatabase } from "../db.js";
import { ensurePlatformSchema } from "../platform-storage.js";
import { clearDatasetContent, createDatasetsRouter, inputText } from "../datasets.js";
import { createEvalRunnerRouter } from "../eval-runner.js";
import { apiTokenRouteAllowed } from "../api-tokens.js";

const connectionString = process.env["ACCOUNTING_TEST_DATABASE_URL"];

test("the question in an input: written text, or a request's last user message", () => {
  assert.equal(inputText(" Where is my order? "), "Where is my order?");
  assert.equal(inputText({ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }, { role: "user", content: [{ type: "image" }, { type: "text", text: "Refund me" }] }, { role: "assistant", content: "ok" }] }), "Refund me");
  assert.equal(inputText({ contents: [{ role: "user", parts: [{ text: "Gemini" }] }] }), "Gemini");
  assert.equal(inputText({ input: "Responses" }), "Responses");
  assert.equal(inputText([{ role: "user", content: "A list" }]), "A list");
  assert.equal(inputText({ orderId: 4 }), null);
  assert.equal(inputText(null), null);
});

test("only a token with the evals scope can run evals, and it can do nothing else", () => {
  const paths = ["/api/v1/projects/p/eval-runner/poll", "/api/v1/projects/p/eval-jobs/j/update", "/api/v1/projects/p/datasets/d/evals/e/results"];
  for (const path of paths) {
    assert.equal(apiTokenRouteAllowed("POST", path, ["read", "evals"]), true, path);
    assert.equal(apiTokenRouteAllowed("POST", path, ["read", "datasets"]), false, path);
  }
  // Starting and stopping runs, and editing cases, stay with people in the console.
  for (const path of ["/api/v1/projects/p/datasets/d/eval-jobs", "/api/v1/projects/p/eval-jobs/j/cancel", "/api/v1/projects/p/datasets/d/items", "/api/v1/projects/p/datasets"]) {
    assert.equal(apiTokenRouteAllowed("POST", path, ["read", "evals"]), false, path);
  }
});

test("written cases and evals run by a connected process", { skip: !connectionString }, async () => {
  const pool = new pg.Pool({ connectionString });
  const suffix = randomBytes(6).toString("hex");
  const [orgId, projectId, userId] = [`org_er_${suffix}`, `project_er_${suffix}`, `user_er_${suffix}`];
  let role = "owner";
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { id: userId, orgId, role }; next(); });
  app.use(createDatasetsRouter(pool));
  app.use(createEvalRunnerRouter(pool));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/projects/${projectId}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    return { status: response.status, json, text };
  };
  try {
    await initDatabase();
    await ensurePlatformSchema(pool);
    // Every boot of a new build runs it again.
    await ensurePlatformSchema(pool);
    await pool.query("INSERT INTO orgs(id,name,slug) VALUES ($1,'Runner',$2)", [orgId, `er-${suffix}`]);
    await pool.query("INSERT INTO projects(id,name,org_id,auth_key) VALUES ($1,'Runner',$2,$3)", [projectId, orgId, `key_er_${suffix}`]);
    await pool.query("INSERT INTO users(id,email,name,password_hash,org_id,role) VALUES ($1,$2,'Owner','x',$3,'owner')", [userId, `er-${suffix}@example.test`, orgId]);
    await pool.query("INSERT INTO project_memberships (project_id, user_id) VALUES ($1, $2)", [projectId, userId]);

    // ── Written cases
    const datasetId = (await call("POST", "/datasets", { name: "support" })).json.dataset.id as string;
    const items = `/datasets/${datasetId}/items`;
    const added = await call("POST", items, { cases: [
      { input: "Can I get a refund?", expected: "30 days" },
      { input: { messages: [{ role: "user", content: "Where is it?" }] }, expected: { status: "shipped" }, label: "shipping", note: "Tracks orders" },
      { input: "Bad \u0000 byte", expected: "  " },
    ] });
    assert.equal(added.status, 201, added.text);
    assert.deepEqual([added.json.created, added.json.updated], [3, 0]);
    // Importing again updates instead of duplicating, and keeps what the file leaves out.
    const again = await call("POST", items, { cases: [{ input: "Can I get a refund?", expected: "within 30 days" }, { input: { messages: [{ content: "Where is it?", role: "user" }] } }] });
    assert.deepEqual([again.status, again.json.created, again.json.updated], [200, 0, 2]);

    const listed = (await call("GET", `/datasets/${datasetId}`)).json.items as Array<Record<string, any>>;
    assert.deepEqual(listed.map((item) => [item.inputText, item.expected, item.label, item.written, item.hasInput]), [
      ["Can I get a refund?", "within 30 days", "Golden", true, true],
      ["Where is it?", { status: "shipped" }, "shipping", true, true],
      ["Bad  byte", null, "Golden", true, true],
    ]);
    assert.equal(listed[0]!.input, "Can I get a refund?");
    assert.equal((await call("POST", items, { cases: [{ expected: "x" }] })).status, 400);
    assert.equal((await call("POST", items, { cases: [] })).status, 400);
    assert.match((await call("POST", items, { cases: [{ input: "ok" }, { input: " " }] })).json.error, /Case 2 needs an input/);

    const edited = await call("PATCH", `${items}/${listed[2]!.id}`, { input: "What are your hours?", expected: "9 to 5" });
    assert.deepEqual([edited.json.item.inputText, edited.json.item.expected, edited.json.item.label], ["What are your hours?", "9 to 5", "Golden"]);
    // A workflow's JSON input has no question in it, but still shows on its results.
    assert.equal((await call("PATCH", `${items}/${listed[2]!.id}`, { input: { orderId: 7 } })).json.item.inputText, '{"orderId":7}');
    await call("PATCH", `${items}/${listed[2]!.id}`, { input: "What are your hours?" });
    const [refund, shipping, hours] = listed.map((item) => item.id as string);

    // ── A process connects
    const start = `/datasets/${datasetId}/eval-jobs`;
    assert.equal((await call("POST", start, { target: "support-agent" })).status, 409);
    const poll = (runnerId: string, extra: Record<string, unknown> = {}) => call("POST", "/eval-runner/poll", { runnerId, host: `${runnerId}.local`, targets: [{ name: "support-agent", description: "Answers customers" }], ...extra });
    assert.equal((await poll("r1")).json.job, null);
    await poll("r2");
    assert.deepEqual((await call("GET", "/eval-targets")).json.targets.map((target: Record<string, unknown>) => [target.name, target.description, target.runners, target.hosts]), [["support-agent", "Answers customers", 2, ["r1.local", "r2.local"]]]);
    assert.equal((await call("POST", "/eval-runner/poll", { runnerId: "r1", targets: [] })).status, 400);

    // ── Run it: exactly one process picks it up
    const job = (await call("POST", start, { target: "support-agent", name: "New prompt" })).json.job;
    assert.equal(job.state, "queued");
    const claims = await Promise.all(["r1", "r2", "r1", "r2"].map((runner) => poll(runner)));
    const claimed = claims.map((claim) => claim.json.job).filter(Boolean);
    assert.deepEqual(claimed.map((entry) => [entry.id, entry.name, entry.datasetId, entry.target]), [[job.id, "New prompt", datasetId, "support-agent"]]);
    const runner = String((await pool.query("SELECT runner_id FROM eval_jobs WHERE id = $1", [job.id])).rows[0].runner_id);
    const other = runner === "r1" ? "r2" : "r1";
    const executionId = `ex_${suffix}`;
    assert.equal((await call("POST", `/eval-jobs/${job.id}/update`, { runnerId: other })).status, 404);
    assert.deepEqual((await call("POST", `/eval-jobs/${job.id}/update`, { runnerId: runner, executionId, total: 3 })).json, { state: "running" });

    await pool.query("INSERT INTO executions (id, project_id, name, kind, state, dataset_revision, started_at) VALUES ($1, $2, 'New prompt', 'evaluation', 'completed', $3, NOW())", [executionId, projectId, `${datasetId}@4`]);
    const event = (id: string, phase: string, cost: number, body: string) => pool.query(
      `INSERT INTO events (id, timestamp, project_id, provider, model, url, method, status_code, duration_ms, streaming, trace_id, response_body, cost_usd, execution_id, case_id, phase, event_type)
       VALUES ($1, NOW(), $2, 'anthropic', 'claude-haiku-4-5', 'https://api.anthropic.com/v1/messages', 'POST', 200, 100, FALSE, 'tr_1', $3, $4, $5, $6, $7, 'call')`,
      [`${id}_${suffix}`, projectId, body, cost, executionId, refund, phase]);
    await event("agent", "candidate", 0.01, JSON.stringify({ text: "model response" }));
    await event("judge", "judge", 5, JSON.stringify({ text: "{\"pass\":true}" }));
    const results = `/datasets/${datasetId}/evals/${executionId}/results`;
    assert.deepEqual((await call("POST", results, { results: [
      { itemId: refund, traceId: "tr_1", output: "You have 30 days.", pass: true, reason: "Same meaning", durationMs: 812.4 },
      { itemId: shipping, traceId: "tr_2", output: { status: "lost" }, pass: false, reason: "status differs" },
      { itemId: "dsi_other_dataset", output: "ignored" },
    ] })).json, { saved: 2 });
    assert.deepEqual((await call("GET", start)).json.jobs.map((entry: Record<string, unknown>) => [entry.state, entry.done, entry.total, entry.executionId]), [["running", 2, 3, executionId]]);
    await call("POST", results, { results: [{ itemId: hours, traceId: "tr_3", output: "x".repeat(70_000), pass: null, error: "Error: timed out" }] });
    assert.deepEqual((await call("POST", `/eval-jobs/${job.id}/update`, { runnerId: runner, state: "completed" })).json, { state: "completed" });

    // ── What the console shows, with the expected answer as it was during the run
    await call("PATCH", `${items}/${refund}`, { expected: "changed later" });
    await call("DELETE", `${items}/${hours}`);
    const detail = (await call("GET", `/datasets/${datasetId}/evals/${executionId}`)).json.cases as Array<Record<string, any>>;
    assert.deepEqual(detail.slice(0, 2).map((item) => [item.inputText, item.expected, item.answer.value, item.pass, item.reason, item.cost, item.calls, item.durationMs]), [
      ["Can I get a refund?", "within 30 days", "You have 30 days.", true, "Same meaning", 0.01, 1, 812],
      ["Where is it?", { status: "shipped" }, { status: "lost" }, false, "status differs", null, 0, null],
    ]);
    assert.deepEqual([detail[2]!.itemId, detail[2]!.expected, detail[2]!.pass, detail[2]!.error], [hours, "9 to 5", null, "Error: timed out"]);
    assert.ok(detail[2]!.answer.value.length < 66_000);
    const [run] = (await call("GET", `/datasets/${datasetId}/evals`)).json.runs;
    // Counted from the answers: the scores haven't arrived yet.
    assert.deepEqual([run.cases, run.cost, run.passed, run.failed], [3, 0.01, 1, 1]);
    const lastEval = async () => { const { passed, failed } = (await call("GET", "/datasets")).json.datasets.find((entry: Record<string, unknown>) => entry.id === datasetId).lastEval; return [passed, failed]; };
    assert.deepEqual(await lastEval(), [1, 1]);
    await pool.query("INSERT INTO scores (project_id, id, trace_id, name, value, source, timestamp) VALUES ($1, $2, 'tr_1', 'New prompt', 1, 'code', NOW())", [projectId, `eval_${executionId}_${refund}`]);
    assert.deepEqual(await lastEval(), [1, 1]);
    // An agent with its own trace: the case links to where its calls are.
    await pool.query("UPDATE events SET trace_id = 'tr_agent' WHERE id = $1", [`agent_${suffix}`]);
    const linked = (await call("GET", `/datasets/${datasetId}/evals/${executionId}`)).json.cases as Array<Record<string, any>>;
    assert.deepEqual(linked.slice(0, 2).map((item) => item.traceId), ["tr_agent", "tr_2"]);

    // ── Cancelling, and a process that disappears
    const second = (await call("POST", start, { target: "support-agent" })).json.job;
    assert.equal((await poll("r1")).json.job.id, second.id);
    assert.equal((await call("POST", `/eval-jobs/${second.id}/cancel`)).json.job.state, "cancelled");
    assert.deepEqual((await call("POST", `/eval-jobs/${second.id}/update`, { runnerId: "r1", state: "completed" })).json, { state: "cancelled" });
    assert.equal((await call("POST", `/eval-jobs/${second.id}/cancel`)).status, 404);
    const third = (await call("POST", start, { target: "support-agent" })).json.job;
    await poll("r1");
    await pool.query("UPDATE eval_jobs SET heartbeat_at = NOW() - INTERVAL '5 minutes' WHERE id = $1", [third.id]);
    const stalled = (await call("GET", start)).json.jobs[0];
    assert.deepEqual([stalled.state, stalled.error], ["failed", "The process running this eval stopped responding"]);

    await poll("r1", { stopping: true });
    assert.deepEqual((await call("GET", "/eval-targets")).json.targets[0].hosts, ["r2.local"]);

    // ── Viewers can't, and deleting captured content keeps what people wrote
    role = "viewer";
    assert.equal((await call("GET", "/eval-targets")).status, 403);
    assert.equal((await poll("r3")).status, 403);
    role = "owner";
    await clearDatasetContent(pool, projectId);
    assert.equal((await call("GET", `/datasets/${datasetId}`)).json.items[0].input, "Can I get a refund?");
    assert.equal((await call("GET", `/datasets/${datasetId}/evals/${executionId}`)).json.cases[0].answer.value, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const table of ["executions", "events"]) await pool.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]).catch(() => undefined);
    await pool.query("DELETE FROM projects WHERE id = $1", [projectId]).catch(() => undefined);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]).catch(() => undefined);
    await pool.query("DELETE FROM orgs WHERE id = $1", [orgId]).catch(() => undefined);
    await pool.end();
  }
});
