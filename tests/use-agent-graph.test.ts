import { expect, test } from "bun:test";
import { agentGraphFromMessage } from "../src/frontend/hooks/use-agent-graph.js";
import type { AgentGraph } from "../src/shared/agent-graph-types.js";

const g: AgentGraph = { sessionId: "s1", nodes: [], runs: [], updatedAt: 1 };

test("accepts an agent-graph mqtt message for the subscribed session", () => {
  expect(
    agentGraphFromMessage({ type: "mqtt", sessionId: "s1", subtopic: "agent-graph", data: g }, "s1"),
  ).toEqual(g);
});

test("rejects an agent-graph message for a different session", () => {
  expect(
    agentGraphFromMessage({ type: "mqtt", sessionId: "s2", subtopic: "agent-graph", data: g }, "s1"),
  ).toBeNull();
});

test("rejects a non-agent-graph subtopic for the subscribed session", () => {
  expect(
    agentGraphFromMessage({ type: "mqtt", sessionId: "s1", subtopic: "output", data: {} }, "s1"),
  ).toBeNull();
});

test("rejects a non-mqtt message", () => {
  expect(
    agentGraphFromMessage({ type: "chat_messages", sessionId: "s1", subtopic: "agent-graph", data: g }, "s1"),
  ).toBeNull();
});

test("returns null when the agent-graph envelope has no data", () => {
  expect(
    agentGraphFromMessage({ type: "mqtt", sessionId: "s1", subtopic: "agent-graph" }, "s1"),
  ).toBeNull();
});
