import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  BODY_STORE_TDB,
  configureTranscriptStore,
  hydrateBodies,
  tdbProject,
  TranscriptStore,
  TranscriptStoreError,
} from "../transcript-store.js";

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

/** A fetch that records each call and answers from `answer`. */
function fakeFetch(answer: (call: Call) => { status?: number; body: unknown }): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { fetch: impl as typeof fetch, calls };
}

afterEach(() => configureTranscriptStore(undefined));

test("put sends the bearer token, the request fields, and an empty body_text for a call with no request body", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { results: [{ stored: "1" }, { duplicate: "2" }] } }));
  const store = new TranscriptStore({ url: "http://tdb.test:8378/", token: "secret", fetch });
  const results = await store.put("proj_a", [
    { id: "evt_1", session: "trace_1", time: "2026-11-01T00:00:00.000Z", meta: { model: "m" }, body: { messages: [] }, response: { ok: true } },
    { id: "evt_2", session: "evt_2", time: "2026-11-01T00:00:01.000Z", meta: {}, body: null, response: { ok: false } },
  ]);
  assert.deepEqual(results, [{ stored: "1" }, { duplicate: "2" }]);
  assert.equal(calls[0]!.url, "http://tdb.test:8378/v1/p/proj_a/put");
  assert.equal(calls[0]!.headers["authorization"], "Bearer secret");
  assert.deepEqual(calls[0]!.body, [
    { id: "evt_1", session: "trace_1", time: "2026-11-01T00:00:00.000Z", meta: { model: "m" }, body: { messages: [] }, response: { ok: true } },
    { id: "evt_2", session: "evt_2", time: "2026-11-01T00:00:01.000Z", meta: {}, body_text: "", response: { ok: false } },
  ]);
});

test("getMany decodes JSON and text bodies, treats an empty body_text as no body, and a missing project as nothing stored", async () => {
  const { fetch } = fakeFetch((call) => {
    if (call.url.includes("/v1/p/proj_missing/")) return { status: 404, body: { error: "no such project" } };
    return {
      body: {
        requests: [
          { id: "evt_1", body: { a: 1 }, response: { b: 2 } },
          null,
          { id: "evt_3", body_text: "", response: null },
          { id: "evt_4", body_text: "plain text", response_text: "not json" },
        ],
      },
    };
  });
  const store = new TranscriptStore({ url: "http://tdb.test", fetch });
  const found = await store.getMany("proj_a", ["evt_1", "evt_2", "evt_3", "evt_4"]);
  assert.deepEqual(found.get("evt_1"), { requestBody: { a: 1 }, responseBody: { b: 2 } });
  assert.equal(found.has("evt_2"), false);
  assert.deepEqual(found.get("evt_3"), { requestBody: null, responseBody: null });
  assert.deepEqual(found.get("evt_4"), { requestBody: "plain text", responseBody: "not json" });
  assert.equal((await store.getMany("proj_missing", ["evt_1"])).size, 0);
});

test("server errors throw with their status", async () => {
  const { fetch } = fakeFetch(() => ({ status: 401, body: { error: "unauthorized" } }));
  const store = new TranscriptStore({ url: "http://tdb.test", fetch });
  await assert.rejects(store.put("proj_a", []), (error: unknown) => error instanceof TranscriptStoreError && error.status === 401 && error.message === "unauthorized");
});

test("project ids TranscriptDB accepts are used as they are; others are hashed", () => {
  assert.equal(tdbProject("proj_0a1b2c"), "proj_0a1b2c");
  assert.match(tdbProject("project with spaces"), /^p_[0-9a-f]{40}$/);
  assert.match(tdbProject(".hidden"), /^p_[0-9a-f]{40}$/);
  assert.equal(tdbProject("x".repeat(129)).length, 42);
});

test("hydrateBodies fills marked rows, leaves the rest, and drops body_store from every row", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { requests: [{ id: "evt_tdb", body: { q: "hi" }, response: { a: "hello" } }] } }));
  configureTranscriptStore(new TranscriptStore({ url: "http://tdb.test", fetch }));
  const rows: Array<Record<string, unknown>> = [
    { id: "evt_tdb", request_body: null, response_body: null, body_store: BODY_STORE_TDB },
    { id: "evt_pg", request_body: { q: "pg" }, response_body: { a: "pg" }, body_store: null },
  ];
  await hydrateBodies("proj_a", rows);
  assert.deepEqual(rows, [
    { id: "evt_tdb", request_body: { q: "hi" }, response_body: { a: "hello" } },
    { id: "evt_pg", request_body: { q: "pg" }, response_body: { a: "pg" } },
  ]);
  assert.deepEqual(calls[0]!.body, { ids: ["evt_tdb"], body: true, response: true });

  const text: Array<Record<string, unknown>> = [{ id: "evt_tdb", request_body: null, response_body: null, body_store: BODY_STORE_TDB }];
  await hydrateBodies("proj_a", text, { format: "text" });
  assert.deepEqual(text, [{ id: "evt_tdb", request_body: JSON.stringify({ q: "hi" }), response_body: JSON.stringify({ a: "hello" }) }]);
});

test("hydrateBodies with skip only drops the column, and an unreachable store leaves the bodies null", async () => {
  const { fetch, calls } = fakeFetch(() => ({ status: 500, body: { error: "down" } }));
  configureTranscriptStore(new TranscriptStore({ url: "http://tdb.test", fetch }));
  const skipped: Array<Record<string, unknown>> = [{ id: "evt_tdb", request_body: null, body_store: BODY_STORE_TDB }];
  await hydrateBodies("proj_a", skipped, { skip: true });
  assert.deepEqual(skipped, [{ id: "evt_tdb", request_body: null }]);
  assert.equal(calls.length, 0);

  const rows: Array<Record<string, unknown>> = [{ id: "evt_tdb", request_body: null, response_body: null, body_store: BODY_STORE_TDB }];
  await hydrateBodies("proj_a", rows);
  assert.deepEqual(rows, [{ id: "evt_tdb", request_body: null, response_body: null }]);
});

test("without TDB_URL there is no store, and rows without a mark are left alone", async () => {
  const saved = process.env["TDB_URL"];
  delete process.env["TDB_URL"];
  try {
    configureTranscriptStore(undefined);
    const { transcriptStore } = await import("../transcript-store.js");
    assert.equal(transcriptStore(), null);
    const rows: Array<Record<string, unknown>> = [{ id: "evt_pg", request_body: { q: 1 }, body_store: null }];
    await hydrateBodies("proj_a", rows);
    assert.deepEqual(rows, [{ id: "evt_pg", request_body: { q: 1 } }]);
  } finally {
    if (saved !== undefined) process.env["TDB_URL"] = saved;
  }
});
