import { describe, expect, test } from "bun:test";
import {
  parseContext,
  selfCheck,
  PARSER_VERSION,
  toTokens,
  runStartupSelfCheck,
  SELF_CHECK_SAMPLE,
} from "../src/agent/context-parser.js";

// These tests used to run against two captured `/context` dumps
// (tests/fixtures/context-render*.raw). Those dumps were removed: a real render
// embeds the capturing machine's installed plugins, skills, agents, MCP servers
// and account details, and the assertions that came with them hardcoded that
// one environment — a specific plugin name, that machine's model window, its
// command count. `/context` is live-populated, so none of that is a property of
// the parser.
//
// Everything below is synthetic. SELF_CHECK_SAMPLE (in the parser) is the one
// source of truth for the render's SHAPES — despaced category lines, the
// Plugin(...)/Built-in grouping, k/~/< token forms — which is what the parser
// actually has to handle. Add a shape here, not a dump.

describe("parseContext (synthetic render shapes)", () => {
  const r = parseContext(SELF_CHECK_SAMPLE);

  test("parses", () => {
    expect(r.ok).toBe(true);
    expect(r.value).not.toBeNull();
  });

  test("headline gauge: total / max / percentage", () => {
    const c = r.value!.context;
    expect(c.totalTokens).toBe(12000);
    expect(c.maxTokens).toBe(200000);
    expect(c.percentage).toBe(6);
  });

  test("model is captured and is never a slash-command", () => {
    const model = r.value!.context.model;
    expect(model.length).toBeGreaterThan(0);
    expect(model.startsWith("/")).toBe(false);
  });

  test("ALL category lines parse — including the DESPACED forms (the spike bug)", () => {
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
    const sysTools = names.indexOf("systemtools");
    expect(sysTools).toBeGreaterThanOrEqual(0);
    expect(r.value!.context.categories[sysTools]!.tokens).toBe(2000);
  });

  test("commands: plugin + built-in grouping, every command has a source", () => {
    const cmds = r.value!.commands;
    expect(cmds.length).toBeGreaterThan(0);
    // Grouping is what matters, not WHICH plugin — plugin sets are per-machine.
    expect(cmds.some((c) => c.source === "built-in")).toBe(true);
    expect(cmds.some((c) => c.source && c.source !== "built-in")).toBe(true);
    expect(cmds.every((c) => c.source && c.source.length > 0)).toBe(true);
  });

  test("MCP tools must NOT leak into commands (section classification)", () => {
    expect(r.value!.commands.every((c) => !c.name.startsWith("mcp__"))).toBe(true);
  });

  test("command token forms (k-suffix, ~N, <N) never produce NaN or negatives", () => {
    for (const c of r.value!.commands) {
      if (c.tokens !== undefined) {
        expect(Number.isNaN(c.tokens)).toBe(false);
        expect(c.tokens).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("selfCheck passes on the sample", () => {
    expect(selfCheck(SELF_CHECK_SAMPLE).ok).toBe(true);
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

  test("a 1M-context gauge parses (model windows vary per account)", () => {
    const r = parseContext("26.3k/1M tokens (3%)");
    expect(r.ok).toBe(true);
    expect(r.value!.context.maxTokens).toBe(1000000);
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
  test("runStartupSelfCheck: embedded sample is parser-valid (locks the startup canary)", () => {
    const r = runStartupSelfCheck();
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });
});
