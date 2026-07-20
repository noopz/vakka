// Incremental Server-Sent-Events parser. Pure: no I/O. `push(chunk)` returns
// the list of complete events decoded from the buffered text so far.
// Each event: { event: string|null, data: object|null, raw?: string }.
export class SseParser {
  constructor() { this._buf = ""; }
  push(chunk) {
    this._buf += chunk;
    const events = [];
    // SSE events are separated by a blank line ("\n\n").
    let idx = this._buf.indexOf("\n\n");
    while (idx !== -1) {
      const block = this._buf.slice(0, idx);
      this._buf = this._buf.slice(idx + 2);
      events.push(this._parseBlock(block));
      idx = this._buf.indexOf("\n\n");
    }
    return events;
  }
  _parseBlock(block) {
    let event = null;
    const dataLines = [];
    let sawField = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) { event = line.slice(6).trim(); sawField = true; }
      else if (line.startsWith("data:")) { dataLines.push(line.slice(5).trim()); sawField = true; }
    }
    const rawData = dataLines.join("\n");
    if (!sawField) {
      // Unframed payload (e.g. a bedrock error JSON with no event/data lines).
      return { event: null, data: null, raw: block.trim() };
    }
    let data = null;
    try { data = rawData ? JSON.parse(rawData) : null; } catch { /* leave null */ }
    return { event, data };
  }
}
