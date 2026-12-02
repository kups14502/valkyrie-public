import { getAgent, getMail, getMessage, proposalCards, proposalsFor, type Message, type Proposal } from '../agentsStore.js'
import { mailDraft } from '../mailDraft.js'
import { redactSecrets } from './redact.js'
import { RAVEN_CHANNEL } from './types.js'
import { et } from './tools/util.js'

// A proposal as Raven reads it: everything its card in the thread shows, in full, plus where it
// stands (waiting, approved, done, failed, declined with his reason). Brendon, 2026-12-01: Raven
// told him to read a draft on the card because its tools had only the title. Used by the proposal
// and proposals tools (tools/agents.ts), agent_channel, and thread_read and thread_search
// (history.ts). Read only: approving and declining stay on the card. Secrets come back redacted.

const KIND_WORD: Record<string, string> = {
  mail_reply: 'mail reply', mail_new: 'new mail', ticket_note: 'internal ticket note', ticket_update: 'ticket change',
  ticket_create: 'new ticket', ticket_time: 'time entry', ticket_complete: 'ticket completion', feature: 'feature action',
}

export type ProposalRead = {
  id: number
  kind: string
  agent: string
  title: string
  status: Proposal['status']
  /** where it stands, in words */
  state: string
  proposed: string
  /** when he decided it (approved or declined), ET */
  decided?: string
  /** declined: the reason he gave */
  reason?: string
  /** approved: what came of it (sent, saved to drafts, the ticket line, the error) */
  result?: string
  /** the message in Raven's thread that carries its card */
  card?: number
  /** the agent's note on the card */
  note?: string
  /** the whole card: the mail as it goes out, the note, every change, every field */
  content: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v))
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const list = (v: unknown): string => (Array.isArray(v) ? v.map(str).filter(Boolean).join(', ') : str(v))
const who = (name: string, address: string) => (name && address ? `${name} <${address}>` : name || address)
const when = (v: unknown) => et(str(v)) || str(v)

function stateOf(p: Proposal, mail: boolean, agentOn: boolean): string {
  switch (p.status) {
    case 'pending': return agentOn ? 'waiting for Brendon' : 'waiting, but its agent is switched off'
    case 'running': return mail ? 'approved, with thor to send' : 'approved, running'
    case 'done': return 'approved and done'
    case 'failed': return 'approved, but it failed (he can try again or decline it)'
    case 'declined': return 'declined'
    default: return p.status
  }
}

