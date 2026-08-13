import { describe, expect, test } from "bun:test";
import { cardAnswerToKeystrokes } from "../src/manager/pty-spawn.js";

describe("cardAnswerToKeystrokes", () => {
  test("single-select: maps chosen label to option-index keystrokes", () => {
    const card = {
      kind: "question",
      payload: {
        questions: [{ options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }] }],
      },
    };
    expect(cardAnswerToKeystrokes(card, { answer: "Green" })).toBe("\x1b[B\r"); // down once + enter (S5b-proven)
  });
  test("single-select: first option = just enter", () => {
    const card = {
      kind: "question",
      payload: { questions: [{ options: [{ label: "Red" }, { label: "Green" }] }] },
    };
    expect(cardAnswerToKeystrokes(card, { answer: "Red" })).toBe("\r");
  });
  test("multi-select: array answer maps to toggles", () => {
    const card = {
      kind: "question",
      payload: { questions: [{ options: [{ label: "a" }, { label: "b" }, { label: "c" }] }] },
    };
    expect(cardAnswerToKeystrokes(card, { answer: ["a", "c"] })).toBe(" \x1b[B\x1b[B \r");
  });
  test("free-text answer not in options → typed text", () => {
    const card = { kind: "question", payload: { questions: [{ options: [{ label: "Red" }] }] } };
    expect(cardAnswerToKeystrokes(card, { answer: "purple" })).toBe("purple\r");
  });
  test("plan_proposal allow → enter, deny → escape", () => {
    const card = { kind: "plan_proposal", payload: { plan: "x" } };
    expect(cardAnswerToKeystrokes(card, { decision: "allow" })).toBe("\r");
    expect(cardAnswerToKeystrokes(card, { decision: "deny" })).toBe("\x1b");
  });
  test("permission_request allow → enter, deny → escape (cancel, never a selection)", () => {
    const card = { kind: "permission_request", payload: {} };
    expect(cardAnswerToKeystrokes(card, { decision: "allow" })).toBe("\r");
    expect(cardAnswerToKeystrokes(card, { decision: "deny" })).toBe("\x1b");
    // deny_always is still a denial — it must not confirm a row either.
    expect(cardAnswerToKeystrokes(card, { decision: "deny_always" })).toBe("\x1b");
  });
  test("unmappable (no matching option, no text) → null", () => {
    const card = { kind: "question", payload: { questions: [{ options: [{ label: "Red" }] }] } };
    expect(cardAnswerToKeystrokes(card, { answer: [] })).toBeNull();
  });
  test("multi-question AskUserQuestion → null (v1 limitation, not partially injected)", () => {
    const card = { kind: "question", payload: { questions: [
      { options: [{ label: "Red" }, { label: "Green" }] },
      { options: [{ label: "Yes" }, { label: "No" }] },
    ] } };
    expect(cardAnswerToKeystrokes(card, { answer: "Red" })).toBeNull();
  });
});
