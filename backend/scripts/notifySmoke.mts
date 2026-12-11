/**
 * Raven: For you smoke test (lib/raven/notify.ts, routes/push.ts push mode). Brendon, 2026-12-11: what needs his
 * reply, attention or eyes goes to a separate DM, work by his work mail unless urgent, and only that DM buzzes the
 * phone. Checks: the routing (work not urgent: a mail_new action for thor to his own mailbox, no Cc; urgent work and
 * the rest: the DM), the 24 h guard on title and area, the log, images (a file id, a path on odin: on the DM message,
 * inline by cid: in the mail), thor's result (sent; failed: to the DM instead), needs_add telling him once, proposal
 * cards told once (the first pass only records), task reminders to the DM, the push mode (everything but For you
 * muted, inbox alerts silent with no fallback), the For you channel refusing posts, and its badge.
 * Everything is written into a scratch store; nothing reaches thor, a phone or Claude.
 *
 *   VALKYRIE_DATA_DIR=<scratch> npx tsx scripts/notifySmoke.mts
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir, tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'

const LIVE_DIR = path.join(homedir(), 'valkyrie', 'backend', 'data')
const real = (p: string) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const dataDir = process.env.VALKYRIE_DATA_DIR
if (!dataDir || real(dataDir) === real(LIVE_DIR)) {
  console.error('notifySmoke: set VALKYRIE_DATA_DIR to a scratch directory')
  process.exit(2)
}
const conf = path.join(dataDir, 'notify-conf')
// the send path's signature as its own HTML, the way work-agents.json carries it
const SIG = '<p style="margin:0"><b>Pat Example</b><br>Engineer<br>East IT</p><p style="margin:10px 0 0 0"><a href="https://book.example/pat?a&amp;b">Book time</a></p>'
fs.mkdirSync(conf, { recursive: true })
fs.writeFileSync(path.join(conf, 'work-agents.json'), JSON.stringify({
  franchises: [
    { key: 'east', label: 'East', company: 'East IT', envFile: 'autotask-east.env', web: 'https://ww5.autotask.net', brendonResource: 1001, supportCc: 'help@east.example', ownDomains: ['east.example'], agent: { id: 'east-triage', name: 'East Triage', role: 'Tickets for East', topic: 'East tickets' }, brief: 'East.' },
  ],
  self: [], mailboxRoutes: {}, defaultFranchise: 'east', teamsFranchise: null, skipDomains: [], mailOut: { from: 'me@east.example', signature: '', signatureHtml: SIG },
}))
fs.writeFileSync(path.join(conf, 'claude'), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
Object.assign(process.env, {
  CLAUDE_CLI_PATH: path.join(conf, 'claude'), VALKYRIE_CONF_DIR: conf, PROJECT_FILES_URL: 'http://127.0.0.1:9', PROJECT_FILES_TOKEN: '', AGENTS_DELAY_SCALE: '100000',
  THOR_LAUNCHER_HOST: '127.0.0.1', THOR_LAUNCHER_PORT: '9', THOR_LAUNCHER_TOKEN: '', RAVEN_OFF: '1', TAILNET_ORIGINS: 'https://box.example.ts.net',
  VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', LILKUPS_BIN: path.join(conf, 'no-such-lilkups'),
})

const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const express = (await import('express')).default
const store = await import('../src/lib/agentsStore.ts')
const agents = await import('../src/lib/agents.ts')
const { ensureRavenChannel } = await import('../src/lib/raven/channel.ts')
const { actionResult } = await import('../src/lib/agentActions.ts')
const notify = await import('../src/lib/raven/notify.ts')
const files = await import('../src/lib/raven/files.ts')
const push = await import('../src/routes/push.ts')
const inbox = await import('../src/lib/inboxStore.ts')
const { registerNeedsTools } = await import('../src/lib/raven/tools/needs.ts')
const { FOR_YOU_CHANNEL } = await import('../src/lib/raven/types.ts')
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

const server = new McpServer({ name: 'notify-smoke', version: '0.0.0' })
const ctx = { runId: 'smoke', fromBrendon: false, acted: () => {}, post: () => {}, wakeRaven: () => {} }
registerNeedsTools(server, ctx)
const [a, b] = InMemoryTransport.createLinkedPair()
const cl = new Client({ name: 'notify-smoke', version: '0.0.0' })
await server.connect(a)
await cl.connect(b)
async function call(tool: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; json: any }> {
  const r = await cl.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { type: string; text?: string }[] }
  const text = r.content?.[0]?.text ?? ''
  let json: unknown = null
  try { json = JSON.parse(text) } catch { /* plain */ }
  return { isError: Boolean(r.isError), text, json }
}
const app = express()
app.use(express.json())
app.use('/api', msgRoute)
const http = app.listen(0, '127.0.0.1')
await new Promise((r) => http.once('listening', r))
const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api`
async function api(p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${base}${p}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}

const dmItems = () => store.listMessages(FOR_YOU_CHANNEL, { limit: 100 })
const queued = () => store.claimActions('thor', 50)

// --------------------------------------------------------- push mode ---
check('push mode: For you only by default', push.pushMode() === 'foryou')
const muted = await push.pushToAll({ title: 't', body: 'b' })
check('push mode: any other push is muted, ok', muted.ok && muted.muted === true && muted.sent === 0, muted)
const fy = await push.pushToAll({ title: 't', body: 'b', forYou: true })
check('push mode: a For you push goes through', !fy.muted && fy.detail === 'VAPID keys not configured', fy)
const test = await push.pushToAll({ title: 't', body: 'b', test: true })
check('push mode: the Settings test goes through', !test.muted, test)
push.setPushMode('all')
const all = await push.pushToAll({ title: 't', body: 'b' })
check('push mode all: every push goes', !all.muted, all)
push.setPushMode('foryou')
const ib = await inbox.postInbox({ source: 'odin', level: 'alert', title: 'Disk almost full', body: 'x' })
check('inbox alert: stays in the app, not pushed, no push-off note', !ib.pushed && String(ib.pushDetail).startsWith('muted')
  && !inbox.listInbox({}).some((i) => i.tag === 'push-off'), ib)

// ------------------------------------------------------------- images ---
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANBAEBg3MV5wAAAABJRU5ErkJggg==', 'base64')
const shot = await files.saveImageBytes(PNG, 'shot.png', 'image/png')
const imgPath = path.join(fs.mkdtempSync(path.join(tmpdir(), 'notify-smoke-')), 'page.png')
fs.writeFileSync(imgPath, PNG)
const notImg = path.join(path.dirname(imgPath), 'notes.txt')
fs.writeFileSync(notImg, 'secret words')
let refused = ''
try { await notify.notifyBrendon({ title: 'Look at this', area: 'personal', images: [notImg] }) } catch (e) { refused = (e as Error).message }
check('images: a file that is not an image is refused, nothing sent', /not an image/.test(refused) && dmItems().length === 0, refused)
refused = ''
try { await notify.notifyBrendon({ title: 'Look at this', area: 'personal', images: ['0123456789abcdef01234567'] }) } catch (e) { refused = (e as Error).message }
check('images: an unknown file id is refused', /no file/.test(refused), refused)

// ------------------------------------------------------------ the DM ---
const dm = await notify.notifyBrendon({ title: 'Night shift: build failed', text: 'The nightly sync failed at 2:10 AM ET — see the log.', area: 'server', ref: '/m/system/hosts', images: [shot.id, imgPath] })
const m1 = dmItems().at(-1)
check('DM: a non-work item goes to the For you DM', dm.sent && dm.route === 'dm' && !!m1, dm)
check('DM: title, detail, no em dash', !!m1 && m1.text.startsWith('**Night shift: build failed**') && m1.text.includes('2:10 AM ET, see the log') && !m1.text.includes('—'), m1?.text)
check('DM: a tap-through link and the meta', !!m1 && m1.refs.some((r) => r.type === 'link' && (r as { url: string }).url === '/m/system/hosts')
  && m1.meta.forYou?.title === 'Night shift: build failed' && m1.meta.forYou?.area === 'server', m1)
check('DM: both images on the message (the id, and the path copied in)', m1?.meta.files?.length === 2 && m1.meta.files[0].id === shot.id && m1.meta.files[1].name === 'page.png', m1?.meta.files)
check('DM: nothing on the main thread', !store.listMessages('raven', { limit: 20 }).some((m) => m.text.includes('Night shift: build failed')))
const dup = await notify.notifyBrendon({ title: 'night shift:  BUILD failed', area: 'server' })
check('guard: the same title and area within 24 h is not sent again', !dup.sent && /already sent/.test((dup as { why: string }).why) && dmItems().length === 1, dup)
const other = await notify.notifyBrendon({ title: 'Night shift: build failed', area: 'personal' })
check('guard: another area is another item', other.sent && dmItems().length === 2, other)
const log = notify.notifyLog(10)
check('log: every call, the duplicate too', log.length === 3 && log.some((r) => r.result === 'duplicate') && log.filter((r) => r.result === 'sent').length === 2, log.map((r) => r.result))

// ------------------------------------------------------------ the mail ---
const mail = await notify.notifyBrendon({ title: 'Client waits on the laptop quote', text: 'Dana asked twice.\n\nShe needs it today.', area: 'east', ref: '/m/raven?needs=1', images: [shot.id] })
const acts = queued()
const act = acts.find((x) => x.id === (mail as { actionId?: number }).actionId)
check('mail: work, not urgent, is a mail_new for thor', mail.sent && mail.route === 'email' && !!act && act.kind === 'mail_new' && act.proposalId === 0, { mail, acts })
const p = (act?.payload ?? {}) as { to?: string[]; cc?: string[]; from?: string; subject?: string; body?: string; attachments?: { contentId: string; contentType: string; contentBytes: string; isInline?: boolean }[] }
check('mail: to and from his own mailbox, no Cc', JSON.stringify(p.to) === '["me@east.example"]' && JSON.stringify(p.cc) === '[]' && p.from === 'me@east.example', p)
check('mail: subject "Raven: <title>"', p.subject === 'Raven: Client waits on the laptop quote', p.subject)
check('mail: paragraphs, the link to the item, the image inline by cid', !!p.body && p.body.includes('<p>Dana asked twice.</p><p>She needs it today.</p>')
  && p.body.includes('https://box.example.ts.net/m/raven?needs=1') && /<img src="cid:raven-img1" alt="shot.png" width="2">/.test(p.body) && !/\n\s*\n/.test(p.body), p.body)
check('mail: the attachment carries that cid and the bytes', p.attachments?.length === 1 && p.attachments[0].contentId === 'raven-img1' && p.attachments[0].contentType === 'image/png'
  && Buffer.from(p.attachments[0].contentBytes, 'base64').equals(PNG), p.attachments)
check('mail: nothing in the DM', dmItems().length === 2)
check('mail: footer under a rule, Raven, the link, the time; no signature', !!p.body && /<hr [^>]*><div style="[^"]*"><b>Raven<\/b><br>Open in Valkyrie: <a href="https:\/\/box\.example\.ts\.net\/m\/raven\?needs=1">/.test(p.body)
  && /East, from Raven at /.test(p.body) && !p.body.includes('Pat Example') && (act?.payload as { noSignature?: boolean }).noSignature === true, p.body)
actionResult(act!.id, true, 'sent at 2026-12-11 2:50 AM ET')
await new Promise((r) => setTimeout(r, 50))
check('mail: thor says sent, the log says sent', notify.notifyLog(1)[0].result === 'sent' && /mail sent at/.test(notify.notifyLog(1)[0].detail), notify.notifyLog(1)[0])

const mail2 = await notify.notifyBrendon({ title: 'Ticket needs your call', area: 'East' })
const act2 = queued().find((x) => x.id === (mail2 as { actionId?: number }).actionId)
actionResult(act2!.id, false, 'Could not read Sent Items')
await new Promise((r) => setTimeout(r, 50))
const m3 = dmItems().at(-1)
check('mail failed: the item comes to the DM, saying why', !!m3 && m3.meta.forYou?.title === 'Ticket needs your call' && /did not go out \(Could not read Sent Items\)/.test(m3.text), m3?.text)

const urgent = await notify.notifyBrendon({ title: 'Server down at the client', area: 'east', urgent: true })
check('urgent work: the DM, not mail', urgent.sent && urgent.route === 'dm' && dmItems().at(-1)?.meta.forYou?.urgent === true, urgent)

// ------------------------------------------------------- drafts ---
const DRAFT = 'Kim waits on the VPN answer.\n\nDRAFT START\nWhat: Reply to Kim\nTo: kim@client.example\nCc: help@east.example\nSubject: RE: VPN drops\nStatus: Not sent, waits on your yes\n\nHi Kim,\n\nThe VPN drops because of the old client.\nUpdate it tonight.\n\nIt takes five minutes.\nDRAFT END\n\nSay yes and it goes.'
const dmail = await notify.notifyBrendon({ title: 'Send Kim the VPN reply?', text: DRAFT, area: 'east' })
const dact = queued().find((x) => x.id === (dmail as { actionId?: number }).actionId)
const db = String((dact?.payload as { body?: string })?.body ?? '')
check('draft mail: Raven\'s words outside, the card between them', db.startsWith('<p>Kim waits on the VPN answer.</p><div>&nbsp;</div><table role="presentation"') && db.includes('</table><div>&nbsp;</div><p>Say yes and it goes.</p>'), db)
check('draft mail: header rows, From filled in, status bold', /<b>DRAFT<\/b>&nbsp;&nbsp;Reply to Kim/.test(db) && />To<\/td><td[^>]*>kim@client\.example</.test(db) && />Cc<\/td>/.test(db)
  && />From<\/td><td[^>]*>me@east\.example</.test(db) && />Subject<\/td><td[^>]*>RE: VPN drops</.test(db) && /<b>Not sent, waits on your yes<\/b>/.test(db), db)
check('draft mail: paragraphs, line breaks, sign-off, signature as blocks', db.includes('<div>Hi Kim,</div><div>&nbsp;</div><div>The VPN drops because of the old client.<br>Update it tonight.</div>')
  && db.includes('<div>&nbsp;</div><div>Thank you,</div><div style="margin:0"><b>Pat Example</b><br>Engineer<br>East IT</div>') && db.includes('href="https://book.example/pat?a&amp;b"')
  && !/<p\b[^>]*>(?:(?!<\/p>).)*<table/.test(db) && !/\n\s*\n/.test(db), db)
const dm2 = await notify.notifyBrendon({ title: 'Send Kim the follow up?', text: DRAFT.replace('It takes five minutes.', 'It takes five minutes.\n\nThanks,'), area: 'east', urgent: true })
const dmsg = dmItems().find((m) => m.id === (dm2 as { messageId?: number }).messageId)
const parts = dmsg?.meta.forYou?.parts ?? []
check('draft DM: parts in order, closing kept from the body, signature lines', parts.length === 3 && parts[0].kind === 'text' && parts[1].kind === 'draft' && parts[2].kind === 'text'
  && parts[1].kind === 'draft' && parts[1].draft.closing === null && parts[1].draft.paras.at(-1) === 'Thanks,'
  && JSON.stringify(parts[1].draft.signature) === JSON.stringify([{ text: 'Pat Example', bold: true }, { text: 'Engineer' }, { text: 'East IT' }, { text: 'Book time', href: 'https://book.example/pat?a&b', gap: true }]), parts)
const pers = await notify.notifyBrendon({ title: 'A personal draft', text: 'DRAFT START\nTo: a@b.example\n\nHello there.\nDRAFT END', area: 'personal' })
const pmsg = dmItems().find((m) => m.id === (pers as { messageId?: number }).messageId)
const pd = pmsg?.meta.forYou?.parts?.[0]
check('draft DM: no work area, no signature or sign-off', pd?.kind === 'draft' && pd.draft.signature === null && pd.draft.closing === null && !pd.draft.heads.some((h) => h.label === 'From'), pd)
const long = await notify.notifyBrendon({ title: 'Too many words', text: 'x '.repeat(600), area: 'personal' }).then(() => null, (e: Error) => e.message)
check('draft: own words over 1,000 refused, nothing sent', !!long && /outside a draft/.test(long), long)
const bigDraft = `DRAFT START\nTo: a@b.example\n\n${'A sentence of the body. '.repeat(30)}\n\n${'More of it here. '.repeat(100)}\nDRAFT END`
const big = await notify.notifyBrendon({ title: 'A long draft to read', text: bigDraft, area: 'personal' })
check('draft: a long whole draft goes', big.sent === true && bigDraft.length > 1000, big)

// ------------------------------------------------------- the tools ---
const names = (await cl.listTools()).tools.map((t) => t.name)
check('tools: notify and notify_log', names.includes('notify') && names.includes('notify_log'), names)
const t1 = await call('notify', { title: 'Look at the new store page', area: 'personal', text: 'It went live.', ref: '/m/dashboard', images: [shot.id] })
check('notify tool: sends to the DM', !t1.isError && t1.json?.sent === true && t1.json?.route === 'dm', t1.text)
const t2 = await call('notify', { title: 'x', area: 'nowhere' })
check('notify tool: a bad area is refused', t2.isError, t2.text)
const before = dmItems().length
const n1 = await call('needs_add', { title: 'Send the quote to Dana?', area: 'personal', kind: 'approve', images: [shot.id] })
check('needs_add: adds the row and tells him once', !n1.isError && n1.json?.added === true && n1.json?.notified?.sent === true && dmItems().length === before + 1
  && dmItems().at(-1)?.refs.some((r) => (r as { url: string }).url === '/m/raven?needs=1') && dmItems().at(-1)?.meta.files?.length === 1, n1.text)
const n2 = await call('needs_add', { title: 'Send the quote to Dana?', area: 'personal', kind: 'approve' })
check('needs_add: the same open row again tells nothing', n2.json?.added === false && dmItems().length === before + 1, n2.text)
const nl = await call('notify_log', { limit: 3 })
check('notify_log: newest first', !nl.isError && Array.isArray(nl.json) && nl.json[0].title === 'Send the quote to Dana?', nl.text)
const nd = await call('needs_add', { title: 'Send Kim the VPN reply now?', area: 'personal', kind: 'approve', detail: DRAFT.replace('It takes five minutes.', `It takes five minutes.\n\n${'More body here. '.repeat(40)}\n\n${'And more of it. '.repeat(40)}\n\n${'The last part. '.repeat(40)}`) })
check('needs_add: a detail with a whole draft (over 1,000) is kept and shows parts', !nd.isError && nd.json?.added === true, nd.text)
const needsMod = await import('../src/lib/raven/needs.ts')
const row = needsMod.needsView().items.find((i) => i.id === nd.json?.id)
check('needs view: the row carries its draft parts', !!row?.parts && row.parts.some((x) => x.kind === 'draft') && (row.detail?.length ?? 0) > 1000, row)
const nbad = await call('needs_add', { title: 'Too long a note', area: 'personal', kind: 'look', detail: 'word '.repeat(300) })
check('needs_add: own words over 1,000 refused', nbad.isError && /outside a draft/.test(nbad.text), nbad.text)
const nu = await call('needs_update', { id: Number(nd.json?.id), detail: 'Short now.' })
check('needs_update: the detail changes', !nu.isError, nu.text)

// ------------------------------------------------- proposal cards ---
store.addProposal({ agentId: 'east-triage', channelId: 'east-triage', kind: 'mail_reply', title: 'Reply to Lee: printer', payload: {} })
check('auto: the first pass only records what is there', (await notify.notifyNewAutoNeeds()) === 0)
const pr = store.addProposal({ agentId: 'east-triage', channelId: 'east-triage', kind: 'mail_reply', title: 'Reply to Kim: VPN', payload: {} })
check('auto: a new proposal card is told once', (await notify.notifyNewAutoNeeds()) === 1 && (await notify.notifyNewAutoNeeds()) === 0)
const told = notify.notifyLog(1)[0]
check('auto: by the same routing (work: mail)', told.title === 'Reply to Kim: VPN' && told.route === 'email' && told.source === 'auto', told)
void pr

// ---------------------------------------------------- reminders ---
const r = await notify.forYouReminder({ title: 'Reminder · 3:00', body: 'Call the bank', url: '/m/tasks' })
check('reminder: straight to the DM, pushed as For you', !r.muted && dmItems().at(-1)?.meta.forYou?.source === 'reminder', r)

// ------------------------------------------------------- the routes ---
const post = await api(`/msg/channels/${FOR_YOU_CHANNEL}/messages`, { text: 'hi' })
check('route: For you takes no posts', post.status === 400, post)
const count = await api('/msg/count')
check('route: the For you badge', count.status === 200 && count.json?.forYou === dmItems().length, count.json)
await api(`/msg/channels/${FOR_YOU_CHANNEL}/read`, {})
check('route: read clears it', (await api('/msg/count')).json?.forYou === 0)

http.close()
console.log(`notifySmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