/** What a reply answers: the mail Valkyrie holds, or the message read on thor. */
function repliesTo(pl: Record<string, unknown>): string {
  const subject = str(pl.subject)
  if (pl.messageId) {
    if (pl.followUp === true) return `a follow-up in the thread of his own message to ${list(pl.toList ?? pl.to)}${subject ? `, "${subject}"` : ''}`
    const box = pl.fromSupport === true ? 'the support mailbox' : str(pl.mailbox) || 'his mailbox'
    return `a message in ${box} from ${who(str(pl.toName), str(pl.to))}${pl.received ? `, received ${when(pl.received)}` : ''}`
      + `${subject ? `, "${subject}"` : ''}${pl.n != null ? ` (mail #${pl.n})` : ''}`
  }
  const n = Number(pl.n)
  const held = Number.isFinite(n) && n > 0 ? getMail(n) : null
  if (held) return `mail #${held.n} from ${who(held.fromName, held.fromAddress)}, received ${when(held.receivedAt)}, "${held.subject}"`
  return `mail #${str(pl.n) || '?'} from ${who(str(pl.toName), str(pl.to))}${subject ? `, "${subject}"` : ''} (no longer held in Valkyrie)`
}

function mailContent(p: Proposal): string[] {
  const d = mailDraft(p)!
  const pl = p.payload
  const out = [`From: ${d.from || '?'}`, `To: ${d.to.join(', ') || '?'}`]
  const cc = [...d.cc, ...(d.ccNote ? [d.ccNote] : [])].join(', ')
  out.push(`Cc: ${cc || '(none)'}`, `Subject: ${d.subject || '(no subject)'}`)
  if (p.kind === 'mail_reply') {
    out.push(`In reply to: ${repliesTo(pl)}`)
    if (pl.replyAll === true) out.push('Reply all: yes')
  }
  if (pl.ticketId != null) out.push(`Ticket: id ${str(pl.ticketId)}`)
  if (pl.how === 'draft') out.push('Approved as: save to Outlook drafts')
  out.push('', p.status === 'done' && pl.how !== 'draft' ? 'Body (as sent):' : 'Body:')
  out.push(d.missing ? '(no body stored: draft missing, nothing to send)' : d.body)
  if (!d.missing) {
    const last = d.body.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? ''
    let signs = false
    try { signs = new RegExp(d.closingRe, 'i').test(last) } catch { /* the closing goes on */ }
    out.push('', 'Added under it when it goes out:', ...(signs ? [] : [d.closing]), d.signature || '(his signature: not set on odin)')
  }
  return out
}

const ticketLine = (pl: Record<string, unknown>) => `Ticket: ${str(pl.number) || '?'}${pl.ticketId != null ? ` (id ${str(pl.ticketId)})` : ''}`

/** The change lines the card shows, with a clipped line put back in full the way the card does for the resolution. */
function changeLines(pl: Record<string, unknown>, full: Record<string, string>): string[] {
  if (!Array.isArray(pl.changes)) return []
  return pl.changes.map(str).map((l) => {
    for (const [label, text] of Object.entries(full)) if (text && l.startsWith(`${label}: `)) return `${label}: ${text}`
    return l
  })
}

function entryLines(e: Record<string, unknown>): string[] {
  return [
    `Hours: ${str(e.hours)}`,
    ...(e.start ? [`Start: ${when(e.start)}`] : []),
    `Work type: ${str(e.workType) || 'the ticket\'s own'}${e.nonBillable ? ', non-billable' : ''}`,
    `Summary: ${str(e.summary)}`,
    ...(e.internalNotes ? [`Internal notes: ${str(e.internalNotes)}`] : []),
  ]
}

function content(p: Proposal): string[] {
  const pl = p.payload
  switch (p.kind) {
    case 'mail_reply':
    case 'mail_new':
      return mailContent(p)
    case 'ticket_note':
      return [ticketLine(pl), `Note title: ${str(pl.title)}`, '', 'Note (internal):', str(pl.text)]
    case 'ticket_update': {
      // proposals from before 2026-11-23 carry the fields flat, not under patch
      const patch = Object.keys(obj(pl.patch)).length ? obj(pl.patch) : pl
      const lines = changeLines(pl, { Resolution: str(patch.resolution) })
      const fields = ['status', 'priority', 'queue', 'assignToBrendon', 'assignTo', 'due', 'companyId', 'contactId', 'title', 'description', 'resolution']
        .filter((k) => patch[k] !== undefined && patch[k] !== '').map((k) => `${k}: ${str(patch[k])}`)
      return [ticketLine(pl), '', 'Changes (new value, was old value):', ...(lines.length ? lines : fields),
        ...(pl.closes === true ? ['', 'Completing it emails the contact the resolution.'] : [])]
    }
    case 'ticket_time': {
      const e = obj(pl.entry)
      // the card's lines cut the summary at 600 and the notes at 400 characters: here they are whole
      const lines = changeLines(pl, { Summary: str(e.summary), 'Internal notes': str(e.internalNotes) })
      return [ticketLine(pl), '', 'Time entry:', ...(lines.length ? lines : entryLines(e))]
    }
    case 'ticket_complete': {
      const e = pl.entry ? obj(pl.entry) : null
      const done = Array.isArray(pl.done) ? pl.done.map(str) : []
      const title = str(pl.noteTitle) || 'Resolution'
      const resolution = str(pl.resolution) || str(pl.note)
      const lines = changeLines(pl, { [`Internal note, ${title}`]: str(pl.note), Resolution: resolution })
      return [
        ticketLine(pl), '', 'Steps, in order:',
        ...(lines.length ? lines : [
          `Internal note, ${title}: ${str(pl.note)}`, ...(e ? entryLines(e) : []), 'Status: Complete', `Resolution: ${resolution}`,
        ]),
        '', 'Completing it emails the contact the resolution.',
        ...(done.length ? [`Steps already done: ${done.join(', ')}`] : []),
      ]
    }
    case 'ticket_create':
      return [
        `Company: ${str(pl.company)}${pl.companyId != null ? ` (id ${str(pl.companyId)})` : ''}`,
        pl.contactId != null ? `Contact: ${str(pl.contact) || str(pl.contactId)} (Autotask emails them that it was created)` : 'Contact: none (internal, nobody is emailed)',
        `Title: ${str(pl.title)}`,
        ...(pl.priority ? [`Priority: ${str(pl.priority)}`] : []),
        ...(pl.queue ? [`Queue: ${str(pl.queue)}`] : []),
        ...(pl.n != null ? [`From mail: #${str(pl.n)}`] : []),
        '', 'Description:', str(pl.description),
      ]
    case 'feature':
      return [`Feature: ${str(pl.feature)}`, `Action: ${str(pl.action)}`, `Args: ${JSON.stringify(pl.args ?? {})}`]
    default:
      return [`Payload: ${JSON.stringify(pl, null, 1)}`]
  }
}

/** One proposal, everything its card shows, secrets redacted. */
export function proposalRead(p: Proposal, opts: { card?: number | null; note?: boolean } = {}): ProposalRead {
  const agent = getAgent(p.agentId)
  const mail = p.kind === 'mail_reply' || p.kind === 'mail_new'
  const out: Omit<ProposalRead, 'content'> = {
    id: p.id, kind: p.kind, agent: agent ? `${agent.name} (@${agent.id})` : `@${p.agentId}`, title: redactSecrets(p.title),
    status: p.status, state: stateOf(p, mail, agent?.enabled !== false), proposed: et(p.createdAt),
  }
  // a decline is final; an approval's time is decidedAt (kept through running, done and failed)
  const decided = p.status === 'declined' ? p.updatedAt : p.status === 'pending' ? null : p.decidedAt
  if (decided) out.decided = et(decided)
  if (p.status === 'declined') out.reason = p.result ? redactSecrets(p.result) : '(no reason given)'
  else if (p.result) out.result = redactSecrets(p.result)
  const card = opts.card === undefined ? proposalCards(RAVEN_CHANNEL, [p.id]).get(p.id) : opts.card
  if (card) out.card = card
  if (opts.note !== false) {
    const m = p.messageId ? getMessage(p.messageId) : null
    const note = m?.text.trim() || str(p.payload.note).trim()
    if (note) out.note = redactSecrets(note)
  }
  // the card last: where it stands reads first
  return { ...out, content: redactSecrets(content(p).join('\n').trim()) }
}

/** A proposal as a block of text, for thread_read: one head line, then the whole card. */
export function proposalBlock(p: Proposal): string {
  const r = proposalRead(p, { card: null, note: false })
  const head = [`proposal #${r.id}`, KIND_WORD[r.kind] ?? r.kind, `by ${r.agent}`, `${r.state}${r.decided ? ` ${r.decided}` : ''}`]
  const out = [`[${head.join(' · ')}]`, `Title: ${r.title}`]
  if (r.reason) out.push(`Declined because: ${r.reason}`)
  if (r.result) out.push(`Result: ${r.result}`)
  out.push(r.content, `[end of proposal #${r.id}]`)
  return out.join('\n')
}

/** The proposals a message carries: its own, and the ones folded into an agent's relay. */
export function messageProposalIds(m: Pick<Message, 'proposalId' | 'meta'>): number[] {
  const ids = [...(m.proposalId ? [m.proposalId] : []), ...(m.meta.relay?.proposalIds ?? [])]
  return [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))]
}

/** Each of these messages' proposals, looked up at once. */
export function proposalsOf(msgs: Pick<Message, 'proposalId' | 'meta'>[]): Map<number, Proposal> {
  return proposalsFor([...new Set(msgs.flatMap(messageProposalIds))])
}
