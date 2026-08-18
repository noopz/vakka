// Parser for the real `claude` CLI `/context` TUI render.
//
// vakka drives `/context` inside a PTY-spawned `claude` and captures the
// rendered (ANSI-coded) output. This module turns that 20KB blob into a
// structured `MQTTContextMessage` plus the authoritative list of loaded slash
// commands. The render is whitespace-hostile — the TUI frequently DESPACES
// lines (e.g. `Systemtools:22ktokens(11.0%)`) — so every matcher is built to
// tolerate collapsed whitespace. Ground truth lives in
// tests/fixtures/context-render.raw.
//
// This runs manager-side (no DOM), so the ANSI strip regexes are inlined here
// rather than imported from the frontend util.

import type { MQTTContextMessage } from "../shared/types.js";
import type { SlashCommand } from "../shared/slash-commands.js";

export const PARSER_VERSION = "1";

export interface ParseResult {
  ok: boolean;
  value: { context: MQTTContextMessage; commands: SlashCommand[] } | null;
  warnings: string[];
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control chars.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// Includes U+FFFD (replacement char) — live renders sometimes prefix lines with
// `���` junk from mangled escape/multibyte fragments (e.g. before "System prompt").
const BOX_GLYPHS = /[⛁⛀⛶│┌┐└┘├─╮╰▝▜█▛▘�]/g;

/** Strip ANSI/OSC escapes and box-drawing glyphs, return non-empty trimmed lines. */
function cleanLines(raw: string): string[] {
  const stripped = raw.replace(ANSI, "").replace(BOX_GLYPHS, "").replace(/\r/g, "\n");
  return stripped
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Parse a token quantity string into an integer count.
 * Handles: `6.2k`→6200, `22k`→22000, `708`→708, `162.4k`→162400, `1M`→1000000,
 * `<20`→20, `~90`→90. Returns 0 when unparseable.
 */
export function toTokens(s: string | undefined | null): number {
  if (!s) return 0;
  const cleaned = s
    .trim()
    .replace(/^[~<]+/, "")
    .trim();
  const m = cleaned.match(/^([\d.]+)\s*([kmKM]?)/);
  if (!m) return 0;
  const n = Number.parseFloat(m[1]);
  if (Number.isNaN(n)) return 0;
  const suffix = m[2].toLowerCase();
  let value = n;
  if (suffix === "k") value = n * 1000;
  else if (suffix === "m") value = n * 1000000;
  return Math.round(value);
}

const CATEGORY_NAMES: Record<string, string> = {
  systemprompt: "System prompt",
  systemtools: "System tools",
  mcptools: "MCP tools",
  customagents: "Custom agents",
  memoryfiles: "Memory files",
  skills: "Skills",
  messages: "Messages",
  freespace: "Free space",
};

interface SectionState {
  // "command" = the slash-command listing area (Skills ·/skills onward, plus
  // Built-in). "mcp" / "agents" = enrichment-only sections that are NOT commands.
  section: "none" | "command" | "mcp" | "agents";
  source: string;
}

function emptyContext(): MQTTContextMessage {
  return {
    totalTokens: 0,
    maxTokens: 0,
    percentage: 0,
    model: "",
    categories: [],
    mcpTools: [],
    agents: [],
  };
}

export function parseContext(raw: string): ParseResult {
  const warnings: string[] = [];
  try {
    const lines = cleanLines(raw);
    const ctx = emptyContext();
    const commands: SlashCommand[] = [];

    // ── Headline gauge (whitespace-insensitive) ──────────────────────────
    let gaugeFound = false;
    const gaugeRe = /([\d.]+[km]?)\/([\d.]+[km]?)tokens?\((\d+)%\)/i;
    for (const line of lines) {
      const collapsed = line.replace(/\s+/g, "");
      const m = collapsed.match(gaugeRe);
      if (m) {
        ctx.totalTokens = toTokens(m[1]);
        ctx.maxTokens = toTokens(m[2]);
        ctx.percentage = Number.parseInt(m[3], 10);
        gaugeFound = true;
        break;
      }
    }

    if (!gaugeFound) {
      warnings.push("headline gauge not found — render not recognizable as /context");
      return { ok: false, value: null, warnings };
    }

    // Model name: first line that is a clean `claude-...` model id (e.g.
    // `claude-opus-4-8[1m]`, `claude-haiku-4-5-20251001`). We must NOT pick up
    // slash-command entries like `/claude-api` (a skill) or item lines like
    // `claude-api:~250tokens`. Better to leave model "" than report a command.
    for (const line of lines) {
      // Reject command entries (lines beginning with a slash).
      if (line.startsWith("/")) continue;
      const m = line.match(/(claude-[a-z0-9-]+(?:\[[0-9km]+\])?)/i);
      if (!m) continue;
      // Reject item lines where the id is immediately followed by `:` and a
      // token count (e.g. `claude-api:~250tokens`) rather than a bare model id.
      const after = line.slice((m.index ?? 0) + m[1].length);
      if (/^\s*:/.test(after)) continue;
      ctx.model = m[1];
      break;
    }

    // ── Categories (spaced + despaced) ───────────────────────────────────
    const catRe =
      /^(systemprompt|systemtools|mcptools|customagents|memoryfiles|skills|messages|freespace):?([\d.]+[km]?)/i;
    const seenCats = new Set<string>();
    for (const line of lines) {
      // Despace, then strip any leading non-alphanumeric junk (replacement
      // chars, leftover escape fragments) so the `^`-anchored category match
      // still fires on lines like `���Systemprompt:2.2ktokens(0.2%)`.
      const collapsed = line.replace(/\s+/g, "").replace(/^[^A-Za-z0-9]+/, "");
      const m = collapsed.match(catRe);
      if (m) {
        const key = m[1].toLowerCase();
        if (seenCats.has(key)) continue;
        seenCats.add(key);
        ctx.categories.push({
          name: CATEGORY_NAMES[key] ?? m[1],
          tokens: toTokens(m[2]),
          color: "",
        });
      }
    }
    // Core categories always present in a /context render. Memory files only
    // appears when the project has CLAUDE.md/memory, so it's NOT required.
    const CORE_CATEGORIES = ["systemprompt", "systemtools", "skills", "messages", "freespace"];
    const missingCore = CORE_CATEGORIES.filter((c) => !seenCats.has(c));
    if (missingCore.length > 0) {
      warnings.push(
        `missing core categories [${missingCore.join(", ")}] — parsed ${ctx.categories.length} (${[...seenCats].join(", ")})`,
      );
    }

    // ── Grouped drilldown → commands + enrichment ────────────────────────
    const state: SectionState = { section: "none", source: "built-in" };
    const itemRe = /^([A-Za-z0-9:_-]+):\s*[~<]?\s*([\d.]+[km]?)?\s*tokens?$/i;

    for (const line of lines) {
      const collapsed = line.replace(/\s+/g, "");

      // Section headers. Despaced forms like `MCPtools ·/mcp` collapse the
      // space but keep the `·/mcp` marker.
      if (/·\/mcp$/i.test(collapsed)) {
        state.section = "mcp";
        state.source = "";
        continue;
      }
      if (/·\/agents$/i.test(collapsed)) {
        state.section = "agents";
        state.source = "";
        continue;
      }
      if (/·\/skills$/i.test(collapsed)) {
        // The skills section is where the slash-command listing begins in the
        // real render (skill-backed commands grouped by plugin), and it flows
        // straight into the Built-in command group with no separate header.
        state.section = "command";
        state.source = "";
        continue;
      }

      // Group headers within a section.
      const pluginMatch = line.match(/^Plugin\(([^)]+)\)$/);
      if (pluginMatch) {
        state.source = pluginMatch[1];
        continue;
      }
      if (line === "Built-in") {
        state.section = "command";
        state.source = "built-in";
        continue;
      }
      if (line === "Project") {
        state.source = "project";
        continue;
      }
      if (line === "User") {
        state.source = "user";
        continue;
      }

      // Item lines.
      const item = collapsed.match(itemRe);
      if (!item) continue;
      const name = item[1];
      const tokens = item[2] !== undefined ? toTokens(item[2]) : undefined;

      if (state.section === "mcp") {
        // mcp__<server>__<tool> — pull server name out of the middle.
        const parts = name.split("__");
        const serverName = parts.length >= 2 ? parts[1] : "";
        ctx.mcpTools.push({ name, serverName, tokens: tokens ?? 0 });
      } else if (state.section === "agents") {
        ctx.agents.push({ agentType: name, source: state.source || "", tokens: tokens ?? 0 });
      } else if (state.section === "command") {
        commands.push({ name, source: state.source || "built-in", tokens });
      }
    }

    if (commands.length === 0) {
      warnings.push("no slash commands parsed from drilldown");
    }

    return { ok: true, value: { context: ctx, commands }, warnings };
  } catch (err) {
    return { ok: false, value: null, warnings: [String(err)] };
  }
}

/**
 * Validate the parser against a known-good render. This is the drift detector:
 * a CC-version change that silently breaks section classification (commands
 * losing their source, MCP tools leaking into the command list, a missing
 * category, etc.) must make this return ok:false so callers can loud-warn and
 * fall back. It therefore asserts the *meaningful* contract, not just counts.
 */
export function selfCheck(fixtureText: string): { ok: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const r = parseContext(fixtureText);
  if (!r.ok || !r.value) {
    return { ok: false, warnings: r.warnings.length ? r.warnings : ["gauge not parsed"] };
  }

  const { context, commands } = r.value;

  // Gauge actually populated (not just "ok").
  if (!(context.totalTokens > 0)) {
    warnings.push("gauge totalTokens is not > 0 — headline gauge did not parse");
  }
  if (!(context.maxTokens > 0)) {
    warnings.push("gauge maxTokens is not > 0 — headline gauge did not parse");
  }

  // Core categories always present in a /context render. (mcptools/customagents/
  // memoryfiles are config-dependent — e.g. no MCP servers → no "MCP tools" —
  // so they're not required; requiring them would false-positive on lean setups.)
  const EXPECTED_CATEGORIES = ["systemprompt", "systemtools", "skills", "messages", "freespace"];
  const seen = new Set(context.categories.map((c) => c.name.toLowerCase().replace(/\s+/g, "")));
  for (const want of EXPECTED_CATEGORIES) {
    if (!seen.has(want)) {
      warnings.push(`missing core category "${want}" — category classification drifted`);
    }
  }

  // At least one command at all.
  if (commands.length < 1) {
    warnings.push("no commands parsed (need >=1)");
  }

  // At least one built-in command.
  if (!commands.some((c) => c.source === "built-in")) {
    warnings.push('no command with source "built-in" — built-in grouping drifted');
  }

  // At least one plugin-sourced command (source is neither empty nor one of the
  // reserved buckets) — proves plugin grouping still works.
  const RESERVED = new Set(["", "built-in", "user", "project"]);
  if (!commands.some((c) => !RESERVED.has(c.source))) {
    warnings.push("no command with a plugin source — plugin grouping drifted");
  }

  // MCP tools must NOT leak into the command list.
  if (commands.some((c) => c.name.startsWith("mcp__"))) {
    warnings.push('command list contains an "mcp__" entry — MCP tools leaked into commands');
  }

  // Every command must have a non-empty source (classification didn't collapse).
  if (commands.some((c) => !c.source || c.source.length === 0)) {
    warnings.push("a command has an empty source — section classification collapsed");
  }

  return { ok: warnings.length === 0, warnings };
}

// A compact, known-good /context render the CURRENT parser must fully handle.
// Embedded (no file dependency) so the manager can run a startup selfCheck to
// detect CC-version render drift. Mirrors the real render's shapes incl. the
// despaced category forms and the Plugin(...)/Built-in command grouping. If a
// future CC version changes the render, selfCheck against this sample will
// still pass (it's synthetic) — its job is to catch PARSER regressions and to
// be the canary the manager logs against; true CC-drift is caught at runtime
// when a live /context fails to parse and the driver falls back to the gauge.
export const SELF_CHECK_SAMPLE = [
  "Context Usage",
  "12.0k/200k tokens (6%)",
  "claude-opus-4-8",
  "Systemprompt:6.2ktokens(3.1%)",
  "Systemtools:2.0ktokens(1.0%)",
  "MCPtools:0.7ktokens(0.4%)",
  "Customagents:0.5ktokens(0.3%)",
  "Skills:1.0ktokens(0.5%)",
  "Messages:1.6ktokens(0.8%)",
  "Freespace:188.0k(94.0%)",
  "MCP tools ·/mcp",
  "├mcp__example__do_thing:120tokens",
  "Skills ·/skills",
  "Plugin(example-plugin)",
  "├example-command:~60tokens",
  "Built-in",
  "├context:~30tokens",
  "└clear:<20tokens",
].join("\n");

// Run selfCheck against the embedded sample. Returns the result for the manager
// to log on startup (loud-warn on failure → parser may be stale for this CC).
export function runStartupSelfCheck(): { ok: boolean; warnings: string[] } {
  return selfCheck(SELF_CHECK_SAMPLE);
}
