import { createHash } from "node:crypto";
import type pg from "pg";

/**
 * TranscriptDB as the store for captured request and response bodies.
 *
 * With `TDB_URL` set (and `TDB_TOKEN` when the server requires one), ingest
 * writes each call's bodies to a TranscriptDB server and marks the event row
 * with `body_store = 'tdb'`; the console and API read them back from there.
 * Rows without the mark keep their bodies in Postgres, so turning it on needs
 * no migration. Without `TDB_URL`, nothing here runs.
 *
 * Mapping: TranscriptDB project = CostKey project, request id = event id,
 * session = the call's trace (the event id when it has none).
 *
 * The HTTP client follows `@transcriptdb/client` 0.1.0 (clients/node in the
 * TranscriptDB repository), with the project as an argument so one client
 * serves every project.
 */

export const BODY_STORE_TDB = "tdb";

/** Most requests per put, and the most body bytes per put, so a batch of large calls splits. */
const PUT_MAX_REQUESTS = 100;
const PUT_MAX_BYTES = 16 * 1024 * 1024;
/** Most ids per bulk get. */
const GET_MAX_IDS = 200;

export class TranscriptStoreError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "TranscriptStoreError";
  }
}

export interface TranscriptPut {
  id: string;
  session: string;
  time: string;
  meta: Record<string, unknown>;
  /** The request body as captured; null or undefined when the call has none. */
  body: unknown;
  response: unknown;
}

export type TranscriptPutResult = { stored: string } | { duplicate: string } | { error: string };

export interface StoredBodies {
  requestBody: unknown;
  responseBody: unknown;
}

export interface DropResult {
  sessions: number;
  requests: number;
  dead_bytes: number;
}

type Fetch = typeof globalThis.fetch;

export class TranscriptStore {
  readonly url: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: Fetch;

  constructor(options: { url: string; token?: string; timeoutMs?: number; fetch?: Fetch }) {
    if (!options.url) throw new TypeError("a TranscriptDB url is required");
    this.url = options.url.replace(/\/+$/, "");
    this.token = options.token || undefined;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private path(project: string, suffix: string): string {
    return `${this.url}/v1/p/${encodeURIComponent(project)}${suffix}`;
  }

  private async call<T>(method: string, url: string, body?: string): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await this.fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const message = json && typeof json === "object" && typeof (json as { error?: unknown }).error === "string"
        ? (json as { error: string }).error
        : `HTTP ${response.status}`;
      throw new TranscriptStoreError(response.status, message);
    }
    return json as T;
  }

  /** Store requests; resolves once they are durable. One result per request, in order. */
  async put(project: string, requests: TranscriptPut[]): Promise<TranscriptPutResult[]> {
    const out = await this.call<{ results: TranscriptPutResult[] }>("POST", this.path(project, "/put"), encodePut(requests));
    return out.results;
  }

  /** Bodies by event id; ids that are not stored (or a project with nothing stored) are absent. */
  async getMany(project: string, ids: string[], parts: { request?: boolean; response?: boolean } = {}): Promise<Map<string, StoredBodies>> {
    const found = new Map<string, StoredBodies>();
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += GET_MAX_IDS) {
      const chunk = unique.slice(start, start + GET_MAX_IDS);
      let out: { requests: Array<Record<string, unknown> | null> };
      try {
        out = await this.call("POST", this.path(project, "/requests/get"), JSON.stringify({
          ids: chunk, body: parts.request !== false, response: parts.response !== false,
        }));
      } catch (error) {
        if (error instanceof TranscriptStoreError && error.status === 404) return found;
        throw error;
      }
      for (const [index, request] of out.requests.entries()) {
        if (!request) continue;
        found.set(chunk[index]!, { requestBody: decodeBody(request, "body"), responseBody: decodeBody(request, "response") });
      }
    }
    return found;
  }

  /** Delete every session whose newest request is older than `before`; null when the project has nothing stored. */
  async dropBefore(project: string, before: Date): Promise<DropResult | null> {
    try {
      return await this.call<DropResult>("POST", this.path(project, "/drop"), JSON.stringify({ before: before.toISOString() }));
    } catch (error) {
      if (error instanceof TranscriptStoreError && error.status === 404) return null;
      throw error;
    }
  }

  /** Delete sessions by id. */
  async dropSessions(project: string, sessions: string[]): Promise<DropResult | null> {
    try {
      return await this.call<DropResult>("POST", this.path(project, "/drop"), JSON.stringify({ sessions }));
    } catch (error) {
      if (error instanceof TranscriptStoreError && error.status === 404) return null;
      throw error;
    }
  }

  /** Remove dropped sessions from disk (rewrites the project's store). */
  async vacuum(project: string): Promise<Record<string, number>> {
    return this.call("POST", this.path(project, "/vacuum"));
  }

  /** Delete the project and everything stored for it; false when there was nothing. */
  async deleteProject(project: string): Promise<boolean> {
    try {
      await this.call("DELETE", this.path(project, ""));
      return true;
    } catch (error) {
      if (error instanceof TranscriptStoreError && error.status === 404) return false;
      throw error;
    }
  }

  async health(): Promise<{ ok: boolean }> {
    return this.call("GET", `${this.url}/health`);
  }
}

