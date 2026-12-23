import { Router as createRouter, type Request, type Response, type Router } from "express";
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { hydrateBodies } from "./transcript-store.js";
import { requireAuth } from "./auth.js";
import { assertProjectAccess, roleCanReadContent } from "./permissions.js";

/**
 * Datasets: the cases an eval runs. A case is either written by a person (an
 * input and the answer they expect) or a call picked from a run and labelled
 * ("good", "wrong click", …), with the call's input, its original output and
 * the screenshot the model saw. Items copy the content from the call when it
 * was kept, so a dataset outlives body retention until someone removes the
 * item or deletes captured content. Written cases have no source_event_id.
 */

const MAX_LABEL = 60;
const MAX_NOTE = 2000;
const MAX_EXPECTED_BYTES = 16 * 1024;
const MAX_NAME = 80;
/** The most calls one request adds from a run. */
const MAX_RUN_CALLS = 500;
/** The most written cases one request adds. */
const MAX_CASES = 500;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_INPUT_TEXT = 4000;
/** The label of a written case that isn't given one. */
const WRITTEN_LABEL = "Golden";

export type User = { id: string; orgId: string; role: string };

export async function ensureDatasetsSchema(client: pg.Pool | pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS datasets (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (project_id, name)
    );
    CREATE TABLE IF NOT EXISTS dataset_items (
      id TEXT PRIMARY KEY,
      dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_event_id TEXT,
      trace_id TEXT,
      provider TEXT,
      model TEXT,
      input JSONB,
      input_text TEXT,
      output JSONB,
      frame_sha256 TEXT,
      label TEXT NOT NULL,
      expected JSONB,
      note TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (dataset_id, source_event_id)
    );
    -- Written cases have no call behind them.
    ALTER TABLE dataset_items ALTER COLUMN source_event_id DROP NOT NULL;
    ALTER TABLE dataset_items ADD COLUMN IF NOT EXISTS input_text TEXT;
    CREATE INDEX IF NOT EXISTS idx_dataset_items_dataset ON dataset_items(dataset_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dataset_items_event ON dataset_items(project_id, source_event_id);
    CREATE INDEX IF NOT EXISTS idx_dataset_items_frame ON dataset_items(project_id, frame_sha256) WHERE frame_sha256 IS NOT NULL;
    -- What each case answered in a run, with the expected answer as it was then.
    CREATE TABLE IF NOT EXISTS eval_results (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      execution_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
      trace_id TEXT,
      label TEXT,
      input_text TEXT,
      expected JSONB,
      output JSONB,
      pass BOOLEAN,
      reason TEXT,
      error TEXT,
      duration_ms INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (project_id, execution_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_eval_results_dataset ON eval_results(dataset_id);
  `);
}

export function id(prefix: string): string {
  return `${prefix}_${randomBytes(10).toString("hex")}`;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function cleanText(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${field} is required`);
    return null;
  }
  if (typeof value !== "string") throw new HttpError(400, `${field} must be text`);
  const text = value.trim();
  if (!text && required) throw new HttpError(400, `${field} is required`);
  if (text.length > max) throw new HttpError(400, `${field} is limited to ${max} characters`);
  return text || null;
}

function cleanExpected(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const json = jsonb(value);
  if (json.length > MAX_EXPECTED_BYTES) throw new HttpError(400, "expected is limited to 16 KB");
  return json;
}

/** JSON for a JSONB column, which can't hold NUL characters. */
export function jsonb(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (typeof entry === "string" ? entry.replaceAll("\u0000", "") : entry));
}

function cleanInput(value: unknown, where: string): string {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) throw new HttpError(400, `${where} needs an input`);
  const json = jsonb(value);
  if (json.length > MAX_INPUT_BYTES) throw new HttpError(400, `${where}: input is limited to 256 KB`);
  return json;
}

function contentText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts = content.map((part) => (typeof part === "string" ? part : (part as { text?: unknown } | null)?.text))
    .filter((text): text is string => typeof text === "string" && text.trim() !== "");
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * What the person asked, to show on a case: a written question as it is, or
 * the last user message of a model request.
 */
