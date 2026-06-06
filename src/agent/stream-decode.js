// Single long-lived TextDecoder so multibyte UTF-8 sequences split across
// chunk boundaries are reassembled correctly. `decode(bytesOrString)` accepts
// the chunk shapes Bun's PTY `data` callback and fetch body reader produce.
export class StreamDecoder {
  constructor() { this._dec = new TextDecoder("utf-8"); }
  decode(chunk) {
    if (typeof chunk === "string") return chunk;
    return this._dec.decode(chunk, { stream: true });
  }
}
