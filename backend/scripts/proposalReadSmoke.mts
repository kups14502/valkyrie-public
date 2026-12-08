/**
 * Proposal read smoke test: Raven reads every proposal in full, exactly what its card shows, waiting or
 * decided (lib/raven/proposalRead.ts): the proposal and proposals tools, agent_channel, thread_read and
 * thread_search. Read only, secrets redacted.
 *
 * The agent and thread tools run on an in-process McpServer driven by the SDK's own Client, so the
 * schemas are what a real run sees. Proposals and messages are written straight into a scratch store;
 * nothing reaches thor, Autotask or Claude.
 *
 * Runs on thor or odin, against a scratch data dir:
 *   VALKYRIE_DATA_DIR=<scratch> npx tsx scripts/proposalReadSmoke.mts
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'

const LIVE_DIR = path.join(homedir(), 'valkyrie', 'backend', 'data')
const real = (p: string) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const dataDir = process.env.VALKYRIE_DATA_DIR
if (!dataDir || real(dataDir) === real(LIVE_DIR)) {
  console.error('proposalReadSmoke: set VALKYRIE_DATA_DIR to a scratch directory')
  process.exit(2)
}
const conf = path.join(dataDir, 'proposal-read-conf')
fs.mkdirSync(conf, { recursive: true })
fs.writeFileSync(path.join(conf, 'work-agents.json'), JSON.stringify({
  franchises: [
    { key: 'east', label: 'East', company: 'East IT', envFile: 'autotask-east.env', web: 'https://ww5.autotask.net', brendonResource: 1001, supportCc: 'help@east.example', mailbox: 'me@east.example', ownDomains: ['east.example'], agent: { id: 'east-triage', name: 'East Triage', role: 'Tickets for East', topic: 'East tickets' }, brief: 'East.' },
  ],
  self: ['me@east.example'], mailboxRoutes: {}, defaultFranchise: 'east', teamsFranchise: null, skipDomains: [],
  mailOut: { from: 'me@east.example', signature: 'Pat Example\nEast IT' },
}))
Object.assign(process.env, {
  VALKYRIE_CONF_DIR: conf, PROJECT_FILES_URL: 'http://127.0.0.1:9', PROJECT_FILES_TOKEN: '', AGENTS_DELAY_SCALE: '100000',
  THOR_LAUNCHER_HOST: '127.0.0.1', THOR_LAUNCHER_PORT: '9', THOR_LAUNCHER_TOKEN: '',
})

// imported only now: the stores open their databases and read the env at import time
const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const store = await import('../src/lib/agentsStore.ts')
const agents = await import('../src/lib/agents.ts')
const { declineProposal } = await import('../src/lib/agentActions.ts')
const { ensureRavenChannel } = await import('../src/lib/raven/channel.ts')
const { redactSecrets } = await import('../src/lib/raven/redact.ts')
const { registerAgentTools } = await import('../src/lib/raven/tools/agents.ts')
const { registerThreadTools } = await import('../src/lib/raven/tools/thread.ts')

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; return }
  fail++
  console.log(`FAIL ${name}`, got === undefined ? '' : (typeof got === 'string' ? got : JSON.stringify(got, null, 1)).slice(0, 1500))
}

agents.syncRoster()
ensureRavenChannel()

let acted = 0
const server = new McpServer({ name: 'proposal-read-smoke', version: '0.0.0' })
const ctx = { runId: 'smoke', fromBrendon: false, acted: () => { acted += 1 }, post: () => {}, wakeRaven: () => {} }
registerAgentTools(server, ctx)
registerThreadTools(server, ctx)
const [a, b] = InMemoryTransport.createLinkedPair()
const cl = new Client({ name: 'proposal-read-smoke', version: '0.0.0' })
await server.connect(a)
await cl.connect(b)
type Res = { isError: boolean; text: string; json: any }
async function call(tool: string, args: Record<string, unknown> = {}): Promise<Res> {
  const r = await cl.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { type: string; text?: string }[] }
  const text = r.content?.[0]?.text ?? ''
  let json: unknown = null
  try { json = JSON.parse(text) } catch { /* plain text */ }
  return { isError: Boolean(r.isError), text, json }
}

