// ANSI parsing for tool output rendered in the chat (pty-spawned mode: tools
// under a real PTY emit color/cursor codes). Two pure functions:
//   - stripAnsi: remove all escape sequences (for collapsed previews).
//   - parseAnsi: split into styled text segments. We track only the subset
//     that's meaningful in a themed chat row: foreground color (named), bold,
//     dim. Background colors and 24-bit truecolor are intentionally dropped —
//     the component maps named fg colors onto vakka's palette.
//
// No HTML is produced here; callers render segment.text as escaped text nodes.

// Match CSI (ESC [ ... final), OSC (ESC ] ... BEL|ST), and lone two-char escapes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control chars.
const SGR_RE = /\x1b\[([0-9;]*)m/; // a single SGR sequence (capture params)
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control chars.
const ANY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANY_ANSI_RE, "");
}

export type AnsiSegment = {
  text: string;
  fg?: string; // named color key (e.g. "red", "brightblack")
  bold?: boolean;
  dim?: boolean;
};

const NAMED = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

type State = { fg?: string; bold?: boolean; dim?: boolean };

// Apply one SGR parameter list to the running state.
function applySgr(state: State, params: string): State {
  const codes = params === "" ? [0] : params.split(";").map((n) => Number(n) || 0);
  let i = 0;
  while (i < codes.length) {
    const c = codes[i];
    if (c === 0) {
      state = {}; // reset
    } else if (c === 1) {
      state = { ...state, bold: true };
    } else if (c === 2) {
      state = { ...state, dim: true };
    } else if (c === 22) {
      state = { ...state, bold: false, dim: false };
    } else if (c >= 30 && c <= 37) {
      state = { ...state, fg: NAMED[c - 30] };
    } else if (c === 39) {
      state = { ...state, fg: undefined }; // default fg
    } else if (c >= 90 && c <= 97) {
      state = { ...state, fg: `bright${NAMED[c - 90]}` };
    } else if (c === 38 || c === 48) {
      // Extended color: 38;5;n (256) or 38;2;r;g;b (truecolor). We drop the
      // value (no named mapping) but must consume its parameters so they don't
      // get misread as separate codes.
      const mode = codes[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
      else i += 1;
    }
    // 40-47, 100-107 (background) and anything else: ignored.
    i++;
  }
  return state;
}

const hasStyle = (s: State): boolean => s.fg !== undefined || !!s.bold || !!s.dim;

export function parseAnsi(input: string): AnsiSegment[] {
  // First strip OSC and non-SGR CSI (cursor/erase/hyperlink) but KEEP their
  // visible text; only SGR sequences carry styling we render.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control chars.
  const NON_SGR = /\x1b\[[0-9;?]*[ -/]*[@-ln-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
  const cleaned = input.replace(NON_SGR, "");

  const segments: AnsiSegment[] = [];
  let state: State = {};
  let rest = cleaned;
  let buf = "";

  const flush = () => {
    if (!buf) return;
    const seg: AnsiSegment = { text: buf };
    if (state.fg !== undefined) seg.fg = state.fg;
    if (state.bold) seg.bold = true;
    if (state.dim) seg.dim = true;
    segments.push(seg);
    buf = "";
  };

  for (;;) {
    const m = SGR_RE.exec(rest);
    if (!m) {
      buf += rest;
      break;
    }
    buf += rest.slice(0, m.index);
    flush();
    state = applySgr(state, m[1]);
    rest = rest.slice(m.index + m[0].length);
  }
  flush();

  if (segments.length === 0) return [{ text: "" }];
  // Coalesce: if nothing was ever styled, return a single plain segment so
  // callers can fast-path. (Adjacent identical-style merge is unnecessary.)
  if (
    segments.length === 1 &&
    !hasStyle(state) &&
    segments[0].fg === undefined &&
    !segments[0].bold &&
    !segments[0].dim
  ) {
    return [{ text: segments[0].text }];
  }
  return segments;
}