export function inputText(input: unknown): string | null {
  let text: string | null = null;
  if (typeof input === "string") text = input.trim() || null;
  else if (input && typeof input === "object") {
    const body = input as Record<string, unknown>;
    const messages = Array.isArray(input) ? input : [body.messages, body.input, body.contents].find(Array.isArray) as unknown[] | undefined;
    for (let index = (messages?.length ?? 0) - 1; index >= 0 && !text; index--) {
      const message = messages![index] as { role?: unknown; content?: unknown; parts?: unknown } | null;
      if (message && typeof message === "object" && (message.role === "user" || message.role === undefined)) text = contentText(message.content ?? message.parts);
    }
    if (!text) text = ["input", "prompt", "question", "query", "text"].map((key) => contentText(body[key])).find(Boolean) ?? null;
  }
  return text ? text.replaceAll("\u0000", "").slice(0, MAX_INPUT_TEXT) : null;
}

/** A written input as shown on a run's results: its question, or the JSON itself. */
function writtenText(input: unknown): string {
  return inputText(input) ?? jsonb(input).slice(0, MAX_INPUT_TEXT);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try { return JSON.parse(value); } catch { return value; }
}

/** The newest uploaded screenshot in a call's frame list. */
function newestFrame(frames: unknown): string | null {
  const list = Array.isArray(parseJson(frames)) ? parseJson(frames) as Array<Record<string, unknown>> : [];
  for (let index = list.length - 1; index >= 0; index--) {
    const ref = list[index];
    if (ref && typeof ref.sha256 === "string" && ref.omitted === undefined) return ref.sha256;
  }
  return null;
}

/** Signed-in, on the project, and allowed to read captured content (Developers and above). */
export async function contentUser(pool: pg.Pool, req: Request): Promise<{ user: User; projectId: string }> {
  const user = (req as Request & { user?: User }).user!;
  const projectId = String(req.params.projectId);
  await assertProjectAccess(pool, user, projectId);
  if (!roleCanReadContent(user.role)) throw new HttpError(403, "Datasets hold captured content, which Viewers can't open");
  return { user, projectId };
}

function datasetRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    revision: Number(row.revision),
    itemCount: Number(row.item_count ?? 0),
    labels: row.labels ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.eval_runs === undefined ? {} : {
      evalRuns: Number(row.eval_runs ?? 0),
      covers: Array.isArray(row.covers) ? row.covers : [],
      lastEval: row.last_eval_id ? {
        executionId: row.last_eval_id,
        name: row.last_eval_name ?? null,
        configuration: row.last_eval_configuration ?? null,
        startedAt: row.last_eval_started_at ?? null,
        passed: Number(row.last_eval_passed ?? 0),
        failed: Number(row.last_eval_failed ?? 0),
      } : null,
    }),
  };
}

function itemRow(row: Record<string, unknown>, withContent = false): Record<string, unknown> {
  return {
    id: row.id,
    sourceEventId: row.source_event_id ?? null,
    /** Written by a person, rather than picked from a run. */
    written: row.source_event_id == null,
    inputText: row.input_text ?? null,
    traceId: row.trace_id ?? null,
    provider: row.provider ?? null,
    model: row.model ?? null,
    label: row.label,
    note: row.note ?? null,
    expected: row.expected ?? null,
    frameSha256: row.frame_sha256 ?? null,
    hasInput: row.input !== null && row.input !== undefined || row.has_input === true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(withContent ? { input: row.input ?? null, output: row.output ?? null } : {}),
  };
}

