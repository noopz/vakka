import { expect, test } from "bun:test";
import { stalenessLabel } from "../src/frontend/components/agent-inspector.js";

const NOW = 1_000_000;

test("stalenessLabel returns null when lastActivityMs is null", () => {
  expect(stalenessLabel(null, NOW)).toBeNull();
});

test("stalenessLabel reports recent activity (<=30s) as not stale", () => {
  expect(stalenessLabel(NOW - 5_000, NOW)).toEqual({
    text: "last activity 5s ago",
    stale: false,
  });
  // exactly at the 30s boundary is still "last activity" (not yet stale).
  expect(stalenessLabel(NOW - 30_000, NOW)).toEqual({
    text: "last activity 30s ago",
    stale: false,
  });
});

test("stalenessLabel flags >30s of silence as stale", () => {
  expect(stalenessLabel(NOW - 45_000, NOW)).toEqual({
    text: "no activity for 45s",
    stale: true,
  });
});

test("stalenessLabel clamps a future mtime to 0s (no negative ages)", () => {
  expect(stalenessLabel(NOW + 5_000, NOW)).toEqual({
    text: "last activity 0s ago",
    stale: false,
  });
});