const AGENT = 'east-triage'
/** A proposal posted the way agentActions.post does it, relayed into the thread the way agents.ts relays it. */
function propose(kind: store.ProposalKind, title: string, payload: Record<string, unknown>, note: string) {
  const p = store.addProposal({ agentId: AGENT, channelId: AGENT, kind, title, payload })
  const own = store.addMessage({ channelId: AGENT, author: AGENT, text: note, notify: true, proposalId: p.id })
  store.setProposalMessage(p.id, own.id)
  const relay = store.addMessage({
    channelId: 'raven', author: AGENT, text: note, proposalId: p.id,
    meta: { relay: { kind: 'agent', from: AGENT, label: 'East Triage', sourceMessageId: own.id } },
  })
  return { p: store.getProposal(p.id)!, own, relay }
}

// a body longer than any clip the tools had (agent_channel cut text at 1,500 characters)
const LONG = 'The second paragraph explains the shelf order in detail. '.repeat(40).trim()
const BODY = `Hi Dana,\n\nThe quote for the new laptops is ready: the price per unit is [PRICE] before tax.\n\n${LONG}\n\nThe last line says pomegranate once.`

// ---------------------------------------------------------- mail reply ---

const held = store.addMail({
  mailbox: 'work', address: 'me@east.example', graphId: 'G1', conversationId: 'c', subject: 'Laptop quote', fromName: 'Dana Park',
  fromAddress: 'dpark@beta.example', toList: 'me@east.example, Ann Lee <ann@beta.example>', ccList: '', receivedAt: '2026-12-01T16:50:00.000Z',
  body: 'What would three laptops cost?', webLink: null, importance: 'normal', focused: true, attachments: '',
})!
const reply = propose('mail_reply', 'Reply to Dana Park: Laptop quote', {
  n: held.n, franchise: 'east', body: BODY, replyAll: true, cc: [], note: 'Left a placeholder for the price.',
  to: 'dpark@beta.example', toName: 'Dana Park', subject: 'Laptop quote',
}, 'Left a placeholder for the price. Reply-all keeps Ann on it.')

let r = await call('proposal', { id: reply.p.id })
check('proposal: one by id', !r.isError && r.json?.id === reply.p.id && r.json.kind === 'mail_reply' && r.json.status === 'pending' && r.json.state === 'waiting for Brendon', r.json)
const c = String(r.json?.content ?? '')
check('proposal: From, To, Cc, Subject as the card shows them', c.includes('From: me@east.example') && c.includes('To: Dana Park <dpark@beta.example>, ann@beta.example')
  && c.includes('Cc: (none)') && c.includes('Subject: RE: Laptop quote'), c)
check('proposal: what it replies to, with the sender and the date in ET', c.includes(`In reply to: mail #${held.n} from Dana Park <dpark@beta.example>, received Tue, Dec 1, 11:50 AM ET, "Laptop quote"`) && c.includes('Reply all: yes'), c)
check('proposal: the whole body, never clipped', c.includes(BODY) && c.length > 2000, c.length)
check('proposal: the closing and signature added under it', c.includes('Added under it when it goes out:\nThank you,\nPat Example\nEast IT'), c.slice(-200))
check('proposal: the card and the agent note', r.json?.card === reply.relay.id && r.json.note === 'Left a placeholder for the price. Reply-all keeps Ann on it.' && / ET$/.test(r.json.proposed), r.json)

r = await call('proposals')
check('proposals: the waiting one in full', Array.isArray(r.json) && r.json.length === 1 && r.json[0].id === reply.p.id && String(r.json[0].content).includes(BODY), r.json)
r = await call('proposals', { agent: 'East Triage' })
check('proposals: by agent name', Array.isArray(r.json) && r.json[0]?.id === reply.p.id, r.json)

// ---------------------------------------------------------- declined ---

declineProposal(reply.p.id, 'pricing goes through the account manager.')
r = await call('proposal', { id: reply.p.id })
check('proposal: declined, with his reason and when', r.json?.status === 'declined' && r.json.state === 'declined' && r.json.reason === 'pricing goes through the account manager.'
  && / ET$/.test(r.json.decided ?? '') && String(r.json.content).includes(BODY), r.json)
