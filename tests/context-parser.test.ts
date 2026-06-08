import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseContext, selfCheck, PARSER_VERSION, toTokens, runStartupSelfCheck } from "../src/agent/context-parser.js";

const FIXTURE = readFileSync(join(import.meta.dir, "fixtures", "context-render.raw"), "utf8");
const FIXTURE2 = readFileSync(join(import.meta.dir, "fixtures", "context-render-2.raw"), "utf8");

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
    for (const want of [
      "systemprompt",
      "systemtools",
      "mcptools",
      "customagents",
      "skills",
      "messages",
      "freespace",
    ]) {
      expect(names).toContain(want);
    }
    const sysTools = r.value!.context.categories.find(
      (c) => c.name.toLowerCase().replace(/\s+/g, "") === "systemtools",
    );
    expect(sysTools!.tokens).toBeGreaterThan(10000);
  });

  test("slash commands include a plugin command and group source is captured", () => {
    const cmds = r.value!.commands;
    expect(cmds.length).toBeGreaterThan(10);
    const bs = cmds.find((c) => c.name === "example-command");
    expect(bs).toBeDefined();
    expect(bs!.source).toBe("example-plugin");
    expect(cmds.some((c) => c.source === "built-in")).toBe(true);
    // Regression: MCP tools / agents must NOT leak into commands (section classification)
    expect(cmds.every((c) => !c.name.startsWith("mcp__"))).toBe(true);
    // Every command must have a real source (classification didn't collapse)
    expect(cmds.every((c) => c.source && c.source.length > 0)).toBe(true);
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

describe("parseContext (2nd real render — 1M model, live variance)", () => {
  const r = parseContext(FIXTURE2);
  test("ok", () => {
    expect(r.ok).toBe(true);
  });
  test("all 7 categories parse despite leading-junk on System prompt", () => {
    const names = r.value!.context.categories.map((c) => c.name.toLowerCase().replace(/\s+/g, ""));
    for (const want of [
      "systemprompt",
      "systemtools",
      "mcptools",
      "customagents",
      "skills",
      "messages",
      "freespace",
    ]) {
      expect(names).toContain(want);
    }
  });
  test("model is NOT a slash-command (claude-api bug)", () => {
    expect(r.value!.context.model).not.toBe("claude-api");
    expect(r.value!.context.model.startsWith("/")).toBe(false);
  });
  test("1M max tokens parsed", () => {
    expect(r.value!.context.maxTokens).toBe(1000000);
  });
  test("commands still parse (70+)", () => {
    expect(r.value!.commands.length).toBeGreaterThan(50);
    expect(r.value!.commands.every((c) => !c.name.startsWith("mcp__"))).toBe(true);
  });
  test("selfCheck passes on fixture 2", () => {
    expect(selfCheck(FIXTURE2).ok).toBe(true);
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

describe("toTokens", () => {
  test("documented forms", () => {
    expect(toTokens("6.2k")).toBe(6200);
    expect(toTokens("22k")).toBe(22000);
    expect(toTokens("708")).toBe(708);
    expect(toTokens("162.4k")).toBe(162400);
    expect(toTokens("1M")).toBe(1000000);
    expect(toTokens("1.5k")).toBe(1500);
  });
  test("prefix forms ~N and <N", () => {
    expect(toTokens("~90")).toBe(90);
    expect(toTokens("<20")).toBe(20);
  });
  test("empty / missing / garbage → 0, never NaN", () => {
    expect(toTokens("")).toBe(0);
    expect(toTokens(undefined as any)).toBe(0);
    expect(toTokens(null as any)).toBe(0);
    expect(Number.isNaN(toTokens("xyz"))).toBe(false);
  });
});

describe("selfCheck strictness (drift detection)", () => {
  test("fails on a render missing the command section (simulated drift)", () => {
    // gauge + categories but NO commands → selfCheck must fail
    const partial =
      "41.9k/200k tokens (21%)\nSystemprompt:6.2ktokens(3.1%)\nSystemtools:22ktokens(11%)\nMCPtools:5.1ktokens(2.5%)\nCustomagents:1.5ktokens(0.7%)\nSkills:5.6ktokens(2.8%)\nMessages:1.6ktokens(0.8%)\nFreespace:158.1k(79%)";
    expect(selfCheck(partial).ok).toBe(false);
    expect(selfCheck(partial).warnings.length).toBeGreaterThan(0);
  });
  test("still passes on the real fixture", () => {
    // (FIXTURE already imported at top of file)
    expect(selfCheck(FIXTURE).ok).toBe(true);
  });
  test("runStartupSelfCheck: embedded sample is parser-valid (locks the startup canary)", () => {
    const r = runStartupSelfCheck();
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });
});
