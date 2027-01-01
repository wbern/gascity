// Shared private metadata IO; one server process owns each file.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
/** code: the errno of a failed save; reason: what it means in plain words; unsaved: the save itself failed (a refusal to keep going, as opposed to a full or colliding store). */
export class ReplyStateError extends Error {
 constructor(message:string,readonly detail:{code?:string;reason?:string;unsaved?:boolean;visible?:boolean}={}){super(message);}
 get code():string|undefined{return this.detail.code;}
 get reason():string|undefined{return this.detail.reason;}
 get unsaved():boolean{return this.detail.unsaved===true;}
 /** A durable save failed only AFTER the rename: the new file is visible (a restart loads it) but its directory entry was not proven durable. */
 get visible():boolean{return this.detail.visible===true;}
}
/** Why a write failed, in words a person can act on. */
export function saveReason(code:string|undefined):string{
 switch(code){
  case'ENOSPC':return'the disk is full';
  case'EDQUOT':return'the disk quota is used up';
  case'EROFS':return'the disk is read-only';
  case'EACCES':case'EPERM':return'permission was denied';
  case'EIO':return'the disk reported an error';
  default:return'the file could not be written';
 }
}
/**
 * Tracks one store's save failures across a degraded episode: one stderr line on entering it (with the cause), one on recovery, none in between.
 * `label` names the store in those lines ("reply state", "send journal").
 */
export class SaveHealth{
 lastError?:{code:string;reason:string;at:number};
 constructor(private label:string,private file:string|undefined,private now:()=>number=Date.now,private log:(m:string)=>void=(m)=>console.error(m),private verb:'is'|'are'='is'){}
 get degraded():boolean{return this.lastError!==undefined;}
 failed(e:unknown):{code:string;reason:string}{
  const code=e instanceof ReplyStateError&&e.code?e.code:'EUNKNOWN',reason=e instanceof ReplyStateError&&e.reason?e.reason:saveReason(undefined);
  if(!this.lastError)this.log(`gc-mcp: ${this.label} ${this.verb} memory-only: ${reason} (${code}) writing ${this.file?path.basename(this.file):'state'}`);
  this.lastError={code,reason,at:this.now()};
  return{code,reason};
 }
 ok(){if(this.lastError){this.lastError=undefined;this.log(`gc-mcp: ${this.label} ${this.verb} saved again`);}}
}
/** Larger than this and loadPrivateJson refuses the file; writers must stay well under it. */
export const PRIVATE_JSON_MAX_BYTES=1_000_000;
export function loadPrivateJson(file: string): unknown | undefined {
 let fd: number | undefined;
 try {
  if (!fs.lstatSync(file).isFile()) throw Error("not a regular file");
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||(stat.mode&0o077)!==0||(process.getuid&&stat.uid!==process.getuid())||stat.size>PRIVATE_JSON_MAX_BYTES)throw Error("invalid file");
  return JSON.parse(fs.readFileSync(fd,"utf8"));
 }catch(e){
  if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;
  throw new ReplyStateError("Invalid reply state; refusing to discard continuity metadata");
 }finally{if(fd!==undefined)fs.closeSync(fd);}
}
/**
 * Directories whose ENTRY in their parent was created here but whose parent has not been fsynced yet. mkdir -p creates several levels, and a power loss can drop any of them
 * (and the files below) unless each level's parent is synced. An entry stays until its fsync has succeeded: after a failed sync the directory exists, so the next mkdir
 * creates nothing and would look clean.
 */
const pendingParents = new Set<string>();
/** mkdir -p (0700) for every place that creates a state or audit directory. Throws exactly as mkdirSync does; records the parent of each level it created. */
export function ensurePrivateDir(dir: string): void {
  const first = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  const top = path.resolve(first);
  for (let cur = path.resolve(dir); ; cur = path.dirname(cur)) {
    pendingParents.add(path.dirname(cur));
    if (cur === top || path.dirname(cur) === cur) break;
  }
}
/** True when `dir` is `p` or inside it. path.relative, not a prefix test: "/" + separator doubles, and "/a/b" must not match "/a/bc". */
export function isAtOrAbove(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(p), path.resolve(dir));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
/** fsyncs the pending parents at or above `dir`, top first, removing each only after its sync succeeded. Throws on the first failure (the rest stay pending). */
function syncPendingParents(dir: string): void {
  const here = path.resolve(dir);
  const due = [...pendingParents].filter((p) => isAtOrAbove(p, here)).sort((a, b) => a.length - b.length);
  for (const p of due) {
    const fd = fs.openSync(p, fs.constants.O_RDONLY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    pendingParents.delete(p);
  }
}
/** Files whose last save only reached "visible, not proven durable": one stderr line per episode, cleared by the next clean save. */
const syncWarned = new Set<string>();
/**
 * Atomic write: temp file, fsync, rename, directory fsync. A failure BEFORE the rename leaves the old file and throws. A failure of the directory fsync AFTER
 * the rename does not throw: the new file is already what every later read and restart loads, so reporting it as unsaved would leave the caller's memory and the disk
 * disagreeing (for OAuth refresh rotation, a restart would then honour the new token while the client was told to retry with the old one). It is logged once instead.
 * `durable: true` (the send journal's pre-POST intent) is the exception: the intent must survive a power loss, because after one a vanished pending entry would allow a second
 * send of a message that was already delivered, so an unsynced directory is a failed save and throws.
 */
export function savePrivateJson(file:string,value:unknown,opts:{durable?:boolean}={}):void{
 const temp=`${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
 let fd:number|undefined,renamed=false;
 try{
  ensurePrivateDir(path.dirname(file));
  fd=fs.openSync(temp,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY,0o600);
  fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
  fs.renameSync(temp,file);renamed=true;
  const directory=fs.openSync(path.dirname(file),fs.constants.O_RDONLY);
  try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}
  syncPendingParents(path.dirname(file));   // every level this process created: a strict save fails here (visible:true) rather than POSTing on a directory a power loss could drop
  syncWarned.delete(file);
 }catch(e){
  const code=(e as NodeJS.ErrnoException)?.code;
  if(renamed&&!opts.durable){
   if(!syncWarned.has(file)){syncWarned.add(file);console.error(`gc-mcp: ${path.basename(file)} was saved but its directory could not be synced: ${saveReason(typeof code==='string'?code:undefined)} (${typeof code==='string'?code:'EUNKNOWN'}); it may not survive a power loss`);}
  }else throw new ReplyStateError("Reply state could not be saved",{code:typeof code==='string'?code:'EUNKNOWN',reason:saveReason(code),unsaved:true,visible:renamed});
 }
 finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(temp);}catch{/* rename consumed it, or creation failed */}}
}
