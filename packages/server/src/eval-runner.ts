import { Router as createRouter, type Router } from "express";
import type pg from "pg";
import { requireAuth } from "./auth.js";
import { cleanText, contentUser, handle, HttpError, id, jsonb, loadDataset } from "./datasets.js";

/**
 * Evals started from the console, run by the customer's own code.
 *
 * CostKey never calls a model or runs customer code. A process that calls
 * `serveEvals` (with a token that has the "evals" scope) polls here with the
 * names of the agents and workflows it can run. "Run" in the console queues a
 * job for one of those names; the next poll claims it, the process runs the
 * dataset through its own function, and sends each answer back. Every request
 * is outbound from the customer, so it works from a laptop or a private network.
 */

/** A process counts as connected this long after its last request. */
const CONNECTED_SECONDS = 30;
/** A running job whose process has gone quiet for this long has failed. */
const STALLED_SECONDS = 90;
/** A job nobody picked up in this long is dropped, so it can't start by surprise much later. */
const UNCLAIMED_SECONDS = 60 * 60;
const MAX_TARGETS = 50;
const MAX_TARGET_NAME = 80;
const MAX_RESULTS = 100;
const MAX_ANSWER_CHARS = 64 * 1024;
const MAX_REASON = 2000;

export async function ensureEvalRunnerSchema(client: pg.Pool | pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS eval_targets (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      runner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      host TEXT,
      sdk TEXT,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (project_id, runner_id, name)
    );
    CREATE TABLE IF NOT EXISTS eval_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
      target TEXT NOT NULL,
      name TEXT,
      state TEXT NOT NULL DEFAULT 'queued',
      runner_id TEXT,
      execution_id TEXT,
      total INTEGER,
      error TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      heartbeat_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_eval_jobs_dataset ON eval_jobs(dataset_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_eval_jobs_open ON eval_jobs(project_id, created_at) WHERE state IN ('queued', 'running');
  `);
}

function jobRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    datasetId: row.dataset_id,
    target: row.target,
    name: row.name ?? null,
    state: row.state,
    executionId: row.execution_id ?? null,
    done: Number(row.done ?? 0),
    total: row.total == null ? null : Number(row.total),
    error: row.error ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
  };
}

/** Fail jobs whose process stopped, and drop ones nobody picked up. */
async function sweepJobs(pool: pg.Pool, projectId: string): Promise<void> {
  await pool.query(
    `UPDATE eval_jobs SET state = 'failed', finished_at = NOW(),
            error = CASE WHEN state = 'running' THEN 'The process running this eval stopped responding' ELSE 'No connected process picked this up within an hour' END
     WHERE project_id = $1 AND ((state = 'running' AND heartbeat_at < NOW() - make_interval(secs => $2))
                             OR (state = 'queued' AND created_at < NOW() - make_interval(secs => $3)))`,
    [projectId, STALLED_SECONDS, UNCLAIMED_SECONDS],
  );
}

interface TargetInput { name: string; description: string | null }

function cleanTargets(value: unknown): TargetInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, "targets must list at least one agent or workflow");
  if (value.length > MAX_TARGETS) throw new HttpError(400, `A process can serve at most ${MAX_TARGETS} targets`);
  const byName = new Map<string, TargetInput>();
  for (const entry of value as Array<Record<string, unknown> | null>) {
    const name = cleanText(entry?.name, "target name", MAX_TARGET_NAME, true)!;
    byName.set(name, { name, description: cleanText(entry?.description, "target description", 300, false) });
  }
  return [...byName.values()];
}

/** The answer as JSONB; a very long one is cut and kept as text. */
function cleanAnswer(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const json = jsonb(value);
  if (json.length <= MAX_ANSWER_CHARS) return json;
  return jsonb(`${(typeof value === "string" ? value : json).slice(0, MAX_ANSWER_CHARS)}…`);
}

function cut(value: unknown): string | null {
  return typeof value === "string" && value ? value.replaceAll("\u0000", "").slice(0, MAX_REASON) : null;
}

export function createEvalRunnerRouter(pool: pg.Pool): Router {
  const router = createRouter();
  const base = "/api/v1/projects/:projectId";

  // ── The console ──────────────────────────────────────────────────────────

  // What can be run now, by name, with where each is connected from.
  router.get(`${base}/eval-targets`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const targets = await pool.query(
      `SELECT name, MAX(description) AS description, MAX(last_seen_at) AS last_seen_at, COUNT(*)::int AS runners,
              COALESCE(jsonb_agg(DISTINCT host) FILTER (WHERE host IS NOT NULL), '[]'::jsonb) AS hosts
       FROM eval_targets WHERE project_id = $1 AND last_seen_at > NOW() - make_interval(secs => $2)
       GROUP BY name ORDER BY name`,
      [projectId, CONNECTED_SECONDS],
    );
    res.json({ targets: targets.rows.map((row) => ({ name: row.name, description: row.description ?? null, runners: row.runners, hosts: row.hosts, lastSeenAt: row.last_seen_at })) });
  }));

  router.post(`${base}/datasets/:datasetId/eval-jobs`, requireAuth, handle(async (req, res) => {
    const { user, projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const target = cleanText(req.body?.target, "target", MAX_TARGET_NAME, true)!;
    const name = cleanText(req.body?.name, "name", 120, false);
    if (Number(dataset.item_count) === 0) throw new HttpError(400, "Add a case to this dataset first");
    const connected = await pool.query(
      "SELECT 1 FROM eval_targets WHERE project_id = $1 AND name = $2 AND last_seen_at > NOW() - make_interval(secs => $3) LIMIT 1",
      [projectId, target, CONNECTED_SECONDS],
    );
    if (connected.rows.length === 0) throw new HttpError(409, `"${target}" isn't connected. Start the process that serves it and try again.`);
    const created = await pool.query(
      "INSERT INTO eval_jobs (id, project_id, dataset_id, target, name, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
      [id("evj"), projectId, dataset.id, target, name, user.id],
    );
    res.status(201).json({ job: jobRow(created.rows[0] as Record<string, unknown>) });
  }));

  router.get(`${base}/datasets/:datasetId/eval-jobs`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    await sweepJobs(pool, projectId);
    const jobs = await pool.query(
      `SELECT j.*, (SELECT COUNT(*) FROM eval_results r WHERE r.project_id = j.project_id AND r.execution_id = j.execution_id) AS done
       FROM eval_jobs j WHERE j.dataset_id = $1 ORDER BY j.created_at DESC LIMIT 20`,
      [dataset.id],
    );
    res.json({ jobs: jobs.rows.map((row) => jobRow(row as Record<string, unknown>)) });
  }));

  router.post(`${base}/eval-jobs/:jobId/cancel`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const cancelled = await pool.query(
      "UPDATE eval_jobs SET state = 'cancelled', finished_at = NOW() WHERE id = $1 AND project_id = $2 AND state IN ('queued', 'running') RETURNING *",
      [String(req.params.jobId), projectId],
    );
    if (!cancelled.rows[0]) throw new HttpError(404, "That eval isn't running");
    res.json({ job: jobRow(cancelled.rows[0] as Record<string, unknown>) });
  }));

  // ── The customer's process ───────────────────────────────────────────────

  // "I'm here and can run these": returns the next job for one of them, if any.
  router.post(`${base}/eval-runner/poll`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const runnerId = cleanText(req.body?.runnerId, "runnerId", 100, true)!;
    const host = cleanText(req.body?.host, "host", 200, false);
    const sdk = cleanText(req.body?.sdk, "sdk", 60, false);
    const targets = cleanTargets(req.body?.targets);
    const names = targets.map((target) => target.name);
    await pool.query(
      `INSERT INTO eval_targets (project_id, runner_id, name, description, host, sdk, last_seen_at)
       SELECT $1, $2, t.name, t.description, $4, $5, NOW() FROM jsonb_to_recordset($3::jsonb) AS t(name TEXT, description TEXT)
       ON CONFLICT (project_id, runner_id, name) DO UPDATE
         SET description = EXCLUDED.description, host = EXCLUDED.host, sdk = EXCLUDED.sdk, last_seen_at = NOW()`,
      [projectId, runnerId, JSON.stringify(targets), host, sdk],
    );
    await pool.query(
      `DELETE FROM eval_targets WHERE project_id = $1
         AND ((runner_id = $2 AND NOT name = ANY($3::text[])) OR last_seen_at < NOW() - INTERVAL '1 day')`,
      [projectId, runnerId, names],
    );
    if (req.body?.stopping === true) {
      await pool.query("DELETE FROM eval_targets WHERE project_id = $1 AND runner_id = $2", [projectId, runnerId]);
      res.json({ job: null });
      return;
    }
    await sweepJobs(pool, projectId);
    const claimed = await pool.query(
      `UPDATE eval_jobs SET state = 'running', runner_id = $2, heartbeat_at = NOW()
       WHERE id = (SELECT id FROM eval_jobs WHERE project_id = $1 AND state = 'queued' AND target = ANY($3::text[])
                   ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [projectId, runnerId, names],
    );
    res.json({ job: claimed.rows[0] ? jobRow(claimed.rows[0] as Record<string, unknown>) : null });
  }));

  // How a claimed job is going. The state in the answer tells the process whether to carry on.
  router.post(`${base}/eval-jobs/:jobId/update`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const jobId = String(req.params.jobId);
    const runnerId = cleanText(req.body?.runnerId, "runnerId", 100, true)!;
    const executionId = cleanText(req.body?.executionId, "executionId", 200, false);
    const state = req.body?.state ?? "running";
    if (!["running", "completed", "failed"].includes(state)) throw new HttpError(400, "state must be running, completed or failed");
    const total = Number.isSafeInteger(req.body?.total) && req.body.total >= 0 ? Number(req.body.total) : null;
    await pool.query("UPDATE eval_targets SET last_seen_at = NOW() WHERE project_id = $1 AND runner_id = $2", [projectId, runnerId]);
    await pool.query(
      `UPDATE eval_jobs SET state = $4, execution_id = COALESCE($5, execution_id), total = COALESCE($6, total), error = $7,
              heartbeat_at = NOW(), finished_at = CASE WHEN $4 = 'running' THEN NULL ELSE NOW() END
       WHERE id = $1 AND project_id = $2 AND runner_id = $3 AND state = 'running'`,
      [jobId, projectId, runnerId, state, executionId, total, state === "failed" ? cut(req.body?.error) ?? "The eval failed" : null],
    );
    const job = await pool.query("SELECT state FROM eval_jobs WHERE id = $1 AND project_id = $2 AND runner_id = $3", [jobId, projectId, runnerId]);
    if (!job.rows[0]) throw new HttpError(404, "Eval not found");
    res.json({ state: job.rows[0].state });
  }));

  // What the task answered for each case. The expected answer is copied as it is
  // now, so a run still reads right after the case is edited.
  router.post(`${base}/datasets/:datasetId/evals/:executionId/results`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const executionId = cleanText(req.params.executionId, "executionId", 200, true)!;
    const results = req.body?.results;
    if (!Array.isArray(results) || results.length === 0 || results.length > MAX_RESULTS) throw new HttpError(400, `results must list 1 to ${MAX_RESULTS} answers`);
    // Last one wins: one statement can't write a row twice.
    const rows = new Map<string, Record<string, unknown>>();
    for (const result of results as Array<Record<string, unknown> | null>) {
      const itemId = cleanText(result?.itemId, "itemId", 200, true)!;
      rows.set(itemId, {
        item_id: itemId,
        trace_id: cut(result!.traceId),
        output: cleanAnswer(result!.output),
        pass: typeof result!.pass === "boolean" ? result!.pass : null,
        reason: cut(result!.reason),
        error: cut(result!.error),
        duration_ms: typeof result!.durationMs === "number" && Number.isFinite(result!.durationMs) ? Math.min(2_147_483_647, Math.max(0, Math.round(result!.durationMs))) : null,
      });
    }
    const saved = await pool.query(
      `INSERT INTO eval_results (project_id, execution_id, item_id, dataset_id, trace_id, label, input_text, expected, output, pass, reason, error, duration_ms)
       SELECT $1, $2, di.id, di.dataset_id, r.trace_id, di.label, di.input_text, di.expected, r.output::jsonb, r.pass, r.reason, r.error, r.duration_ms
       FROM jsonb_to_recordset($4::jsonb) AS r(item_id TEXT, trace_id TEXT, output TEXT, pass BOOLEAN, reason TEXT, error TEXT, duration_ms INTEGER)
       JOIN dataset_items di ON di.id = r.item_id AND di.dataset_id = $3
       ON CONFLICT (project_id, execution_id, item_id) DO UPDATE
         SET trace_id = EXCLUDED.trace_id, output = EXCLUDED.output, pass = EXCLUDED.pass, reason = EXCLUDED.reason,
             error = EXCLUDED.error, duration_ms = EXCLUDED.duration_ms`,
      [projectId, executionId, dataset.id, JSON.stringify([...rows.values()])],
    );
    res.json({ saved: saved.rowCount ?? 0 });
  }));

  return router;
}
