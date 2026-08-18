import { describe, expect, test } from "bun:test";
import { parseAnsi, stripAnsi } from "../src/frontend/utils/ansi.js";

describe("stripAnsi", () => {
  test("removes SGR color codes", () => {
    expect(stripAnsi("\x1b[1;34mdir\x1b[0m file")).toBe("dir file");
  });
  test("removes OSC hyperlink sequences", () => {
    expect(stripAnsi("a\x1b]8;;file:///x\x07link\x1b]8;;\x07b")).toBe("alinkb");
  });
  test("removes cursor/erase CSI", () => {
    expect(stripAnsi("x\x1b[2J\x1b[Ky")).toBe("xy");
  });
  test("plain text unchanged", () => {
    expect(stripAnsi("hello world")).toBe("hello world");
  });
});

describe("parseAnsi", () => {
  test("plain text → one segment, no styling", () => {
    const segs = parseAnsi("hello");
    expect(segs).toEqual([{ text: "hello" }]);
  });

  test("a colored word yields a segment carrying the fg color", () => {
    // 34 = blue
    const segs = parseAnsi("\x1b[34mblue\x1b[0m");
    expect(segs.length).toBe(1);
    expect(segs[0].text).toBe("blue");
    expect(segs[0].fg).toBe("blue");
  });

  test("reset clears styling for following text", () => {
    const segs = parseAnsi("\x1b[31mred\x1b[0m plain");
    expect(segs[0]).toEqual({ text: "red", fg: "red" });
    // after reset, subsequent text has no fg
    const plain = segs.find((s) => s.text.includes("plain"));
    expect(plain?.fg).toBeUndefined();
  });

  test("bold and dim attributes are captured", () => {
    expect(parseAnsi("\x1b[1mB\x1b[0m")[0]).toMatchObject({ text: "B", bold: true });
    expect(parseAnsi("\x1b[2mD\x1b[0m")[0]).toMatchObject({ text: "D", dim: true });
  });

  test("compound SGR (bold + green) on one segment", () => {
    const seg = parseAnsi("\x1b[1;32mok\x1b[0m")[0];
    expect(seg).toMatchObject({ text: "ok", fg: "green", bold: true });
  });

  test("bright color (90-97) maps to the same named color", () => {
    expect(parseAnsi("\x1b[90mgrey\x1b[0m")[0].fg).toBe("brightblack");
  });

  test("OSC hyperlinks are stripped but their visible text is kept", () => {
    const segs = parseAnsi("see \x1b]8;;http://x\x07HERE\x1b]8;;\x07 done");
    expect(segs.map((s) => s.text).join("")).toBe("see HERE done");
  });

  test("background-color and 24-bit codes don't crash and don't set fg", () => {
    // 48;2;r;g;b = truecolor bg; 38;2;r;g;b = truecolor fg (we drop truecolor)
    const segs = parseAnsi("\x1b[48;2;10;20;30mX\x1b[0m\x1b[38;2;1;2;3mY\x1b[0m");
    expect(segs.map((s) => s.text).join("")).toBe("XY");
    // neither sets a named fg (bg ignored; truecolor fg dropped to no named color)
    for (const s of segs) expect(s.fg).toBeUndefined();
  });

  test("eza-style line reconstructs full visible text", () => {
    const line = "\x1b[1;34md\x1b[33mr\x1b[31mw\x1b[32mx\x1b[0m \x1b[1;33mzack\x1b[0m .bruno";
    expect(parseAnsi(line).map((s) => s.text).join("")).toBe("drwx zack .bruno");
  });
});
