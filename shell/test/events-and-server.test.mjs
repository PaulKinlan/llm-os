import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmos-test-ext-"));
process.env.LLMOS_DATA_DIR = dataDir;
process.env.LLMOS_FAKE_LLM = "1";
process.env.LLMOS_DRY_RUN = "1";

const { validateInput } = await import("../lib/validate.mjs");
const { audit } = await import("../lib/audit.mjs");
const events = await import("../lib/events.mjs");
const shellRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

after(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

function fakeSseResponse() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writeHead = (status, headers) => {
    res.status = status;
    res.headers = headers;
  };
  res.write = (chunk) => {
    res.chunks.push(chunk);
  };
  return res;
}

function lastEvent(res) {
  const dataLines = res.chunks.filter((c) => c.startsWith("data: "));
  assert.ok(dataLines.length > 0, "expected at least one SSE data event");
  return JSON.parse(dataLines.at(-1).slice("data: ".length));
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function rawRequest({ port, method = "GET", reqPath = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test("validateInput checks non-objects, integers, non-finite numbers, string lengths, and arrays", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "integer" },
      ratio: { type: "number" },
      slug: { type: "string", minLength: 2, maxLength: 6 },
      tags: { type: "array", items: { type: "string" } },
    },
    additionalProperties: false,
  };
  assert.match(validateInput(schema, null), /must be an object/);
  assert.match(validateInput(schema, []), /must be an object/);
  assert.match(validateInput(schema, { count: 1.5 }), /must be integer/);
  assert.match(validateInput(schema, { ratio: Number.NaN }), /must be number/);
  assert.match(validateInput(schema, { ratio: Number.POSITIVE_INFINITY }), /must be number/);
  assert.match(validateInput(schema, { slug: "a" }), /too short/);
  assert.match(validateInput(schema, { slug: "toolong" }), /too long/);
  assert.match(validateInput(schema, { tags: ["ok", 42] }), /array of string/);
  assert.equal(validateInput(schema, { count: 2, ratio: 0.5, slug: "demo", tags: ["a", "b"] }), null);
});

test("audit appends structured JSONL entries with timestamps", async () => {
  await audit({ caller: "test", tool: "system_info", ok: true });
  const raw = await fs.readFile(path.join(dataDir, "audit.jsonl"), "utf8");
  const rows = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.at(-1).caller, "test");
  assert.equal(rows.at(-1).tool, "system_info");
  assert.equal(rows.at(-1).ok, true);
  assert.match(rows.at(-1).at, /^\d{4}-\d{2}-\d{2}T/);
});

test("events RPC round-trip, rejection, abort, timeout, and disconnect fail closed", async () => {
  await assert.rejects(events.request("confirm", { prompt: "x" }), /not connected/);

  const res = fakeSseResponse();
  events.addClient(res);
  assert.equal(events.clientCount(), 1);
  assert.equal(res.status, 200);

  // Successful answer
  const okPromise = events.request("confirm", { prompt: "allow?" }, { timeoutMs: 1000 });
  const okEv = lastEvent(res);
  assert.equal(okEv.type, "confirm");
  assert.equal(events.answer(okEv.rpcId, { result: true }), true);
  assert.equal(await okPromise, true);
  assert.equal(events.answer(okEv.rpcId, { result: false }), false);

  // Error answer
  const errPromise = events.request("confirm", { prompt: "deny?" }, { timeoutMs: 1000 });
  const errEv = lastEvent(res);
  assert.equal(events.answer(errEv.rpcId, { error: "denied" }), true);
  await assert.rejects(errPromise, /denied/);

  // AbortSignal cancellation
  const ac = new AbortController();
  const abortPromise = events.request("confirm", { prompt: "abort?" }, { timeoutMs: 5000, signal: ac.signal });
  ac.abort();
  await assert.rejects(abortPromise, /cancelled/);
  assert.equal(lastEvent(res).type, "rpc_cancel");

  // Timeout cancellation
  await assert.rejects(events.request("confirm", { prompt: "slow?" }, { timeoutMs: 20 }), /timed out/);
  assert.equal(lastEvent(res).type, "rpc_cancel");

  // Disconnect fails pending requests closed
  const pendingPromise = events.request("confirm", { prompt: "drop?" }, { timeoutMs: 5000 });
  res.emit("close");
  assert.equal(events.clientCount(), 0);
  await assert.rejects(pendingPromise, /disconnected/);
});

test("shell HTTP server enforces Host/Origin guards, project CRUD, and static path boundaries", async () => {
  const port = await freePort();
  const srvData = await fs.mkdtemp(path.join(os.tmpdir(), "llmos-srv-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: shellRoot,
    env: {
      ...process.env,
      PORT: String(port),
      LLMOS_DATA_DIR: srvData,
      LLMOS_FAKE_LLM: "1",
      LLMOS_DRY_RUN: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server start timeout: ${stderr}`)), 5000);
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("llmos shell listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early (${code}): ${stderr}`));
      });
    });

    // DNS rebinding guard: unexpected Host rejected
    const badHost = await rawRequest({ port, reqPath: "/api/state", headers: { host: "evil.example:8800" } });
    assert.equal(badHost.status, 403);

    // CSRF guard: cross-origin Origin on POST rejected
    const badOrigin = await rawRequest({
      port,
      method: "POST",
      reqPath: "/api/projects",
      headers: { host: `127.0.0.1:${port}`, origin: "http://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ title: "Nope" }),
    });
    assert.equal(badOrigin.status, 403);

    // Valid state request
    const stateRes = await rawRequest({ port, reqPath: "/api/state", headers: { host: `127.0.0.1:${port}` } });
    assert.equal(stateRes.status, 200);
    const state = JSON.parse(stateRes.body);
    assert.equal(state.hasKey, true);
    assert.equal(state.dryRun, true);

    // Project create -> fetch -> delete
    const created = await rawRequest({
      port,
      method: "POST",
      reqPath: "/api/projects",
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "CI Check" }),
    });
    assert.equal(created.status, 200);
    const proj = JSON.parse(created.body);
    assert.equal(proj.title, "CI Check");

    const fetched = await rawRequest({ port, reqPath: `/api/projects/${proj.id}`, headers: { host: `127.0.0.1:${port}` } });
    assert.equal(fetched.status, 200);
    assert.equal(JSON.parse(fetched.body).id, proj.id);

    const deleted = await rawRequest({
      port,
      method: "DELETE",
      reqPath: `/api/projects/${proj.id}`,
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(deleted.status, 200);
    assert.equal(JSON.parse(deleted.body).ok, true);

    // Static serving & traversal rejection
    const indexRes = await rawRequest({ port, reqPath: "/", headers: { host: `127.0.0.1:${port}` } });
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers["content-type"], /text\/html/);

    const traversal = await rawRequest({ port, reqPath: "/../package.json", headers: { host: `127.0.0.1:${port}` } });
    assert.equal(traversal.status, 404);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 1000))]);
    await fs.rm(srvData, { recursive: true, force: true });
  }
});
