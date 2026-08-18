// A slash command as surfaced by the binary's /context render (the authoritative
// list of what's actually loaded), optionally enriched with a description.
export interface SlashCommand {
  /** Command name without the leading slash, e.g. "brainstorming", "compact". */
  name: string;
  /** Source group from /context: "built-in" | plugin name | "user" | "project". */
  source: string;
  /** Approx token cost from /context, if shown. */
  tokens?: number;
  /** Description (from disk-scan frontmatter; /context doesn't show it). */
  description?: string;
}