r = await call('proposals')
check('proposals: a declined one is no longer waiting', /^No proposal is waiting/.test(r.text), r.text)

// ------------------------------------------------- thread_read and search ---

r = await call('thread_read', { id: reply.relay.id })
check('thread_read: the message with its whole card', !r.isError && r.text.startsWith(`#${reply.relay.id} · `) && r.text.includes('Left a placeholder for the price.')
  && r.text.includes(`[proposal #${reply.p.id} · mail reply · by East Triage (@east-triage) · declined `) && r.text.includes(BODY)
  && r.text.includes('Declined because: pricing goes through the account manager.') && r.text.includes('Subject: RE: Laptop quote')
  && r.text.trimEnd().endsWith(`[end of proposal #${reply.p.id}]`), r.text.slice(0, 1200))
if (process.env.SHOW) console.log(`\n--- thread_read id ${reply.relay.id}\n${r.text}\n---\n`)
r = await call('thread_search', { query: 'pomegranate' })
check('thread_search: a word only in the draft body finds its message', !r.isError && r.json?.hits?.[0]?.id === reply.relay.id
  && /^\[proposal #\d+\] .*pomegranate/.test(r.json.hits[0].snippet) && r.json.hits[0].proposals?.[0] === reply.p.id, r.json ?? r.text)
r = await call('thread_search', { query: '"account manager"' })
check('thread_search: his decline reason', r.json?.hits?.some((h: { id: number }) => h.id === reply.relay.id), r.json ?? r.text)
r = await call('thread_search', { query: 'dpark@beta.example' })
check('thread_search: the address it goes to', r.json?.hits?.some((h: { id: number }) => h.id === reply.relay.id), r.json ?? r.text)

// --------------------------------------------------------- agent_channel ---

r = await call('agent_channel', { agent: 'east-triage' })
const withProp = (r.json?.messages ?? []).find((m: { id: number }) => m.id === reply.own.id)
check('agent_channel: the proposal in full on its message', withProp?.proposals?.[0]?.id === reply.p.id && String(withProp.proposals[0].content).includes(BODY)
  && withProp.proposals[0].reason === 'pricing goes through the account manager.' && withProp.proposals[0].card === reply.relay.id, withProp)

// ------------------------------------------------------ the other kinds ---

const NOTE = `Client confirmed the scope on the call.\n\n${'Step detail for the record. '.repeat(80).trim()}`
const note = propose('ticket_note', 'Internal note on T20261201.0001: Scope', { franchise: 'east', ticketId: 11, number: 'T20261201.0001', title: 'Scope confirmed', text: NOTE }, 'An internal note for your approval.')
r = await call('proposal', { id: note.p.id })
check('ticket_note: the ticket, title and whole text', String(r.json?.content).includes('Ticket: T20261201.0001 (id 11)') && String(r.json.content).includes('Note title: Scope confirmed') && String(r.json.content).includes(NOTE), r.json)

const upd = propose('ticket_update', 'T20261201.0001: status Complete', {
  franchise: 'east', ticketId: 11, number: 'T20261201.0001', patch: { status: 'Complete', resolution: `Replaced the dock. ${'More resolution words. '.repeat(40).trim()}` },
  changes: ['Status: Complete (was In Progress)', 'Priority: High (was Medium)', 'Resolution: Replaced the dock. More resolution…'], closes: true,
}, 'Done on site.')
r = await call('proposal', { id: upd.p.id })
const uc = String(r.json?.content)
check('ticket_update: every field, new and old, the resolution in full', uc.includes('Status: Complete (was In Progress)') && uc.includes('Priority: High (was Medium)')
  && uc.includes(`Resolution: Replaced the dock. ${'More resolution words. '.repeat(40).trim()}`) && uc.includes('emails the contact'), uc)

const old = propose('ticket_update', 'T1: priority', { franchise: 'east', ticketId: 12, number: 'T1', priority: 'Low' }, 'An older card.')
r = await call('proposal', { id: old.p.id })
check('ticket_update: an older card with flat fields', String(r.json?.content).includes('priority: Low'), r.json)

const SUMMARY = `Reset the profile. ${'Summary words that run long. '.repeat(30).trim()}`
const time = propose('ticket_time', 'T20261201.0001: log 0.5 h', {
  franchise: 'east', ticketId: 11, number: 'T20261201.0001',
  entry: { hours: 0.5, summary: SUMMARY, internalNotes: 'Used the spare dock.', workType: 'Remote', start: '2026-12-01T15:00:00.000Z' },
  changes: ['Time: 0.5 h as Pat Example, Tue, Dec 1, 10:00 AM to 10:30 AM ET', 'Work type: Remote', `Summary: ${SUMMARY.slice(0, 599)}…`, 'Internal notes: Used the spare dock.'],
}, 'A time entry for your approval.')
r = await call('proposal', { id: time.p.id })
const tc = String(r.json?.content)
check('ticket_time: every line, the summary whole', tc.includes('Time: 0.5 h as Pat Example') && tc.includes('Work type: Remote') && tc.includes(`Summary: ${SUMMARY}`) && tc.includes('Internal notes: Used the spare dock.'), tc)

const comp = propose('ticket_complete', 'T20261201.0002: complete, log 1 h', {
  franchise: 'east', ticketId: 13, number: 'T20261201.0002', note: 'Moved the mailbox and tested send and receive.', noteTitle: 'Resolution',
  resolution: 'Your mailbox is moved and working.', entry: { hours: 1, summary: 'Moved the mailbox and tested send and receive.', start: '2026-12-01T14:00:00.000Z' },
  changes: ['Internal note, Resolution: Moved the mailbox and tested send and receive.', 'Time: 1 h as Pat Example, Tue, Dec 1, 9:00 AM to 10:00 AM ET', 'Work type: none',
    'Status: Complete (was In Progress)', 'Resolution: Your mailbox is moved and working.'],
  done: ['note'],
}, 'Ready to complete.')
store.moveProposal(comp.p.id, ['pending'], 'running')
store.moveProposal(comp.p.id, ['running'], 'failed', { result: 'Autotask said the ticket is locked' })
r = await call('proposal', { id: comp.p.id })
const cc = String(r.json?.content)
check('ticket_complete: note, time, status and resolution; steps done', cc.includes('Internal note, Resolution: Moved the mailbox') && cc.includes('Time: 1 h')
  && cc.includes('Status: Complete (was In Progress)') && cc.includes('Resolution: Your mailbox is moved and working.') && cc.includes('Steps already done: note'), cc)
check('a failed one: the error and when he approved', r.json?.status === 'failed' && r.json.result === 'Autotask said the ticket is locked' && / ET$/.test(r.json.decided ?? '') && /failed/.test(r.json.state), r.json)

const create = propose('ticket_create', 'New East ticket for Beta Org: Scanner', {
  franchise: 'east', companyId: 184, company: 'Beta Org', title: 'Scanner not connected', description: 'The scanner is missing on two PCs.', priority: 'Medium', contactId: 7, contact: 'Dana Park', n: held.n,
}, 'With contact Dana Park.')
r = await call('proposal', { id: create.p.id })
const crc = String(r.json?.content)
check('ticket_create: company, contact, title, priority, description', crc.includes('Company: Beta Org (id 184)') && crc.includes('Contact: Dana Park') && crc.includes('Title: Scanner not connected')
  && crc.includes('Priority: Medium') && crc.includes('The scanner is missing on two PCs.') && crc.includes(`From mail: #${held.n}`), crc)

const newMail = propose('mail_new', 'New mail to dpark@beta.example: Sign-in', {
  franchise: 'east', from: 'me@east.example', to: ['dpark@beta.example'], cc: ['help@east.example'], subject: 'Sign-in', body: 'Hi Dana,\n\nSign in with the shared mailbox.\n\nThanks,',
}, 'New mail for your approval.')
store.moveProposal(newMail.p.id, ['pending'], 'running', { payload: { ...newMail.p.payload, how: 'send' } })
store.moveProposal(newMail.p.id, ['running'], 'done', { result: 'Sent to dpark@beta.example' })
r = await call('proposal', { id: newMail.p.id })
const nc = String(r.json?.content)
check('mail_new done: as sent, no second closing, the result', r.json?.status === 'done' && r.json.result === 'Sent to dpark@beta.example' && nc.includes('Body (as sent):')
  && nc.includes('Cc: help@east.example') && nc.includes('Added under it when it goes out:\nPat Example') && !nc.includes('Thank you,'), r.json)

const feat = propose('feature', 'Run the check', { feature: 'demo', action: 'check', args: { line: 'd' } }, 'A check.')
r = await call('proposal', { id: feat.p.id })
check('feature: the action and its args', String(r.json?.content).includes('Action: check') && String(r.json.content).includes('"line":"d"'), r.json)

// ------------------------------------------------- folded relay, waiting list ---

const folded = store.addMessage({
  channelId: 'raven', author: AGENT, text: 'Two cards on the same ticket.',
  meta: { relay: { kind: 'agent', from: AGENT, label: 'East Triage', proposalIds: [note.p.id, time.p.id] } },
})
r = await call('thread_read', { id: folded.id })
check('thread_read: proposals folded into a relay, each in full', r.text.includes(`[proposal #${note.p.id} · internal ticket note`) && r.text.includes(NOTE)
  && r.text.includes(`[proposal #${time.p.id} · time entry`) && r.text.includes(SUMMARY), r.text.slice(0, 600))
r = await call('proposals')
const ids = Array.isArray(r.json) ? r.json.map((x: { id: number }) => x.id) : []
check('proposals: every waiting one, each in full', [note.p.id, upd.p.id, old.p.id, time.p.id, create.p.id, feat.p.id].every((id) => ids.includes(id))
  && !ids.includes(reply.p.id) && !ids.includes(comp.p.id) && r.json.find((x: { id: number }) => x.id === note.p.id)?.content.includes(NOTE), ids)

// --------------------------------------------------------------- secrets ---

// a fake key built at run time: no key-shaped text sits in the repository (the push checks refuse it)
const ANT = ['sk', 'ant'].join('-')
const FAKE_KEY = `${ANT}-api03-abcdefghijklmnopqrstuvwxyz0123`
const sec = propose('mail_new', 'New mail to dpark@beta.example: Wi-Fi', {
  franchise: 'east', from: 'me@east.example', to: ['dpark@beta.example'], cc: [], subject: 'Wi-Fi',
  body: `Hi Dana,\n\nThe guest network password: Gu3stW1f1Pass and the key ${FAKE_KEY} stay with you.`,
}, 'password: Hunter2Hunter2 in the note')
r = await call('proposal', { id: sec.p.id })
check('secrets: redacted in the draft and the note', !r.text.includes('Gu3stW1f1Pass') && !r.text.includes('abcdefghijklmnop') && !r.text.includes('Hunter2Hunter2')
  && String(r.json?.content).includes('password: [REDACTED]') && String(r.json.content).includes(`${ANT}-[REDACTED]`), r.json)
r = await call('thread_read', { id: sec.relay.id })
check('secrets: redacted in thread_read', !r.text.includes('Gu3stW1f1Pass') && r.text.includes('[REDACTED]'), r.text)
check('redact: plain words stay', redactSecrets('Sign in with your password at the portal.') === 'Sign in with your password at the portal.')

// ------------------------------------------------------------- read only ---

r = await call('proposal', { id: 999_999 })
check('proposal: a missing number is an error', r.isError && /no proposal #999999/.test(r.text), r)
const tools = (await cl.listTools()).tools.map((t) => t.name)
check('no approve tool; decline is proposal_decline alone', tools.includes('proposal') && tools.includes('proposals') && !tools.some((n) => /approv/.test(n))
  && tools.filter((n) => /declin/.test(n)).join() === 'proposal_decline', tools)
check('reading acted on nothing and moved nothing', acted === 0 && store.getProposal(note.p.id)?.status === 'pending' && store.getProposal(reply.p.id)?.status === 'declined', acted)
const plain = store.addMessage({ channelId: 'raven', author: 'brendon', text: 'a short one' })
r = await call('thread_read', { id: plain.id })
check('thread_read: a message without a proposal reads as before', r.text.endsWith('\na short one'), r.text)

console.log(`proposalReadSmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