/**
 * A put body. A call with a response but no request body is stored with an
 * empty `body_text`, which reads back as no request body.
 */
function encodePut(requests: TranscriptPut[]): string {
  return JSON.stringify(requests.map((request) => {
    const envelope: Record<string, unknown> = { id: request.id, session: request.session, time: request.time, meta: request.meta };
    if (request.body === null || request.body === undefined) envelope["body_text"] = "";
    else envelope["body"] = request.body;
    if (request.response !== null && request.response !== undefined) envelope["response"] = request.response;
    return envelope;
  }));
}

/** A stored body as JSON, or its text when it is not JSON; an empty text is no body. */
function decodeBody(request: Record<string, unknown>, name: "body" | "response"): unknown {
  if (name in request && request[name] !== undefined) return request[name];
  const text = request[`${name}_text`];
  return typeof text === "string" && text !== "" ? text : null;
}

/** The TranscriptDB project for a CostKey project: the id itself when TranscriptDB accepts it. */
export function tdbProject(projectId: string): string {
  if (/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(projectId)) return projectId;
  return `p_${createHash("sha256").update(projectId).digest("hex").slice(0, 40)}`;
}

let configured: TranscriptStore | null | undefined;

/** The configured store, or null when `TDB_URL` is not set. */
export function transcriptStore(): TranscriptStore | null {
  if (configured === undefined) {
    const url = process.env["TDB_URL"]?.trim();
    configured = url ? new TranscriptStore({ url, token: process.env["TDB_TOKEN"]?.trim() }) : null;
  }
  return configured;
}

