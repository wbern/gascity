import {GcClient, GcError, TRANSCRIPT_MAX_BYTES} from './gc-client.js';
export interface TranscriptTurn { id?: string; role?: string; text?: string; timestamp?: string; system_event?: { kind?: string; category?: string; code?: string; message?: string } }

/** What the transcript endpoint served instead of a faithful conversation. */
export type FallbackProjection = 'terminal_preview' | 'unknown';
/** The supervisor could not read the provider's conversation log and served a fallback (format "text" is a terminal
 * preview). That is NOT an empty conversation: the reply may already be on screen, so callers must say so. */
export class ConversationUnavailable extends Error {
 constructor(readonly projection: FallbackProjection) {
  super(`Conversation transcript unavailable; the supervisor served ${projection === 'terminal_preview' ? 'a terminal preview' : 'an unknown projection'}`);
  this.name = 'ConversationUnavailable';
 }
}
/** The turns of a faithful conversation page; any other projection throws ConversationUnavailable. */
export function conversationTurns(page: any): TranscriptTurn[] {
 if (page?.format !== 'conversation') throw new ConversationUnavailable(page?.format === 'text' ? 'terminal_preview' : 'unknown');
 return Array.isArray(page.turns) ? page.turns : [];
}

/** Per-call optimization only: never share cursors or transcript text between principals.
 * Keep the anchor BEFORE the earliest relevant output, and retain one preceding entry
 * so an in-progress tail can be re-read. Never advance it on polling: that would skip
 * edits and change lost-response replay semantics. This is not a lossless stream. */
export function waitTranscript(gc: GcClient, id: string, since: number, onPage?: (page: any) => void) {
 let anchor: string | undefined;
 return async (timeoutMs: number, signal?: AbortSignal): Promise<TranscriptTurn[]> => {
  const page: any = await gc.get(`/session/${encodeURIComponent(id)}/transcript`,
   {format:'conversation',tail:1,after:anchor},timeoutMs,TRANSCRIPT_MAX_BYTES,signal);
  const turns = conversationTurns(page);
  onPage?.(page);
  if (anchor && (page.id !== id || page.pagination?.has_newer_messages === true || turns.some(t => t.id === anchor)))
   throw new GcError(409,'Transcript cursor continuity is unknown. Do not resend.');
  if (!anchor && page.id === id && page.pagination?.has_newer_messages !== true && turns.length >= 2 &&
      turns.every(t => typeof t.id === 'string' && t.id.length > 0 && t.id.length <= 2048) &&
      new Set(turns.map(t => t.id)).size === turns.length) {
   const first = turns.findIndex(t => Date.parse(String(t.timestamp ?? '')) > since);
   const before = (first < 0 ? turns.length : first) - 2;
   if (before >= 0) anchor = turns[before].id;
  }
  return turns.filter(t => String(t.text ?? '').trim() !== '' && !/^\s*\[[A-Za-z_ -]{1,24}\]\s*$/.test(String(t.text ?? '')));
 };
}

/** Every turn of a session's latest conversation segment, any role (assistant text, the person's own messages, tool results), without the placeholder lines. Notices use it to tell an
 * answer (followed by the person's next message) from mid-turn text. Throws ConversationUnavailable for a fallback projection. */
export async function allTurnsOf(gc: GcClient, id: string, timeoutMs?: number): Promise<TranscriptTurn[]> {
 const page: any = await gc.get(`/session/${encodeURIComponent(id)}/transcript`, {format:'conversation',tail:1}, timeoutMs, TRANSCRIPT_MAX_BYTES);
 return conversationTurns(page).filter(t => String(t.text ?? '').trim() !== '' && !/^\s*\[[A-Za-z_ -]{1,24}\]\s*$/.test(String(t.text ?? '')));
}
