// Delivering a chat prompt into the real claude PTY.
//
// Newer Claude Code enables bracketed-paste mode (`ESC[?2004h`) and runs
// paste-burst detection on its Ink input. If we write the whole prompt glued to
// a trailing `\r` in one burst, CC treats it as a PASTE: it inserts the entire
// block — trailing carriage return included — into the input box as literal
// text and does NOT submit. Short single-line messages slipped through (not
// detected as a paste), but any multiline / longer prompt got stuck in the box.
//
// Fix: deliver the prompt the way a real terminal paste-then-enter works —
// wrap the text in explicit bracketed-paste markers (so CC inserts it literally,
// newlines kept as soft line breaks), then send a SEPARATE Enter once the paste
// has settled to submit it.

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface PromptDelivery {
  /** Bracketed-paste-wrapped prompt text — inserts into the input box, does not submit. */
  paste: string;
  /** Carriage return — sent SEPARATELY after the paste settles, to submit. */
  submit: string;
}

/**
 * Build the two-phase keystrokes to deliver `text` as a chat prompt to the
 * claude PTY. The caller writes `paste`, waits briefly, then writes `submit`.
 *
 * The text is sanitized of any embedded paste markers so a prompt that happens
 * to contain `ESC[201~` cannot prematurely terminate the paste (and inject
 * control input). Embedded newlines are preserved — inside a bracketed paste CC
 * renders them as soft line breaks, exactly like a real multiline paste.
 */
export function buildPromptDelivery(text: string): PromptDelivery {
  const sanitized = text.split(PASTE_START).join("").split(PASTE_END).join("");
  return {
    paste: `${PASTE_START}${sanitized}${PASTE_END}`,
    submit: "\r",
  };
}
