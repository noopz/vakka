import { beforeEach, describe, expect, test } from "bun:test";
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

let db: Database;
const SID = "11111111-1111-1111-1111-111111111111";
const SDK = "22222222-2222-2222-2222-222222222222";
const PROJECT = "/tmp/req-stop-proj";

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

beforeEach(() => {
  db = initDatabase(":memory:");
  upsertProject(db, { path: PROJECT, name: "p" });
});

describe("POST /sessions/:id/request-stop (best-effort)", () => {
  test("rejects a non-uuid session id", async () => {
    const { client } = makeFakeMqtt();
    const app = makeApp(client);
    const r = await reqJson(app, "POST", `/sessions/not-a-uuid/request-stop`, { taskId: "bg123" });
    expect(r.status).toBe(400);
  });

  test("rejects a malformed taskId", async () => {
    createSession(db, { id: SID, project_path: PROJECT, model: "opus", control_mode: "pty-spawned" });
    updateSessionSdkId(db, SID, SDK);
    updateSessionStatus(db, SID, "running");
    const { client } = makeFakeMqtt();
    const app = makeApp(client);
    const r = await reqJson(app, "POST", `/sessions/${SDK}/request-stop`, { taskId: "../etc/passwd" });
    expect(r.status).toBe(400);
  });

  test("unknown/non-live session → ok:true delivered:false (never claims stopped)", async () => {
    const { publishes, client } = makeFakeMqtt();
    const app = makeApp(client);
    const r = await reqJson(app, "POST", `/sessions/${SDK}/request-stop`, { taskId: "b0abc123" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, delivered: false });
    expect(publishes.some((p) => p.topic.endsWith("/input"))).toBe(false);
  });

  test("live pty-spawned session → delivers a TaskStop instruction to input", async () => {
    createSession(db, { id: SID, project_path: PROJECT, model: "opus", control_mode: "pty-spawned" });
    updateSessionSdkId(db, SID, SDK);
    updateSessionStatus(db, SID, "running");
    const { publishes, client } = makeFakeMqtt();
    const app = makeApp(client);
    const r = await reqJson(app, "POST", `/sessions/${SDK}/request-stop`, { taskId: "b0abc123" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, delivered: true });
    const input = publishes.find((p) => p.topic.endsWith("/input"));
    expect(input).toBeDefined();
    const payload = JSON.parse(input!.payload);
    expect(payload.text).toContain("b0abc123");
    expect(payload.text).toContain("TaskStop");
  });
});
