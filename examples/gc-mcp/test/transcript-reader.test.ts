import {it,expect} from 'vitest';
import {buildTools,type Deps} from '../src/tools.js';
import {GcClient} from '../src/gc-client.js';
import {replyId} from '../src/voice.js';
import {clean} from '../src/text.js';
import {redactText} from '../src/redact.js';
const row=(id:string,text:string)=>({id,role:'assistant',text,timestamp:'2026-11-23T12:48:07Z'});
function world(rows:any[]){
 let now=1800000000000;const calls:URL[]=[];const sessions=[{id:'s1',alias:'helper',state:'active'}];
 const state:{rows:any[];format?:string;response?:unknown}={rows,format:"conversation"};
 const gc=new GcClient({baseUrl:'http://127.0.0.1:1',city:'gc2',fetchImpl:(async(url:any)=>{
  const u=new URL(url);calls.push(u);
  if(u.pathname.endsWith('/sessions'))return Response.json({items:sessions,total:sessions.length});
  if('response'in state)return Response.json(state.response);
  const before=u.searchParams.get('before');if(before&&!state.rows.some(r=>r.id===before))return Response.json({detail:'cursor invalidated'},{status:409});const source=before?state.rows.slice(0,state.rows.findIndex(r=>r.id===before)):state.rows;
  return Response.json({id:'s1',format:state.format,turns:source,pagination:{has_older_messages:false,total_message_count:source.length,returned_message_count:source.length}});
 })as typeof fetch});
 const d:Deps={gc,mailAgent:'human',now:()=>new Date(now),defaultSession:'helper'};
 const tool=(principal='a',deps=d)=>{const t=buildTools(deps,{client:'same display',principal,scopes:['gc:read']}).find(t=>t.name==='read_session');expect(t,'faithful reader is discoverable').toBeDefined();return t!;};
 return {tool,d,calls,state,sessions,advance:()=>{now+=300001;}};
}
it('reads a long report once without flattening, clipping links or inventing summaries',async()=>{
 const text='# PR #2740 — show/hide Övrigt column\n\n- Diagnosis confidence: moderate.\n- Evidence: https://example.com/pr/2740\n\n```text\n  keep whitespace\n```\n'+('Useful evidence. '.repeat(300));
 const w=world([row('native-entry',text)]);const r=await w.tool().handler({last:1});
 expect(r.structured.messages).toMatchObject([{text,source_entry_id:'native-entry',message_end:true}]);
 expect(r.structured).toMatchObject({snapshot_end:true,completion:'not_proven',projection:'conversation',transformation:'secret_redaction_only'});
 expect((r.structured.terminal as any).argv).toEqual(['gc','session','logs','s1','--tail','0']);
 expect(r.text.length).toBeLessThanOrEqual(280);expect(Buffer.byteLength(JSON.stringify(r.structured))).toBeLessThanOrEqual(16384);
});
it('splits only oversized messages, reconstructs Unicode/escaped text and redacts before slicing',async()=>{
 for(const page_bytes of [8192,16384,32768]){
  const text=('漢字 😀 "\\\n'.repeat(7000))+'\nBearer abcdefghijklmnopqrstuvwxyz012345';const w=world([row('e',text)]);let r=await w.tool().handler({last:1,page_bytes});let combined='',count=0;
  for(;;){expect(Buffer.byteLength(JSON.stringify(r.structured))).toBeLessThanOrEqual(page_bytes);
   for(const m of r.structured.messages as any[]){expect(m.offset).toBe(combined.length);expect(m.text).not.toMatch(/[\uD800-\uDBFF]$/);combined+=m.text;}
   if(r.structured.snapshot_end)break;const args=(r.structured.continue_read as any).arguments;r=await w.tool().handler(args);if(++count>100)throw Error('pagination stalled');
  }
  expect(combined).toBe(redactText(text));expect(combined).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
 }
});
it('pins snapshot pages across transcript growth/compaction and lost response retries',async()=>{
 const text='old passage '.repeat(4000);const w=world([row('e',text)]);const first=await w.tool().handler({last:1,page_bytes:8192});const args=(first.structured.continue_read as any).arguments;
 w.state.rows=[row('new','different conversation segment')];const a=await w.tool().handler(args),b=await w.tool().handler(args);
 expect(a).toEqual(b);expect(JSON.stringify(a)).not.toContain('different conversation segment');
 expect(w.calls.filter(u=>u.pathname.endsWith('/transcript'))).toHaveLength(1);
});
it('keeps cursors private to actual client IDs, expires them and loses them honestly on restart',async()=>{
 const w=world([row('e','long '.repeat(9000))]);const first=await w.tool().handler({page_bytes:8192});const args=(first.structured.continue_read as any).arguments;
 expect((await w.tool('b').handler(args)).structured.reason).toBe('cursor_unavailable');
 expect((await w.tool('a',{...w.d}).handler(args)).structured.reason).toBe('cursor_unavailable');
 w.advance();expect((await w.tool().handler(args)).structured.reason).toBe('cursor_unavailable');
});
it('rechecks current access and exact session identity before returning cached pages',async()=>{
 const w=world([row('e','long '.repeat(9000))]);const first=await w.tool().handler({page_bytes:8192});const args=(first.structured.continue_read as any).arguments;
 w.d.readDeny=['helper'];expect((await w.tool().handler(args)).structured.reason).toBe('denied_session');
 w.d.readDeny=[];w.sessions.splice(0,1,{id:'replacement',alias:'s1',state:'active'});
 expect((await w.tool().handler(args)).structured.reason).toBe('snapshot_target_unavailable');
});
it('preserves window and message boundaries, and provides a client-bound older-history read',async()=>{
 const w=world([row('a','older'),row('b','middle'),row('c','latest')]);const r=await w.tool().handler({last:1});
 expect(r.structured.messages).toMatchObject([{text:'latest',message_end:true}]);expect((r.structured.history as any).omitted_in_segment).toBe(2);
 const older=await w.tool().handler((r.structured.older_read as any).arguments);
 expect(older.structured.messages).toMatchObject([{text:'middle'}]);expect(w.calls.at(-1)?.searchParams.get('before')).toBe('c');
 expect((await w.tool('b').handler((r.structured.older_read as any).arguments)).structured.reason).toBe('cursor_unavailable');
});
it('discloses missing native IDs and rejects conflicting continuation arguments',async()=>{
 const w=world([{role:'assistant',text:'no stable native id'}]);const r=await w.tool().handler({});
 expect(r.structured.older_read).toBeUndefined();expect((r.structured.messages as any[])[0].source_entry_id).toBeUndefined();
 const l=world([row('e','x'.repeat(40000))]);const first=await l.tool().handler({});const cursor=(first.structured.continue_read as any).arguments.cursor;
 expect((await l.tool().handler({cursor,session:'other'})).structured.reason).toBe('conflicting_cursor');
});

