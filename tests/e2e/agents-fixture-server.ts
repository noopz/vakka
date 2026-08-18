// Fixture server for the Agents/Swarm e2e: serves the built public/ frontend
// (SPA fallback) + deterministic /api responses, so Playwright can drive the
// REAL components with no manager/broker. Started by the Playwright config.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// PUB is computed inside startFixtureServer (below) — this file is ALSO imported
// by the Playwright runner (for FIX_ID), whose loader doesn't define Bun's
// `import.meta.dir`, so no path work may run at module top-level.
export const FIX_ID = "44444444-4444-4444-8444-444444444444";
const CWD = "/Users/x/Sample";
const row = { sdk_session_id: FIX_ID, vakka_session_id: "vk1", cse_id: null, origin: "external", transport: "cli", status: "running", status_verb: "running", permission_pending: false, project_path: CWD, slug: "sample", cwd: CWD, cwd_basename: "Sample", pid: 1, started_at: null, last_activity: new Date(0).toISOString(), cost_usd: 0 };
const nd = (o: any) => ({ id: o.id, kind: o.kind ?? "agent", parentId: o.parentId ?? null, runId: o.runId ?? null, title: o.title ?? o.id, status: o.status ?? "completed", agentType: o.at ?? null, model: o.m ?? null, tokens: o.tok ?? null, toolUses: o.tl ?? 8, startedAt: o.s ?? null, durationMs: o.d ?? 90000, lastActivityMs: o.la ?? null, phaseIndex: o.p ?? null, summary: o.sum ?? null });
const phases = [{ index: 0, title: "Sweep", detail: "" }, { index: 1, title: "Verify", detail: "" }, { index: 2, title: "Synthesize", detail: "" }];
const ag = (id: string, run: string, p: number, st: string, extra: any = {}) => nd({ id, kind: "agent", parentId: extra.parent ?? run, runId: run, title: `${["Sweep", "Verify", "Synth"][p]}: ${id}`, status: st, m: extra.m, tok: extra.tok, s: extra.s ?? p * 100000, d: extra.d, p, sum: extra.sum });
const graph = { sessionId: FIX_ID, updatedAt: 1, runs: [
  { runId: "wf_old-001", status: "completed", currentPhaseIndex: null, iterations: {}, phases },
  { runId: "wf_live-002", status: "running", currentPhaseIndex: 1, iterations: { 1: 2 }, phases },
], nodes: [
  nd({ id: FIX_ID, kind: "session", title: "session — Sample", status: "running" }),
  nd({ id: "wf_old-001", kind: "workflow", parentId: FIX_ID, runId: "wf_old-001", title: "review · run 1", status: "completed" }),
  ag("old-sweep", "wf_old-001", 0, "completed", { m: "haiku", tok: 9000 }),
  nd({ id: "wf_live-002", kind: "workflow", parentId: FIX_ID, runId: "wf_live-002", title: "review · run 2", status: "running" }),
  ag("pty-lock", "wf_live-002", 1, "running", { m: "opus", tok: 41000, d: null, sum: "stress rerun-each=20" }),
  ag("nested-probe", "wf_live-002", 1, "completed", { m: "haiku", tok: 6000, parent: "pty-lock" }),
  ag("handshake", "wf_live-002", 1, "failed", { m: "opus", tok: 58000, sum: "Bash timed out — deadlock" }),
  nd({ id: "bkt7x9", kind: "bash", parentId: FIX_ID, title: "bun test --watch", status: "running" }),
] };
export function startFixtureServer(port = 8791) {
  const PUB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public");
  return Bun.serve({ port, async fetch(req) {
    const p = new URL(req.url).pathname;
    const J = (x: any) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
    if (p === "/api/live") return J([row]);
    if (p === "/api/sessions" || p === "/api/projects") return J([]);
    if (p.endsWith("/agent-graph")) return J(graph);
    if (p.endsWith("/summary")) return J({ hasRun: true, phase: [2, 3], running: 2, failed: 1, tokens: 114000 });
    if (p.includes("/subagents/")) return J({ messages: [{ kind: "user", id: "u", text: "Verify pty-lock.", timestamp: 0 }, { kind: "assistant", id: "a", text: "Running.", timestamp: 0 }] });
    if (p.includes("/request-stop")) return J({ ok: true, delivered: true });
    if (p.startsWith("/api/")) return J([]);
    const f = Bun.file(join(PUB, p === "/" ? "/index.html" : p));
    if (await f.exists()) return new Response(f);
    return new Response(Bun.file(join(PUB, "index.html")));
  } });
}
if (import.meta.main) { startFixtureServer(Number(process.env.PORT ?? 8791)); console.log("fixture up"); }
