import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _watcherCount,
  attachPublishingWatcher,
  attachWatcher,
  detachWatcher,
} from "../src/manager/agent-graph-watcher.js";
import type { AgentGraph } from "../src/shared/agent-graph-types.js";

const KEY = "-Users-test-proj";
const AGENT_RECORD = '{"type":"user","message":{"role":"user","content":"t"}}\n';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Temp roots created per test; cleaned in afterEach so no watchers/timers or
// temp dirs leak into sibling test files (the registry is module-global).
const roots: string[] = [];
function tempRoot(): string {
  const r = mkdtempSync(join(tmpdir(), "vakka-agw-"));
  roots.push(r);
  return r;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("agent-graph-watcher", () => {
  test("emits a rebuilt graph on artifact change, stops after detach", async () => {
    const root = tempRoot();
    const S = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });

    const graphs: AgentGraph[] = [];
    attachWatcher(S, KEY, {
      projectsRoot: root,
      liveSessionIds: () => new Set([S]),
      debounceMs: 20,
      pollMs: 40,
      onGraph: (g) => graphs.push(g),
    });

    writeFileSync(join(sd, "agent-a1.jsonl"), AGENT_RECORD);
    await wait(200);
    expect(graphs.at(-1)?.nodes.some((n) => n.id === "a1")).toBe(true);

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0);

    const n = graphs.length;
    writeFileSync(join(sd, "agent-a2.jsonl"), AGENT_RECORD);
    await wait(150);
    expect(graphs.length).toBe(n); // no callbacks after detach
  });

  test("attachWatcher is ref-counted (idempotent per session)", async () => {
    const root = tempRoot();
    const S = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";
    mkdirSync(join(root, KEY, S, "subagents"), { recursive: true });

    const opts = {
      projectsRoot: root,
      liveSessionIds: () => new Set([S]),
      debounceMs: 20,
      pollMs: 1000,
      onGraph: () => {},
    };
    attachWatcher(S, KEY, opts);
    attachWatcher(S, KEY, opts);
    expect(_watcherCount()).toBe(1); // one entry, two refs

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(1); // still one subscriber → alive
    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0); // last subscriber left → torn down
  });

  test("does not throw when the session dir is absent; the poll catches later changes", async () => {
    const root = tempRoot();
    const S = "cccccccc-3333-4ccc-8ccc-cccccccccccc";
    const sd = join(root, KEY, S, "subagents"); // deliberately not created yet

    const graphs: AgentGraph[] = [];
    expect(() =>
      attachWatcher(S, KEY, {
        projectsRoot: root,
        liveSessionIds: () => new Set([S]),
        debounceMs: 20,
        pollMs: 40,
        onGraph: (g) => graphs.push(g),
      }),
    ).not.toThrow(); // fs.watch on a missing dir must NOT throw (ENOENT → poll)

    // Materialize the artifacts AFTER attach: fs.watch was skipped, so only the
    // safety poll can surface this change.
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, "agent-c1.jsonl"), AGENT_RECORD);
    await wait(250);
    expect(graphs.at(-1)?.nodes.some((n) => n.id === "c1")).toBe(true);

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0);
  });

  test("attachPublishingWatcher publishes a parseable AgentGraph to the agent-graph topic on change", async () => {
    const root = tempRoot();
    const S = "eeeeeeee-5555-4eee-8eee-eeeeeeeeeeee";
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });

    const published: { topic: string; payload: string }[] = [];
    const fakeMqtt = {
      publish: (topic: string, payload: string) => {
        published.push({ topic, payload });
      },
    };

    // topicSessionId === session here (they coincide for pty/external sessions;
    // the web wiring passes them separately for sdk-wrapper sessions).
    attachPublishingWatcher(fakeMqtt, S, S, KEY, {
      projectsRoot: root,
      liveSessionIds: () => new Set([S]),
      debounceMs: 20,
      pollMs: 40,
    });

    writeFileSync(join(sd, "agent-e1.jsonl"), AGENT_RECORD);
    await wait(200);

    // The first publish is the initial (empty) snapshot fired on attach; the
    // artifact write triggers a later publish carrying the new node.
    const hits = published.filter((p) => p.topic === `vakka/sessions/${S}/agent-graph`);
    expect(hits.length).toBeGreaterThan(0);
    const graph = JSON.parse(hits.at(-1)!.payload) as AgentGraph;
    expect(graph.nodes.some((n) => n.id === "e1")).toBe(true);

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0);
  });

  test("re-evaluates liveSessionIds each rebuild → a dying session stops reporting running", async () => {
    const root = tempRoot();
    const S = "ffffffff-6666-4fff-8fff-ffffffffffff";
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, "agent-f1.jsonl"), AGENT_RECORD);

    let live = true; // flipped to false mid-flight to simulate the session dying
    const graphs: AgentGraph[] = [];
    attachWatcher(S, KEY, {
      projectsRoot: root,
      liveSessionIds: () => (live ? new Set([S]) : new Set()),
      debounceMs: 20,
      pollMs: 30,
      onGraph: (g) => graphs.push(g),
    });

    await wait(120);
    expect(graphs.at(-1)?.nodes.find((n) => n.id === S)?.status).toBe("running");

    live = false; // session died — the getter must reflect it on the next poll
    await wait(120);
    expect(graphs.at(-1)?.nodes.find((n) => n.id === S)?.status).toBe("completed");

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0);
  });

  test("stamps a non-zero updatedAt on pushed graphs", async () => {
    const root = tempRoot();
    const S = "99999999-7777-4999-8999-999999999999";
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, "agent-g1.jsonl"), AGENT_RECORD);

    const graphs: AgentGraph[] = [];
    attachWatcher(S, KEY, {
      projectsRoot: root,
      liveSessionIds: () => new Set([S]),
      debounceMs: 20,
      pollMs: 40,
      onGraph: (g) => graphs.push(g),
    });
    await wait(120);
    expect(graphs.length).toBeGreaterThan(0);
    expect(graphs.at(-1)!.updatedAt).toBeGreaterThan(0);

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0);
  });

  test("de-duplicates emits when the graph does not materially change", async () => {
    const root = tempRoot();
    const S = "dddddddd-4444-4ddd-8ddd-dddddddddddd";
    const sd = join(root, KEY, S, "subagents");
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, "agent-d1.jsonl"), AGENT_RECORD);

    const graphs: AgentGraph[] = [];
    attachWatcher(S, KEY, {
      projectsRoot: root,
      liveSessionIds: () => new Set([S]),
      debounceMs: 20,
      pollMs: 30,
      onGraph: (g) => graphs.push(g),
    });

    // Many poll cycles pass with no on-disk change → the hash guard must keep
    // onGraph from being spammed. Exactly the initial emit survives.
    await wait(200);
    expect(graphs.length).toBe(1);

    detachWatcher(S, KEY);
    expect(_watcherCount()).toBe(0);
  });
});
