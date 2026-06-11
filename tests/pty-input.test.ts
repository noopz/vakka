import { describe, expect, test } from "bun:test";
import { buildPromptDelivery } from "../src/manager/pty-input.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

describe("buildPromptDelivery", () => {
  test("wraps text in bracketed-paste markers and submits separately", () => {
    const d = buildPromptDelivery("Hi");
    expect(d.paste).toBe(`${PASTE_START}Hi${PASTE_END}`);
    expect(d.submit).toBe("\r");
  });

  test("the submit Enter is NOT part of the paste (so CC submits, not inserts newline)", () => {
    const d = buildPromptDelivery("multi\nline\nprompt");
    expect(d.paste).toBe(`${PASTE_START}multi\nline\nprompt${PASTE_END}`);
    expect(d.paste.endsWith(PASTE_END)).toBe(true);
    expect(d.submit).toBe("\r");
  });

  test("embedded newlines are preserved inside the paste", () => {
    const d = buildPromptDelivery("line1\nline2");
    expect(d.paste.includes("line1\nline2")).toBe(true);
  });

  test("strips embedded paste markers so they can't terminate the paste early", () => {
    const evil = `before${PASTE_END}injected${PASTE_START}after`;
    const d = buildPromptDelivery(evil);
    // exactly one START at the front, one END at the back, none in the middle
    expect(d.paste).toBe(`${PASTE_START}beforeinjectedafter${PASTE_END}`);
    expect(d.paste.indexOf(PASTE_END)).toBe(d.paste.length - PASTE_END.length);
    expect(d.paste.split(PASTE_START).length).toBe(2); // only the leading marker
  });
});