export async function loadDataset(pool: pg.Pool, projectId: string, datasetId: string): Promise<Record<string, unknown>> {
  const result = await pool.query(
    `SELECT d.*, (SELECT COUNT(*) FROM dataset_items i WHERE i.dataset_id = d.id) AS item_count,
            (SELECT COALESCE(jsonb_object_agg(label, n), '{}'::jsonb)
               FROM (SELECT label, COUNT(*) AS n FROM dataset_items i WHERE i.dataset_id = d.id GROUP BY label) l) AS labels
     FROM datasets d WHERE d.project_id = $1 AND d.id = $2`,
    [projectId, datasetId],
  );
  if (!result.rows[0]) throw new HttpError(404, "Dataset not found");
  return result.rows[0] as Record<string, unknown>;
}

async function bump(pool: pg.Pool | pg.PoolClient, datasetId: string): Promise<void> {
  await pool.query("UPDATE datasets SET revision = revision + 1, updated_at = NOW() WHERE id = $1", [datasetId]);
}

/**
 * How many cases of a run passed and failed. The answers sent with a run say so
 * at once; runs from older SDKs only have scores, which arrive with the telemetry.
 */
function passCounts(projectId: string, executionId: string): string {
  return `SELECT COUNT(*) FILTER (WHERE pass) AS passed, COUNT(*) FILTER (WHERE NOT pass) AS failed FROM (
            SELECT er.pass FROM eval_results er WHERE er.project_id = ${projectId} AND er.execution_id = ${executionId}
            UNION ALL
            SELECT s.value >= 1 FROM scores s WHERE s.project_id = ${projectId} AND starts_with(s.id, 'eval_' || ${executionId} || '_')
              AND NOT EXISTS (SELECT 1 FROM eval_results er WHERE er.project_id = ${projectId} AND er.execution_id = ${executionId} AND s.id = 'eval_' || ${executionId} || '_' || er.item_id)
          ) verdict`;
}

export function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : (error as Error & { status?: number }).status;
      if (status) { res.status(status).json({ error: (error as Error).message }); return; }
      if ((error as { code?: string }).code === "23505") { res.status(409).json({ error: "A dataset with that name already exists" }); return; }
      console.error("[costkey] Dataset error:", error);
      res.status(500).json({ error: "Dataset request failed" });
    }
  };
}

