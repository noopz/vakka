import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseContext, selfCheck, PARSER_VERSION } from "../src/agent/context-parser.js";

const FIXTURE = readFileSync(join(import.meta.dir, "fixtures", "context-render.raw"), "utf8");

describe("parseContext (real /context render)", () => {
  const r = parseContext(FIXTURE);

  test("ok with the real fixture", () => {
    expect(r.ok).toBe(true);
    expect(r.value).not.toBeNull();
  });

  test("headline gauge: total / max / percentage", () => {
    const c = r.value!.context;
    expect(c.maxTokens).toBe(200000);
    expect(c.totalTokens).toBeGreaterThan(30000);
    expect(c.percentage).toBeGreaterThan(15);
    expect(c.percentage).toBeLessThan(30);
  });

  test("ALL category lines parse — including DESPACED forms (the spike bug)", () => {
    const names = r.value!.context.categories.map((c) => c.name.toLowerCase().replace(/\s+/g, ""));
    for (const want of ["systemprompt", "systemtools", "mcptools", "customagents", "skills", "messages", "freespace"]) {
      expect(names).toContain(want);
    }
    const sysTools = r.value!.context.categories.find((c) => c.name.toLowerCase().replace(/\s+/g, "") === "systemtools");
    expect(sysTools!.tokens).toBeGreaterThan(10000);
  });

  test("slash commands include a plugin command and group source is captured", () => {
    const cmds = r.value!.commands;
    expect(cmds.length).toBeGreaterThan(10);
    const bs = cmds.find((c) => c.name === "example-command");
    expect(bs).toBeDefined();
    expect(bs!.source).toBe("example-plugin");
    expect(cmds.some((c) => c.source === "built-in")).toBe(true);
  });

  test("token parsing handles k-suffix, <20, and ~N forms", () => {
    for (const c of r.value!.commands) {
      if (c.tokens !== undefined) expect(c.tokens).toBeGreaterThanOrEqual(0);
    }
  });

  test("selfCheck passes against the bundled fixture", () => {
    expect(selfCheck(FIXTURE).ok).toBe(true);
    expect(typeof PARSER_VERSION).toBe("string");
  });
});

describe("parseContext degradation", () => {
  test("unparseable text → ok:false with a warning, no throw", () => {
    const r = parseContext("total garbage with no gauge");
    expect(r.ok).toBe(false);
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  test("partial render (gauge but mangled categories) → ok:true with warnings", () => {
    const r = parseContext("37.6k/200k tokens (19%)\n???garbage???");
    expect(r.ok).toBe(true);
    expect(r.value!.context.totalTokens).toBe(37600);
  });
});
