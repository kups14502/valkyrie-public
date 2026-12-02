/**
 * Needs you smoke test (lib/raven/needs.ts): Raven's needs_add, needs_list, needs_update and needs_done on an
 * in-process McpServer driven by the SDK's own Client (the schemas a real run sees), the automatic rows read live
 * (a waiting proposal, a feature's rows, the tickets that need him per work area), the order, the app's routes
 * (GET /api/raven/needs, POST /api/raven/needs/done and /reopen, the badge in GET /api/msg/count), and the 7 days
 * done rows are kept. Everything is written into a scratch store; nothing reaches thor, Autotask or Claude.
 *
 * Runs on thor or odin, against a scratch data dir:
 *   VALKYRIE_DATA_DIR=<scratch> npx tsx scripts/needsSmoke.mts
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import type { AddressInfo } from 'node:net'

const LIVE_DIR = path.join(homedir(), 'valkyrie', 'backend', 'data')
const real = (p: string) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const dataDir = process.env.VALKYRIE_DATA_DIR
if (!dataDir || real(dataDir) === real(LIVE_DIR)) {
  console.error('needsSmoke: set VALKYRIE_DATA_DIR to a scratch directory')
  process.exit(2)
}
const conf = path.join(dataDir, 'needs-conf')
fs.mkdirSync(conf, { recursive: true })
fs.writeFileSync(path.join(conf, 'work-agents.json'), JSON.stringify({
  franchises: [
    { key: 'east', label: 'East', company: 'East IT', envFile: 'autotask-east.env', web: 'https://ww5.autotask.net', brendonResource: 1001, supportCc: 'help@east.example', ownDomains: ['east.example'], agent: { id: 'east-triage', name: 'East Triage', role: 'Tickets for East', topic: 'East tickets' }, brief: 'East.' },
    { key: 'north', label: 'North', company: 'North IT', envFile: 'autotask-north.env', web: 'https://ww22.autotask.net', brendonResource: 1002, supportCc: 'help@north.example', ownDomains: ['north.example'], agent: { id: 'north-triage', name: 'North Triage', role: 'Tickets for North', topic: 'North tickets' }, brief: 'North.' },
  ],
  self: [], mailboxRoutes: {}, defaultFranchise: 'east', teamsFranchise: null, skipDomains: [],
}))
// a claude that fails at once: a declined proposal wakes its agent, and nothing here may start a real run
fs.writeFileSync(path.join(conf, 'claude'), '#!/bin/sh\necho "no claude in the smoke test" >&2\nexit 3\n', { mode: 0o755 })
Object.assign(process.env, {
  CLAUDE_CLI_PATH: path.join(conf, 'claude'), VALKYRIE_CONF_DIR: conf, PROJECT_FILES_URL: 'http://127.0.0.1:9', PROJECT_FILES_TOKEN: '', AGENTS_DELAY_SCALE: '100000',
  THOR_LAUNCHER_HOST: '127.0.0.1', THOR_LAUNCHER_PORT: '9', THOR_LAUNCHER_TOKEN: '', RAVEN_OFF: '1',
})

// imported only now: the stores open their databases and read the env at import time
const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const express = (await import('express')).default
const store = await import('../src/lib/agentsStore.ts')
const agents = await import('../src/lib/agents.ts')
const { openDb } = await import('../src/lib/db.ts')
const { ensureRavenChannel } = await import('../src/lib/raven/channel.ts')
const { declineProposal } = await import('../src/lib/agentActions.ts')
const needs = await import('../src/lib/raven/needs.ts')
const { registerNeedsTools, needsSnapshot } = await import('../src/lib/raven/tools/needs.ts')
const ravenRoute = (await import('../src/routes/raven.ts')).default
const msgRoute = (await import('../src/routes/msg.ts')).default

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
const server = new McpServer({ name: 'needs-smoke', version: '0.0.0' })
// a relay's run: the needs tools work in any run
const ctx = { runId: 'smoke', fromBrendon: false, acted: () => { acted += 1 }, post: () => {}, wakeRaven: () => {} }
registerNeedsTools(server, ctx)
const [a, b] = InMemoryTransport.createLinkedPair()
const cl = new Client({ name: 'needs-smoke', version: '0.0.0' })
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

const app = express()
app.use(express.json())
app.use('/api', ravenRoute)
app.use('/api', msgRoute)
const http = app.listen(0, '127.0.0.1')
await new Promise((r) => http.once('listening', r))
const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api`
async function api(p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${base}${p}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}

const tools = await cl.listTools()
const names = tools.tools.map((t) => t.name)
check('tools: the four needs tools', ['needs_add', 'needs_list', 'needs_update', 'needs_done'].every((n) => names.includes(n)), names)

// ---------------------------------------------------------- the clock ---

const wall = (ms: number) => needs.nyWall(ms)
const now = Date.now()
const today = wall(now).slice(0, 10)
const tomorrow = wall(now + 86_400_000).slice(0, 10)
const yesterday = wall(now - 86_400_000).slice(0, 10)
const hourAgo = wall(now - 3_600_000)

check('nyWall: New York wall time', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(wall(now)), wall(now))
check('validDue: dates and times, real ones only', needs.validDue('2026-12-03') && needs.validDue('2026-12-03T14:30') && !needs.validDue('2026-02-30')
  && !needs.validDue('2026-12-03T25:00') && !needs.validDue('Dec 3') && !needs.validDue('2026-12-03 14:30'))
check('dueState: yesterday overdue, today today, tomorrow later', needs.dueState(yesterday, now) === 'overdue' && needs.dueState(today, now) === 'today'
  && needs.dueState(tomorrow, now) === 'later' && needs.dueState(hourAgo, now) === 'overdue')

// ---------------------------------------------------------- needs_add ---

const ask = store.addMessage({ channelId: 'raven', author: 'raven', text: 'The quote is ready. Send it?' })
let r = await call('needs_add', { title: 'Send the laptop quote?', area: 'east', kind: 'approve', ref: `#${ask.id}`, detail: 'Three laptops, the draft is in the thread.' })
check('needs_add: a new row answers its id', !r.isError && r.json?.added === true && Number.isInteger(r.json.id), r.json ?? r.text)
const quoteId = r.json?.id as number
check('needs_add: counts as an action', acted === 1, acted)
r = await call('needs_add', { title: 'send the LAPTOP quote', area: 'East', kind: 'approve' })
check('needs_add: the same title in the same area answers the open one', !r.isError && r.json?.added === false && r.json.id === quoteId, r.json ?? r.text)
check('needs_add: a duplicate is no action', acted === 1, acted)
r = await call('needs_add', { title: 'Send the laptop quote?', area: 'north', kind: 'approve' })
check('needs_add: another area is another row', r.json?.added === true && r.json.id !== quoteId, r.json ?? r.text)
const northQuote = r.json?.id as number
r = await call('needs_add', { title: 'Renew the domain?', area: 'Thor', kind: 'decision', due: yesterday })
check('needs_add: "Thor" is personal, a date due', r.json?.added === true, r.json ?? r.text)
const domainId = r.json?.id as number
r = await call('needs_add', { title: 'Call back the landlord', area: 'personal', kind: 'reply', due: `${tomorrow}T15:00` })
const landlordId = r.json?.id as number
r = await call('needs_add', { title: 'Site visit confirmed', area: 'east', kind: 'appointment', due: `${today}T23:59`, ref: '/m/calendar' })
const visitId = r.json?.id as number
r = await call('needs_add', { title: 'Look at the backup report', area: 'server', kind: 'look', ref: 'https://example.com/report' })
const reportId = r.json?.id as number
check('needs_add: every kind and ref form took', [landlordId, visitId, reportId].every((x) => Number.isInteger(x)), [landlordId, visitId, reportId])

r = await call('needs_add', { title: 'Nowhere', area: 'moon', kind: 'look' })
check('needs_add: an unknown area is refused with the list', r.isError && /no area "moon"/.test(r.text) && r.text.includes('east') && r.text.includes('personal'), r.text)
r = await call('needs_add', { title: 'Bad due', area: 'east', kind: 'look', due: 'Thursday' })
check('needs_add: a due that is not New York wall time is refused', r.isError && /YYYY-MM-DD/.test(r.text), r.text)
r = await call('needs_add', { title: 'Bad ref', area: 'east', kind: 'look', ref: 'ftp://x' })
check('needs_add: a ref that is not #, /m/ or https is refused', r.isError && /ref is/.test(r.text), r.text)
const elsewhere = store.addMessage({ channelId: 'east-triage', author: 'east-triage', text: 'not in the thread' })
r = await call('needs_add', { title: 'Wrong thread', area: 'east', kind: 'look', ref: elsewhere.id })
check('needs_add: a message outside the thread is refused', r.isError && /no message #\d+ in your thread/.test(r.text), r.text)
r = await call('needs_add', { title: 'Wrong kind', area: 'east', kind: 'maybe' })
check('needs_add: an unknown kind is refused by the schema', r.isError, r.text)

// a proposal card in the thread lists itself
const prop = store.addProposal({ agentId: 'east-triage', channelId: 'east-triage', kind: 'mail_reply', title: 'Reply to Dana Park: Laptop quote', payload: { subject: 'Laptop quote', body: 'Hi' } })
const card = store.addMessage({ channelId: 'raven', author: 'east-triage', text: 'Drafted a reply.', proposalId: prop.id, meta: { relay: { kind: 'agent', from: 'east-triage', label: 'East Triage' } } })
r = await call('needs_add', { title: 'Send the reply to Dana?', area: 'east', kind: 'approve', ref: card.id })
check('needs_add: a ref to a waiting proposal card adds nothing', !r.isError && r.json?.added === false && r.json.listed === `prop:${prop.id}`, r.json ?? r.text)
const ticketProp = store.addProposal({ agentId: 'north-triage', channelId: 'north-triage', kind: 'ticket_note', title: 'Note on T20261202.0001', payload: { title: 'x', text: 'y' } })

// ------------------------------------------- automatic rows and the order ---

needs.setNeedFeeds([{
  id: 'lab', needs: () => [
    { key: 'ask:p1', title: 'Lab: buy a domain for $12?', area: 'lab', kind: 'decision', open: '/m/lab/setup', at: new Date(now - 7_200_000).toISOString() },
    { key: 'review', title: `${reviewCount} listings to review`, area: 'lab', kind: 'look', count: reviewCount, open: '/m/lab/review' },
    { key: 'bad', title: 'Bad open', area: 'lab', kind: 'look', open: 'javascript:alert(1)' },
  ],
}, {
  id: 'broken', needs: () => { throw new Error('the feed is down') },
}])
let reviewCount = 3

const ticket = (id: number, number: string, title: string, f: 'east' | 'north') => store.upsertTracked({
  franchise: f, id, number, title, description: '', status: 'In Progress', statusValue: 8, priority: 'Medium', queue: 'Support', queueId: 1,
  companyId: 1, company: 'Example Co', contactId: null, assignee: null, assigneeId: null, mine: false, created: new Date(now - 86_400_000).toISOString(),
  lastActivity: null, due: null, completed: null, url: `https://ww5.autotask.net/ticket/${id}`,
}, false)
ticket(501, 'T20261202.0001', 'Printer offline', 'east')
ticket(502, 'T20261202.0002', 'New hire laptop', 'east')
ticket(503, 'T20261202.0003', 'Mailbox full', 'north')
store.trackNote('east', 501, { needsBrendon: true })
store.trackNote('east', 502, { needsBrendon: true })

r = await call('needs_list')
const open = (r.json?.open ?? []) as Record<string, any>[]
const keyOf = (o: Record<string, any>) => (o.id !== undefined ? `r:${o.id}` : o.key)
const order = open.map(keyOf)
check('needs_list: every open row', open.length === 12, order)
check('needs_list: overdue first, then due today', order[0] === `r:${domainId}` && order[1] === `r:${visitId}` && open[0].overdue === true && open[1].today === true, open.slice(0, 2))
check('needs_list: then a client waiting on a reply (the mail reply card, the call back)', order.indexOf(`prop:${prop.id}`) === 2 || order.indexOf(`prop:${prop.id}`) === 3, order)
const rankOf = (k: string) => order.indexOf(k)
check('needs_list: replies before yes or no, yes or no before things to look at',
  Math.max(rankOf(`prop:${prop.id}`), rankOf(`r:${landlordId}`)) < Math.min(rankOf(`r:${quoteId}`), rankOf('lab:ask:p1'), rankOf(`prop:${ticketProp.id}`))
  && Math.max(rankOf(`r:${quoteId}`), rankOf('lab:ask:p1'), rankOf(`prop:${ticketProp.id}`)) < Math.min(rankOf('lab:review'), rankOf('tickets:east'), rankOf(`r:${reportId}`)), order)
check('needs_list: a due time in words, ET', String(open[rankOf(`r:${landlordId}`)].due).endsWith('3:00 PM ET'), open[rankOf(`r:${landlordId}`)])
check('needs_list: the area by its name', open[rankOf(`r:${quoteId}`)].area === 'East' && open[rankOf(`r:${domainId}`)].area === 'Personal' && open[rankOf(`r:${reportId}`)].area === 'Odin', open)
check('needs_list: automatic rows say so and carry a key', open[rankOf('lab:ask:p1')].listedBy === 'itself' && open[rankOf(`r:${quoteId}`)].listedBy === undefined, open[rankOf('lab:ask:p1')])
check('needs_list: a feature row whose open is not a path or https opens nothing', open[rankOf('lab:bad')].opens === undefined, open[rankOf('lab:bad')])
check('needs_list: a broken feature leaves the rest', order.includes('lab:review') && !order.some((k: string) => k.startsWith('broken:')), order)

let v = needs.needsView()
const row = (k: string) => v.items.find((i) => i.key === k)!
check('view: a mail reply card is a reply, opens its card', row(`prop:${prop.id}`).kind === 'reply' && row(`prop:${prop.id}`).open === `/m/raven?msg=${card.id}&prop=${prop.id}`, row(`prop:${prop.id}`))
check('view: a ticket note card is an approval with no card to open', row(`prop:${ticketProp.id}`).kind === 'approve' && row(`prop:${ticketProp.id}`).open === null && row(`prop:${ticketProp.id}`).areaLabel === 'North', row(`prop:${ticketProp.id}`))
check('view: a message ref opens the message', row(`r:${quoteId}`).open === `/m/raven?msg=${ask.id}`, row(`r:${quoteId}`))
check('view: tickets that need him, one row per area with the count and its tickets', row('tickets:east')?.count === 2 && row('tickets:east').title === '2 tickets need you'
  && row('tickets:east').tickets?.length === 2 && row('tickets:east').tickets![0].url.startsWith('https://') && !v.items.some((i) => i.key === 'tickets:north'), row('tickets:east'))
check('view: count is every open row', v.count === v.items.length && v.count === 12, v.count)

// ---------------------------------------------------------- the routes ---

let h = await api('/raven/needs')
check('GET /api/raven/needs: items, done, count', h.status === 200 && h.json?.items?.length === 12 && Array.isArray(h.json.done) && h.json.count === 12, h.json)
h = await api('/msg/count')
check('GET /api/msg/count: the badge carries needs', h.status === 200 && h.json?.needs === 12, h.json)

// his check on an automatic row puts it away; a count row comes back when the count grows
h = await api('/raven/needs/done', { key: 'lab:review' })
check('POST done: an automatic row put away', h.status === 200 && h.json?.item?.doneBy === 'brendon' && h.json.item.count === 3, h.json)
v = needs.needsView()
check('done: the row leaves the list and shows under done', !v.items.some((i) => i.key === 'lab:review') && v.done.some((i) => i.key === 'lab:review'), v.done)
reviewCount = 2
store.bump()
v = needs.needsView()
check('done: fewer to review keeps it away', !v.items.some((i) => i.key === 'lab:review'))
reviewCount = 5
store.bump()
v = needs.needsView()
check('done: more to review brings it back, and out of done', v.items.some((i) => i.key === 'lab:review' && i.title === '5 listings to review') && !v.done.some((i) => i.key === 'lab:review'), v.items.map((i) => i.key))

h = await api('/raven/needs/done', { key: `r:${reportId}` })
check('POST done: Raven\'s own row, by him', h.status === 200 && h.json?.item?.doneBy === 'brendon', h.json)
h = await api('/raven/needs/done', { key: 'prop:99999' })
check('POST done: a row no longer waiting is a 404', h.status === 404 && /no longer waiting/.test(h.json?.error ?? ''), h.json)
h = await api('/raven/needs/done', { key: 'bad key!' })
check('POST done: a malformed key is a 400', h.status === 400, h.json)
h = await api('/raven/needs/reopen', { key: `r:${reportId}` })
v = needs.needsView()
check('POST reopen: back on the list', h.status === 200 && v.items.some((i) => i.key === `r:${reportId}`) && !v.done.some((i) => i.key === `r:${reportId}`), v.items.map((i) => i.key))

// a decided proposal leaves by itself
declineProposal(prop.id, 'not now')
v = needs.needsView()
check('a decided proposal leaves the list by itself', !v.items.some((i) => i.key === `prop:${prop.id}`) && !v.done.some((i) => i.key === `prop:${prop.id}`), v.items.map((i) => i.key))

// -------------------------------------------------- update and done ---

r = await call('needs_update', { id: landlordId, title: 'Call the landlord back', due: '', ref: `#${ask.id}` })
check('needs_update: title changed, due cleared, ref set', !r.isError && r.json?.title === 'Call the landlord back' && r.json.due === undefined && r.json.opens === `/m/raven?msg=${ask.id}`, r.json ?? r.text)
r = await call('needs_update', { id: northQuote, area: 'east' })
check('needs_update: refuses a second open row with the same title and area', r.isError && /another open item/.test(r.text), r.text)
r = await call('needs_update', { id: 99999, title: 'x x x' })
check('needs_update: an unknown id is refused', r.isError && /no item 99999/.test(r.text), r.text)

const before = acted
r = await call('needs_done', { id: quoteId })
check('needs_done: done, an action', !r.isError && r.json?.done === true && acted === before + 1, r.json ?? r.text)
r = await call('needs_done', { id: quoteId })
check('needs_done: twice says so', !r.isError && /was done already/.test(r.text), r.text)
r = await call('needs_list', { done: true })
check('needs_list done: the done row by raven', (r.json?.done ?? []).some((d: Record<string, unknown>) => d.id === quoteId && d.doneBy === 'raven')
  && !(r.json?.open ?? []).some((d: Record<string, unknown>) => d.id === quoteId), r.json)
r = await call('needs_add', { title: 'Send the laptop quote?', area: 'east', kind: 'approve' })
check('needs_add: a done row is no duplicate of a new one', r.json?.added === true && r.json.id !== quoteId, r.json)
h = await api('/raven/needs/reopen', { key: `r:${quoteId}` })
check('POST reopen: refused while the same row is open again', h.status === 400 && /open already/.test(h.json?.error ?? ''), h.json)

// ------------------------------------------------------- the prompt ---

const snap = needsSnapshot()
check('snapshot: the count and Raven\'s own rows by id', /^Needs you: \d+ open \(\d+ of them yours/.test(snap) && snap.includes(`id ${domainId}: Renew the domain?`) && snap.includes('overdue'), snap)

// ------------------------------------------------------ kept 7 days ---

const raw = openDb('agents', '')
await api('/raven/needs/done', { key: 'lab:ask:p1' })
check('kept 7 days: a fresh done row is listed', needs.needsView().done.some((i) => i.key === 'lab:ask:p1'))
raw.prepare('UPDATE raven_needs SET doneAt = ? WHERE key = ?').run(new Date(Date.now() - 8 * 86_400_000).toISOString(), 'lab:ask:p1')
v = needs.needsView()
check('kept 7 days: an older done row is gone, and the put-away row shows again', !v.done.some((i) => i.key === 'lab:ask:p1') && v.items.some((i) => i.key === 'lab:ask:p1'), v.done.map((i) => i.key))

if (process.env.SHOW) console.log(JSON.stringify(needs.needsView(), null, 1))

http.close()
await cl.close()
console.log(`needsSmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
