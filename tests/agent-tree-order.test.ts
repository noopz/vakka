import { expect, test } from "bun:test";
import {
  buildTreeOrder,
  childrenOf,
} from "../src/frontend/components/agent-tree.js";
import type {
  AgentGraph,
  AgentGraphNode,
} from "../src/shared/agent-graph-types.js";

function node(
  id: string,
  parentId: string | null,
  extra: Partial<AgentGraphNode> = {},
): AgentGraphNode {
  return {
    id,
    kind: "agent",
    parentId,
    runId: null,
    title: id,
    status: "running",
    agentType: null,
    model: null,
    tokens: null,
    toolUses: null,
    startedAt: null,
    durationMs: null,
    lastActivityMs: null,
    phaseIndex: null,
    summary: null,
    ...extra,
  };
}

function graph(nodes: AgentGraphNode[]): AgentGraph {
  return { sessionId: "s1", nodes, runs: [], updatedAt: 1 };
}

test("childrenOf returns direct children in server order", () => {
  const nodes = [node("a", null), node("b", "a"), node("c", "a")];
  expect(childrenOf(nodes, "a").map((n) => n.id)).toEqual(["b", "c"]);
  expect(childrenOf(nodes, null).map((n) => n.id)).toEqual(["a"]);
});

test("buildTreeOrder nests by parentId depth-first, preserving order", () => {
  // root(a) -> [b -> [d], c]; root(e)
  const nodes = [
    node("a", null),
    node("b", "a"),
    node("d", "b"),
    node("c", "a"),
    node("e", null),
  ];
  const rows = buildTreeOrder(graph(nodes));
  expect(rows.map((r) => `${r.node.id}:${r.depth}`)).toEqual([
    "a:0",
    "b:1",
    "d:2",
    "c:1",
    "e:0",
  ]);
});

test("buildTreeOrder preserves server ordering (failure-first) among roots", () => {
  // The server pins failed roots first; buildTreeOrder must not reorder them.
  const nodes = [
    node("failed-root", null, { status: "failed" }),
    node("ok-root", null, { status: "completed" }),
  ];
  const rows = buildTreeOrder(graph(nodes));
  expect(rows.map((r) => r.node.id)).toEqual(["failed-root", "ok-root"]);
});

test("buildTreeOrder surfaces orphans (missing parent) at depth 0", () => {
  const nodes = [node("a", null), node("orphan", "ghost")];
  const rows = buildTreeOrder(graph(nodes));
  expect(rows.map((r) => `${r.node.id}:${r.depth}`)).toEqual([
    "a:0",
    "orphan:0",
  ]);
});

test("buildTreeOrder does not drop nodes in a parent cycle", () => {
  const nodes = [node("x", "y"), node("y", "x")];
  const rows = buildTreeOrder(graph(nodes));
  expect(rows.map((r) => r.node.id).sort()).toEqual(["x", "y"]);
});