it('reads the selected older reply faithfully and never substitutes a newer reply after compaction',async()=>{
 const original='## Evidence\n\nPR #2740 — show/hide Övrigt column. https://example.com/pr/2740';
 const w=world([row('a',original),row('b','newer')]);const id=replyId('2026-11-23T12:48:07Z',clean(original));
 const selected=await w.tool().handler({reply_id:id});expect(selected.structured.messages).toMatchObject([{text:original}]);
 w.state.rows=[row('b','newer')];const missing=await w.tool().handler({reply_id:id});expect(missing.structured.reason).toBe('reply_unavailable');expect(missing.structured.messages).toBeUndefined();
});

it('evicts bounded snapshots explicitly instead of silently replacing an old passage',async()=>{
 const w=world([row('e','content '.repeat(7000))]);const first=await w.tool().handler({page_bytes:8192});const args=(first.structured.continue_read as any).arguments;
 for(let i=0;i<16;i++)await w.tool().handler({page_bytes:8192});
 expect((await w.tool().handler(args)).structured.reason).toBe('cursor_unavailable');
});

it('reports an invalidated older-history boundary separately from an empty/end snapshot',async()=>{
 const w=world([row('a','older'),row('b','latest')]);const first=await w.tool().handler({last:1});const args=(first.structured.older_read as any).arguments;
 w.state.rows=[row('replacement','compacted segment')];const gone=await w.tool().handler(args);
 expect(gone.structured).toMatchObject({found:false,reason:'history_unavailable'});expect(gone.structured.snapshot_end).toBeUndefined();expect(gone.structured.messages).toBeUndefined();
});

it('reconstructs context-sensitive redaction boundaries without losing long URL text',async()=>{
 const text='https://example.com/'+'Gq9'.repeat(10000)+'/file';expect(redactText(text)).toBe(text);
 for(const page_bytes of [8192,16384,32768]){
  const w=world([row('e',text)]);let r=await w.tool().handler({last:1,page_bytes}),joined='',pages=0;
  for(;;){expect(Buffer.byteLength(JSON.stringify(r.structured))).toBeLessThanOrEqual(page_bytes);for(const m of r.structured.messages as any[]){expect(m.offset).toBe(joined.length);joined+=m.text;expect(m.next_offset).toBe(joined.length);}if(r.structured.snapshot_end)break;r=await w.tool().handler((r.structured.continue_read as any).arguments);expect(++pages).toBeLessThan(20);}
  expect(joined).toBe(text);
 }
});
it('refuses terminal-pane fallbacks and unsupported or missing projection provenance',async()=>{
 for(const format of ['text','raw','structured',undefined]){
  const w=world([{role:'output',text:'A clipped terminal-pane preview'}]);w.state.format=format;
  const r=await w.tool().handler({});expect(r.structured).toMatchObject({found:false,reason:'conversation_unavailable'});
  expect(r.structured.messages).toBeUndefined();expect(r.structured.snapshot_end).toBeUndefined();expect(r.structured.history).toBeUndefined();
 }
 const malformed=world([]);malformed.state.response=null;expect((await malformed.tool().handler({})).structured.reason).toBe('conversation_unavailable');
});
it('separates excluded older entries from newer entries when selecting a reply',async()=>{
 const w=world([row('a','first'),row('b','second')]);const r=await w.tool().handler({reply_id:replyId('2026-11-23T12:48:07Z','first')});
 expect(r.structured.history).toMatchObject({omitted_in_segment:1,older_omitted_in_segment:0,newer_omitted_in_segment:1,older_history:'none_reported'});
 expect(r.structured.older_read).toBeUndefined();
});
it('measures the final guarded representation when clipped metadata expands under redaction',async()=>{
 const w=world([{...row('e','readable words '.repeat(3000)),role:'r'.repeat(17)+' token: fixture-value'}]);
 const r=await w.tool().handler({last:1,page_bytes:8192});
 expect(Buffer.byteLength(JSON.stringify(r.structured))).toBeLessThanOrEqual(8192);
 expect(JSON.stringify(r.structured)).not.toContain('fixture-value');
});

