// A bounded backward reader for a provider's JSONL transcript. One open file, positional reads from the end in 1 MiB chunks, until the caller's source says it has what it needs,
// the byte cap, or the time budget. Lines are cut on BYTES and decoded one at a time, so a chunk boundary inside a multibyte character costs nothing. Every value is untrusted
// and is never logged; a line that does not parse is the caller's to skip.
export const TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;
export const TRANSCRIPT_CHUNK = 1024 * 1024;
export const TRANSCRIPT_LINE_MAX = 2 * 1024 * 1024;
export const TRANSCRIPT_BUDGET_MS = 1500;

export interface TailSource { size: number; read: (pos: number, len: number) => Promise<Buffer> }
export interface TailOptions<T> {
  now: () => number;
  chunk?: number; maxBytes?: number; lineMax?: number; budgetMs?: number;
  /** Asked at 1, 2, 4, 8 ... chunks of window, and at the start of the file: the answer, or undefined to read further back. */
  stop: (lines: string[], info: { reachedStart: boolean }) => T | undefined;
}
export interface TailResult<T> { lines: string[]; value?: T; reachedStart: boolean; skipped: number; capped: boolean; budget: boolean; bytes: number }

/** The window's complete lines in file order: the first (cut) line is dropped unless the window starts at byte 0, and so is an unterminated last line. */
function split(buf: Buffer, atStart: boolean, lineMax: number): { lines: string[]; skipped: number } {
  const lines: string[] = [];
  let skipped = 0, from = 0, first = true;
  for (;;) {
    const nl = buf.indexOf(0x0a, from);
    if (nl < 0) break;                                   // the rest is an unterminated line
    const drop = first && !atStart;
    first = false;
    if (!drop && nl > from) {
      if (nl - from > lineMax) skipped++;
      else lines.push(buf.toString("utf8", from, nl));
    }
    from = nl + 1;
  }
  return { lines, skipped };
}

export async function readTail<T>(src: TailSource, o: TailOptions<T>): Promise<TailResult<T>> {
  const chunk = o.chunk ?? TRANSCRIPT_CHUNK, maxBytes = o.maxBytes ?? TRANSCRIPT_MAX_BYTES, lineMax = o.lineMax ?? TRANSCRIPT_LINE_MAX, budgetMs = o.budgetMs ?? TRANSCRIPT_BUDGET_MS;
  const t0 = o.now();
  const parts: Buffer[] = [];
  let pos = src.size, bytes = 0, next = chunk, budget = false;
  let result: TailResult<T> = { lines: [], reachedStart: pos === 0, skipped: 0, capped: false, budget: false, bytes: 0 };
  while (pos > 0 && bytes < maxBytes) {
    const len = Math.min(chunk, pos, maxBytes - bytes);
    const buf = await src.read(pos - len, len);
    if (buf.length !== len) break;                       // the file changed under the read: stop with what is certain
    pos -= len; bytes += len; parts.unshift(buf);
    if (o.now() - t0 > budgetMs) { budget = true; break; }
    if (bytes >= next || pos === 0) {
      next *= 2;
      const { lines, skipped } = split(Buffer.concat(parts), pos === 0, lineMax);
      result = { lines, reachedStart: pos === 0, skipped, capped: skipped > 0, budget: false, bytes };
      const value = o.stop(lines, { reachedStart: pos === 0 });
      if (value !== undefined) return { ...result, value };
    }
  }
  if (pos === 0 && src.size === 0) return result;
  if (bytes > 0 && result.bytes !== bytes) {
    const { lines, skipped } = split(Buffer.concat(parts), pos === 0, lineMax);
    result = { lines, reachedStart: pos === 0, skipped, capped: skipped > 0, budget, bytes };
  }
  return { ...result, budget };
}
