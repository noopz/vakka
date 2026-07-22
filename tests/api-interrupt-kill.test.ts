// Interrupt/Kill must report `delivered` honestly: they may only claim success
// when something could actually receive the command. Regression guard for the
// false-`{ok:true}` gap the full-stack live run surfaced — the inspector shows
// "not delivered" off this flag, so a wrong value re-introduces a fake success.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import express from "express";
import type { Database } from "bun:sqlite";
import { initDatabase } from "../src/db/schema.js";
import {
  createSession,
  updateSessionStatus,
  updateSessionSdkId,
  upsertProject,
} from "../src/db/queries.js";
import { createApiRouter } from "../src/web/api.js";
import { _setManagerOnlineForTest } from "../src/web/websocket.js";

let db: Database;
const SID = "11111111-1111-1111-1111-111111111111";
const SDK = "22222222-2222-2222-2222-222222222222";
const PROJECT = "/tmp/interrupt-kill-proj";

interface Pub {
  topic: string;
  payload: string;
}

function makeFakeMqtt(): { publishes: Pub[]; client: any } {
  const publishes: Pub[] = [];
  const client = {
    publish(topic: string, payload: string | Buffer) {
      publishes.push({ topic, payload: typeof payload === "string" ? payload : payload.toString() });
    },
    subscribe(_t: string | string[], cb?: (err: Error | null) => void) {
      cb?.(null);
    },
    unsubscribe() {},
    on() {
      return client;
    },
    removeListener() {
      return client;
    },
  };
  return { publishes, client };
}

function makeApp(mqttClient: any) {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use(createApiRouter(db, mqttClient));
  return app;
}

async function reqJson(app: express.Express, method: "GET" | "POST", path: string, body?: any) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const server = (app as any).listen(0, async () => {
      try {
        const port = (server.address() as any).port;
        const fres = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await fres.text();
        let parsed: any = null;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        server.close();
        resolve({ status: fres.status, body: parsed });
      } catch (e) {
        server.close();
        reject(e);
      }
    });
  });
}

function liveSession() {
  createSession(db, { id: SID, project_path: PROJECT, model: "opus", control_mode: "pty-spawned" });
  updateSessionSdkId(db, SID, SDK);
  updateSessionStatus(db, SID, "running");
}

beforeEach(() => {
  db = initDatabase(":memory:");
  upsertProject(db, { path: PROJECT, name: "p" });
  _setManagerOnlineForTest("up");
});

afterAll(() => {
  _setManagerOnlineForTest("down");
});

describe("POST /sessions/:id/interrupt (honest delivery)", () => {
  test("manager offline → 503 (never a silent ok)", async () => {
    _setManagerOnlineForTest("down");
    const { client } = makeFakeMqtt();
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SDK}/interrupt`);
    expect(r.status).toBe(503);
  });

  test("unknown session → ok:true delivered:false, no publish", async () => {
    const { publishes, client } = makeFakeMqtt();
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SDK}/interrupt`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, delivered: false });
    expect(publishes.some((p) => p.topic.endsWith("/interrupt"))).toBe(false);
  });

  test("completed (non-live) session → delivered:false, no publish", async () => {
    liveSession();
    updateSessionStatus(db, SID, "completed");
    const { publishes, client } = makeFakeMqtt();
    // Resolve via SDK id (inspector path).
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SDK}/interrupt`);
    expect(r.body).toEqual({ ok: true, delivered: false });
    expect(publishes.some((p) => p.topic.endsWith("/interrupt"))).toBe(false);
  });

  test("live session (resolved by SDK id) → delivered:true, publishes to the DB-id interrupt topic", async () => {
    liveSession();
    const { publishes, client } = makeFakeMqtt();
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SDK}/interrupt`);
    expect(r.body).toEqual({ ok: true, delivered: true });
    const pub = publishes.find((p) => p.topic.endsWith("/interrupt"));
    expect(pub).toBeDefined();
    // Must target the DB primary key, not the raw SDK id (the manager keys on it).
    expect(pub!.topic).toContain(SID);
  });
});

describe("POST /sessions/:id/kill (honest delivery)", () => {
  test("unknown session → delivered:false, no kill command published", async () => {
    const { publishes, client } = makeFakeMqtt();
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SDK}/kill`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, delivered: false });
    expect(publishes.some((p) => p.topic.includes("kill"))).toBe(false);
  });

  test("known session → delivered:true + commandId, publishes kill for the DB id", async () => {
    liveSession();
    const { publishes, client } = makeFakeMqtt();
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SDK}/kill`);
    expect(r.body.ok).toBe(true);
    expect(r.body.delivered).toBe(true);
    expect(typeof r.body.commandId).toBe("string");
    const pub = publishes.find((p) => p.topic.includes("kill"));
    expect(pub).toBeDefined();
    expect(JSON.parse(pub!.payload).sessionId).toBe(SID);
  });

  test("known but non-live session is still killable (reap) → delivered:true", async () => {
    liveSession();
    updateSessionStatus(db, SID, "starting");
    const { publishes, client } = makeFakeMqtt();
    const r = await reqJson(makeApp(client), "POST", `/sessions/${SID}/kill`);
    expect(r.body.delivered).toBe(true);
    expect(publishes.some((p) => p.topic.includes("kill"))).toBe(true);
  });
});