// gcw-xbixf: chat-sized pages (GC_MCP_CHAT_READS, on unless Deps.chatReads is false). Snapshot ids and refs are random, so compare with them blanked.
const UUID=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const same=(r:unknown)=>JSON.parse(JSON.stringify(r).replace(UUID,'<uuid>'));
const longReport=Array.from({length:300},(_,i)=>`Line ${i+1}: evidence https://example.com/${i} keeps its link.`).join('\n');
it('chat reads: voice and no mode page exactly like the switch-off reader; switch off lists and honours neither field',async()=>{
 const w=world([row('a','short'),row('e',longReport)]);const off={...w.d,chatReads:false};
 const old=same(await w.tool('a',off).handler({last:2}));
 expect(same(await w.tool().handler({last:2}))).toEqual(old);
 expect(same(await w.tool().handler({last:2,mode:'voice'}))).toEqual(old);
 expect(same(await w.tool().handler({last:2,mode:'voice',max_chars:500}))).toEqual(old);
 expect(same(await w.tool('a',off).handler({last:2,mode:'chat',max_chars:500}))).toEqual(old);
 const on=w.tool(),t=w.tool('a',off);
 expect(Object.keys(t.inputShape)).not.toContain('mode');expect(Object.keys(t.inputShape)).not.toContain('max_chars');expect(t.description).not.toMatch(/max_chars/);
 expect(Object.keys(on.inputShape)).toEqual([...Object.keys(t.inputShape),'mode','max_chars']);expect(on.description.startsWith(t.description)).toBe(true);
});
it('chat reads: chat mode caps each page at 3000 text characters, keeps formatting and the untrusted flag on every page, and covers the text exactly',async()=>{
 const w=world([row('a','short'),row('e',longReport)]);let r=await w.tool().handler({last:2,mode:'chat'});
 const joined:Record<string,string>={},pages:any[]=[];
 for(let n=0;;n++){
  const s=r.structured as any;pages.push(s);
  expect(s).toMatchObject({found:true,untrusted:true,completion:'not_proven',mode:'chat',max_chars:3000});
  expect(s.messages.reduce((k:number,m:any)=>k+m.text.length,0)).toBeLessThanOrEqual(3000);
  for(const m of s.messages){joined[m.role+m.at+(m.source_entry_id??'')]??='';expect(m.offset).toBe(joined[m.role+m.at+(m.source_entry_id??'')].length);joined[m.role+m.at+(m.source_entry_id??'')]+=m.text;}
  if(s.snapshot_end)break;if(n>40)throw Error('pagination stalled');
  r=await w.tool().handler(s.continue_read.arguments);
 }
 expect(pages.length).toBeGreaterThan(longReport.length/3000);
 expect(Object.values(joined)).toEqual(['short',longReport]);   // links and newlines preserved: chat pages are not cleaned, only split
});
it('chat reads: max_chars alone implies chat; bounds are enforced; a cursor keeps its page size and refuses new sizing',async()=>{
 const w=world([row('e',longReport)]);const t=w.tool();
 for(const bad of [199,8001,2.5])expect((t.inputShape.max_chars as any).safeParse(bad).success,String(bad)).toBe(false);
 expect((t.inputShape.mode as any).safeParse('shout').success).toBe(false);
 const first=await t.handler({last:1,max_chars:500});const s=first.structured as any;
 expect(s).toMatchObject({mode:'chat',max_chars:500});expect(s.messages[0].text.length).toBeLessThanOrEqual(500);
 const next=await t.handler(s.continue_read.arguments);expect((next.structured as any).messages[0].text.length).toBeLessThanOrEqual(500);expect(next.structured).toMatchObject({max_chars:500});
 expect((await t.handler({...s.continue_read.arguments,max_chars:800})).structured.reason).toBe('conflicting_cursor');
 expect((await t.handler({...s.continue_read.arguments,mode:'chat'})).structured.reason).toBe('conflicting_cursor');
 const clamped=await t.handler({last:1,max_chars:1_000_000});expect(clamped.structured).toMatchObject({max_chars:8000});
 const big=await t.handler({last:1,mode:'chat',max_chars:8000,page_bytes:8192});   // the byte budget still applies under a char cap
 expect(Buffer.byteLength(JSON.stringify(big.structured))).toBeLessThanOrEqual(8192);
});