export function createDatasetsRouter(pool: pg.Pool): Router {
  const router = createRouter();
  const base = "/api/v1/projects/:projectId/datasets";

  router.get(base, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const result = await pool.query(
      `SELECT d.*, COALESCE(c.n, 0) AS item_count, COALESCE(c.labels, '{}'::jsonb) AS labels,
              COALESCE(f.covers, '[]'::jsonb) AS covers, COALESCE(ev.runs, 0) AS eval_runs,
              last.id AS last_eval_id, last.name AS last_eval_name, last.configuration AS last_eval_configuration,
              last.started_at AS last_eval_started_at, lv.passed AS last_eval_passed, lv.failed AS last_eval_failed
       FROM datasets d
       LEFT JOIN LATERAL (
         SELECT SUM(n) AS n, jsonb_object_agg(label, n) AS labels
         FROM (SELECT label, COUNT(*) AS n FROM dataset_items i WHERE i.dataset_id = d.id GROUP BY label) l
       ) c ON TRUE
       -- Up to three screenshots to show on the list.
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(frame_sha256) AS covers
         FROM (SELECT frame_sha256 FROM dataset_items i WHERE i.dataset_id = d.id AND frame_sha256 IS NOT NULL ORDER BY created_at LIMIT 3) x
       ) f ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS runs FROM executions x WHERE x.project_id = d.project_id AND starts_with(x.dataset_revision, d.id || '@')
       ) ev ON TRUE
       LEFT JOIN LATERAL (
         SELECT x.id, x.name, x.configuration, x.started_at FROM executions x
         WHERE x.project_id = d.project_id AND starts_with(x.dataset_revision, d.id || '@')
         ORDER BY x.started_at DESC NULLS LAST LIMIT 1
       ) last ON TRUE
       LEFT JOIN LATERAL (
         ${passCounts("d.project_id", "last.id")}
       ) lv ON TRUE
       WHERE d.project_id = $1
       ORDER BY d.updated_at DESC`,
      [projectId],
    );
    res.json({ datasets: result.rows.map((row) => datasetRow(row as Record<string, unknown>)) });
  }));

  router.post(base, requireAuth, handle(async (req, res) => {
    const { user, projectId } = await contentUser(pool, req);
    const name = cleanText(req.body?.name, "name", MAX_NAME, true)!;
    const description = cleanText(req.body?.description, "description", MAX_NOTE, false);
    const datasetId = id("ds");
    await pool.query(
      "INSERT INTO datasets (id, project_id, name, description, created_by) VALUES ($1, $2, $3, $4, $5)",
      [datasetId, projectId, name, description, user.id],
    );
    res.status(201).json({ dataset: datasetRow(await loadDataset(pool, projectId, datasetId)) });
  }));

  router.get(`${base}/:datasetId`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const items = await pool.query(
      `SELECT id, source_event_id, trace_id, provider, model, label, note, expected, frame_sha256, input_text,
              (input IS NOT NULL) AS has_input, CASE WHEN source_event_id IS NULL THEN input END AS written_input,
              output, created_at, updated_at
       FROM dataset_items WHERE dataset_id = $1 ORDER BY created_at ASC, id ASC`,
      [dataset.id],
    );
    // The output lets the console show each call's action. A call's input can be large, so only written ones are sent.
    res.json({
      dataset: datasetRow(dataset),
      items: (items.rows as Array<Record<string, unknown>>).map((row) => ({
        ...itemRow({ ...row, input: null }),
        output: row.output ?? null,
        ...(row.source_event_id == null ? { input: row.written_input ?? null } : {}),
      })),
    });
  }));

  router.patch(`${base}/:datasetId`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const name = req.body?.name === undefined ? dataset.name : cleanText(req.body.name, "name", MAX_NAME, true);
    const description = req.body?.description === undefined ? dataset.description : cleanText(req.body.description, "description", MAX_NOTE, false);
    await pool.query("UPDATE datasets SET name = $1, description = $2, updated_at = NOW() WHERE id = $3", [name, description, dataset.id]);
    res.json({ dataset: datasetRow(await loadDataset(pool, projectId, String(dataset.id))) });
  }));

  router.delete(`${base}/:datasetId`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    await pool.query("DELETE FROM datasets WHERE id = $1", [dataset.id]);
    res.status(204).end();
  }));

  // Add written cases ({ cases: [{ input, expected, label, note }] }), a call,
  // or every call in a run. A call that is already there is relabelled, and a
  // case with the same input is updated, so importing a file again is safe.
  router.post(`${base}/:datasetId/items`, requireAuth, handle(async (req, res) => {
    const { user, projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    if (req.body?.cases !== undefined) {
      const saved = await saveCases(pool, projectId, String(dataset.id), user.id, req.body.cases);
      const created = saved.filter((row) => row.created).length;
      res.status(created > 0 ? 201 : 200).json({ items: saved.map((row) => ({ ...itemRow(row), input: row.input ?? null })), created, updated: saved.length - created });
      return;
    }
    const eventId = cleanText(req.body?.eventId, "eventId", 200, false);
    const traceId = cleanText(req.body?.traceId, "traceId", 200, false);
    if (!eventId === !traceId) throw new HttpError(400, "Pass cases to add written ones, eventId for one call, or traceId for every call in a run");
    const label = cleanText(req.body?.label, "label", MAX_LABEL, true)!;
    const note = cleanText(req.body?.note, "note", MAX_NOTE, false);
    const expected = cleanExpected(req.body?.expected);
    const events = await pool.query(
      `SELECT id, trace_id, provider, model, request_body, response_body, body_store, frames
       FROM events WHERE project_id = $1 AND ${eventId ? "id" : "trace_id"} = $2 AND COALESCE(event_type, 'call') = 'call'
       ORDER BY timestamp ASC, id ASC
       LIMIT ${MAX_RUN_CALLS + 1}`,
      [projectId, eventId ?? traceId],
    );
    if (events.rows.length === 0) throw new HttpError(404, eventId ? "Call not found" : "No calls in that run");
    if (events.rows.length > MAX_RUN_CALLS) throw new HttpError(400, `That run has more than ${MAX_RUN_CALLS} calls. Add them one at a time.`);
    const calls = await hydrateBodies(projectId, events.rows as Array<Record<string, unknown>>);
    const rows: Array<Record<string, unknown>> = [];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const call of calls) {
        const request = call.request_body == null ? null : parseJson(call.request_body);
        const input = request === null ? null : JSON.stringify(request);
        const output = call.response_body == null ? null : JSON.stringify(parseJson(call.response_body));
        const inserted = await client.query(
          `INSERT INTO dataset_items (id, dataset_id, project_id, source_event_id, trace_id, provider, model,
                                      input, output, frame_sha256, label, expected, note, created_by, input_text)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12::jsonb, $13, $14, $15)
           ON CONFLICT (dataset_id, source_event_id) DO UPDATE
             SET label = EXCLUDED.label, note = EXCLUDED.note,
                 expected = COALESCE(EXCLUDED.expected, dataset_items.expected), updated_at = NOW()
           RETURNING *, (xmax = 0) AS created`,
          [id("dsi"), dataset.id, projectId, call.id, call.trace_id ?? null, call.provider ?? null, call.model ?? null,
            input, output, newestFrame(call.frames), label, expected, note, user.id, inputText(request)],
        );
        rows.push(inserted.rows[0] as Record<string, unknown>);
      }
      await bump(client, String(dataset.id));
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const created = rows.filter((row) => row.created).length;
    const status = created > 0 ? 201 : 200;
    if (eventId) { res.status(status).json({ item: itemRow(rows[0]!), created: created > 0 }); return; }
    res.status(status).json({ items: rows.map((row) => itemRow(row)), created, updated: rows.length - created });
  }));

  router.patch(`${base}/:datasetId/items/:itemId`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const current = await pool.query("SELECT * FROM dataset_items WHERE dataset_id = $1 AND id = $2", [dataset.id, String(req.params.itemId)]);
    const row = current.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new HttpError(404, "Item not found");
    const label = req.body?.label === undefined ? row.label : cleanText(req.body.label, "label", MAX_LABEL, true);
    const note = req.body?.note === undefined ? row.note : cleanText(req.body.note, "note", MAX_NOTE, false);
    const expected = req.body?.expected === undefined ? (row.expected == null ? null : JSON.stringify(row.expected)) : cleanExpected(req.body.expected);
    if (req.body?.input !== undefined && row.source_event_id != null) throw new HttpError(400, "This case came from a call, so its input can't be changed");
    const input = req.body?.input === undefined ? null : cleanInput(req.body.input, "The case");
    const updated = await pool.query(
      `UPDATE dataset_items SET label = $1, note = $2, expected = $3::jsonb, input = COALESCE($5::jsonb, input),
              input_text = CASE WHEN $5::jsonb IS NULL THEN input_text ELSE $6 END, updated_at = NOW()
       WHERE id = $4 RETURNING *`,
      [label, note, expected, row.id, input, input === null ? null : writtenText(req.body.input)],
    );
    await bump(pool, String(dataset.id));
    res.json({ item: itemRow(updated.rows[0] as Record<string, unknown>) });
  }));

  router.delete(`${base}/:datasetId/items/:itemId`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const deleted = await pool.query("DELETE FROM dataset_items WHERE dataset_id = $1 AND id = $2", [dataset.id, String(req.params.itemId)]);
    if (!deleted.rowCount) throw new HttpError(404, "Item not found");
    await bump(pool, String(dataset.id));
    res.status(204).end();
  }));

  // Every item with its content, one JSON object per line.
  router.get(`${base}/:datasetId/export`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const items = await pool.query("SELECT * FROM dataset_items WHERE dataset_id = $1 ORDER BY created_at ASC, id ASC", [dataset.id]);
    const safeName = String(dataset.name).replace(/[^a-z0-9._-]+/gi, "-").slice(0, 60) || "dataset";
    res.set({
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="${safeName}.jsonl"`,
    });
    res.send(items.rows.map((row) => JSON.stringify(itemRow(row as Record<string, unknown>, true))).join("\n") + (items.rows.length ? "\n" : ""));
  }));

  // Eval runs against this dataset: executions whose dataset revision names it
  // (CostKey.runEval sends "<datasetId>@<revision>"), with their cost and verdicts.
  router.get(`${base}/:datasetId/evals`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const runs = await pool.query(
      `WITH runs AS (
         SELECT id, name, configuration, dataset_revision, state, started_at, ended_at
         FROM executions
         WHERE project_id = $1 AND starts_with(dataset_revision, $2 || '@')
       ), calls AS (
         SELECT e.execution_id, COUNT(DISTINCT e.case_id) AS cases, SUM(e.cost_usd) AS cost
         FROM events e JOIN runs r ON r.id = e.execution_id
         WHERE e.project_id = $1 AND COALESCE(e.event_type, 'call') = 'call' AND e.phase IS DISTINCT FROM 'judge'
         GROUP BY e.execution_id
       ), answers AS (
         SELECT er.execution_id, COUNT(*) AS cases FROM eval_results er JOIN runs r ON r.id = er.execution_id
         WHERE er.project_id = $1 GROUP BY er.execution_id
       ), original AS (
         SELECT c.execution_id, SUM(src.cost_usd) AS original_cost
         FROM (SELECT DISTINCT e.execution_id, e.case_id FROM events e JOIN runs r ON r.id = e.execution_id
               WHERE e.project_id = $1 AND e.case_id IS NOT NULL) c
         JOIN dataset_items di ON di.id = c.case_id AND di.dataset_id = $2
         JOIN events src ON src.project_id = $1 AND src.id = di.source_event_id
         GROUP BY c.execution_id
       )
       SELECT r.*, GREATEST(c.cases, a.cases, 0) AS cases, c.cost, o.original_cost,
              COALESCE(v.passed, 0) AS passed, COALESCE(v.failed, 0) AS failed
       FROM runs r
       LEFT JOIN calls c ON c.execution_id = r.id
       LEFT JOIN answers a ON a.execution_id = r.id
       LEFT JOIN original o ON o.execution_id = r.id
       LEFT JOIN LATERAL (${passCounts("$1", "r.id")}) v ON TRUE
       ORDER BY r.started_at DESC NULLS LAST
       LIMIT 50`,
      [projectId, dataset.id],
    );
    res.json({
      runs: runs.rows.map((row) => ({
        executionId: row.id,
        name: row.name,
        configuration: row.configuration ?? null,
        datasetRevision: row.dataset_revision,
        state: row.state,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        cases: Number(row.cases),
        passed: Number(row.passed),
        failed: Number(row.failed),
        cost: row.cost == null ? null : Number(row.cost),
        originalCost: row.original_cost == null ? null : Number(row.original_cost),
      })),
    });
  }));

  // One eval run, case by case: the labelled call next to what the candidate did.
  router.get(`${base}/:datasetId/evals/:executionId`, requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const dataset = await loadDataset(pool, projectId, String(req.params.datasetId));
    const executionId = String(req.params.executionId);
    const run = await pool.query(
      `SELECT id, name, configuration, dataset_revision, state, started_at, ended_at FROM executions
       WHERE project_id = $1 AND id = $2 AND starts_with(dataset_revision, $3 || '@')`,
      [projectId, executionId, dataset.id],
    );
    if (!run.rows[0]) throw new HttpError(404, "Eval run not found");
    const cases = await pool.query(
      `WITH candidate AS (
         SELECT e.case_id, MIN(e.trace_id) AS trace_id, ARRAY_AGG(e.trace_id) AS trace_ids, SUM(e.cost_usd) AS cost, COUNT(*) AS calls,
                (ARRAY_AGG(e.response_body ORDER BY e.timestamp DESC))[1] AS response_body,
                (ARRAY_AGG(e.id ORDER BY e.timestamp DESC))[1] AS response_event_id,
                (ARRAY_AGG(e.body_store ORDER BY e.timestamp DESC))[1] AS body_store
         FROM events e
         WHERE e.project_id = $1 AND e.execution_id = $2 AND e.case_id IS NOT NULL
           AND COALESCE(e.event_type, 'call') = 'call' AND e.phase IS DISTINCT FROM 'judge'
         GROUP BY e.case_id
       ), answer AS (
         SELECT * FROM eval_results WHERE project_id = $1 AND execution_id = $2 AND dataset_id = $3
       ), ran AS (SELECT case_id AS id FROM candidate UNION SELECT item_id FROM answer)
       SELECT ran.id, COALESCE(a.label, di.label) AS label, di.note, di.frame_sha256, di.output, di.source_event_id, di.trace_id AS source_trace_id,
              src.cost_usd AS original_cost, src.model AS original_model,
              -- An agent that opens its own trace has its calls there, not in the one the SDK opened for the case.
              CASE WHEN a.trace_id = ANY(c.trace_ids) THEN a.trace_id ELSE COALESCE(c.trace_id, a.trace_id) END AS trace_id, c.cost, COALESCE(c.calls, 0) AS calls, c.response_body, c.response_event_id, c.body_store,
              (a.item_id IS NOT NULL) AS answered, a.output AS answer, a.error, a.duration_ms,
              COALESCE(a.input_text, di.input_text) AS input_text,
              CASE WHEN a.item_id IS NOT NULL THEN a.expected ELSE di.expected END AS expected,
              COALESCE(a.pass, s.value >= 1) AS pass, COALESCE(a.reason, s.comment) AS reason
       FROM ran
       LEFT JOIN candidate c ON c.case_id = ran.id
       LEFT JOIN answer a ON a.item_id = ran.id
       LEFT JOIN dataset_items di ON di.id = ran.id AND di.dataset_id = $3
       LEFT JOIN events src ON src.project_id = $1 AND src.id = di.source_event_id
       LEFT JOIN scores s ON s.project_id = $1 AND s.id = 'eval_' || $2 || '_' || ran.id
       WHERE di.id IS NOT NULL OR a.item_id IS NOT NULL
       ORDER BY di.created_at ASC NULLS LAST, ran.id ASC`,
      [projectId, executionId, dataset.id],
    );
    // The candidate's last response, from TranscriptDB when it is there.
    await hydrateBodies(projectId, cases.rows as Array<Record<string, unknown>>, { idKey: "response_event_id", requestKey: null });
    const row = run.rows[0] as Record<string, unknown>;
    res.json({
      run: { executionId: row.id, name: row.name, configuration: row.configuration ?? null, datasetRevision: row.dataset_revision, state: row.state, startedAt: row.started_at, endedAt: row.ended_at },
      cases: cases.rows.map((item) => ({
        itemId: item.id,
        label: item.label,
        note: item.note ?? null,
        frameSha256: item.frame_sha256 ?? null,
        inputText: item.input_text ?? null,
        expected: item.expected ?? null,
        sourceEventId: item.source_event_id ?? null,
        sourceTraceId: item.source_trace_id ?? null,
        originalModel: item.original_model ?? null,
        originalCost: item.original_cost == null ? null : Number(item.original_cost),
        originalOutput: item.output ?? null,
        traceId: item.trace_id ?? null,
        calls: Number(item.calls),
        cost: item.cost == null ? null : Number(item.cost),
        candidateOutput: parseJson(item.response_body),
        // What the task returned. Runs from older SDKs only have the last model response above.
        answer: item.answered ? { value: item.answer ?? null } : null,
        error: item.error ?? null,
        durationMs: item.duration_ms == null ? null : Number(item.duration_ms),
        pass: item.pass ?? null,
        reason: item.reason ?? null,
      })),
    });
  }));

  // Which datasets a call is already in, for the "Add to dataset" control.
  router.get("/api/v1/projects/:projectId/dataset-items", requireAuth, handle(async (req, res) => {
    const { projectId } = await contentUser(pool, req);
    const eventId = typeof req.query.eventId === "string" ? req.query.eventId : "";
    if (!eventId) throw new HttpError(400, "eventId is required");
    const items = await pool.query(
      `SELECT i.id, i.dataset_id, d.name AS dataset_name, i.label, i.note
       FROM dataset_items i JOIN datasets d ON d.id = i.dataset_id
       WHERE i.project_id = $1 AND i.source_event_id = $2 ORDER BY d.name`,
      [projectId, eventId],
    );
    res.json({ items: items.rows.map((row) => ({ id: row.id, datasetId: row.dataset_id, datasetName: row.dataset_name, label: row.label, note: row.note ?? null })) });
  }));

  return router;
}

/** Add written cases in order; one whose input is already in the dataset is updated. */
async function saveCases(pool: pg.Pool, projectId: string, datasetId: string, userId: string, value: unknown): Promise<Array<Record<string, unknown>>> {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, "cases must be a list with at least one case");
  if (value.length > MAX_CASES) throw new HttpError(400, `Add at most ${MAX_CASES} cases at a time`);
  const cases = value.map((entry: unknown, index) => {
    const where = value.length === 1 ? "The case" : `Case ${index + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new HttpError(400, `${where} must be an object with input and expected`);
    const fields = entry as Record<string, unknown>;
    const expected = typeof fields.expected === "string" && !fields.expected.trim() ? null : fields.expected;
    return {
      input: cleanInput(fields.input, where),
      text: writtenText(fields.input),
      expected: expected === undefined || expected === null ? null : cleanExpected(expected),
      label: cleanText(fields.label, "label", MAX_LABEL, false),
      note: cleanText(fields.note, "note", MAX_NOTE, false),
    };
  });
  const rows: Array<Record<string, unknown>> = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One writer per dataset, so two imports can't both add the same case.
    await client.query("SELECT 1 FROM datasets WHERE id = $1 FOR UPDATE", [datasetId]);
    for (const entry of cases) {
      const updated = await client.query(
        `UPDATE dataset_items SET expected = COALESCE($3::jsonb, expected), label = COALESCE($4, label), note = COALESCE($5, note), updated_at = NOW()
         WHERE dataset_id = $1 AND source_event_id IS NULL AND input = $2::jsonb RETURNING *, FALSE AS created`,
        [datasetId, entry.input, entry.expected, entry.label, entry.note],
      );
      // clock_timestamp() keeps the cases in the order they were given.
      const saved = updated.rows[0] ? updated : await client.query(
        `INSERT INTO dataset_items (id, dataset_id, project_id, input, input_text, expected, label, note, created_by, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, $9, clock_timestamp()) RETURNING *, TRUE AS created`,
        [id("dsi"), datasetId, projectId, entry.input, entry.text, entry.expected, entry.label ?? WRITTEN_LABEL, entry.note, userId],
      );
      rows.push(saved.rows[0] as Record<string, unknown>);
    }
    await bump(client, datasetId);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return rows;
}

/**
 * "Delete stored prompts" also clears the content items copied from calls, and
 * the answers eval runs sent. Cases a person wrote aren't captured content and stay.
 */
export async function clearDatasetContent(pool: pg.Pool, projectId: string): Promise<number> {
  const items = await pool.query(
    `UPDATE dataset_items SET input = NULL, input_text = NULL, output = NULL, updated_at = NOW()
     WHERE project_id = $1 AND source_event_id IS NOT NULL AND (input IS NOT NULL OR input_text IS NOT NULL OR output IS NOT NULL)`,
    [projectId],
  );
  const answers = await pool.query(
    `UPDATE eval_results SET output = NULL, input_text = NULL, reason = NULL, error = NULL
     WHERE project_id = $1 AND (output IS NOT NULL OR input_text IS NOT NULL OR reason IS NOT NULL OR error IS NOT NULL)`,
    [projectId],
  );
  return (items.rowCount ?? 0) + (answers.rowCount ?? 0);
}
