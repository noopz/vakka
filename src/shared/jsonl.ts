// Shared jsonl line parsing. One implementation of the try/JSON.parse/skip
// loop — previously copied in external-transcripts, subagent-reader, and two
// api.ts routes, where the skip policy (malformed/partial trailing lines)
// could silently drift between consumers of the same files.
export function parseJsonLines(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip malformed / partial trailing line (writer may be mid-append)
    }
  }
  return out;
}