/** Tests: set the store, or `undefined` to read the environment again. */
export function configureTranscriptStore(store: TranscriptStore | null | undefined): void {
  configured = store;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Split puts so no single request to TranscriptDB grows past the request or byte limit. */
export function putChunks(items: TranscriptPut[]): TranscriptPut[][] {
  const chunks: TranscriptPut[][] = [];
  let current: TranscriptPut[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = (item.body == null ? 0 : JSON.stringify(item.body).length) + (item.response == null ? 0 : JSON.stringify(item.response).length);
    if (current.length > 0 && (current.length >= PUT_MAX_REQUESTS || bytes + size > PUT_MAX_BYTES)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Store a batch's bodies in TranscriptDB, inside the batch's transaction. The
 * rows are already inserted with `body_store = 'tdb'` and no bodies; any body
 * TranscriptDB did not take (an error, or the server unreachable) is written
 * to Postgres instead and its mark cleared, so ingest never loses a body.
 * Returns how many bodies fell back to Postgres.
 */
export async function storeBatchBodies(
  client: pg.PoolClient,
  store: TranscriptStore,
  projectId: string,
  items: TranscriptPut[],
): Promise<number> {
  const failed: TranscriptPut[] = [];
  for (const chunk of putChunks(items)) {
    try {
      const results = await store.put(tdbProject(projectId), chunk);
      for (const [index, item] of chunk.entries()) {
        const result = results[index];
        if (!result || !("stored" in result || "duplicate" in result)) failed.push(item);
      }
    } catch (error) {
      console.warn(`[costkey] TranscriptDB put failed for ${chunk.length} call(s); keeping their bodies in Postgres:`, errorMessage(error));
      failed.push(...chunk);
    }
  }
  if (failed.length === 0) return 0;
  await client.query(
    `UPDATE events e
     SET request_body = f.request_body::jsonb, response_body = f.response_body::jsonb, body_store = NULL
     FROM unnest($2::text[], $3::text[], $4::text[]) AS f(id, request_body, response_body)
     WHERE e.project_id = $1 AND e.id = f.id`,
    [
      projectId,
      failed.map((item) => item.id),
      failed.map((item) => (item.body == null ? null : JSON.stringify(item.body))),
      failed.map((item) => (item.response == null ? null : JSON.stringify(item.response))),
    ],
  );
  return failed.length;
}

let warnedUnconfigured = false;

/**
 * Fill the bodies of rows whose bodies live in TranscriptDB, in place, and
 * drop the internal `body_store` column from every row. `skip` (content the
 * caller may not see) only drops the column. When TranscriptDB cannot be
 * reached the bodies come back null and a warning is logged.
 */
export async function hydrateBodies<T extends Record<string, unknown>>(
  projectId: string,
  rows: T[],
  options: {
    idKey?: string;
    requestKey?: string | null;
    responseKey?: string | null;
    storeKey?: string;
    /** "text": bodies as JSON text, for queries that select `request_body::text`. */
    format?: "json" | "text";
    skip?: boolean;
  } = {},
): Promise<T[]> {
  const idKey = options.idKey ?? "id";
  const requestKey = options.requestKey === undefined ? "request_body" : options.requestKey;
  const responseKey = options.responseKey === undefined ? "response_body" : options.responseKey;
  const storeKey = options.storeKey ?? "body_store";
  const marked: T[] = [];
  for (const row of rows) {
    if (row[storeKey] === BODY_STORE_TDB) marked.push(row);
    delete row[storeKey];
  }
  if (marked.length === 0 || options.skip) return rows;
  const store = transcriptStore();
  let found = new Map<string, StoredBodies>();
  if (!store) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn("[costkey] Some calls have their bodies in TranscriptDB, but TDB_URL is not set; they show no bodies.");
    }
  } else {
    try {
      found = await store.getMany(tdbProject(projectId), marked.map((row) => String(row[idKey])), {
        request: requestKey !== null, response: responseKey !== null,
      });
    } catch (error) {
      console.warn(`[costkey] TranscriptDB read failed for ${marked.length} call(s):`, errorMessage(error));
    }
  }
  const encode = (value: unknown): unknown => (value == null ? null : options.format === "text" ? JSON.stringify(value) : value);
  for (const row of marked) {
    const bodies = found.get(String(row[idKey]));
    if (requestKey !== null) (row as Record<string, unknown>)[requestKey] = encode(bodies?.requestBody);
    if (responseKey !== null) (row as Record<string, unknown>)[responseKey] = encode(bodies?.responseBody);
  }
  return rows;
}

/**
 * Delete everything TranscriptDB holds for a project (captured content
 * deletion, project deletion). Throws when the bodies cannot be deleted: when
 * TranscriptDB holds some and it is unreachable, or `TDB_URL` was unset after
 * bodies were stored there.
 */
export async function deleteProjectBodies(pool: pg.Pool | pg.PoolClient, projectId: string): Promise<void> {
  const store = transcriptStore();
  if (store) {
    await store.deleteProject(tdbProject(projectId));
    return;
  }
  const marked = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM events WHERE project_id = $1 AND body_store IS NOT NULL) AS found`,
    [projectId],
  ).catch(() => ({ rows: [{ found: false }] }));
  if (marked.rows[0]?.found) {
    throw new TranscriptStoreError(503, "This project's bodies are in TranscriptDB, but TDB_URL is not set");
  }
}

/**
 * Body retention in TranscriptDB: drop the project's sessions whose newest
 * call is older than `before`, then reclaim the space. Sessions still active
 * keep their older calls until they go quiet; those bodies are never served,
 * because retention already cleared their rows' mark in Postgres.
 */
export async function dropExpiredBodies(store: TranscriptStore, projectId: string, before: Date): Promise<number> {
  const project = tdbProject(projectId);
  const dropped = await store.dropBefore(project, before);
  if (dropped && dropped.dead_bytes > 0) await store.vacuum(project);
  return dropped?.requests ?? 0;
}
