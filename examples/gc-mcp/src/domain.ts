// Deliberately smaller than the API schemas: no force, reassign, config or destructive actions.
import {z} from 'zod';
import type {components} from './api-types.js';
const text=z.string().max(4000).refine(v=>!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v));
const name=z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/).refine(v=>!v.split('/').some(p=>p==='..'||p==='.'));
// gcw-5vp0x: mail's notify and dedup are the API's (and the CLI's) own options, passed through unchanged.
const dedupKey=z.string().min(1).max(256).refine(v=>!/[\u0000-\u001f\u007f]/.test(v));
/** notify's description on a mail tool whose CLI equivalent is cli. */
export function notifyHint(cli:string):string{
 return `notify: true asks Gas City for a recipient turn about this message, the same as \`${cli}\`. It is delivered when the agent's current turn ends and never interrupts it, and it wakes the agent if it is asleep. It is sent once per message, even when earlier mail is unread, and dropped if the message is read first. Without notify the mail just waits in the inbox: the agent sees it only when it next starts a turn, and a sleeping agent is not woken. Use notify when the agent should act on this soon. To interrupt it now, use send_to_session with interrupt_now instead. It does nothing when sending to human.`;
}
export const DEDUP_HINT='Optional key for repeating alerts, the same as `gc mail send --dedup`: the send is skipped while an earlier message with this key is still unarchived in the recipient\'s mailbox.';
/** The mail tools' notify and dedup arguments (gcw-5vp0x), which GC_MCP_MAIL_NOTIFY=0 leaves off. */
export const MAIL_NOTIFY_ARGS=['notify','dedup'] as const;
export const DOMAIN_SCHEMAS={
 mail_send:z.strictObject({to:name,subject:text.min(1),body:text.optional(),rig:name.optional(),notify:z.boolean().optional().describe(notifyHint('gc mail send --notify')),dedup:dedupKey.optional().describe(DEDUP_HINT)}),
 mail_reply:z.strictObject({body:text.min(1),subject:text.optional(),notify:z.boolean().optional().describe(notifyHint('gc mail reply --notify'))}),
 mail_mark_read:z.strictObject({}),
 bead_create:z.strictObject({title:text.min(1),description:text.optional(),rig:name,type:z.enum(['task','bug','feature','epic']).optional(),priority:z.number().int().min(0).max(4).optional(),labels:z.array(name).max(20).optional(),parent:name.optional()}),
 bead_sling:z.strictObject({target:name,bead:name,rig:name,formula:name.optional()}),
} as const;
export type DomainOp=keyof typeof DOMAIN_SCHEMAS;
// These assignments bind the selected writable subset to the generated API contract.
type Bodies=components['schemas'];
type Check<T extends U,U>=T;
type _Send=Check<z.output<typeof DOMAIN_SCHEMAS.mail_send>,Bodies['MailSendInputBody']>;
type _Reply=Check<z.output<typeof DOMAIN_SCHEMAS.mail_reply>,Bodies['MailReplyInputBody']>;
type _Create=Check<z.output<typeof DOMAIN_SCHEMAS.bead_create>,Bodies['BeadCreateInputBody']>;
type _Sling=Check<z.output<typeof DOMAIN_SCHEMAS.bead_sling>,Bodies['SlingInputBody']>;
