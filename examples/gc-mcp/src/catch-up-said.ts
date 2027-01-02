// What a catch_up answer actually SAID: the ids of the items it spoke or listed, carried on the result under a symbol key. A symbol key is never serialized and never read by the wire
// (the server sends only text and structured), so the answer is byte-identical; pacing reads it so that an agent nobody heard is never recorded as told.
const SAID = Symbol.for("gc-mcp.catch-up.said");

/** Marks the result with the ids of the items its text really said. Returns the same object. */
export function withSaid<T extends object>(r: T, ids: readonly string[]): T {
  Object.defineProperty(r, SAID, { value: [...ids], enumerable: false, configurable: true });
  return r;
}
/** The ids a result said, or undefined when it carries none (not a catch_up answer). */
export function saidIds(r: object): string[] | undefined {
  const v = (r as Record<symbol, unknown>)[SAID];
  return Array.isArray(v) ? (v as string[]) : undefined;
}

/** Copies what a result said onto the result that replaces it (redaction rebuilds results). Returns `to`. */
export function carrySaid<T extends object>(from: object, to: T): T {
  const ids = saidIds(from);
  return ids ? withSaid(to, ids) : to;
}
