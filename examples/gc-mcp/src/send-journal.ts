// Session submit/respond replay protection, not proof of delivery or task completion. spawn_session's Idempotency-Key and request are kept here too,
// so a lost response is re-sent under the same key (the supervisor answers replayed) and a pending start can be re-checked.
import { z } from "zod";
import { loadPrivateJson, savePrivateJson, ReplyStateError, SaveHealth } from "./private-json.js";
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,HANDLE=/^h[0-9a-f-]{36}$/;
const common={
 digest:z.string().regex(/^[a-f0-9]{64}$/),requestDigest:z.string().regex(/^[a-f0-9]{64}$/),client:z.string().min(1).max(256),
 key:z.string().uuid(),since:z.number().int().nonnegative(),expiresAt:z.number().int().positive(),
 outcome:z.enum(['pending','accepted','unknown']),requestId:z.string().regex(ID).optional(),
};
/** base: for a deliberate repeat (gcw-nlcd0), the request it repeats, so an unresolved repeat still blocks the next one. */
const attempt=z.object({...common,operation:z.enum(['submit','respond','stop']),session:z.string().regex(ID),handle:z.string().regex(HANDLE),base:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
/** A spawn: its template and alias, whether it carried a message, and once known the outcome cursor, the new session and its send handle. */
const spawnAttempt=z.object({...common,operation:z.literal('spawn'),template:z.string().min(1).max(128),alias:z.string().min(1).max(64).optional(),title:z.string().min(1).max(200).optional(),withMessage:z.boolean(),
 cursor:z.string().regex(ID).optional(),session:z.string().regex(ID).optional(),handle:z.string().regex(HANDLE).optional()}).strict();
const entry=z.union([attempt,spawnAttempt]);
type Attempt=z.infer<typeof attempt>;
type Entry=z.infer<typeof entry>;
export type SpawnAttempt=z.infer<typeof spawnAttempt>;
const snapshot=z.object({version:z.literal(1),attempts:z.array(entry).max(200)}).strict();
/** Two session intents for the same request collide; spawns are told apart by their own digest (each attempt has its own key). */
const collides=(a:Entry,b:Entry)=>a.digest===b.digest||(a.operation!=='spawn'&&b.operation!=='spawn'&&a.client===b.client&&a.requestDigest===b.requestDigest);
export class SendJournal{
 private entries=new Map<string,Entry>();
 private health:SaveHealth;
 private lastTry=-Infinity;
 private retryMs:number;
 /** Without a file the journal lives in memory only (spawn_session's key guard when no journal file is configured). */
 constructor(private file:string|undefined,private now:()=>number=Date.now,o:{saveRetryMs?:number;log?:(line:string)=>void}={}){
  this.retryMs=o.saveRetryMs??30_000;this.health=new SaveHealth('send journal',file,now,o.log);
  const raw=file?loadPrivateJson(file):undefined;if(raw===undefined)return;
  try{for(const e of snapshot.parse(raw).attempts){if([...this.entries.values()].some(v=>collides(v,e)))throw Error('duplicate digest');this.entries.set(e.digest,e);}}
  catch{throw new ReplyStateError('Invalid reply state send journal; refusing unsafe retries');}
  this.prune();
 }
 /**
  * Disk may lag memory. Only begin and beginSpawn (strict) refuse on a failed save, and they roll back, so no send goes out without its durable
  * intent. Every other change is kept in memory and saved again on the next write: a finish, drop or expiry must never throw or be forgotten.
  */
 /** While degraded every save is durable, so "saved again" is logged only when it is true (a persistent dir-sync fault stays one episode). */
 private write(next:Map<string,Entry>,durable=false):boolean{
  if(!this.file)return true;
  this.lastTry=this.now();
  try{savePrivateJson(this.file,{version:1,attempts:[...next.values()]},{durable:durable||this.health.degraded});this.health.ok();return true;}
  catch(e){this.health.failed(e);return false;}
 }
 private save(next:Map<string,Entry>,strict=false,force=true){
  if(strict){
   if(!this.write(next,true)){const e=this.health.lastError!;throw new ReplyStateError('Reply state send journal could not be saved',{code:e.code,reason:e.reason,unsaved:true});}
   this.entries=next;return;
  }
  this.entries=next;
  if(force||!this.health.degraded||this.now()-this.lastTry>=this.retryMs)this.write(next);
 }
 private prune(){
  const next=new Map(this.entries);
  for(const[k,e]of next)if(e.expiresAt<this.now())next.delete(k);
  if(next.size!==this.entries.size)this.save(next,false,false);
  else if(this.health.degraded&&this.now()-this.lastTry>=this.retryMs)this.write(this.entries);
 }
 private add(e:Entry){
  if([...this.entries.values()].some(v=>collides(v,e)))throw new ReplyStateError('Reply state intent already exists; no second submission allowed');
  // Never evict an unexpired intent to make room for a new write.
  if(this.entries.size>=200)throw new ReplyStateError('Reply state send journal is full; nothing was submitted');
  const next=new Map(this.entries);next.set(e.digest,e);this.save(next,true);
 }
 /** True while a save has failed and not yet succeeded: the disk lags this journal. */
 get unsaved():boolean{return this.health.degraded;}
 lookup(client:string,digest:string,requestDigest:string):Attempt|undefined{
  this.prune();const e=this.entries.get(digest)??[...this.entries.values()].find(e=>e.client===client&&e.requestDigest===requestDigest);return e?.client===client&&e.operation!=='spawn'?{...e}:undefined;
 }
 /** Whether this client has an unexpired send of the same request (or a repeat of it) whose outcome is pending or unknown. */
 unresolved(client:string,requestDigest:string):boolean{
  this.prune();return [...this.entries.values()].some(e=>e.operation!=='spawn'&&e.client===client&&(e.requestDigest===requestDigest||e.base===requestDigest)&&e.outcome!=='accepted');
 }
 /**
  * Saves every entry again, strictly and durably, and throws (unsaved) if that fails. A replay that POSTs from a pending entry loaded at startup calls it first:
  * the entry may be visible on disk without its directory ever having been synced, and a POST must not rest on an intent a power loss could remove.
  */
 reassert(){
  if(!this.write(this.entries,true)){const e=this.health.lastError!;throw new ReplyStateError('Reply state send journal could not be saved',{code:e.code,reason:e.reason,unsaved:true});}
 }
 begin(e:Omit<Attempt,'outcome'|'requestId'>){
  this.prune();this.add(attempt.parse({...e,outcome:'pending'}));
 }
 /** The supervisor refused before delivering anything: forget the intent, so the same write sent again later is a new send, not a replay. */
 drop(client:string,digest:string){
  const e=this.entries.get(digest);
  if(!e)return;   // already forgotten (expired while in flight): nothing to undo
  if(e.client!==client)throw new ReplyStateError('Reply state send intent is unavailable');
  const next=new Map(this.entries);next.delete(digest);this.save(next);
 }
 finish(client:string,digest:string,outcome:'accepted'|'unknown',requestId?:string){
  const e=this.entries.get(digest);
  if(!e)return;   // expired while in flight: nothing to settle
  if(e.client!==client||e.operation==='spawn')throw new ReplyStateError('Reply state send intent is unavailable');
  const next=new Map(this.entries);next.set(digest,attempt.parse({...e,outcome,requestId}));this.save(next);
 }
 beginSpawn(e:Omit<SpawnAttempt,'outcome'|'requestId'|'cursor'|'session'|'handle'>){
  this.prune();this.add(spawnAttempt.parse({...e,outcome:'pending'}));
 }
 /**
 * The newest spawn of this client for the same request (template, alias, title, message) that a call must treat as a retry, not a new
 * spawn: an accepted one begun at or after acceptedNotBefore (the replay window), or one whose outcome is still unconfirmed (pending or
 * unknown) for as long as it is tracked, so its key is never forgotten while the first create may still land.
 */
 spawnRetry(client:string,requestDigest:string,acceptedNotBefore:number):SpawnAttempt|undefined{
  this.prune();
  const hits=[...this.entries.values()].filter((e):e is SpawnAttempt=>e.operation==='spawn'&&e.client===client&&e.requestDigest===requestDigest&&(e.outcome!=='accepted'||e.since>=acceptedNotBefore));
  return hits.sort((a,b)=>b.since-a.since)[0];
 }
 spawnByRequest(client:string,requestId:string):SpawnAttempt|undefined{
  this.prune();
  return [...this.entries.values()].find((e):e is SpawnAttempt=>e.operation==='spawn'&&e.client===client&&e.requestId===requestId);
 }
 spawnByDigest(client:string,digest:string):SpawnAttempt|undefined{
  this.prune();const e=this.entries.get(digest);return e?.operation==='spawn'&&e.client===client?{...e}:undefined;
 }
 updateSpawn(client:string,digest:string,patch:Partial<Pick<SpawnAttempt,'outcome'|'requestId'|'cursor'|'session'|'handle'>>):SpawnAttempt{
  const e=this.entries.get(digest);
  if(!e||e.client!==client||e.operation!=='spawn')throw new ReplyStateError('Reply state spawn intent is unavailable');
  const updated=spawnAttempt.parse({...e,...patch});
  const next=new Map(this.entries);next.set(digest,updated);this.save(next);
  return updated;
 }
}
