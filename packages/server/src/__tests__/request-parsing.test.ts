import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { configureRequestParsing, ingestRateLimit } from "../request-parsing.js";

test("the ingest limit defaults to 1000 a minute and reads COSTKEY_INGEST_RATE_LIMIT", () => {
  assert.equal(ingestRateLimit({}), 1000);
  assert.equal(ingestRateLimit({ COSTKEY_INGEST_RATE_LIMIT: "5000" }), 5000);
  assert.equal(ingestRateLimit({ COSTKEY_INGEST_RATE_LIMIT: "0" }), 1000);
  assert.equal(ingestRateLimit({ COSTKEY_INGEST_RATE_LIMIT: "-3" }), 1000);
  assert.equal(ingestRateLimit({ COSTKEY_INGEST_RATE_LIMIT: "lots" }), 1000);
});

async function postEvents(times: number): Promise<number[]> {
  const app = express();
  configureRequestParsing(app);
  app.post("/api/v1/events", (_req, res) => { res.status(202).json({ ok: true }); });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/events`;
    const statuses: number[] = [];
    for (let i = 0; i < times; i += 1) {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      await response.arrayBuffer();
      statuses.push(response.status);
    }
    return statuses;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("one address can send a burst of SDK uploads", async () => {
  const previous = process.env["COSTKEY_INGEST_RATE_LIMIT"];
  delete process.env["COSTKEY_INGEST_RATE_LIMIT"];
  try {
    // 60 a minute used to be the ceiling for each address, and so for every client behind one proxy.
    const statuses = await postEvents(150);
    assert.deepEqual([...new Set(statuses)], [202]);
  } finally {
    if (previous === undefined) delete process.env["COSTKEY_INGEST_RATE_LIMIT"];
    else process.env["COSTKEY_INGEST_RATE_LIMIT"] = previous;
  }
});

test("uploads past COSTKEY_INGEST_RATE_LIMIT get 429 before the body is read", async () => {
  const previous = process.env["COSTKEY_INGEST_RATE_LIMIT"];
  process.env["COSTKEY_INGEST_RATE_LIMIT"] = "3";
  try {
    assert.deepEqual(await postEvents(5), [202, 202, 202, 429, 429]);
  } finally {
    if (previous === undefined) delete process.env["COSTKEY_INGEST_RATE_LIMIT"];
    else process.env["COSTKEY_INGEST_RATE_LIMIT"] = previous;
  }
});
