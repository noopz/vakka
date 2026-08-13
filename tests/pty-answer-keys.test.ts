import { describe, expect, test } from "bun:test";
import { answerToKeys } from "../src/agent/pty-answer-keys.js";

describe("answerToKeys", () => {
  test("single-select: pick 2nd option = one down + enter (S5b-proven)", () => {
    const keys = answerToKeys({ kind: "select", options: ["Red", "Green", "Blue"], chosenIndex: 1 });
    expect(keys).toEqual(["\x1b[B", "\r"]);
  });

  test("single-select: pick 1st option = just enter (cursor starts at top)", () => {
    const keys = answerToKeys({ kind: "select", options: ["Red", "Green"], chosenIndex: 0 });
    expect(keys).toEqual(["\r"]);
  });

  test("multi-select: toggle indices 0 and 2 then confirm", () => {
    const keys = answerToKeys({ kind: "multiselect", options: ["a", "b", "c"], chosenIndexes: [0, 2] });
    // start at 0: space (toggle a), down, down, space (toggle c), enter
    expect(keys).toEqual([" ", "\x1b[B", "\x1b[B", " ", "\r"]);
  });

  test("other/free-text: type the text then enter", () => {
    const keys = answerToKeys({ kind: "text", text: "purple" });
    expect(keys).toEqual(["purple", "\r"]);
  });

  test("plan accept = enter; reject = escape", () => {
    expect(answerToKeys({ kind: "plan", accept: true })).toEqual(["\r"]);
    expect(answerToKeys({ kind: "plan", accept: false })).toEqual(["\x1b"]);
  });

  test("permission allow = enter (cursor on default Yes); deny = escape (cancel)", () => {
    expect(answerToKeys({ kind: "permission", allow: true })).toEqual(["\r"]);
    expect(answerToKeys({ kind: "permission", allow: false })).toEqual(["\x1b"]);
  });

  // Regression guard for the 2.1.224 drift: the dialog gained a middle option
  //   ❯1. Yes / 2. Yes, allow all edits during this session / 3. No
  // so the old positional deny ([DOWN, ENTER]) selected option 2 — approving the
  // call AND granting a session-wide blanket approval. Any deny that submits a
  // selection is one dialog-layout change away from landing on a "Yes" variant,
  // so assert the shape, not just today's bytes.
  test("permission deny never submits a selection (positional deny fails unsafe)", () => {
    const deny = answerToKeys({ kind: "permission", allow: false });
    expect(deny).not.toContain("\r"); // never confirms whatever row the cursor is on
    expect(deny).not.toContain("\x1b[B"); // never navigates by option position
    expect(deny).toEqual(["\x1b"]);
  });

  test("throws on chosenIndex out of range", () => {
    expect(() => answerToKeys({ kind: "select", options: ["x"], chosenIndex: 5 })).toThrow();
  });

  test("multi-select: single non-leading index navigates then toggles", () => {
    expect(answerToKeys({ kind: "multiselect", options: ["a", "b", "c"], chosenIndexes: [1] }))
      .toEqual(["\x1b[B", " ", "\r"]);
  });

  test("multi-select: first index only toggles, no navigation", () => {
    expect(answerToKeys({ kind: "multiselect", options: ["a", "b", "c"], chosenIndexes: [0] }))
      .toEqual([" ", "\r"]);
  });

  test("multi-select: throws on out-of-range index", () => {
    expect(() => answerToKeys({ kind: "multiselect", options: ["a", "b"], chosenIndexes: [5] })).toThrow();
  });
});
