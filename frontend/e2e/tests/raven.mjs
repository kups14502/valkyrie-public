// RAVEN: the Raven tab, the one conversation with Raven (src/v2/screens/Messages.tsx, /m/raven),
// the quick sheet and the corner button (src/v2/kit/raven.tsx), over a fake /api/raven in the
// contract's shapes (backend routes/raven.ts). Every write (send, read, upload, stop, a proposal's
// approve or decline) is answered in the browser and changes the fake the way the backend would.
// Generic names only: this repo is public.
//
//   thread     the thread: rows for him, Raven (meta line: model · effort · ET time), relays labeled
//              by source (an agent, a session with its Open link, a feed, the morning brief), files
//              (a thumbnail with the image token, a name chip), a proposal card, day headings, the
//              newest line in view, read when the bottom shows, the tab's badge, the Connected
//              column (wide) or its toggle (narrow), selectable text, no corner button here,
//              nothing wider than the screen (phone, ipad, ipadland, desktop, desk1440)
//   send       a line sent (phone: the button; desktop: Enter, Shift+Enter a new line), Raven's
//              live status and Stop, the reply arriving through the long-poll, Stop sending
//   attach     a picture and a PDF picked, uploaded raw with X-File-Name, chips with their
//              state, one removed, the ids sent with the line (phone, desktop)
//   proposal   the draft edited then Send; Save to drafts; Decline with a reason; Approve on a
//              ticket note (desktop)
//   mail-card  every mail card shows the whole mail before Send: From, To, Cc, Subject, the body at full
//              height (nothing scrolls inside it), the closing and signature; no body stored says Draft
//              missing with no Send; a kind this app does not know offers no Approve (phone, ipad, desktop)
//   older      scrolling to the top reads the page before the oldest line and keeps the view
//   links      ?compose=1 focuses the box; an old ?c=<channel> push lands on the conversation; the old
//              /m/messages address (and its ?compose=1) lands on /m/raven with the box focused
//   quick      the corner button opens the sheet with its box focused, a send shows the line,
//              the status and the reply with Open conversation, Escape or a tap outside closes
//              (phone, ipad, desktop); Ctrl+Shift+Space and the palette open it on the desktop
//   corner     the corner button on every tab and page (but Raven and Dashboard > Overview, whose Raven
//              block takes its place), never over content at the bottom of a scrolled page (phone)
//   draft      the unsent draft kept on the device: typed text, an attached picture and dictated words through
//              a tab switch, a page outside the tabs, words landing with no composer on screen and a reload;
//              the Dashboard's box and the quick sheet show it; the send clears it for good (phone, desktop)
//   scroll     at the bottom the thread stays pinned (a new line, a card that grows, the window shrinking
//              and growing, the composer growing); scrolled up by hand it holds his place and the chip shows,
//              counts the unread line, sits above the composer and glides back down (phone, desktop)
//   unread     the New line above the first unread line (from the backend's read mark), the count on the chip
//              and on the Raven tab, his own lines never counted, read on reaching the bottom with the tab in
//              front (not while on another tab), no New line for a line read as it arrives, another device's
//              read clearing it here (phone, desktop)
//   waiting-list  an agent's waiting count opens the proposals waiting on him (title, ticket or mail subject, ET time);
//              Escape, a tap outside or the count close it; a row brings its card into view, lit (phone, ipad, desktop)
//   photo      a thumbnail opens the picture full size in the app, not as a page; the X (44 px, top-right), a tap on the
//              dark, Escape and a swipe down close it; a tap on the picture or a short drag does not; in the desktop app
//              it starts under the strip (phone, ipad, desktop, app)
//   usage      the header's usage strip (src/v2/screens/RavenUsage.tsx) over a fake /api/ai-usage and /api/account-switch:
//              the account thor is on with its 5h and week numbers, bars and resets, in the row beside the status on a
//              wide screen and on its own line under it on a phone, never over another header item; the switcher
//              moving thor to another account moves the strip (85% in the alert color); a tap opens AI > Usage,
//              whose "thor is on" card reads the same account and numbers (phone, ipad, desktop)
//   needs      Needs you (src/v2/screens/RavenNeeds.tsx): docked at the top of the right column on a wide screen, a
//              "Needs you" button with its count opening a sheet on a narrow one; rows in the backend's order, each its
//              line and a grey line (area, age, due in ET, overdue in red: acc2), wrapping inside the screen; a tap
//              opens the thread at a message, a link in a new tab, or a work area's tickets; the check posts done and the
//              row leaves; Done shows the last 7 days and puts one back; the tab's outlined count (phone, ipad, desktop,
//              and a bright and a deep scheme)
//   copy       a copy button on every line of Raven's side, none on his: the line as plain text, a code block and a
//              quote each from its own corner button, inline code on a tap; Copied then back; hidden until hover or
//              focus with a mouse, always there on touch; the textarea fallback on the phone (phone, ipad, desktop)
//   copy-email an email address (bold, plain, italic in a list, a + address) and a phone number copy themselves on a
//              tap with "Copied", opening nothing; a [words](mailto:) link stays a link; the For you DM too (phone,
//              ipad, desktop)
//   down       /api/raven not answering: one plain line, no crash

import { sleep } from '../lib/cdp.mjs'
import { layoutReport } from '../lib/checks.mjs'
import { fixtures } from './upload.mjs'
import { quietThor } from '../lib/fixtures.mjs'
import { TAURI_DRAG, tauriStub } from '../lib/tauri.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ok = (body, status = 200) => ({ status, body })
const ROUTE = '/m/raven'
const MIN = 60_000
const iso = (ms) => new Date(ms).toISOString()
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#0a3"/><circle cx="80" cy="60" r="30" fill="#fd0"/></svg>'

// the mail as it goes out (backend lib/mailDraft.ts): every mail card carries one
const SIGNATURE = 'Sam Sender\nSupport desk\n\nBook a time'
const CLOSINGS_RE = '^(thank you|thanks|best|regards|cheers)\\s*[,.!]?$'
const draftOf = (over) => ({
  from: 'me@example.com', to: ['Pat Example <pat@example.com>'], cc: ['help@example.com'], subject: 'RE: Printer offline',
  body: 'Hi Pat,\n\nThe printer is back online.', closing: 'Thank you,', closingRe: CLOSINGS_RE, signature: SIGNATURE, missing: false, ...over,
})
const PROPOSAL_MAIL = {
  id: 7, kind: 'mail_reply', title: 'Reply to Pat Example', status: 'pending', result: null, decidedAt: null,
  payload: { to: 'pat@example.com', toName: 'Pat Example', subject: 'Printer offline', body: 'Hi Pat,\n\nThe printer is back online.' },
  draft: draftOf({}),
}
// a long new mail (the whole of it on screen), one with no body stored, and a kind this app does not know
const LONG_BODY = ['Hi Pat,', ...Array.from({ length: 9 }, (_, i) => `Step ${i + 1}: this paragraph is long enough to wrap on a phone and keeps going so the draft is taller than any fixed box would be.`)].join('\n\n')
const PROPOSALS_MORE = [
  { id: 21, kind: 'mail_new', title: 'New mail to pat@example.com: Sign-in steps', status: 'pending', result: null, decidedAt: null,
    payload: { to: ['pat@example.com'], subject: 'Sign-in steps', body: LONG_BODY },
    draft: draftOf({ to: ['pat@example.com'], subject: 'Sign-in steps', body: LONG_BODY }) },
  { id: 22, kind: 'mail_new', title: 'New mail to lee@example.com: Empty', status: 'pending', result: null, decidedAt: null,
    payload: { to: ['lee@example.com'], subject: 'Empty', body: '' },
    draft: draftOf({ to: ['lee@example.com'], cc: [], subject: 'Empty', body: '', missing: true }) },
  { id: 23, kind: 'mail_forward', title: 'Forward the invoice', status: 'pending', result: null, decidedAt: null, payload: { body: 'x' } },
]
const PROPOSAL_NOTE = {
  id: 8, kind: 'ticket_note', title: 'Note on T20261119.0002', status: 'pending', result: null, decidedAt: null,
  payload: { title: 'Checked the backup', text: 'The nightly job ran clean.' },
}

function seed(now) {
  const t = (min) => iso(now - min * MIN)
  return [
    { id: 100, author: 'raven', text: 'Two meetings today and one ticket that needs you.', createdAt: iso(now - 26 * 60 * MIN), refs: [], meta: { relay: { kind: 'system', from: 'brief', label: 'Morning brief' } }, proposal: null },
    { id: 101, author: 'brendon', text: 'What is on my plate today?', createdAt: t(50), refs: [], meta: { source: 'siri' }, proposal: null },
    { id: 102, author: 'raven', text: 'Three things:\n\n- the printer ticket\n- a reply to Pat\n- the backup check', createdAt: t(49), refs: [], meta: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'medium', why: 'a normal task', replyTo: 101 }, proposal: null },
    {
      id: 103, author: 'triage', text: 'Drafted a reply to Pat about the printer.', createdAt: t(40),
      refs: [{ type: 'ticket', franchise: 'area1', id: 5, number: 'T20261119.0001', title: 'Printer offline', url: 'https://example.com/t/5' }],
      meta: { relay: { kind: 'agent', from: 'triage', label: 'Triage agent', sourceMessageId: 9 } }, proposal: PROPOSAL_MAIL,
    },
    {
      id: 104, author: 'raven', text: 'The personal session finished the refactor and is waiting.', createdAt: t(30),
      refs: [{ type: 'link', url: '/m/ai/term/vk-e2e00000a1', label: 'Open' }],
      meta: { relay: { kind: 'session', from: 'vk-e2e00000a1', label: 'Personal (main)', sessionId: 'sess-1', title: 'Refactor the parser' } }, proposal: null,
    },
    { id: 105, author: 'raven', text: 'Sync stalled for 2 hours.', createdAt: t(20), refs: [], meta: { relay: { kind: 'feature', from: 'watcher', label: 'Watcher' } }, proposal: null },
    {
      id: 106, author: 'brendon', text: 'Here are the photo and the notes', createdAt: t(10), refs: [], proposal: null,
      meta: { source: 'app', files: [{ id: 'f1', name: 'photo.png', mime: 'image/png', size: 20480, createdAt: t(10) }, { id: 'f2', name: 'notes.pdf', mime: 'application/pdf', size: 120000, createdAt: t(10) }] },
    },
    { id: 107, author: 'raven', text: 'Got both. The photo shows the jammed tray.', createdAt: t(9), refs: [], meta: { tier: 'opus', model: 'claude-opus-5-5', effort: 'high', replyTo: 106 }, proposal: null },
    { id: 108, author: 'raven', text: 'Proposed a note for the backup ticket.', createdAt: t(5), refs: [], meta: { relay: { kind: 'agent', from: 'triage', label: 'Triage agent' } }, proposal: PROPOSAL_NOTE },
  ]
}

// Needs you as the backend answers it (lib/raven/needs.ts needsView): already in order
const NY_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
function needsFixture(now) {
  const t = (min) => iso(now - min * MIN)
  const today = NY_DAY.format(now)
  const yesterday = NY_DAY.format(now - 24 * 60 * MIN)
  const items = [
    { key: 'r:1', source: 'raven', id: 1, title: 'Renew the domain before it lapses?', area: 'personal', areaLabel: 'Personal', kind: 'decision', at: t(180), due: yesterday, dueState: 'overdue', open: '/m/raven?msg=107' },
    { key: 'r:2', source: 'raven', id: 2, title: 'Site visit confirmed', area: 'area1', areaLabel: 'Work area one', kind: 'appointment', at: t(30), due: today, dueState: 'today', open: 'https://example.com/visit' },
    { key: 'prop:7', source: 'auto', title: 'Reply to Pat Example', area: 'area1', areaLabel: 'Work area one', kind: 'reply', at: t(40), due: null, open: '/m/raven?msg=103&prop=7' },
    { key: 'lab:ask:p3', source: 'auto', title: 'Lab: buy a domain for $12 a year?', detail: 'It pays for itself.', area: 'lab', areaLabel: 'Lab', kind: 'decision', at: t(60 * 26), due: null, open: '/m/dashboard/today' },
    {
      key: 'tickets:area1', source: 'auto', title: '2 tickets need you', area: 'area1', areaLabel: 'Work area one', kind: 'look', at: null, due: null, open: null, count: 2,
      tickets: [
        { number: 'T20261202.0001', title: 'Printer offline on the third floor', status: 'In Progress', url: 'https://example.com/t/1' },
        { number: 'T20261202.0002', title: 'New hire laptop', status: 'New', url: 'https://example.com/t/2' },
      ],
    },
    { key: 'r:3', source: 'raven', id: 3, title: 'Look at the nightly backup report: three jobs ran long and one copied nothing, the second time this week', area: 'server', areaLabel: 'Odin', kind: 'look', at: t(5), due: null, open: null },
  ]
  const done = [{ key: 'r:9', source: 'raven', id: 9, title: 'Send the printer quote?', area: 'area1', areaLabel: 'Work area one', kind: 'approve', at: t(300), due: null, open: null, doneAt: t(120), doneBy: 'raven' }]
  return { items, done, count: items.length }
}

const header = (h, name) => {
  const k = Object.keys(h ?? {}).find((x) => x.toLowerCase() === name.toLowerCase())
  return k ? h[k] : undefined
}

/** The fake Raven: the GET mocks and the write handler. Returns its state. */
export function ravenBackend(page, { filler = 0, replyMs = 400, down = false, unread = 2, quiet = true, lastRead } = {}) {
  // thor's reads (the 390 KB board and the rest) stand in, so the browser's connections stay free for these
  if (quiet) quietThor(page)
  const now = Date.now()
  const fill = []
  for (let i = 1; i <= filler; i++) {
    fill.push({ id: i, author: i % 2 ? 'brendon' : 'raven', text: `Older line ${i}`, createdAt: iso(now - (4 * 24 * 60 - i) * MIN), refs: [], meta: i % 2 ? {} : { model: 'claude-haiku-4-5-20251001', effort: 'low' }, proposal: null })
  }
  const st = {
    seq: 10, status: 'idle', statusNote: '', tier: null, model: null, effort: null, unread, paused: false,
    mains: [
      { target: 'personal', label: 'Personal', pane: 'vk-e2e00000a1', state: 'idle' },
      { target: 'area1', label: 'Work area one', pane: 'vk-e2e00000b2', state: 'working' },
      { target: 'area2', label: 'Work area two', pane: null, state: 'closed' },
    ],
    watching: [
      { pane: 'vk-e2e00000b2', label: 'Work area one (main)', sessionId: 'sess-2', since: iso(now - 25 * MIN), title: 'Printer migration plan', state: 'working', lastAt: iso(now - 2 * MIN) },
      // a session in a window on thor: Raven reads it, but there is no pane here to open
      { pane: '', label: 'Area two (window)', sessionId: 'sess-3', since: iso(now - 5 * MIN), state: 'idle', lastAt: iso(now - 14 * MIN) },
      // a pane that ended: no card (Watching shows working and idle sessions only)
      { pane: 'vk-e2e00000c3', label: 'Old pane', sessionId: 'sess-4', since: iso(now - 90 * MIN), title: 'Rotate the nginx certificates', state: 'closed', lastAt: iso(now - 40 * MIN) },
    ],
    agents: [
      { id: 'triage', name: 'Triage agent', area: 'area1', status: 'idle', pending: 2 },
      { id: 'shopper', name: 'Shopping agent', area: 'personal', status: 'working', pending: 0 },
    ],
    messages: [...fill, ...seed(now)],
    nextId: 200, files: new Map(), replyMs, stopped: false,
    // set: the backend's read mark, the unread count follows it (never his own lines); unset: the fixed count above
    lastRead,
    sent: [], reads: [], uploads: [], stops: 0, decisions: [], olderGets: [], fileGets: [], picks: [], transcribes: [], declineAlls: [],
    // Needs you: empty unless a test sets it (never the live list); its checks and put-backs
    needs: { items: [], done: [], count: 0 }, needsDone: [], needsReopen: [],
    settings: {
      engine: 'claude', chatgpt: { model: 'gpt-6.3-astra', effort: 'medium' }, model: 'auto', effort: 'auto',
      rules: { simple: { model: 'sonnet', effort: 'low' }, complex: { model: 'opus', effort: 'high' }, voice: { model: 'sonnet', effort: 'low' }, background: { model: 'sonnet', effort: 'low' } },
    },
    models: [
      { key: 'opus', id: 'claude-opus-5-5', label: 'Opus 5.5' },
      { key: 'sonnet', id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { key: 'haiku', id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
      { key: 'fable-5-2', id: 'claude-fable-5-2', label: 'Fable 5.2', unavailable: 'needs usage credits', fallback: 'Opus 5.5' },
      { key: 'fable', id: 'claude-fable-5-1', label: 'Fable 5.1', unavailable: 'needs usage credits', fallback: 'Opus 5.5' },
    ],
    // the ChatGPT engine (backend lib/raven/engine.ts): its model in the picker
    chatgpt: {
      model: 'gpt-6.3-astra', label: 'GPT-6.3-Astra',
      // Codex's listed models for his sign-in (backend chatgptModels), each with the efforts a Raven run can use
      models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
        { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'low' },
        { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
    },
  }
  const bump = () => { st.seq++ }
  const unreadNow = () => (st.lastRead === undefined ? st.unread : st.messages.filter((m) => m.id > st.lastRead && m.author !== 'brendon').length)
  // an agent's waiting list (backend routes/raven.ts waitingView): its pending cards in the thread, oldest first
  const waitingOf = (id) => st.messages.flatMap((m) => (m.author === id || m.meta.relay?.from === id
    ? (m.proposals ?? (m.proposal ? [m.proposal] : [])).filter((p) => p.status === 'pending').map((p) => ({
      id: p.id, kind: p.kind, title: p.title, at: m.createdAt, msgId: m.id,
      ...(/^ticket_/.test(p.kind) ? { ticket: p.payload?.number ?? /T\d{8}\.\d{4}/.exec(p.title)?.[0] } : {}),
      ...(/^mail_/.test(p.kind) ? { subject: p.payload?.subject ?? '(no subject)' } : {}),
    }))
    : []))
  const body = () => ({
    seq: st.seq, status: st.status, statusNote: st.statusNote, tier: st.tier, model: st.model, effort: st.effort, unread: unreadNow(),
    ...(st.lastRead === undefined ? {} : { lastRead: st.lastRead }),
    mains: st.mains, watching: st.watching, agents: st.agents.map((a) => ({ ...a, waiting: a.waiting ?? waitingOf(a.id) })), paused: st.paused, messages: st.messages.slice(-60),
    settings: st.settings, models: st.models, chatgpt: st.chatgpt,
    // each feed's newest line, a cleared one left out (backend lib/raven/notices.ts); unset = an older backend
    ...(st.feeds ? { feeds: st.feeds } : {}),
  })
  page.mock('/api/raven', () => (down ? { status: 503, body: { error: 'Raven is restarting' } } : ok(body())))
  page.mock('/api/raven/messages', ({ query }) => {
    st.olderGets.push({ ...query })
    const before = Number(query.before)
    const limit = Number(query.limit) || 40
    return ok({ messages: st.messages.filter((m) => m.id < before).slice(-limit) })
  })
  page.mock('/api/msg/changes', async ({ query }) => {
    const since = Number(query.since)
    const t0 = Date.now()
    while (st.seq <= since && Date.now() - t0 < 6000) await sleep(80)
    return ok({ seq: st.seq })
  })
  page.mock('/api/msg/count', () => ok({ unread: unreadNow(), notify: 0, pending: 0, needs: st.needs.count, engine: st.settings.engine }))
  page.mock('/api/raven/needs', () => ok(st.needs))
  page.mock('/api/plex/img-token', () => ok({ token: 'e2e-img', expiresAt: Date.now() + 12 * 3600_000 }))
  page.mock(/^\/api\/raven\/files\/[^/]+$/, ({ path, query }) => {
    st.fileGets.push({ path, token: query.token ?? null })
    return { status: 200, body: SVG, type: 'image/svg+xml' }
  })

  const reply = (to, text) => {
    setTimeout(() => {
      if (st.replyMs < 0) return
      st.status = 'working'
      st.statusNote = 'Thinking · Sonnet 5.5 · high'
      st.tier = 'sonnet'
      st.model = 'claude-sonnet-5-5'
      st.effort = 'high'
      bump()
      setTimeout(() => {
        if (st.stopped) return
        st.messages.push({ id: st.nextId++, author: 'raven', text: `Done: ${text}`, createdAt: iso(Date.now()), refs: [], meta: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'high', replyTo: to }, proposal: null })
        st.status = 'idle'
        st.statusNote = ''
        st.unread++
        bump()
      }, st.replyMs)
    }, 200)
  }

  page.onWrite((w) => {
    const j = w.json ?? {}
    if (w.method === 'POST' && w.path === '/api/raven/messages') {
      st.sent.push(j)
      const files = (j.files ?? []).map((id) => st.files.get(id)).filter(Boolean)
      const m = { id: st.nextId++, author: 'brendon', text: j.text ?? '', createdAt: iso(Date.now()), refs: [], meta: { source: j.source, ...(files.length ? { files } : {}) }, proposal: null }
      st.messages.push(m)
      bump()
      reply(m.id, j.text ?? '')
      return ok({ message: m })
    }
    if (w.method === 'POST' && w.path === '/api/raven/read') {
      st.reads.push(j.upTo ?? null)
      st.unread = 0
      if (st.lastRead !== undefined) st.lastRead = Math.max(st.lastRead, j.upTo ?? Math.max(...st.messages.map((m) => m.id)))
      bump()
      return ok({ ok: true })
    }
    if (w.method === 'POST' && w.path === '/api/raven/files') {
      const rawName = header(w.headers, 'X-File-Name') ?? 'file'
      let name = rawName
      try { name = decodeURIComponent(rawName) } catch { /* sent as is */ }
      const f = { id: `u${st.files.size + 1}`, name, mime: header(w.headers, 'Content-Type') ?? '', size: 1000 + st.files.size, createdAt: iso(Date.now()) }
      st.files.set(f.id, f)
      st.uploads.push({ name: rawName, type: f.mime, bytes: w.body.length })
      return ok(f)
    }
    if (w.method === 'POST' && w.path === '/api/msg/proposals/decline-all') {
      st.declineAlls.push(j)
      const ids = []
      for (const m of st.messages) {
        if (m.proposal?.status === 'pending' && ids.length < (j.count ?? 0) && (!j.agentId || m.author === j.agentId || m.meta.relay?.from === j.agentId)) {
          m.proposal = { ...m.proposal, status: 'declined', result: 'Declined with Decline all', decidedAt: iso(Date.now()) }
          ids.push(m.proposal.id)
        }
      }
      st.agents = st.agents.map((a) => (!j.agentId || a.id === j.agentId ? { ...a, pending: Math.max(0, a.pending - ids.length) } : a))
      bump()
      return ok({ ok: true, declined: ids.length, ids })
    }
    if (w.method === 'POST' && (w.path === '/api/raven/needs/done' || w.path === '/api/raven/needs/reopen')) {
      const back = w.path.endsWith('/reopen')
      ;(back ? st.needsReopen : st.needsDone).push(j.key)
      const n = (back ? st.needs.done : st.needs.items).find((x) => x.key === j.key)
      if (!n) return { status: 404, body: { error: 'that is no longer waiting' } }
      const items = back ? [...st.needs.items, { ...n, doneAt: undefined, doneBy: undefined }] : st.needs.items.filter((x) => x.key !== j.key)
      const done = back ? st.needs.done.filter((x) => x.key !== j.key) : [{ ...n, doneAt: iso(Date.now()), doneBy: 'brendon' }, ...st.needs.done]
      st.needs = { items, done, count: items.length }
      bump()
      return ok(back ? { ok: true } : { ok: true, item: done[0] })
    }
    if (w.method === 'POST' && w.path === '/api/raven/transcribe') {
      st.transcribes.push({ type: header(w.headers, 'Content-Type') ?? '', bytes: w.body.length })
      return ok({ text: 'add oat milk to the list' })
    }
    if (w.method === 'POST' && w.path === '/api/raven/settings') {
      st.picks.push(j)
      const next = { ...st.settings, rules: { ...st.settings.rules } }
      if (j.engine) next.engine = j.engine
      if (j.chatgpt) next.chatgpt = { ...next.chatgpt, ...j.chatgpt }
      if (j.model) next.model = j.model
      if (j.effort) next.effort = j.effort
      for (const [k, v] of Object.entries(j.rules ?? {})) next.rules[k] = { ...next.rules[k], ...v }
      st.settings = next
      bump()
      return ok({ settings: st.settings, models: st.models, chatgpt: st.chatgpt })
    }
    if (w.method === 'POST' && w.path === '/api/raven/stop') {
      st.stops++
      st.stopped = true
      st.status = 'idle'
      st.statusNote = ''
      st.messages.push({ id: st.nextId++, author: 'raven', text: 'Stopped.', createdAt: iso(Date.now()), refs: [], meta: { error: 'stopped' }, proposal: null })
      bump()
      return ok({ ok: true })
    }
    const pm = /^\/api\/msg\/proposals\/(\d+)\/(approve|decline)$/.exec(w.path)
    if (w.method === 'POST' && pm) {
      const id = Number(pm[1])
      st.decisions.push({ id, act: pm[2], ...j })
      const msg = st.messages.find((m) => m.proposal?.id === id)
      if (!msg) return { status: 404, body: { error: 'no such proposal' } }
      msg.proposal = { ...msg.proposal, status: pm[2] === 'decline' ? 'declined' : 'running', decidedAt: iso(Date.now()) }
      bump()
      return ok({ ok: true, proposal: msg.proposal })
    }
    return undefined
  })
  return st
}

// ---------- helpers ----------
// Every shell tab is mounted at once (and their 3D scenes), so on a busy odin one evaluate can take
// seconds: each test reads the page in as few calls as it can, and waits long.

const UP_MS = 120_000

const threadUp = (page) => page.waitFor(() => document.querySelectorAll('.rv .rv-msg').length > 0, { timeout: UP_MS, interval: 400, message: 'the Raven thread did not come up' })

async function waitFor(fn, timeout = 15_000, what = 'the fake') {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(60)
  }
  throw new Error(`waited ${timeout} ms for ${what}`)
}

/** Waits in the page with a long timeout: on a busy host one read takes seconds. */
const until = (page, fn, message, args = [], timeout = 60_000) => page.waitFor(fn, { args, timeout, interval: 250, message })

// Raven's message #3870 (2026-12-09 10:34 PM ET) as it was sent: the three shop photos that opened a black page
// (2026-12-10 1:08 AM ET, "when i click on any of the shop buttons i just get this page"). Each was a router link to
// /api/raven/files/<id>, a path with no page; now each opens the photo in the app's viewer (components/AppLink).
const SHOP_PHOTOS = [
  { id: '56f3cfc080103df4b714f92e', alt: 'Shop A: crewneck' },
  { id: '13ee1cd99f7d17048c2eeb84', alt: 'Shop B: mug' },
  { id: '110597a9f59f4d9bcc2d9a39', alt: 'Shop C: framed print' },
]
const SHOP_TEXT = `These are the first model photos, one from each shop.

${SHOP_PHOTOS.map((p) => `![${p.alt}](/api/raven/files/${p.id})`).join('\n')}

They go first on new listings.`

/**
 * A shop photo's bytes: the real picture from VALKYRIE_E2E_SHOP_PHOTOS/<id>.png (or .jpg) when that folder is
 * given (copied from odin's backend/data/raven-files, never committed), else a picture that says which shop it is.
 */
function shopPhoto(p) {
  const dir = process.env.VALKYRIE_E2E_SHOP_PHOTOS
  for (const [ext, type] of [['png', 'image/png'], ['jpg', 'image/jpeg']]) {
    const f = dir ? join(dir, `${p.id}.${ext}`) : ''
    if (f && existsSync(f)) return { status: 200, body: readFileSync(f), type }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900" fill="#1d2b3a"/><text x="450" y="460" font-family="sans-serif" font-size="64" fill="#fd0" text-anchor="middle">${p.alt}</text></svg>`
  return { status: 200, body: svg, type: 'image/svg+xml' }
}

async function fits(t, page, tag) {
  const r = await page.eval(layoutReport)
  t.check(!r.crash, `${tag}: the crash screen is showing`)
  t.check(r.docSW <= r.W + 1, `${tag}: the page is wider than the viewport (${r.docSW} > ${r.W})${r.wide?.length ? `: ${r.wide.join(', ')}` : ''}`)
}

/** Focus a box in the page, then insert the text the way a keyboard does. */
async function typeIn(page, sel, text) {
  await page.eval((s) => { const el = document.querySelector(s); el?.focus(); return !!el }, sel)
  await page.type(text)
}

/** upload.mjs's chooser with a longer wait: the next file picker that opens gets `paths`; resolves with its mode. */
async function slowChooser(page, timeout = 30_000) {
  await page.send('Page.setInterceptFileChooserDialog', { enabled: true })
  const queue = []
  page.on((m) => {
    if (m.method !== 'Page.fileChooserOpened') return
    const next = queue.shift()
    if (next) next(m.params)
  })
  return (paths) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no file chooser opened')), timeout)
    queue.push(async (p) => {
      clearTimeout(timer)
      await page.send('DOM.setFileInputFiles', { files: paths, backendNodeId: p.backendNodeId })
      resolve(p.mode)
    })
  })
}

const ctrlShiftSpace = async (page) => {
  const base = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, modifiers: 2 | 8 }
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
}

/** Everything the thread test checks, in one read. */
function threadSnap() {
  const q = (s, r = document) => r.querySelector(s)
  const qa = (s, r = document) => [...r.querySelectorAll(s)]
  const list = q('.rv-msgs')
  const img = q('.rv-msgs .rv-thumb img')
  const file = q('.rv-msgs .rv-file')
  const side = q('.rv-side')?.getBoundingClientRect()
  const conv = q('.rv-conv')?.getBoundingClientRect()
  const crow = (re) => qa('.rv-conn .rv-crow').find((r) => re.test(r.textContent))
  return {
    name: q('.rv-head h2')?.textContent,
    status: q('.rv-status')?.textContent,
    stop: !!q('.rv-stop'),
    kinds: qa('.rv .rv-msg').map((m) => m.dataset.kind + (m.dataset.relay ? `:${m.dataset.relay}` : '')),
    labels: qa('.rv .rv-msg-head b').map((b) => b.textContent),
    froms: qa('.rv .rv-msg-head .rv-msg-from').map((x) => x.textContent),
    siri: /via Siri/.test(q('.rv .rv-msg[data-kind="me"]')?.innerText ?? ''),
    metas: qa('.rv .rv-msg[data-kind="raven"] .rv-meta').map((p) => p.textContent),
    heads: qa('.rv .rv-msg:not([data-kind="me"])').map((m) => {
      const h = m.querySelector(':scope > .rv-msg-head')
      return !!h && !h.dataset.sr && h.getBoundingClientRect().height > 8 && /\S/.test(h.querySelector('b')?.textContent ?? '') && /\d{1,2}:\d{2} [AP]M ET/.test(h.textContent)
    }),
    blocks: qa('.rv .rv-msg[data-kind="relay"]').map((m) => {
      const cs = getComputedStyle(m)
      return { tint: cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent', edge: parseFloat(cs.borderLeftWidth) >= 1 }
    }),
    gaps: (() => {
      const rs = qa('.rv .rv-msg[data-kind="relay"]').map((m) => m.getBoundingClientRect())
      return rs.slice(1).map((r, i) => Math.round(r.top - rs[i].bottom)).filter((g) => g < 200)
    })(),
    li: !!q('.rv .rv-msg[data-kind="raven"] .rv-md li'),
    open: qa('.rv-msgs .rv-open').map((a) => a.getAttribute('href')),
    days: qa('.rv .rv-day').map((d) => d.textContent),
    img: img ? { src: img.getAttribute('src'), w: img.naturalWidth } : null,
    file: file ? { text: file.innerText.replace(/\s+/g, ' '), href: file.getAttribute('href') } : null,
    props: qa('.rv-prop').map((p) => `${p.querySelector('.rv-prop-head b')?.textContent}|${[...p.querySelectorAll('.rv-prop-acts button')].map((b) => b.textContent).join(',')}`),
    gap: list ? list.scrollHeight - list.scrollTop - list.clientHeight : -1,
    select: list ? getComputedStyle(list).userSelect : '',
    fab: !!q('.vl-shell > .rv-fab'),
    wide: !!q('.rv[data-wide]'),
    side: side && conv ? { right: side.left >= conv.right - 1, w: Math.round(side.width) } : null,
    toggle: !!q('.rv-panel-btn'),
    toggleOn: q('.rv-panel-btn')?.getAttribute('aria-expanded') === 'true',
    conn: qa('.rv-conn .rv-group').map((g) => `${g.querySelector('h3')?.textContent}:${g.querySelectorAll('.rv-crow, .rv-wcard').length}`),
    watchRows: qa('.rv-conn .rv-wcard').map((r) => `${r.querySelector('.rv-wcard-name')?.textContent}|${r.querySelector('.rv-wcard-meta')?.textContent ?? ''}`),
    watchCard: (() => {
      const c = q('.rv-conn .rv-wcard')
      if (!c) return null
      const cs = getComputedStyle(c)
      const box = c.getBoundingClientRect()
      const name = c.querySelector('.rv-wcard-name')?.getBoundingClientRect()
      return { radius: parseFloat(cs.borderTopLeftRadius), fill: cs.backgroundColor !== 'rgba(0, 0, 0, 0)', inside: !!name && name.left >= box.left && name.right <= box.right + 0.5 }
    })(),
    watchOpen: qa('.rv-conn .rv-group').filter((g) => /Watching/.test(g.querySelector('h3')?.textContent ?? '')).flatMap((g) => [...g.querySelectorAll('.rv-open')].map((a) => a.getAttribute('href'))),
    triage: crow(/Triage agent/)?.querySelector('.rv-n')?.textContent ?? null,
    triageBadge: (() => {
      const n = crow(/Triage agent/)?.querySelector('.rv-n')
      if (!n) return null
      const cs = getComputedStyle(n)
      return { title: n.getAttribute('title'), label: n.getAttribute('aria-label'), px: parseFloat(cs.fontSize), h: Math.round(n.getBoundingClientRect().height), shadow: cs.textShadow }
    })(),
    feed: crow(/Watcher/)?.innerText.replace(/\s+/g, ' ') ?? null,
    dash: /—/.test(q('.rv')?.innerText ?? ''),
  }
}

/** The quick sheet in one read. */
function sheetSnap() {
  const q = document.querySelector('.rv-q')
  const s = document.querySelector('.rv-q-sheet')?.getBoundingClientRect()
  return {
    open: !!q && !q.hidden && getComputedStyle(q).display !== 'none',
    focused: document.activeElement === document.querySelector('.rv-q textarea'),
    box: s ? { l: s.left, r: s.right, b: s.bottom, w: s.width, W: document.documentElement.clientWidth, H: window.innerHeight } : null,
    me: document.querySelector('.rv-q-me')?.textContent ?? '',
    wait: document.querySelector('.rv-q-wait')?.textContent ?? '',
    reply: document.querySelector('.rv-q-reply .rv-md')?.innerText ?? '',
    meta: document.querySelector('.rv-q-reply .rv-meta')?.textContent ?? '',
  }
}

/** GET /api/ai-usage with two accounts (generic names: this repo is public); `pct` holds each id's [5h, week]. */
function usageBody(pct) {
  const now = Date.now()
  const b = { tokens: 0, costUSD: 0, messages: 0 }
  const acct = (id, label, [five, week], fiveIn, weekIn) => ({
    id, kind: 'claude', label, email: `${id}@example.invalid`, subscription: 'max', byModel: {}, session: null, today: b, last7d: b, last30d: b,
    quota: { sessionPct: five, weeklyPct: week, sessionResetsAt: iso(now + fiveIn), weeklyResetsAt: iso(now + weekIn), status: 'allowed' }, authError: null,
  })
  return {
    claude: { today: b, last7d: b, last30d: b, byModel: {}, session: null, quota: null },
    aiClients: [acct('acct-a', 'Account A', pct['acct-a'], 130 * MIN, 2 * 24 * 60 * MIN), acct('acct-b', 'Account B', pct['acct-b'], 250 * MIN, 5 * 24 * 60 * MIN)],
    updatedAt: iso(now),
  }
}

/** The header's usage strip as the eye sees it. */
function usageSnap() {
  const head = document.querySelector('.rv-head')
  const el = head?.querySelector(':scope > .rv-use')
  if (!head || !el) return null
  const vis = (e) => !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0
  const r = el.getBoundingClientRect()
  const hr = head.getBoundingClientRect()
  const others = Array.from(head.children).filter((c) => c !== el && getComputedStyle(c).position !== 'absolute')
  const hit = others.filter((c) => {
    const k = c.getBoundingClientRect()
    return k.width > 0 && k.left < r.right - 0.5 && k.right > r.left + 0.5 && k.top < r.bottom - 0.5 && k.bottom > r.top + 0.5
  }).map((c) => c.className)
  const st = head.querySelector('.rv-status')?.getBoundingClientRect()
  const acct = el.querySelector(':scope > .rv-use-acct')
  return {
    acct: acct?.textContent ?? null,
    cut: acct ? acct.scrollWidth > acct.clientWidth + 1 : true,
    fit: el.dataset.fit ?? null,
    own: el.hasAttribute('data-own'),
    wins: Array.from(el.querySelectorAll(':scope > .rv-use-w')).map((w) => ({
      k: Array.from(w.querySelectorAll('.rv-use-k > span')).filter(vis).map((x) => x.textContent).join(''),
      pct: w.querySelector(':scope > b')?.textContent ?? null,
      bar: vis(w.querySelector(':scope > .rv-use-bar')),
      at: vis(w.querySelector(':scope > .rv-use-at')) ? w.querySelector(':scope > .rv-use-at').textContent : null,
      high: w.hasAttribute('data-high'),
    })),
    hit,
    inside: r.left >= hr.left - 0.5 && r.right <= hr.right + 0.5,
    below: !!st && r.top >= st.bottom - 1,
    beside: !!st && Math.abs((r.top + r.bottom) / 2 - (st.top + st.bottom) / 2) < 4 && r.left >= st.right - 0.5,
    // in the row it starts right after the status (the header's 12 px gap), not pushed to the buttons at the right end
    snug: !!st && r.left - st.right <= 16,
  }
}

export function ravenTests() {
  const tests = []

  for (const device of ['phone', 'ipad', 'ipadland', 'desktop', 'desk1440']) {
    tests.push({
      name: `raven:thread:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => document.querySelectorAll('.rv .rv-msg').length === 9 && document.querySelector('.rv-msgs .rv-thumb img')?.complete, 'the nine lines and the thumbnail did not show')
        await waitFor(() => st.reads.length, 60_000, 'POST /api/raven/read').catch((e) => t.check(false, e.message))
        t.check(st.reads[0] === 108, `the read went up to ${st.reads[0]}, want 108`)
        const s = await page.eval(threadSnap)
        t.check(s.name === 'Raven' && s.status === 'idle' && !s.stop, `the header reads ${JSON.stringify([s.name, s.status, s.stop])}`)
        t.check(JSON.stringify(s.kinds) === JSON.stringify(['relay:system', 'me', 'raven', 'relay:agent', 'relay:session', 'relay:feature', 'me', 'raven', 'relay:agent']), `the rows are ${JSON.stringify(s.kinds)}`)
        for (const want of ['Morning brief', 'You', 'Raven', 'Triage agent', 'Refactor the parser', 'Watcher']) t.check(s.labels.includes(want), `no row is labeled ${want}: ${JSON.stringify(s.labels)}`)
        // a session relay goes by the conversation's title, its pane's name beside it
        t.check(JSON.stringify(s.froms) === JSON.stringify(['Personal (main)']), `the session relay's pane name reads ${JSON.stringify(s.froms)}`)
        t.check(s.siri, 'the line from Siri does not say so')
        t.check(s.metas.length === 2 && /^Sonnet 5\.5 · medium$/.test(s.metas[0]) && /^Opus 5\.5 · high$/.test(s.metas[1]), `Raven's meta lines read ${JSON.stringify(s.metas)}`)
        // every line on Raven's side opens with its sender and time; each relay is a tinted block apart from the next
        t.check(s.heads.length === 7 && s.heads.every(Boolean), `a line on Raven's side has no visible sender and time: ${JSON.stringify(s.heads)}`)
        t.check(s.blocks.length === 5 && s.blocks.every((b) => b.tint && b.edge) && s.gaps.every((g) => g >= 8), `the relays are not blocks of their own: ${JSON.stringify({ blocks: s.blocks, gaps: s.gaps })}`)
        t.check(s.li, 'the reply\'s Markdown list did not render')
        t.check(JSON.stringify(s.open) === JSON.stringify(['/m/ai/term/vk-e2e00000a1']), `the session relay's Open links are ${JSON.stringify(s.open)}`)
        t.check(s.days.length >= 2 && s.days[s.days.length - 1] === 'Today', `the day headings read ${JSON.stringify(s.days)}`)
        // files: the picture as a thumbnail through the image token, the PDF as a name chip
        t.check(/\/api\/raven\/files\/f1\?token=e2e-img$/.test(s.img?.src ?? '') && s.img.w > 0, `the thumbnail is ${JSON.stringify(s.img)}`)
        t.check(/notes\.pdf/.test(s.file?.text ?? '') && /\/api\/raven\/files\/f2/.test(s.file?.href ?? ''), `the file chip is ${JSON.stringify(s.file)}`)
        t.check(JSON.stringify(s.props) === JSON.stringify(['Reply to Pat Example|Send,Save to Outlook drafts,Decline', 'Note on T20261119.0002|Approve,Decline']), `the proposal cards read ${JSON.stringify(s.props)}`)
        t.check(s.gap > -1 && s.gap < 4, `the thread did not open at its end (${s.gap} px left below)`)
        t.check(s.select === 'text', `the thread's text cannot be selected (user-select ${s.select})`)
        t.check(!s.fab, 'the corner button shows on Raven')
        t.check(!s.dash, 'an em dash on Raven')
        // Connected: the header's button at the top right on every screen; a column on a wide one, a drawer on a narrow one
        const wantWide = ['ipadland', 'desktop', 'desk1440'].includes(device)
        t.check(s.wide === wantWide, `wide is ${s.wide} on ${device}`)
        let conn = s
        if (!wantWide) {
          t.check(s.toggle && !s.toggleOn && !s.conn.length, `narrow: the button ${s.toggle} (open ${s.toggleOn}), the list before it ${JSON.stringify(s.conn)}`)
          await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-drawer .rv-crow'), 'the top-right button did not open the drawer')
          conn = await page.eval(threadSnap)
        } else {
          t.check(s.side?.right && s.side.w < 360 && s.toggle && s.toggleOn, `the Connected column is not a narrow column on the right with its button lit: ${JSON.stringify(s.side)} button ${s.toggle} ${s.toggleOn}`)
        }
        t.check(JSON.stringify(conn.conn) === JSON.stringify(['Main terminals:3', 'Watching:2', 'Agents:2', 'Feeds:1']), `Connected reads ${JSON.stringify(conn.conn)}`)
        t.check(JSON.stringify(conn.watchOpen) === JSON.stringify(['/m/ai/term/vk-e2e00000b2']), `Watching's Open links are ${JSON.stringify(conn.watchOpen)} (a window on thor has none, a closed pane no card)`)
        // the fixture's times are set once, minutes before this test runs: only the order of the words is fixed
        const rows = [/^Printer migration plan\|Working\d+m agoWork area one \(main\)$/, /^Area two \(window\)\|Idle\d+m ago$/]
        t.check(conn.watchRows.length === rows.length && rows.every((re, i) => re.test(conn.watchRows[i])),
          `Watching reads ${JSON.stringify(conn.watchRows)} (the job, then its state, last activity and pane)`)
        const wc = conn.watchCard
        t.check(wc && wc.radius >= 12 && wc.fill && wc.inside, `the Watching card is not a rounded, filled card: ${JSON.stringify(wc)}`)
        t.check(conn.triage === '2', `the triage agent's pending count reads ${conn.triage}`)
        const tb = conn.triageBadge
        t.check(tb?.title === '2 proposals waiting: see them' && tb.label === '2 proposals waiting: see them' && tb.px >= 12 && tb.h >= 18 && tb.shadow === 'none',
          `the pending badge is not a large, crisp, labeled pill: ${JSON.stringify(tb)}`)
        t.check(/Sync stalled/.test(conn.feed ?? ''), `the feed line reads ${conn.feed}`)
        await fits(t, page, `${ROUTE} @${device}`)
        await t.shot(page, 'thread')
        if (!wantWide) {
          // the drawer closes on Escape, and on a tap outside it (the composer under the dim layer's edge)
          await page.key('Escape')
          await until(page, () => !document.querySelector('.rv-drawer'), 'Escape did not close the drawer')
          await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-drawer .rv-crow'), 'the button did not open the drawer again')
          await page.tap({ sel: '.rv-compose textarea' }, { wait: 40_000 })
          await until(page, () => !document.querySelector('.rv-drawer'), 'a tap outside did not close the drawer')
        } else {
          // the button hides the column, and shows it again
          await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !document.querySelector('.rv-side') && document.querySelector('.rv-panel-btn')?.getAttribute('aria-expanded') === 'false', 'the button did not hide the column')
          await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-side .rv-crow'), 'the button did not show the column again')
        }
      },
    })
  }

  // the badge counts Raven's unread on every screen; the tab's text stays its name
  tests.push({
    name: 'raven:badge:phone',
    group: 'raven',
    device: 'phone',
    timeout: 240_000,
    async run(t) {
      const page = await t.page()
      ravenBackend(page, { unread: 4 })
      // Settings swaps the tabs for its own bar, so a tab screen
      await page.goto('/m/system/services')
      await until(page, () => document.querySelector('.vl-nav .vl-tab-prim .rv-badge')?.getAttribute('data-n') === '4', 'the Raven tab shows no badge of 4', [], UP_MS)
      const r = await page.eval(() => {
        const b = [...document.querySelectorAll('.vl-nav .vl-tab-prim')].find((x) => x.querySelector('.rv-badge'))
        return { text: b?.textContent.trim(), label: b?.querySelector('.vl-tab-label')?.textContent, fab: document.querySelector('.vl-shell > .rv-fab')?.getAttribute('aria-label') }
      })
      t.check(r.text === 'Raven' && r.label === 'Raven', `the badge sits on ${JSON.stringify(r)} (the tab's text must stay its name)`)
      t.check(r.fab === 'Message Raven (4 unread)', `the corner button reads ${r.fab}`)
      await t.shot(page, 'badge')
    },
  })

  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:send:${device}`,
      group: 'raven',
      device,
      timeout: 360_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { replyMs: 15_000 })
        await page.goto(ROUTE)
        await threadUp(page)
        t.check(await page.eval(() => document.querySelector('.rv .rv-send')?.disabled), 'Send is on with nothing to send')
        let want
        if (device === 'desktop') {
          want = 'first line\nsecond line'
          await typeIn(page, '.rv .rv-compose textarea', 'first line')
          // Shift+Enter is the browser's own new line (a key event alone types nothing here, so the text follows)
          await page.key('Enter', { shift: true })
          await sleep(600)
          t.check(st.sent.length === 0, 'Shift+Enter sent the line')
          await page.type('\nsecond line')
          await page.key('Enter')
        } else {
          want = 'Start a work session and check the printer'
          // under 16 px the phone's browser zooms the whole page into the box when it takes the focus
          const px = await page.eval(() => parseFloat(getComputedStyle(document.querySelector('.rv .rv-compose textarea')).fontSize))
          t.check(px >= 16, `the message box is ${px} px on the phone, so iOS zooms into it`)
          await page.tap({ sel: '.rv .rv-compose textarea' }, { wait: 40_000 })
          await page.type(want)
          await page.tap({ sel: '.rv .rv-send' }, { wait: 40_000 })
        }
        await waitFor(() => st.sent.length, 60_000, 'POST /api/raven/messages').catch((e) => t.check(false, e.message))
        t.check(st.sent[0]?.text === want && st.sent[0]?.source === 'app' && !st.sent[0]?.files, `the send carried ${JSON.stringify(st.sent[0])}`)
        // Raven at work: the line in the thread, the box cleared, the header, the live line, Stop
        const state = () => page.eval(() => JSON.stringify({
          box: document.querySelector('.rv .rv-compose textarea')?.value,
          mine: [...document.querySelectorAll('.rv .rv-msg[data-kind="me"] .rv-md')].map((m) => m.innerText).slice(-2),
          status: document.querySelector('.rv-status')?.textContent,
          live: !!document.querySelector('.rv-working'),
          stop: !!document.querySelector('.rv-stop'),
        }))
        await until(page, (w) => document.querySelector('.rv .rv-compose textarea')?.value === ''
          && [...document.querySelectorAll('.rv .rv-msg[data-kind="me"] .rv-md')].some((m) => m.innerText.includes(w)), 'the sent line or the cleared box did not show', [want.split('\n')[0]])
          .catch(async (e) => t.check(false, `${e.message}: ${await state()}`))
        // the header: the whole status on a wide screen, its first word on the phone; the live line has it all
        await until(page, (head) => document.querySelector('.rv-status')?.textContent === head
          && document.querySelector('.rv-working')?.textContent === 'thinking · Sonnet 5.5 · high' && !!document.querySelector('.rv-stop'), 'Raven working (header, live line, Stop) did not show', [device === 'phone' ? 'thinking' : 'thinking · Sonnet 5.5 · high'])
          .catch(async (e) => t.check(false, `${e.message}: ${await state()}`))
        await t.shot(page, 'working')
        await until(page, (w) => [...document.querySelectorAll('.rv .rv-msg[data-kind="raven"] .rv-md')].some((m) => m.innerText.startsWith(`Done: ${w}`))
          && document.querySelector('.rv-status')?.textContent === 'idle' && !document.querySelector('.rv-stop'), 'the reply did not arrive through the long-poll (or the header stayed busy)', [want.split('\n')[0]], 40_000)
        const gap = await page.eval(() => { const el = document.querySelector('.rv-msgs'); return el.scrollHeight - el.scrollTop - el.clientHeight })
        t.check(gap < 4, `the reply is not in view (${gap} px below)`)
        // a second line, stopped while Raven works (its reply never comes on its own)
        st.replyMs = 10 * 60_000
        await typeIn(page, '.rv .rv-compose textarea', 'something long')
        await page.tap({ sel: '.rv .rv-send' }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.rv-stop'), 'Stop did not show for the second line')
        await page.tap({ sel: '.rv-stop' }, { wait: 40_000 })
        await waitFor(() => st.stops, 60_000, 'POST /api/raven/stop').catch((e) => t.check(false, e.message))
        await until(page, () => [...document.querySelectorAll('.rv .rv-msg[data-error] .rv-md')].some((m) => m.innerText === 'Stopped.'), 'no "Stopped." line')
        await fits(t, page, `${ROUTE} @${device}`)
        await t.shot(page, 'sent')
      },
    })
  }

  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:attach:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { replyMs: -1 })
        const fx = fixtures()
        const pick = await slowChooser(page)
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => !!document.querySelector('.rv .rv-attach'), 'no attach button')
        const chosen = pick([fx.sunset, fx.doc]).catch((e) => e)
        await page.tap({ sel: '.rv .rv-attach' }, { wait: 40_000 })
        const got = await chosen
        const mode = got instanceof Error ? (t.check(false, got.message), null) : got
        t.check(mode === 'selectMultiple', `the picker opened for ${mode}, want several files`)
        await waitFor(() => st.uploads.length === 2, 60_000, 'two POST /api/raven/files').catch((e) => t.check(false, e.message))
        const ups = st.uploads.map((u) => `${u.name}|${u.type}`).sort()
        t.check(JSON.stringify(ups) === JSON.stringify(['notes.pdf|application/pdf', 'sunset.png|image/png']), `the uploads went as ${JSON.stringify(ups)}`)
        if (!st.uploads.every((u) => u.bytes > 0)) t.note(`upload bodies as CDP saw them: ${st.uploads.map((u) => u.bytes).join(', ')} bytes`)
        await until(page, () => [...document.querySelectorAll('.rv .rv-chip')].filter((c) => c.dataset.state === 'done').length === 2, 'the chips did not both land')
        const r = await page.eval(() => ({
          accept: document.querySelector('.rv .rv-pick')?.getAttribute('accept'),
          chips: [...document.querySelectorAll('.rv .rv-chip')].map((c) => `${c.querySelector('.rv-chip-name')?.textContent}|${c.querySelector('img') ? 'img' : 'icon'}`),
        }))
        t.check(r.accept === 'image/*,video/*,application/pdf,text/*,*/*', `the picker accepts ${r.accept}`)
        t.check(JSON.stringify(r.chips) === JSON.stringify(['sunset.png|img', 'notes.pdf|icon']), `the chips read ${JSON.stringify(r.chips)}`)
        await fits(t, page, `${ROUTE} attach @${device}`)
        await t.shot(page, 'chips')
        // remove the PDF, send the picture alone (no text)
        await page.tap({ sel: '.rv .rv-chip-x', text: 'notes.pdf' }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv .rv-chip').length === 1 && !document.querySelector('.rv .rv-send')?.disabled, 'the PDF chip did not go, or Send is off with a picture attached')
        await page.tap({ sel: '.rv .rv-send' }, { wait: 40_000 })
        await waitFor(() => st.sent.length, 60_000, 'POST /api/raven/messages').catch((e) => t.check(false, e.message))
        const sentFiles = st.sent[0]?.files ?? []
        t.check(sentFiles.length === 1 && st.files.get(sentFiles[0])?.name === 'sunset.png' && (st.sent[0]?.text ?? '') === '', `the send carried ${JSON.stringify(st.sent[0])}`)
        await until(page, () => !document.querySelector('.rv .rv-chip') && !![...document.querySelectorAll('.rv-msgs .rv-msg[data-kind="me"]')].pop()?.querySelector('.rv-thumb img'), 'the chip stayed after the send, or the sent picture is not in the thread')
        await t.shot(page, 'sent')
        if (device === 'desktop') {
          // a file dropped on the box attaches once (the drop bubbles to the screen, which takes drops too)
          const before = st.uploads.length
          await page.eval(() => {
            const dt = new DataTransfer()
            dt.items.add(new File(['dropped text'], 'dropped.txt', { type: 'text/plain' }))
            document.querySelector('.rv .rv-compose textarea').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
          })
          await until(page, () => [...document.querySelectorAll('.rv .rv-chip')].some((c) => c.dataset.state === 'done'), 'the dropped file did not land')
          await sleep(1500)
          const n = await page.eval(() => document.querySelectorAll('.rv .rv-chip').length)
          t.check(n === 1 && st.uploads.length === before + 1, `one dropped file made ${n} chips and ${st.uploads.length - before} uploads`)
        }
      },
    })
  }

  tests.push({
    name: 'raven:proposal:desktop',
    group: 'raven',
    device: 'desktop',
    timeout: 300_000,
    async run(t) {
      const page = await t.page()
      const st = ravenBackend(page, { replyMs: -1 })
      await page.goto(ROUTE)
      await threadUp(page)
      await until(page, () => !!document.querySelector('.rv-prop-edit'), 'the mail draft is not editable')
      await page.eval(() => {
        const ta = document.querySelector('.rv-prop-edit')
        ta.focus()
        ta.setSelectionRange(ta.value.length, ta.value.length)
      })
      await page.type('\n\nIt needed a new tray.')
      await page.tap({ sel: '.rv-prop[data-status="pending"] .vl-btn-line', text: 'Send' }, { wait: 40_000 })
      await waitFor(() => st.decisions.length, 60_000, 'the approve').catch((e) => t.check(false, e.message))
      const d0 = st.decisions[0]
      t.check(d0?.id === 7 && d0.act === 'approve' && d0.how === 'send' && d0.body === 'Hi Pat,\n\nThe printer is back online.\n\nIt needed a new tray.', `the approve carried ${JSON.stringify(d0)}`)
      await until(page, () => [...document.querySelectorAll('.rv-prop')].some((p) => p.dataset.status === 'running' && /with thor/i.test(p.innerText)), 'the mail card did not show it went to thor')
      // the ticket note: Decline with a reason
      await page.tap({ sel: '.rv-prop[data-status="pending"] .vl-link', text: 'Decline' }, { wait: 40_000 })
      await until(page, () => document.activeElement === document.querySelector('.rv-prop-decline input'), 'the reason box did not open with focus')
      await page.type('Not this week')
      await page.tap({ sel: '.rv-prop-decline .vl-link', text: 'Decline' }, { wait: 40_000 })
      await waitFor(() => st.decisions.length === 2, 60_000, 'the decline').catch((e) => t.check(false, e.message))
      t.check(st.decisions[1]?.id === 8 && st.decisions[1].act === 'decline' && st.decisions[1].reason === 'Not this week', `the decline carried ${JSON.stringify(st.decisions[1])}`)
      await until(page, () => [...document.querySelectorAll('.rv-prop')].some((p) => p.dataset.status === 'declined'), 'the note card did not show declined')
      await t.shot(page, 'decided')
    },
  })

  tests.push({
    name: 'raven:proposal-draft:phone',
    group: 'raven',
    device: 'phone',
    timeout: 300_000,
    async run(t) {
      const page = await t.page()
      const st = ravenBackend(page, { replyMs: -1 })
      await page.goto(ROUTE)
      await threadUp(page)
      await page.tap({ sel: '.rv-prop .vl-link', text: 'Save to Outlook drafts' }, { wait: 40_000 })
      await waitFor(() => st.decisions.length, 60_000, 'the approve').catch((e) => t.check(false, e.message))
      t.check(st.decisions[0]?.how === 'draft' && st.decisions[0].body === 'Hi Pat,\n\nThe printer is back online.', `Save to drafts carried ${JSON.stringify(st.decisions[0])}`)
      await page.waitToast(/Saving to Outlook drafts/, { timeout: 60_000 }).catch((e) => t.check(false, e.message))
      await until(page, () => document.querySelectorAll('.rv-prop[data-status="pending"]').length === 1, 'the mail card is still pending after Save to drafts')
      await page.tap({ sel: '.rv-prop[data-status="pending"] .vl-btn-line', text: 'Approve' }, { wait: 40_000 })
      await waitFor(() => st.decisions.length === 2, 60_000, 'the second approve').catch((e) => t.check(false, e.message))
      t.check(st.decisions[1]?.id === 8 && st.decisions[1].act === 'approve' && !('body' in st.decisions[1]), `Approve on the note carried ${JSON.stringify(st.decisions[1])}`)
      await fits(t, page, `${ROUTE} proposals @phone`)
    },
  })

  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:mail-card:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { replyMs: -1 })
        st.messages.push(...PROPOSALS_MORE.map((p, i) => ({
          id: 150 + i, author: 'triage', text: 'For your approval.', createdAt: iso(Date.now() - (3 - i) * MIN), refs: [],
          meta: { relay: { kind: 'agent', from: 'triage', label: 'Triage agent' } }, proposal: p,
        })))
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => document.querySelectorAll('.rv-prop').length === 5, 'the five cards did not show')
        const cards = await page.eval(() => [...document.querySelectorAll('.rv-prop')].map((p) => {
          const ta = p.querySelector('.rv-prop-edit')
          return {
            title: p.querySelector('.rv-prop-head b')?.textContent ?? '',
            meta: [...p.querySelectorAll('.rv-prop-meta dt')].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent ?? ''}`),
            body: ta ? ta.value : null,
            inner: ta ? ta.scrollHeight - ta.clientHeight : null,
            sig: p.querySelector('.rv-prop-sig')?.textContent ?? null,
            missing: p.querySelector('.rv-prop-missing')?.textContent ?? null,
            acts: [...p.querySelectorAll('.rv-prop-acts button')].map((b) => b.textContent),
          }
        }))
        const by = (s) => cards.find((c) => c.title.startsWith(s))
        const reply = by('Reply to Pat')
        t.check(JSON.stringify(reply?.meta) === JSON.stringify(['From: me@example.com', 'To: Pat Example <pat@example.com>', 'Cc: help@example.com', 'Subject: RE: Printer offline']),
          `the reply card heads ${JSON.stringify(reply?.meta)}`)
        t.check(reply?.sig === `Thank you,\n${SIGNATURE}`, `the reply card ends ${JSON.stringify(reply?.sig)}`)
        const long = by('New mail to pat')
        t.check(long?.body === LONG_BODY, 'the long draft is not all in the box')
        t.check(long?.inner !== null && long.inner <= 1, `the long draft scrolls inside its box by ${long?.inner}px`)
        t.check(JSON.stringify(long?.acts) === JSON.stringify(['Send', 'Save to Outlook drafts', 'Decline']), `the long card offers ${JSON.stringify(long?.acts)}`)
        const empty = by('New mail to lee')
        t.check(/Draft missing/.test(empty?.missing ?? '') && JSON.stringify(empty?.acts) === JSON.stringify(['Decline']) && empty?.body === null,
          `the card with no body: ${JSON.stringify(empty)}`)
        const odd = by('Forward the invoice')
        t.check(JSON.stringify(odd?.acts) === JSON.stringify(['Decline']) && /cannot show this card/.test(odd?.missing ?? ''), `the unknown card: ${JSON.stringify(odd)}`)
        // typing a line grows the box with it, and the closing goes once the body signs off itself
        await page.eval(() => {
          const ta = [...document.querySelectorAll('.rv-prop')].find((p) => /Reply to Pat/.test(p.innerText))?.querySelector('.rv-prop-edit')
          ta.focus()
          ta.setSelectionRange(ta.value.length, ta.value.length)
        })
        await page.type('\n\nThanks,')
        await until(page, () => {
          const p = [...document.querySelectorAll('.rv-prop')].find((x) => /Reply to Pat/.test(x.innerText))
          const ta = p?.querySelector('.rv-prop-edit')
          return ta && ta.scrollHeight - ta.clientHeight <= 1 && !/^Thank you,/.test(p.querySelector('.rv-prop-sig')?.textContent ?? '')
        }, 'the box did not grow, or "Thank you," stayed under a body that signs off')
        await fits(t, page, `${ROUTE} mail cards @${device}`)
        await t.shot(page, 'mail-cards')
      },
    })
  }

  tests.push({
    name: 'raven:older:desktop',
    group: 'raven',
    device: 'desktop',
    timeout: 300_000,
    async run(t) {
      const page = await t.page()
      const st = ravenBackend(page, { filler: 70, replyMs: -1 })
      await page.goto(ROUTE)
      await threadUp(page)
      await until(page, () => document.querySelectorAll('.rv .rv-msg').length === 60, 'the first read did not show 60 lines')
      const first = await page.eval(() => document.querySelector('.rv-msgs .rv-msg .rv-md')?.innerText)
      await page.eval(() => { document.querySelector('.rv-msgs').scrollTop = 0 })
      await waitFor(() => st.olderGets.length, 60_000, 'GET /api/raven/messages').catch((e) => t.check(false, e.message))
      t.check(st.olderGets[0]?.before === '20' && st.olderGets[0]?.limit === '40', `the older read asked ${JSON.stringify(st.olderGets[0])}`)
      await until(page, () => document.querySelectorAll('.rv .rv-msg').length === 79, 'the older page did not go in above')
      const after = await page.eval((txt) => {
        const m = [...document.querySelectorAll('.rv-msgs .rv-msg .rv-md')].find((x) => x.innerText === txt)
        const list = document.querySelector('.rv-msgs')
        return { found: !!m, scrollTop: list.scrollTop }
      }, first)
      t.check(after.found && after.scrollTop > 100, `the view jumped to the top after the older page (${JSON.stringify(after)})`)
      await page.eval(() => { document.querySelector('.rv-msgs').scrollTop = 0 })
      await until(page, () => /The start of the conversation/.test(document.querySelector('.rv-msgs')?.innerText ?? ''), 'the start of the conversation is not marked')
      await sleep(800)
      t.check(st.olderGets.length === 1, `an older read went out after the start (${st.olderGets.length} reads)`)
      // five new lines push five out of the newest 60: they stay on screen, no gap opens
      for (let i = 0; i < 5; i++) st.messages.push({ id: st.nextId++, author: 'raven', text: `New line ${i}`, createdAt: new Date().toISOString(), refs: [], meta: {}, proposal: null })
      st.seq++
      await until(page, () => document.querySelectorAll('.rv .rv-msg').length === 84, 'the five new lines did not all go in, or older ones fell out', [], 90_000)
        .catch(async (e) => t.check(false, `${e.message} (${await page.eval(() => document.querySelectorAll('.rv .rv-msg').length)} lines)`))
    },
  })

  tests.push({
    name: 'raven:links:phone',
    group: 'raven',
    device: 'phone',
    timeout: 300_000,
    async run(t) {
      const page = await t.page()
      ravenBackend(page, { replyMs: -1 })
      await page.goto(`${ROUTE}?c=team`)
      await threadUp(page)
      await page.waitPath(new RegExp(`^${ROUTE}$`), 60_000).catch((e) => t.check(false, `an old ?c= link: ${e.message}`))
      await page.goto(`${ROUTE}?compose=1`)
      await threadUp(page)
      await until(page, () => document.activeElement === document.querySelector('.rv .rv-compose textarea'), '?compose=1 did not focus the box')
      await page.waitPath(new RegExp(`^${ROUTE}$`), 60_000).catch((e) => t.check(false, `?compose=1: ${e.message}`))
      // the tab's old address (old pushes, the old Siri and hotkey links): Raven, with the box focused
      await page.goto('/m/messages?compose=1')
      await threadUp(page)
      await until(page, () => document.activeElement === document.querySelector('.rv .rv-compose textarea'), '/m/messages?compose=1 did not focus the box')
      await page.waitPath(new RegExp(`^${ROUTE}$`), 60_000).catch((e) => t.check(false, `/m/messages?compose=1: ${e.message}`))
      // and it stays there: the old address's rewrite and the box's own clean-up never race each other back to ?compose=1
      await sleep(2500)
      const end = await page.eval(() => ({ path: location.pathname + location.search, tab: document.querySelector('.vl-nav .vl-tab-prim[aria-current="page"]')?.textContent?.trim() }))
      t.check(end.path === ROUTE && end.tab === 'Raven', `/m/messages?compose=1 ended at ${JSON.stringify(end)}, want ${ROUTE} with the Raven tab lit`)
    },
  })

  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:quick:${device}`,
      group: 'raven',
      device,
      timeout: 400_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { replyMs: 25_000 })
        await page.goto('/m/settings')
        await until(page, () => !!document.querySelector('.vl-shell > .rv-fab'), 'no corner button on Settings', [], UP_MS)
        const place = await page.eval(() => {
          const f = document.querySelector('.vl-shell > .rv-fab').getBoundingClientRect()
          const W = document.documentElement.clientWidth
          const H = window.innerHeight
          return { right: W - f.right, bottom: H - f.bottom, w: f.width, h: f.height, lamp: !!document.querySelector('.vl-lamp'), open: !document.querySelector('.rv-q')?.hidden }
        })
        t.check(place.right >= 6 && place.right <= 24 && place.bottom >= 4 && place.bottom <= 44 && place.w >= 40 && place.w <= 60 && Math.abs(place.w - place.h) < 1, `the corner button is not a round button in the bottom-right: ${JSON.stringify(place)}`)
        t.check(!place.lamp, 'a lights button shows beside the corner button')
        t.check(!place.open, 'the sheet is open before the tap')
        await page.tap({ sel: '.vl-shell > .rv-fab' }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-q')?.hidden, 'the tap did not open the sheet')
        const s = await page.eval(sheetSnap)
        t.check(s.focused, 'the sheet\'s box is not focused after the tap')
        if (device === 'phone') t.check(s.box.l <= 1 && s.box.r >= s.box.W - 1 && s.box.b >= s.box.H - 1, `the phone sheet is not along the bottom: ${JSON.stringify(s.box)}`)
        else t.check(s.box.r > s.box.W - 40 && s.box.w <= 460, `the sheet is not a small popover in the corner: ${JSON.stringify(s.box)}`)
        await t.shot(page, 'open')
        await page.type('Note: buy printer paper')
        await page.tap({ sel: '.rv-q .rv-send' }, { wait: 40_000 })
        await waitFor(() => st.sent.length, 60_000, 'POST /api/raven/messages').catch((e) => t.check(false, e.message))
        t.check(st.sent[0]?.text === 'Note: buy printer paper' && st.sent[0]?.source === 'quick', `the quick send carried ${JSON.stringify(st.sent[0])}`)
        await until(page, () => /buy printer paper/.test(document.querySelector('.rv-q-me')?.textContent ?? ''), 'the sheet does not show the sent line')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await page.eval(sheetSnap))}`))
        await until(page, () => /thinking · Sonnet 5.5 · high/.test(document.querySelector('.rv-q-wait')?.textContent ?? ''), 'the sheet does not show Raven working')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await page.eval(sheetSnap))}`))
        await t.shot(page, 'working')
        await until(page, () => /^Done: Note: buy printer paper/.test(document.querySelector('.rv-q-reply .rv-md')?.innerText ?? ''), 'the reply did not reach the sheet', [], 90_000)
        const r = await page.eval(sheetSnap)
        t.check(/^Sonnet 5\.5 · high · \d{1,2}:\d{2} [AP]M ET$/.test(r.meta), `the reply's meta line reads "${r.meta}"`)
        await waitFor(() => st.reads.length, 60_000, 'the read of the reply').catch((e) => t.check(false, e.message))
        await fits(t, page, `quick sheet @${device}`)
        await t.shot(page, 'reply')
        // closing: Escape on a keyboard, a tap outside on a touch screen (the strip's wordmark: nothing there takes the tap)
        if (device === 'desktop') await page.key('Escape')
        else await page.tap({ x: 40, y: 14 })
        await until(page, () => document.querySelector('.rv-q')?.hidden, 'the sheet did not close')
        // Open conversation goes to the Raven tab and closes the sheet
        await page.tap({ sel: '.vl-shell > .rv-fab' }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-q')?.hidden, 'the sheet did not open again')
        t.check(await page.eval(() => !document.querySelector('.rv-q-me') && !document.querySelector('.rv-q-reply')), 'the sheet opened again still showing the answered line')
        await page.tap({ sel: '.rv-q-open' }, { wait: 40_000 })
        await page.waitPath(ROUTE, 60_000).catch((e) => t.check(false, e.message))
        await until(page, () => document.querySelector('.rv-q')?.hidden, 'the sheet stayed open on Raven')
      },
    })
  }

  tests.push({
    name: 'raven:keys:desktop',
    group: 'raven',
    device: 'desktop',
    timeout: 360_000,
    async run(t) {
      const page = await t.page()
      ravenBackend(page, { replyMs: -1 })
      await page.goto('/m/settings')
      await until(page, () => !!document.querySelector('.vl-shell > .rv-fab'), 'no corner button on Settings', [], UP_MS)
      await ctrlShiftSpace(page)
      await until(page, () => !document.querySelector('.rv-q')?.hidden && document.activeElement === document.querySelector('.rv-q textarea'), 'Ctrl+Shift+Space did not open the sheet with its box focused')
      await page.key('Escape')
      await until(page, () => document.querySelector('.rv-q')?.hidden, 'Escape did not close the sheet')
      // the palette's Message Raven
      await page.key('k', { ctrl: true })
      await until(page, () => !!document.querySelector('.vl-pal input'), 'Ctrl+K did not open the palette')
      await page.type('message raven')
      await until(page, () => /Message Raven/.test(document.querySelector('.vl-pal-row[data-on]')?.textContent ?? ''), 'the palette does not offer Message Raven first')
      await page.key('Enter')
      await until(page, () => !document.querySelector('.rv-q')?.hidden && document.activeElement === document.querySelector('.rv-q textarea'), 'the palette did not open the sheet with its box focused')
      await page.key('Escape')
      await until(page, () => document.querySelector('.rv-q')?.hidden, 'Escape did not close the sheet the palette opened')
      // on the Raven tab the chord focuses the conversation's own box
      await page.goto(ROUTE)
      await threadUp(page)
      await page.eval(() => document.activeElement?.blur())
      await ctrlShiftSpace(page)
      await until(page, () => document.activeElement === document.querySelector('.rv .rv-compose textarea'), 'on Raven the chord did not focus the box')
      t.check(await page.eval(() => document.querySelector('.rv-q')?.hidden), 'on Raven the chord opened the sheet')
    },
  })

  // every tab and page with the corner button: nothing on the page sits under it at the bottom (the phone, the
  // landscape iPad and a 1600x900 window, whose pages lay out differently)
  for (const device of ['phone', 'ipadland', 'desktop']) {
    tests.push({
      name: `raven:corner:${device}`,
      group: 'raven',
      device,
      timeout: 1_500_000,
      async run(t) {
        const page = await t.page()
        ravenBackend(page, { replyMs: -1, quiet: false })
        const routes = ['/m/dashboard/today', '/m/ai/sessions', '/m/ai/projects', '/m/ai/usage', '/m/lights', '/m/media/dashboard', '/m/media/movies', '/m/media/requests', '/m/system/hosts', '/m/system/services', '/m/system/trades', '/m/settings', '/m/inbox', '/m/tasks', '/m/meals']
        // RAVEN_CORNER=/m/media/movies,... runs only those (a recheck after a fix)
        const only = (process.env.RAVEN_CORNER ?? '').split(',').filter(Boolean)
        for (const path of only.length ? routes.filter((r) => only.includes(r)) : routes) {
          await t.step(path, async () => {
            await page.goto(path)
            await until(page, () => !!document.querySelector('.rv-fab'), `no corner button on ${path}`, [], UP_MS)
            await sleep(6000)
            // the page and every scroller in it to its end (Media's grids scroll on their own), then a moment for rows that render
            // late; twice, since a section that loads late above the end (Today's mail on a busy host) pushes the end down again
            const toEnd = () => page.eval(() => {
              const area = document.querySelector('.vl-page[data-active]') || document.querySelector('.vl-set') || document.querySelector('.vpg-main[data-scroll]') || document.querySelector('.vpg-main')
              if (!area) return -1
              let n = 0
              for (const el of [area, ...area.querySelectorAll('*')]) {
                const oy = getComputedStyle(el).overflowY
                if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 2) { el.scrollTop = el.scrollHeight; n++ }
              }
              return n
            })
            if ((await toEnd()) < 0) throw new Error('no page area')
            await sleep(2500)
            await toEnd()
            await sleep(1000)
            const r = await page.eval(() => {
              const fab = document.querySelector('.rv-fab')
              const f = fab.getBoundingClientRect()
              const area = document.querySelector('.vl-page[data-active]') || document.querySelector('.vl-set') || document.querySelector('.vpg-main[data-scroll]') || document.querySelector('.vpg-main')
              const W = window.innerWidth
              const H = window.innerHeight
              // what of an element shows: nothing when an ancestor hides it (opacity, inert, aria-hidden), else its box cut by every clipping ancestor
              const shownBox = (el) => {
                const r0 = el.getBoundingClientRect()
                let box = { l: r0.left, t: r0.top, r: r0.right, b: r0.bottom }
                for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
                  const cs = getComputedStyle(a)
                  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) return null
                  if (a.hasAttribute('inert') || a.getAttribute('aria-hidden') === 'true') return null
                  if (a !== el && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')) {
                    const c = a.getBoundingClientRect()
                    box = { l: Math.max(box.l, c.left), t: Math.max(box.t, c.top), r: Math.min(box.r, c.right), b: Math.min(box.b, c.bottom) }
                    if (box.r <= box.l || box.b <= box.t) return null
                  }
                }
                return box
              }
              const hits = []
              for (const el of area.querySelectorAll('*')) {
                if (fab.contains(el)) continue
                if (el instanceof SVGElement && el.tagName !== 'svg') continue
                if (el.tagName === 'CANVAS' || el.type === 'file' || el.type === 'hidden') continue
                const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
                const control = /^(BUTTON|INPUT|TEXTAREA|SELECT|IMG|A|svg)$/i.test(el.tagName)
                if (!own && !control) continue
                const b0 = el.getBoundingClientRect()
                if (b0.width < 1 || b0.height < 1 || b0.width * b0.height > 0.4 * W * H) continue
                const b = shownBox(el)
                if (b && b.r > f.left + 2 && b.l < f.right - 2 && b.b > f.top + 2 && b.t < f.bottom - 2) {
                  hits.push(`${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).split(' ')[0]} "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30)}"`)
                }
              }
              return { hits: hits.slice(0, 6) }
            })
            if (r.error) throw new Error(r.error)
            t.check(!r.hits.length, `${path}: under the corner button at the bottom of the page: ${r.hits.join(', ')}`)
            await sleep(400)
            await t.shot(page, path.replace(/^\/m\//, '').replace(/\//g, '-'))
          })
        }
      },
    })
  }

  // the model and effort pick in the composer: two small buttons, their menus, Automatic rules, a change from
  // another device arriving through the long-poll, and a reply's line naming the rule and a stand-in model
  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:pick:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        st.messages.push({ id: 149, author: 'raven', text: 'Looking at the notes now.', createdAt: iso(Date.now() - 2 * MIN), refs: [], meta: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'low', rule: 'simple' }, proposal: null })
        st.messages.push({ id: 150, author: 'raven', text: 'Summed up.', createdAt: iso(Date.now() - MIN), refs: [],
          meta: { tier: 'fable', model: 'claude-opus-5-5', asked: 'claude-fable-5-1', effort: 'medium', rule: 'complex', why: 'a write-up' }, proposal: null })
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => document.querySelectorAll('.rv .rv-compose .rv-pickb').length === 3, 'the three pick buttons did not show in the composer')
        const snap = () => page.eval(() => {
          const qa = (sel) => [...document.querySelectorAll(sel)]
          const ta = document.querySelector('.rv .rv-compose textarea')?.getBoundingClientRect()
          const row = document.querySelector('.rv .rv-compose-row')?.getBoundingClientRect()
          const send = document.querySelector('.rv .rv-send')?.getBoundingClientRect()
          const pick = document.querySelector('.rv .rv-pick-wrap')?.getBoundingClientRect()
          return {
            buttons: qa('.rv .rv-compose .rv-pickb').map((b) => b.textContent.trim()),
            menu: qa('.rv .rv-menu [role="menuitemradio"]').map((i) => `${i.querySelector('.rv-menu-label')?.textContent}${i.getAttribute('aria-checked') === 'true' ? '*' : ''}${i.querySelector('.rv-menu-note') ? `(${i.querySelector('.rv-menu-note').textContent})` : ''}`),
            more: !!document.querySelector('.rv .rv-menu .rv-menu-more'),
            rules: qa('.rv-rules .rv-rules-row[data-rule]').map((r) => `${r.dataset.rule}:${[...r.querySelectorAll('select')].map((x) => x.value).join('/')}`),
            ta: ta ? Math.round(ta.width) : 0,
            inRow: !!(row && send && pick && pick.right <= send.left + 1 && pick.left >= (ta?.right ?? 0) - 1 && send.right <= row.right + 1),
            meta: qa('.rv .rv-msg[data-kind="raven"] .rv-meta').map((p) => p.textContent).pop() ?? '',
            split: qa('.rv .rv-msg[data-split]').map((m) => `${m.querySelector('.rv-md')?.textContent}|${getComputedStyle(m).borderTopWidth}`),
          }
        })
        let s = await snap()
        t.check(JSON.stringify(s.buttons) === JSON.stringify(['Auto', 'auto', 'Claude']), `the pick buttons read ${JSON.stringify(s.buttons)}`)
        t.check(s.inRow && s.ta >= 150, `the pick does not sit between the text and Send, or squeezes the text (${s.ta} px): ${JSON.stringify(s)}`)
        t.check(/^Opus 5\.5 \(Fable 5\.1 unavailable\) · medium · complex$/.test(s.meta), `the reply's line reads ${JSON.stringify(s.meta)}`)
        t.check(JSON.stringify(s.split) === JSON.stringify(['Summed up.|1px']), `two replies in a row are not split by a hairline: ${JSON.stringify(s.split)}`)

        await page.tap({ sel: '.rv .rv-pickb', index: 0 }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.rv .rv-menu'), 'the model menu did not open')
        s = await snap()
        t.check(JSON.stringify(s.menu) === JSON.stringify(['Automatic*(per message)', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.2(needs usage credits, runs Opus 5.5)', 'Fable 5.1(needs usage credits, runs Opus 5.5)']) && s.more,
          `the model menu reads ${JSON.stringify(s.menu)} (rules link ${s.more})`)
        await page.tap({ sel: '.rv .rv-menu-item', text: 'Opus 5.5' }, { wait: 40_000 })
        await waitFor(() => st.picks.length === 1, 20_000, 'POST /api/raven/settings (model)').catch((e) => t.check(false, e.message))
        t.check(st.picks[0]?.model === 'opus', `the model pick sent ${JSON.stringify(st.picks[0])}`)
        await until(page, () => !document.querySelector('.rv .rv-menu') && document.querySelector('.rv .rv-pickb')?.textContent.trim() === 'Opus 5.5', 'the model button did not read Opus 5.5 with the menu shut')

        await page.tap({ sel: '.rv .rv-pickb', index: 1 }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.rv .rv-menu'), 'the effort menu did not open')
        s = await snap()
        t.check(JSON.stringify(s.menu) === JSON.stringify(['Automatic*(per message)', 'Low', 'Medium', 'High', 'XHigh', 'Max']), `the effort menu reads ${JSON.stringify(s.menu)}`)
        await page.tap({ sel: '.rv .rv-menu-item', text: 'XHigh' }, { wait: 40_000 })
        await waitFor(() => st.picks.length === 2, 20_000, 'POST /api/raven/settings (effort)').catch((e) => t.check(false, e.message))
        t.check(st.picks[1]?.effort === 'xhigh', `the effort pick sent ${JSON.stringify(st.picks[1])}`)
        await until(page, () => document.querySelectorAll('.rv .rv-pickb')[1]?.textContent.trim() === 'xhigh', 'the effort button did not read xhigh')

        // Automatic rules
        await page.tap({ sel: '.rv .rv-pickb', index: 1 }, { wait: 40_000 })
        await page.tap({ sel: '.rv .rv-menu-more' }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv-rules .rv-rules-row[data-rule]').length === 4, 'Automatic rules did not open with four rows')
        s = await snap()
        t.check(JSON.stringify(s.rules) === JSON.stringify(['simple:sonnet/low', 'complex:opus/high', 'voice:sonnet/low', 'background:sonnet/low']), `the rules read ${JSON.stringify(s.rules)}`)
        const fixedNote = await page.eval(() => document.querySelector('.rv-rules-fixed')?.textContent ?? '')
        t.check(/model and effort pick is fixed/.test(fixedNote), `the panel does not say both are fixed: ${JSON.stringify(fixedNote)}`)
        await page.eval(() => {
          const sel = document.querySelector('.rv-rules-row[data-rule="complex"] select')
          sel.value = 'fable-5-2'
          sel.dispatchEvent(new Event('change', { bubbles: true }))
          const eff = document.querySelectorAll('.rv-rules-row[data-rule="complex"] select')[1]
          return [...eff.options].map((o) => o.value).join(',')
        }).then((opts) => t.check(opts === 'low,medium,high,xhigh,max', `a rule's efforts are ${opts}`))
        await waitFor(() => st.picks.length === 3, 20_000, 'POST /api/raven/settings (rule)').catch((e) => t.check(false, e.message))
        t.check(st.picks[2]?.rules?.complex?.model === 'fable-5-2', `the rule change sent ${JSON.stringify(st.picks[2])}`)
        await fits(t, page, `${ROUTE} rules @${device}`)
        await t.shot(page, 'rules')
        await page.tap({ sel: '.rv-rules-done' }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-rules'), 'Done did not close Automatic rules')

        // another device changed the pick: this one follows through the long-poll
        st.settings = { ...st.settings, model: 'haiku', effort: 'auto' }
        st.seq++
        await until(page, () => {
          const b = [...document.querySelectorAll('.rv .rv-pickb')].map((x) => x.textContent.trim())
          return b[0] === 'Haiku 5.5' && b[1] === 'auto'
        }, 'a pick changed on another device did not arrive')
        await fits(t, page, `${ROUTE} pick @${device}`)
        await t.shot(page, 'pick')
      },
    })
  }

  // voice input: the mic records (a fake microphone: an oscillator), the clip goes to /api/raven/transcribe raw,
  // the words land in the box and nothing is sent; push to talk (F8, held) on the desktop; a blocked microphone
  // says so in plain words
  const fakeMic = (mode) => page => page.eval((m) => {
    const md = navigator.mediaDevices ?? {}
    if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: md, configurable: true })
    md.getUserMedia = async () => {
      if (m === 'denied') throw new DOMException('Permission denied', 'NotAllowedError')
      const ctx = new AudioContext()
      const osc = ctx.createOscillator()
      const dst = ctx.createMediaStreamDestination()
      osc.connect(dst)
      osc.start()
      void ctx.resume()
      return dst.stream
    }
    return true
  }, mode)
  const voiceSnap = (page) => page.eval(() => ({
    rec: !!document.querySelector('.rv .rv-compose[data-rec]'),
    line: document.querySelector('.rv .rv-rec')?.textContent ?? '',
    mic: document.querySelector('.rv .rv-mic')?.getAttribute('aria-label') ?? '',
    value: document.querySelector('.rv .rv-compose textarea')?.value ?? '',
    toast: [...document.querySelectorAll('.vl-toast-msg')].map((t) => t.textContent).join(' | '),
  }))
  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:voice:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => !!document.querySelector('.rv .rv-mic'), 'no mic button in the composer')
        await fakeMic('ok')(page)
        if (device === 'desktop') await typeIn(page, '.rv .rv-compose textarea', 'Note:')
        await page.tap({ sel: '.rv .rv-mic' }, { wait: 40_000 })
        await until(page, () => /Recording \d:\d\d/.test(document.querySelector('.rv .rv-rec')?.textContent ?? '') && !!document.querySelector('.rv .rv-compose[data-rec]'), 'the box did not show it is recording')
        let s = await voiceSnap(page)
        t.check(s.mic === 'Stop recording' && /tap the square to stop/.test(s.line), `while recording: ${JSON.stringify(s)}`)
        await t.shot(page, 'recording')
        await sleep(1600)
        await page.tap({ sel: '.rv .rv-mic' }, { wait: 40_000 })
        const want = device === 'desktop' ? 'Note: add oat milk to the list' : 'add oat milk to the list'
        await until(page, (w) => document.querySelector('.rv .rv-compose textarea')?.value === w && !document.querySelector('.rv .rv-compose[data-rec]'), 'the words did not land in the box', [want])
        t.check(st.transcribes.length === 1 && /^audio\//.test(st.transcribes[0].type) && st.transcribes[0].bytes > 600, `the clip sent: ${JSON.stringify(st.transcribes)}`)
        t.check(st.sent.length === 0, `a recording sent the message by itself: ${JSON.stringify(st.sent)}`)
        if (device === 'desktop') {
          // push to talk: F8 held, then released; the words join the end of the box
          const f8 = { key: 'F8', code: 'F8', windowsVirtualKeyCode: 119, nativeVirtualKeyCode: 119 }
          await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...f8 })
          await until(page, () => !!document.querySelector('.rv .rv-compose[data-rec]'), 'holding F8 did not start recording')
          s = await voiceSnap(page)
          t.check(/release F8 to stop/.test(s.line), `push to talk line: ${JSON.stringify(s.line)}`)
          await sleep(1600)
          await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...f8 })
          await until(page, () => document.querySelector('.rv .rv-compose textarea')?.value === 'Note: add oat milk to the list add oat milk to the list', 'letting go of F8 did not put the words in the box')
          t.check(st.transcribes.length === 2 && st.sent.length === 0, `push to talk: ${st.transcribes.length} clips, ${st.sent.length} sent`)
        }
        // a blocked microphone: one plain line, no recording
        await fakeMic('denied')(page)
        await page.tap({ sel: '.rv .rv-mic' }, { wait: 40_000 })
        await until(page, () => /Microphone access is blocked/.test([...document.querySelectorAll('.vl-toast-msg')].map((x) => x.textContent).join(' ')), 'no plain message for a blocked microphone')
        s = await voiceSnap(page)
        t.check(!s.rec && s.mic === 'Record a voice message', `after a blocked microphone: ${JSON.stringify(s)}`)
        await fits(t, page, `${ROUTE} voice @${device}`)
      },
    })
  }

  // the unsent draft (kit/ravenDraft.ts, kept in this device's localStorage): typed text, an attached picture and
  // dictated words survive a tab switch, a page outside the tabs (the whole shell goes), words that arrive while no
  // composer is on screen, and a reload; the Dashboard's Raven box and the quick sheet show the same draft; only
  // the send clears it, and a reload after the send stays empty
  const DRAFT_KEY = 'valkyrie-raven-draft:raven'
  const draftSnap = (page) => page.eval((k) => ({
    box: document.querySelector('.rv .rv-compose textarea')?.value ?? null,
    chips: [...document.querySelectorAll('.rv .rv-chip')].map((c) => `${c.querySelector('.rv-chip-name')?.textContent}|${c.dataset.state}|${c.querySelector('img')?.getAttribute('src') ? 'img' : 'icon'}`),
    stored: (() => { try { return JSON.parse(localStorage.getItem(k) ?? 'null') } catch { return 'broken' } })(),
  }), DRAFT_KEY)
  /** an address change inside the app (no reload): React Router follows popstate */
  const inApp = (page, path) => page.eval((p) => { history.pushState(null, '', p); dispatchEvent(new PopStateEvent('popstate')) }, path)
  const backInApp = (page) => page.eval(() => history.back())
  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:draft:${device}`,
      group: 'raven',
      device,
      timeout: 420_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { replyMs: -1 })
        // the words from a recording take a while when asked, so the screen can go before they arrive
        const writes = page.writeHandler
        let slowWords = 0
        let heard = 0
        page.onWrite(async (w) => {
          if (w.path === '/api/raven/transcribe') {
            heard++
            if (slowWords) await sleep(slowWords)
          }
          return writes(w)
        })
        const fx = fixtures()
        const pick = await slowChooser(page)
        await page.goto(ROUTE)
        await threadUp(page)
        const typed = 'Half a thought about the printer'
        await typeIn(page, '.rv .rv-compose textarea', typed)
        const chosen = pick([fx.sunset]).catch((e) => e)
        await page.tap({ sel: '.rv .rv-attach' }, { wait: 40_000 })
        const got = await chosen
        if (got instanceof Error) t.check(false, got.message)
        await until(page, () => document.querySelector('.rv .rv-chip')?.dataset.state === 'done', 'the picture did not land')
        let s = await draftSnap(page)
        t.check(s.stored?.text === typed && s.stored.files?.length === 1 && s.stored.files[0].file?.id === 'u1', `the draft is not on the device: ${JSON.stringify(s.stored)}`)

        // another tab and back: the Dashboard's Raven box has the same text
        await page.tap({ sel: '.vl-nav .vl-tab-prim', text: 'Dashboard' }, { wait: 40_000 })
        await page.waitPath(/^\/m\/dashboard/, 60_000).catch((e) => t.check(false, e.message))
        // the Dashboard lays its blocks out once its reads are in (dash:raven waits as long)
        await until(page, () => !!document.querySelector('.vl-page[data-active] .hm-rv .hm-rv-box'), 'the Dashboard\'s Raven block did not show', [], 90_000)
          .catch((e) => t.check(false, e.message))
        const dash = await page.eval(() => [...document.querySelectorAll('.vl-page[data-active] .hm-rv .hm-rv-box')].map((b) => b.value))
        t.check(dash.length > 0 && dash.every((v) => v === 'Half a thought about the printer'), `the Dashboard's Raven box reads ${JSON.stringify(dash)}`)
        // the quick sheet on a tab with the corner button: the same draft, its box sized to the text
        await page.tap({ sel: '.vl-nav .vl-tab-prim', text: 'AI' }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.vl-shell > .rv-fab'), 'no corner button on AI')
        await page.tap({ sel: '.vl-shell > .rv-fab' }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-q')?.hidden, 'the corner button did not open the sheet')
        const sheet = await page.eval(() => {
          const ta = document.querySelector('.rv-q textarea')
          return { value: ta?.value, h: Math.round(ta?.getBoundingClientRect().height ?? 0), chips: [...document.querySelectorAll('.rv-q .rv-chip-name')].map((c) => c.textContent) }
        })
        t.check(sheet.value === typed && sheet.h >= 16 && JSON.stringify(sheet.chips) === '["sunset.png"]', `the quick sheet shows ${JSON.stringify(sheet)}`)
        await page.key('Escape')
        await until(page, () => document.querySelector('.rv-q')?.hidden, 'Escape did not close the sheet')
        await page.tap({ sel: '.vl-nav .vl-tab-prim', text: 'Raven' }, { wait: 40_000 })
        await page.waitPath(ROUTE, 60_000).catch((e) => t.check(false, e.message))
        s = await draftSnap(page)
        t.check(s.box === typed && JSON.stringify(s.chips) === '["sunset.png|done|img"]', `after a tab switch: ${JSON.stringify(s)}`)

        // a page outside the tabs: the whole shell (and the Raven screen) goes, then comes back
        await inApp(page, '/m/tasks')
        await until(page, () => !document.querySelector('.rv .rv-compose'), 'the Raven screen did not go with the page change')
        await backInApp(page)
        await threadUp(page)
        s = await draftSnap(page)
        t.check(s.box === typed && JSON.stringify(s.chips) === '["sunset.png|done|img"]', `after the shell went and came back: ${JSON.stringify(s)}`)

        // dictated words that arrive while no composer is on screen land in the draft
        await fakeMic('ok')(page)
        await page.tap({ sel: '.rv .rv-mic' }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.rv .rv-compose[data-rec]'), 'the mic did not start recording')
        await sleep(1600)
        slowWords = 6000
        await page.tap({ sel: '.rv .rv-mic' }, { wait: 40_000 })
        await waitFor(() => heard === 1, 30_000, 'POST /api/raven/transcribe').catch((e) => t.check(false, e.message))
        await inApp(page, '/m/tasks')
        await until(page, () => !document.querySelector('.rv .rv-compose'), 'the Raven screen did not go while the words were on their way')
        const words = `${typed} add oat milk to the list`
        await until(page, (k, w) => { try { return JSON.parse(localStorage.getItem(k) ?? 'null')?.text === w } catch { return false } }, 'the words did not reach the draft with no composer on screen', [DRAFT_KEY, words])
        slowWords = 0
        await backInApp(page)
        await threadUp(page)
        s = await draftSnap(page)
        t.check(s.box === words, `the dictated words are not in the box: ${JSON.stringify(s.box)}`)
        t.check(st.sent.length === 0, `a draft went out by itself: ${JSON.stringify(st.sent)}`)

        // a reload (or the app restarting): the text and the picture, drawn from odin now
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, (w) => document.querySelector('.rv .rv-compose textarea')?.value === w && !!document.querySelector('.rv .rv-chip img')?.complete, 'the draft did not come back after the reload', [words])
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await draftSnap(page))}`))
        const img = await page.eval(() => document.querySelector('.rv .rv-chip img')?.getAttribute('src') ?? '')
        t.check(/\/api\/raven\/files\/u1(\?|$)/.test(img), `the kept picture draws from ${img}`)
        await t.shot(page, 'kept')

        // the send carries it all, then the draft is gone, on the screen and on the device
        if (device === 'desktop') {
          await page.eval(() => document.querySelector('.rv .rv-compose textarea')?.focus())
          await page.key('Enter')
        } else {
          await page.tap({ sel: '.rv .rv-send' }, { wait: 40_000 })
        }
        await waitFor(() => st.sent.length, 60_000, 'POST /api/raven/messages').catch((e) => t.check(false, e.message))
        t.check(st.sent[0]?.text === words && JSON.stringify(st.sent[0]?.files) === '["u1"]', `the send carried ${JSON.stringify(st.sent[0])}`)
        await until(page, () => document.querySelector('.rv .rv-compose textarea')?.value === '' && !document.querySelector('.rv .rv-chip'), 'the box or the chip stayed after the send')
        s = await draftSnap(page)
        t.check(s.stored === null, `the sent draft is still on the device: ${JSON.stringify(s.stored)}`)
        await page.goto(ROUTE)
        await threadUp(page)
        s = await draftSnap(page)
        t.check(s.box === '' && !s.chips.length, `a reload after the send brought something back: ${JSON.stringify(s)}`)
        await fits(t, page, `${ROUTE} draft @${device}`)
      },
    })
  }

  // ---------- the thread's bottom and the unread marker ----------
  const listSnap = (page) => page.eval(() => {
    const el = document.querySelector('.rv-msgs')
    const chip = document.querySelector('.rv .rv-latest')
    const c = chip?.getBoundingClientRect()
    const box = document.querySelector('.rv .rv-compose')?.getBoundingClientRect()
    const nw = document.querySelector('.rv .rv-new')
    const l = el.getBoundingClientRect()
    return {
      gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
      top: Math.round(el.scrollTop),
      chip: chip ? chip.textContent.trim() : null,
      above: c && box ? c.bottom <= box.top + 1 : null,
      ta: Math.round(document.querySelector('.rv .rv-compose textarea')?.getBoundingClientRect().height ?? 0),
      news: document.querySelectorAll('.rv .rv-new').length,
      newAt: nw ? Math.round(nw.getBoundingClientRect().top - l.top) : null,
      newBefore: nw?.closest('.rv-item')?.querySelector('.rv-md')?.innerText.split('\n')[0] ?? null,
      listH: Math.round(l.height),
      badge: document.querySelector('.vl-nav .vl-tab-prim .rv-badge')?.getAttribute('data-n') ?? null,
      state: (({ read, new: n, watch }) => ({ read, new: n, watch }))(document.querySelector('.rv-thread')?.dataset ?? {}),
    }
  })
  /** his own scroll: the wheel with a mouse, a finger drag on a touch screen; dir -1 up, 1 down */
  const byHand = async (page, dir) => {
    const r = await page.eval(() => { const b = document.querySelector('.rv-msgs').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), h: Math.round(b.height) } })
    if (page.dev.mobile) {
      await page.swipe(r.x, Math.round(r.y + dir * r.h * 0.3), r.x, Math.round(r.y - dir * r.h * 0.3), { steps: 14, ms: 300 })
    } else {
      await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x, y: r.y, deltaX: 0, deltaY: dir * 1400 })
    }
  }
  /** the window's height changed by dh (a keyboard coming up is about -300 on the phone) */
  const resizeBy = (page, dh) => page.send('Emulation.setDeviceMetricsOverride', { width: page.dev.w, height: page.dev.h + dh, deviceScaleFactor: page.dev.dpr, mobile: page.dev.mobile })
  const pushLine = (st, text, author = 'raven', extra = {}) => {
    const m = { id: st.nextId++, author, text, createdAt: iso(Date.now()), refs: [], meta: {}, proposal: null, ...extra }
    st.messages.push(m)
    st.seq++
    return m
  }
  const clearBox = (page) => page.eval(() => {
    const ta = document.querySelector('.rv .rv-compose textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, '')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const gapUnder = (page, px, what, timeout = 20_000) => until(page, (n) => { const el = document.querySelector('.rv-msgs'); return el.scrollHeight - el.scrollTop - el.clientHeight < n }, what, [px], timeout)

  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:scroll:${device}`,
      group: 'raven',
      device,
      timeout: 360_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { filler: 40, replyMs: -1, lastRead: 108 })
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => { const el = document.querySelector('.rv-msgs'); return el.scrollHeight > el.clientHeight * 2 && el.scrollHeight - el.scrollTop - el.clientHeight < 4 && !!document.querySelector('.rv-msgs .rv-thumb img')?.complete }, 'the thread did not open at its end')
        let s = await listSnap(page)
        t.check(s.chip === null, `the chip shows at the bottom: ${JSON.stringify(s)}`)

        // pinned at the bottom: a new line; then the last card growing (a decided proposal's result), no new line
        pushLine(st, 'Pinned line one')
        await until(page, () => [...document.querySelectorAll('.rv-msgs .rv-md')].some((m) => m.innerText === 'Pinned line one'), 'the new line did not come in')
        await gapUnder(page, 4, 'a new line at the bottom went out of view').catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        const card = st.messages.find((m) => m.proposal?.id === 8)
        card.proposal = { ...card.proposal, status: 'done', result: 'Posted the note.\nIt went to the ticket at once.\nThe backup check is closed.\nNothing else is waiting on it.\nThe agent learned from it.' }
        st.seq++
        await until(page, () => /Nothing else is waiting/.test(document.querySelector('.rv-prop[data-status="done"]')?.innerText ?? ''), 'the card did not grow')
        await sleep(400)
        await gapUnder(page, 4, 'a card that grew pushed the newest line out of view').catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))

        // the window shrinking (a keyboard, a smaller window) and growing again
        await resizeBy(page, -280)
        await sleep(700)
        await gapUnder(page, 4, 'a smaller window left the newest line out of view').catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await resizeBy(page, 0)
        await sleep(700)
        await gapUnder(page, 4, 'a larger window left the thread off its end')

        // the composer growing to five lines, then emptied
        const ta0 = (await listSnap(page)).ta
        await typeIn(page, '.rv .rv-compose textarea', 'one\ntwo\nthree\nfour\nfive')
        await until(page, (h) => document.querySelector('.rv .rv-compose textarea').getBoundingClientRect().height > h * 2, 'the composer did not grow', [ta0])
        await sleep(400)
        await gapUnder(page, 4, 'the composer growing covered the newest line').catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await clearBox(page)
        await sleep(400)
        await gapUnder(page, 4, 'the composer shrinking left the thread off its end')
        s = await listSnap(page)
        t.check(s.chip === null, `the chip showed while pinned: ${JSON.stringify(s)}`)

        // scrolled up by hand: the chip, above the composer; his place holds through a new line and a resize
        await byHand(page, -1)
        await sleep(500)
        await byHand(page, -1)
        await until(page, () => { const el = document.querySelector('.rv-msgs'); return el.scrollHeight - el.scrollTop - el.clientHeight > 300 && !!document.querySelector('.rv .rv-latest') }, 'scrolling up by hand did not leave the bottom with the chip showing')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await sleep(1800)
        const held = await listSnap(page)
        t.check(held.chip === 'Latest' && held.above === true, `scrolled up, the chip reads ${JSON.stringify(held.chip)}, above the composer ${held.above}`)
        pushLine(st, 'A line while he reads above')
        await until(page, () => document.querySelector('.rv .rv-latest')?.textContent.trim() === '1 new', 'the chip did not count the new unread line')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        s = await listSnap(page)
        t.check(Math.abs(s.top - held.top) <= 3 && s.gap > 80, `a new line moved him while he read above: ${held.top} -> ${s.top} (gap ${s.gap})`)
        await resizeBy(page, -280)
        await sleep(1000)
        s = await listSnap(page)
        t.check(Math.abs(s.top - held.top) <= 3 && s.chip === '1 new', `a smaller window moved him while he read above: ${held.top} -> ${s.top}, chip ${s.chip}`)
        await resizeBy(page, 0)
        await sleep(1000)
        s = await listSnap(page)
        t.check(Math.abs(s.top - held.top) <= 3, `a larger window moved him while he read above: ${held.top} -> ${s.top}`)
        t.check(!st.reads.includes(st.nextId - 1), `read while he was above: ${JSON.stringify(st.reads)}`)
        await t.shot(page, 'away')

        // the chip glides back down, goes, and the bottom holds again
        await page.tap({ sel: '.rv .rv-latest' }, { wait: 40_000 })
        await until(page, () => { const el = document.querySelector('.rv-msgs'); return el.scrollHeight - el.scrollTop - el.clientHeight < 4 && !document.querySelector('.rv .rv-latest') }, 'the chip did not take him to the bottom and go')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await waitFor(() => st.reads.includes(st.nextId - 1), 30_000, 'the read once at the bottom').catch((e) => t.check(false, e.message))
        pushLine(st, 'Pinned line two')
        await until(page, () => [...document.querySelectorAll('.rv-msgs .rv-md')].some((m) => m.innerText === 'Pinned line two'), 'the last line did not come in')
        await gapUnder(page, 4, 'after the chip the bottom did not hold')
        await fits(t, page, `${ROUTE} scroll @${device}`)
      },
    })
  }

  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:unread:${device}`,
      group: 'raven',
      device,
      timeout: 420_000,
      async run(t) {
        const page = await t.page()
        // read up to the brief (100): everything after it from Raven's side is unread, his own lines (101, 106, 155) never
        const st = ravenBackend(page, { replyMs: -1, lastRead: 100 })
        for (let i = 0; i < 14; i++) {
          st.messages.push({ id: 150 + i, author: i === 5 ? 'brendon' : 'raven', text: `Unread line ${i}\n\nA second paragraph, so the unread run is taller than the screen.`, createdAt: iso(Date.now() - (14 - i) * 1000), refs: [], meta: {}, proposal: null })
        }
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => !!document.querySelector('.rv .rv-new') && !!document.querySelector('.rv .rv-latest'), 'no New line, or no chip, with unread lines', [], 60_000)
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await until(page, () => document.querySelector('.vl-nav .vl-tab-prim .rv-badge')?.getAttribute('data-n') === '19', 'the Raven tab does not count 19 unread', [], 60_000)
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        let s = await listSnap(page)
        t.check(s.news === 1 && /^Three things/.test(s.newBefore ?? ''), `the New line is not above the first unread line (102): ${JSON.stringify(s)}`)
        t.check(s.chip === '19 new', `the chip reads ${JSON.stringify(s.chip)}, want "19 new" (his own lines never count)`)
        // the run is taller than the screen: the thread opens at the New line, not at the bottom
        t.check(s.newAt !== null && s.newAt >= 0 && s.newAt < s.listH * 0.5 && s.gap > 80, `the thread did not open at the New line: ${JSON.stringify(s)}`)
        await sleep(2000)
        t.check(st.reads.length === 0, `read before he reached the bottom: ${JSON.stringify(st.reads)}`)
        await t.shot(page, 'new')

        // a line while he reads above: counted, the New line stays where it was
        pushLine(st, 'One more from Raven')
        await until(page, () => document.querySelector('.rv .rv-latest')?.textContent.trim() === '20 new', 'the chip did not count the line that came while he read')
        s = await listSnap(page)
        t.check(s.news === 1 && /^Three things/.test(s.newBefore ?? ''), `the New line moved: ${JSON.stringify(s)}`)

        // reaching the bottom by hand reads it all: the New line fades, the chip and the tab's count go
        for (let i = 0; i < 12; i++) {
          const g = (await listSnap(page)).gap
          if (g < 40) break
          await byHand(page, 1)
          await sleep(500)
        }
        await waitFor(() => st.reads.length, 30_000, 'POST /api/raven/read at the bottom').catch((e) => t.check(false, e.message))
        t.check(st.reads[0] === st.nextId - 1, `the read went up to ${st.reads[0]}, want ${st.nextId - 1}`)
        await until(page, () => !document.querySelector('.rv .rv-latest') && !document.querySelector('.vl-nav .vl-tab-prim .rv-badge') && !document.querySelector('.rv .rv-new'), 'the New line, the chip or the tab\'s count stayed after the read')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))

        // a line that comes while he watches the bottom is read as it arrives, with no New line
        const reads0 = st.reads.length
        pushLine(st, 'Seen as it came')
        let flashed = false
        for (let i = 0; i < 16; i++) {
          if ((await listSnap(page)).news) flashed = true
          await sleep(150)
        }
        t.check(!flashed, 'a line read as it arrived drew a New line')
        await waitFor(() => st.reads.length > reads0, 30_000, 'the read of the line that came at the bottom').catch((e) => t.check(false, e.message))

        // on another tab nothing is read: the Raven tab counts it; back on Raven it reads, the New line shows, then goes
        await page.tap({ sel: '.vl-nav .vl-tab-prim', text: 'Dashboard' }, { wait: 40_000 })
        await page.waitPath(/^\/m\/dashboard/, 60_000).catch((e) => t.check(false, e.message))
        // the address changes first; the tab switch renders as a transition, so wait for the page itself
        await until(page, (id) => !!document.querySelector(`.vl-page[data-screen="${id}"][data-active]`), 'the dashboard page did not come to the front', ['dashboard'])
        const reads1 = st.reads.length
        const away = pushLine(st, 'Came while he was on the Dashboard')
        await until(page, () => document.querySelector('.vl-nav .vl-tab-prim .rv-badge')?.getAttribute('data-n') === '1', 'the Raven tab did not count the line that came while he was away', [], 60_000)
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await sleep(1500)
        t.check(st.reads.length === reads1, `read while the Raven tab was not in front: ${JSON.stringify(st.reads.slice(reads1))}`)
        await page.tap({ sel: '.vl-nav .vl-tab-prim', text: 'Raven' }, { wait: 40_000 })
        await page.waitPath(ROUTE, 60_000).catch((e) => t.check(false, e.message))
        await until(page, (id) => !!document.querySelector(`.vl-page[data-screen="${id}"][data-active]`), 'the raven page did not come to the front', ['raven'])
        t.note(`back on Raven: ${JSON.stringify(await listSnap(page))}`)
        await until(page, (w) => document.querySelector('.rv .rv-new')?.closest('.rv-item')?.querySelector('.rv-md')?.innerText === w, 'no New line above the line that came while he was away', [away.text], 10_000)
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        await waitFor(() => st.reads.includes(away.id), 30_000, 'the read once back on Raven').catch((e) => t.check(false, e.message))
        await until(page, () => !document.querySelector('.rv .rv-new') && !document.querySelector('.vl-nav .vl-tab-prim .rv-badge'), 'the New line or the tab\'s count stayed after the read')

        // another device reads: the New line and the counts clear here too; his own line never counts
        await byHand(page, -1)
        await sleep(400)
        await byHand(page, -1)
        await sleep(1600)
        pushLine(st, 'Read on the iPad')
        await until(page, () => !!document.querySelector('.rv .rv-new') && document.querySelector('.rv .rv-latest')?.textContent.trim() === '1 new', 'no New line or count for a line that came while he read above')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        st.lastRead = st.nextId - 1
        st.seq++
        await until(page, () => !document.querySelector('.rv .rv-new') && document.querySelector('.rv .rv-latest')?.textContent.trim() === 'Latest' && !document.querySelector('.vl-nav .vl-tab-prim .rv-badge'), 'a read on another device did not clear the New line and the counts here')
          .catch(async (e) => t.check(false, `${e.message}: ${JSON.stringify(await listSnap(page))}`))
        pushLine(st, 'My own line from the phone', 'brendon', { meta: { source: 'app' } })
        await sleep(2000)
        s = await listSnap(page)
        t.check(s.chip === 'Latest' && s.news === 0 && s.badge === null, `his own line counted as unread: ${JSON.stringify(s)}`)
        await fits(t, page, `${ROUTE} unread @${device}`)
      },
    })
  }

  // The New line going away: it fades, then its space closes, so nothing jumps when it is dropped. Every frame of it
  // is sampled twice: in an animation frame (before the thread's own ResizeObserver) and in a ResizeObserver made after
  // the thread's (what gets painted once the pin or the hold has run).
  const sampleClose = (page) => page.eval(() => {
    const el = document.querySelector('.rv-msgs')
    const col = document.querySelector('.rv-col')
    const nc = { s: [], on: true, refs: null }
    window.__nc = nc
    const take = (via) => {
      const line = el.querySelector('.rv-new')
      const L = el.getBoundingClientRect().top
      if (line && !nc.refs) {
        const item = line.closest('.rv-item')
        // the row above the line, the line's own row, the newest row, and the first row whole on screen
        const top = [...el.querySelectorAll('.rv-item')].find((x) => x.getBoundingClientRect().top >= L)
        nc.refs = { above: item.previousElementSibling, row: line.nextElementSibling, last: [...el.querySelectorAll('.rv-msg')].at(-1), top }
      }
      if (!nc.refs) return
      const y = (x) => (x?.isConnected ? x.getBoundingClientRect().top - L : null)
      const lr = line?.getBoundingClientRect()
      nc.s.push({
        t: performance.now(), via, line: !!line, fading: !!line?.hasAttribute('data-fading'),
        h: line ? lr.height + parseFloat(getComputedStyle(line).marginTop) : 0, lineBottom: line ? lr.bottom - L : null,
        above: y(nc.refs.above), row: y(nc.refs.row), last: y(nc.refs.last), top: y(nc.refs.top), st: el.scrollTop,
      })
    }
    const ro = new ResizeObserver(() => take('ro'))
    ro.observe(col)
    const loop = () => { take('raf'); if (nc.on) requestAnimationFrame(loop); else ro.disconnect() }
    requestAnimationFrame(loop)
    return true
  })
  /** stops the sampler once the line has been gone 400 ms; the samples from its fade on */
  const closeSamples = async (page) => {
    await until(page, () => !document.querySelector('.rv .rv-new') && window.__nc.s.some((x) => x.fading), 'the New line did not fade and go')
    await sleep(400)
    return page.eval(() => {
      window.__nc.on = false
      const s = window.__nc.s
      return s.slice(Math.max(0, s.findIndex((x) => x.fading) - 1))
    })
  }
  const r1 = (n) => Math.round(n * 10) / 10

  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:new-close:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        // read up to 107: only the proposal (108) is unread, it fits, so the thread opens at the bottom and reads it.
        // The read waits for the page to settle: a first load can draw no frames for seconds, which is no close.
        const st = ravenBackend(page, { filler: 40, replyMs: -1, lastRead: 107 })
        const answer = page.writeHandler
        let release
        const settled = new Promise((r) => { release = r })
        page.onWrite(async (w) => {
          if (w.method === 'POST' && w.path === '/api/raven/read') await settled
          return answer(w)
        })
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => !!document.querySelector('.rv .rv-new') && !!document.querySelector('.rv-msgs .rv-thumb img')?.complete, 'no New line above the unread proposal')
        await sleep(1500)
        await sampleClose(page)
        await sleep(200)
        release()
        await waitFor(() => st.reads.length, 30_000, 'POST /api/raven/read at the bottom').catch((e) => t.check(false, e.message))
        const s = await closeSamples(page)
        const withLine = s.filter((x) => x.line)
        const H = withLine[0]?.h ?? 0
        const lastIn = withLine.at(-1)
        const firstOut = s.find((x) => !x.line)
        let step = 0
        for (let i = 1; i < s.length; i++) if (s[i].above !== null && s[i - 1].above !== null) step = Math.max(step, Math.abs(s[i].above - s[i - 1].above))
        const lastDrift = Math.max(...s.map((x) => Math.abs(x.last - s[0].last)))
        const gap = await page.eval(() => { const el = document.querySelector('.rv-msgs'); return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) })
        t.note(`New line ${r1(H)} px; ${s.length} samples; largest step of the row above ${r1(step)} px; it slid ${r1(s.at(-1).above - s[0].above)} px; newest row drift ${r1(lastDrift)} px`)
        t.check(H > 20, `the New line was not drawn full height when it began to fade (${r1(H)} px)`)
        t.check(!!lastIn && lastIn.h < 1, `the New line still took ${r1(lastIn?.h ?? -1)} px when it was dropped`)
        t.check(!!firstOut && Math.abs(firstOut.above - lastIn.above) <= 1, `the row above jumped ${r1((firstOut?.above ?? 0) - (lastIn?.above ?? 0))} px when the line was dropped`)
        t.check(step < H * 0.5, `the row above moved ${r1(step)} px in one frame (the line was ${r1(H)} px): a jump, not a slide`)
        t.check(lastDrift <= 1, `the newest row moved ${r1(lastDrift)} px: the bottom did not hold`)
        t.check(gap < 4, `the thread is ${gap} px off its bottom after the close`)
        await fits(t, page, `${ROUTE} new-close @${device}`)
      },
    })
  }

  // Scrolled up with the New line above the screen, another device reads: the rows he reads hold still. The thread
  // holds them itself with the browser's scroll anchoring off for the close, so this Chromium run stands for WebKit
  // (Safari has no anchoring) too.
  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:new-hold:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { filler: 40, replyMs: -1, lastRead: 108 })
        for (let i = 0; i < 14; i++) {
          st.messages.push({ id: 150 + i, author: 'raven', text: `Unread line ${i}\n\nA second paragraph, so the unread run is taller than the screen.`, createdAt: iso(Date.now() - (14 - i) * 1000), refs: [], meta: {}, proposal: null })
        }
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => !!document.querySelector('.rv .rv-new') && !!document.querySelector('.rv .rv-latest'), 'no New line with unread lines', [], 60_000)
        // past the New line by 150 px, short of the bottom
        const at = await page.eval(() => {
          const el = document.querySelector('.rv-msgs')
          const line = document.querySelector('.rv .rv-new')
          el.scrollTop = line.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop + 150
          return { gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), lineBottom: Math.round(line.getBoundingClientRect().bottom - el.getBoundingClientRect().top) }
        })
        t.check(at.lineBottom < 0 && at.gap > 80, `the New line is not above the screen with the bottom out of reach: ${JSON.stringify(at)}`)
        await sleep(600)
        await sampleClose(page)
        await sleep(200)
        st.lastRead = st.nextId - 1
        st.seq++
        const s = await closeSamples(page)
        const y0 = s[0].top
        // what gets painted: after the hold (the ResizeObserver samples), and every frame once the line is gone
        const painted = s.filter((x) => x.via === 'ro' || !x.line)
        const drift = Math.max(...painted.map((x) => Math.abs(x.top - y0)))
        const H = s.find((x) => x.line)?.h ?? 0
        t.note(`New line ${r1(H)} px; ${s.length} samples (${painted.length} painted); scrolled ${r1(s.at(-1).st - s[0].st)} px; the top row moved at most ${r1(drift)} px`)
        t.check(H > 20, `the New line was not drawn full height when it began to fade (${r1(H)} px)`)
        t.check(drift <= 1, `the row at the top of the screen moved ${r1(drift)} px while the New line above it closed`)
        t.check(Math.abs(s.at(-1).st - s[0].st + H) <= 2, `the list scrolled ${r1(s.at(-1).st - s[0].st)} px, want ${r1(-H)} (the line's height)`)
        await fits(t, page, `${ROUTE} new-hold @${device}`)
      },
    })
  }

  // Decline all in Connected: asked first (Keep backs out with nothing sent), then the agent's waiting proposals
  // are declined in one call with the count he saw; the badge and the overall button go away
  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:decline-all:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        await page.goto(ROUTE)
        await threadUp(page)
        if (device === 'phone') {
          await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-drawer .rv-crow'), 'the top-right button did not open the drawer')
        }
        await until(page, () => !!document.querySelector('.rv-conn .rv-crow-act') && !!document.querySelector('.rv-conn .rv-h-act'), 'no Decline all on the agent row or by the Agents heading')
        await page.tap({ sel: '.rv-conn .rv-crow-act' }, { wait: 40_000 })
        await until(page, () => /Decline all 2 waiting proposals from Triage agent\? Nothing is sent or applied\./.test(document.querySelector('.rv-conn .rv-confirm')?.textContent ?? ''), 'the confirm line did not name the count and the agent')
        await t.shot(page, 'confirm')
        await page.tap({ sel: '.rv-conn .rv-confirm .vl-link', text: 'Keep' }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-conn .rv-confirm'), 'Keep did not close the confirm line')
        t.check(st.declineAlls.length === 0, `Keep sent something: ${JSON.stringify(st.declineAlls)}`)
        await page.tap({ sel: '.rv-conn .rv-crow-act' }, { wait: 40_000 })
        await page.tap({ sel: '.rv-conn .rv-confirm .vl-btn-line', text: 'Decline 2' }, { wait: 40_000 })
        await waitFor(() => st.declineAlls.length === 1, 20_000, 'POST /api/msg/proposals/decline-all').catch((e) => t.check(false, e.message))
        t.check(st.declineAlls[0]?.agentId === 'triage' && st.declineAlls[0]?.count === 2, `Decline all sent ${JSON.stringify(st.declineAlls[0])}`)
        await until(page, () => {
          const row = [...document.querySelectorAll('.rv-conn .rv-crow')].find((r) => /Triage agent/.test(r.textContent))
          return row && !row.querySelector('.rv-n') && !document.querySelector('.rv-conn .rv-crow-act') && !document.querySelector('.rv-conn .rv-h-act') && !document.querySelector('.rv-conn .rv-confirm')
        }, 'the badge, the Decline all buttons and the confirm did not go away')
        const cards = await page.eval(() => [...document.querySelectorAll('.rv-prop')].map((p) => p.dataset.status))
        t.check(cards.length === 2 && cards.every((s) => s === 'declined'), `the cards read ${JSON.stringify(cards)}`)
        await fits(t, page, `${ROUTE} decline all @${device}`)
      },
    })
  }

  // An agent's waiting list: its count is a button that opens the proposals waiting on him under its row (title, ticket
  // number or mail subject, when, in ET); Escape, a tap outside and the count again close it, the drawer staying open; a
  // row goes to that card in the thread (the drawer closing), one older than the loaded page too; Decline all stays
  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:waiting-list:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { filler: 80 })
        // a third waiting proposal on a line older than the first page (the newest 60): its row loads back to it
        Object.assign(st.messages.find((m) => m.id === 5), {
          author: 'triage', text: 'Proposed closing the old ticket.', meta: { relay: { kind: 'agent', from: 'triage', label: 'Triage agent' } },
          proposal: { id: 30, kind: 'ticket_update', title: 'T20261101.0007: status Complete', status: 'pending', result: null, decidedAt: null, payload: { number: 'T20261101.0007', changes: ['Status: Complete'] } },
        })
        st.agents = st.agents.map((a) => (a.id === 'triage' ? { ...a, pending: 3 } : a))
        await page.goto(ROUTE)
        await threadUp(page)
        const touch = device !== 'desktop'
        // Connected: the column on a wide screen, else the drawer (opened when it is closed)
        const drawer = async () => {
          if (await page.eval(() => !!document.querySelector('.rv-side'))) return false
          if (!(await page.eval(() => !!document.querySelector('.rv-drawer')))) await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-drawer .rv-crow'), 'the top-right button did not open the drawer')
          return true
        }
        const narrow = await drawer()
        t.check(narrow === (device !== 'desktop'), `Connected is ${narrow ? 'a drawer' : 'a column'} on ${device}`)
        const COUNT = '.rv-conn .rv-n-btn'
        await until(page, (sel) => !!document.querySelector(sel), 'the waiting count is not a button', [COUNT])
        const btn = await page.eval((sel) => {
          const b = document.querySelector(sel)
          const r = b.getBoundingClientRect()
          const cx = r.left + r.width / 2
          const hit = (y) => document.elementFromPoint(cx, y)?.closest('.rv-n-btn') === b
          return {
            tag: b.tagName, text: b.textContent, popup: b.getAttribute('aria-haspopup'), expanded: b.getAttribute('aria-expanded'),
            row: b.closest('.rv-crow')?.querySelector('.rv-crow-name')?.textContent, h: r.height, hitUp: hit(r.top - 10), hitDown: hit(r.bottom + 10),
          }
        }, COUNT)
        t.check(btn.tag === 'BUTTON' && btn.text === '3' && btn.popup === 'dialog' && btn.expanded === 'false' && btn.row === 'Triage agent', `the count reads ${JSON.stringify(btn)}`)
        if (touch) t.check(btn.hitUp && btn.hitDown, `the count's tap target is not 44 px tall: ${JSON.stringify(btn)}`)

        // open: three rows, oldest first, each its title, its ticket or mail subject and when (ET)
        await page.tap({ sel: COUNT }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv-conn .rv-wait .rv-wait-row').length === 3, 'the count did not open a list of the 3 waiting proposals')
        await sleep(300)
        const list = await page.eval(() => {
          const w = document.querySelector('.rv-conn .rv-wait')
          const r = w.querySelector('.rv-wait-panel').getBoundingClientRect()
          const box = w.closest('.rv-conn').getBoundingClientRect()
          return {
            head: w.querySelector('.rv-wait-head')?.textContent,
            label: w.getAttribute('aria-label'),
            expanded: document.querySelector('.rv-conn .rv-n-btn')?.getAttribute('aria-expanded'),
            rows: [...w.querySelectorAll('.rv-wait-row')].map((b) => ({
              title: b.querySelector('.rv-wait-title')?.textContent, what: b.querySelector('.rv-wait-what')?.textContent ?? null,
              at: b.querySelector('.rv-wait-at')?.textContent, h: Math.round(b.getBoundingClientRect().height), off: b.disabled,
            })),
            box: { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), boxTop: Math.round(box.top), boxBottom: Math.round(box.bottom), W: document.documentElement.clientWidth },
          }
        })
        t.check(list.head === '3 proposals waiting on you' && list.label === 'Waiting on you from Triage agent' && list.expanded === 'true', `the list reads ${JSON.stringify({ head: list.head, label: list.label, expanded: list.expanded })}`)
        const want = [['T20261101.0007: status Complete', 'T20261101.0007'], ['Reply to Pat Example', 'Mail: Printer offline'], ['Note on T20261119.0002', 'T20261119.0002']]
        t.check(want.every(([title, what], i) => list.rows[i]?.title === title && list.rows[i]?.what === what && !list.rows[i]?.off), `the rows read ${JSON.stringify(list.rows)}`)
        const AT = /^(Today|Yesterday|[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}) \d{1,2}:\d{2} [AP]M ET$/
        t.check(list.rows.every((r) => AT.test(r.at ?? '')) && /^[A-Z][a-z]{2}, /.test(list.rows[0]?.at ?? '') && /^Today /.test(list.rows[2]?.at ?? ''),
          `the rows' times are not day and ET time: ${JSON.stringify(list.rows.map((r) => r.at))}`)
        if (touch) t.check(list.rows.every((r) => r.h >= 44), `a row is under 44 px tall: ${JSON.stringify(list.rows.map((r) => r.h))}`)
        const b = list.box
        t.check(b.left >= 0 && b.right <= b.W + 0.5 && b.top >= b.boxTop - 1 && b.bottom <= b.boxBottom + 1, `the list is not whole on screen inside Connected: ${JSON.stringify(b)}`)
        await fits(t, page, `${ROUTE} waiting list @${device}`)
        await t.shot(page, 'list')

        // Escape closes it; the drawer stays
        await page.key('Escape')
        await until(page, () => !document.querySelector('.rv-wait'), 'Escape did not close the list')
        t.check(await page.eval((n) => !n || !!document.querySelector('.rv-drawer'), narrow), 'Escape on the list closed the drawer too')
        // a tap outside it closes it; the drawer stays
        await page.tap({ sel: COUNT }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.rv-wait'), 'the count did not open the list again')
        await page.tap({ sel: '.rv-conn .rv-group h3' }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-wait'), 'a tap outside the list did not close it')
        t.check(await page.eval((n) => !n || !!document.querySelector('.rv-drawer'), narrow), 'a tap outside the list closed the drawer too')
        // the count again closes it
        await page.tap({ sel: COUNT }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.rv-wait'), 'the count did not open the list a third time')
        await page.tap({ sel: COUNT }, { wait: 40_000 })
        await until(page, () => !document.querySelector('.rv-wait'), 'the count did not close its own list')
        t.check(st.decisions.length === 0 && st.declineAlls.length === 0, `opening the list decided something: ${JSON.stringify([st.decisions, st.declineAlls])}`)
        t.check(await page.eval(() => !!document.querySelector('.rv-conn .rv-crow-act')), 'Decline all is gone from the row')

        // a row goes to its card: lit, its head in the thread's view, the address clean again; the drawer closes
        await page.eval(() => {
          window.__lit = []
          new MutationObserver((ms) => {
            for (const m of ms) if (m.target.hasAttribute('data-flash')) window.__lit.push(m.target.dataset.pid ?? `m${m.target.dataset.mid}`)
          }).observe(document.querySelector('.rv-msgs'), { subtree: true, attributes: true, attributeFilter: ['data-flash'] })
        })
        const shown = (pid) => {
          const el = document.querySelector(`.rv-msgs .rv-prop[data-pid="${pid}"]`)
          const l = document.querySelector('.rv-msgs')
          if (!el || !l) return false
          const r = el.getBoundingClientRect()
          const v = l.getBoundingClientRect()
          return r.top >= v.top - 1 && r.top < v.bottom - 30 && (window.__lit ?? []).includes(String(pid)) && !/[?&](msg|prop)=/.test(location.search)
        }
        // scrolled up first (short of the top, which would read the older page), so the mail card near the end is off screen
        await page.eval(() => { document.querySelector('.rv-msgs').scrollTop = 400 })
        await sleep(400)
        await drawer()
        await page.tap({ sel: COUNT }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv-wait .rv-wait-row').length === 3, 'the list did not open for the mail row')
        await page.tap({ sel: '.rv-wait .rv-wait-row', text: 'Reply to Pat Example' }, { wait: 40_000 })
        await until(page, shown, 'the mail row did not bring its card into view, lit', [7])
        t.check(await page.eval(() => !document.querySelector('.rv-wait') && !document.querySelector('.rv-drawer')), 'the list or the drawer is still open after the row')
        // the oldest, on a line not loaded yet
        t.check(await page.eval(() => !document.querySelector('[data-mid="5"]')), 'the old line was loaded before its row was pressed')
        const gets = st.olderGets.length
        await drawer()
        await page.tap({ sel: COUNT }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv-wait .rv-wait-row').length === 3, 'the list did not open for the old row')
        await page.tap({ sel: '.rv-wait .rv-wait-row', text: 'T20261101.0007: status Complete' }, { wait: 40_000 })
        await until(page, shown, 'the old row did not load back to its card and bring it into view, lit', [30])
        t.check(st.olderGets.length > gets, 'the old row read no older page')
        await fits(t, page, `${ROUTE} waiting list reached @${device}`)
        await t.shot(page, 'reached')
      },
    })
  }

  // Feeds in Connected: a feature agent shows once (its row, its newest notice under it, no Feeds row of its own); a
  // notice whose count moved shows the count now; a cleared one is grey in the thread with when and why, and the
  // moment the API leaves it out of feeds the line under the agent goes away
  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `raven:feeds:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        const at = (min) => new Date(Date.now() - min * 60_000).toISOString()
        const dog = (id, text, relay, min) => ({ id, author: 'raven', text, createdAt: at(min), refs: [], meta: { relay: { kind: 'feature', from: 'watchdog', label: 'Watchdog', live: 'review', ...relay } }, proposal: null })
        st.agents = [...st.agents, { id: 'watchdog', name: 'Watchdog', area: 'area3', status: 'idle', pending: 0 }]
        st.messages = [
          ...st.messages,
          dog(110, '1 item waiting for your review\n\nLine one 1.', { cleared: { at: at(3), note: 'All reviewed' } }, 4),
          dog(111, '9 items waiting for your review\n\nShop 9. Review has every line in one queue.', { now: '4 items waiting for your review' }, 2),
        ]
        st.feeds = [
          { from: 'watchdog', label: 'Watchdog', text: '4 items waiting for your review', at: at(2), id: 111 },
          { from: 'watcher', label: 'Watcher', text: 'Sync stalled for 2 hours.', at: at(20), id: 105 },
        ]
        await page.goto(ROUTE)
        await threadUp(page)
        if (device === 'phone') {
          await page.tap({ sel: '.rv-panel-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-drawer .rv-crow'), 'the top-right button did not open the drawer')
        }
        await until(page, () => !!document.querySelector('.rv-conn .rv-crow-line[data-feed="watchdog"]'), 'no Watchdog notice under the Watchdog agent row')
        const snap = () => {
          const qa = (sel, r = document) => [...r.querySelectorAll(sel)]
          const group = (name) => qa('.rv-conn .rv-group').find((g) => g.querySelector('h3')?.textContent?.startsWith(name))
          const dogRow = qa('.rv-conn .rv-crow').find((r) => r.querySelector('.rv-crow-name')?.textContent === 'Watchdog')
          const row = (id) => document.querySelector(`.rv-msgs [data-msg-id="${id}"]`) ?? qa('.rv .rv-msg').find((m) => m.textContent.includes(id === 110 ? '1 item waiting' : '9 items waiting'))
          const r110 = row(110)
          const r111 = row(111)
          return {
            dogNames: qa('.rv-conn .rv-crow-name').filter((n) => n.textContent === 'Watchdog').length,
            agents: qa('.rv-crow-name', group('Agents')).map((n) => n.textContent),
            feeds: group('Feeds') ? qa('.rv-crow-name', group('Feeds')).map((n) => n.textContent) : [],
            under: dogRow?.querySelector('.rv-crow-line')?.textContent ?? null,
            underInAgents: !!group('Agents')?.querySelector('.rv-crow-line[data-feed="watchdog"]'),
            cleared: r110 ? { flag: r110.dataset.cleared !== undefined, live: r110.querySelector('.rv-live')?.textContent ?? null } : null,
            moved: r111 ? { flag: r111.dataset.cleared !== undefined, live: r111.querySelector('.rv-live')?.textContent ?? null } : null,
            dash: /\u2014/.test(document.querySelector('.rv')?.textContent ?? ''),
          }
        }
        const s = await page.eval(snap)
        t.check(s.dogNames === 1, `Watchdog shows ${s.dogNames} times in Connected, want once`)
        t.check(JSON.stringify(s.agents) === JSON.stringify(['Triage agent', 'Shopping agent', 'Watchdog']), `the Agents read ${JSON.stringify(s.agents)}`)
        t.check(JSON.stringify(s.feeds) === JSON.stringify(['Watcher']), `Feeds read ${JSON.stringify(s.feeds)} (Watchdog belongs under its agent)`)
        t.check(s.underInAgents && s.under === '4 items waiting for your review', `under the Watchdog agent: ${JSON.stringify(s.under)}`)
        t.check(s.cleared?.flag && /^Cleared \d{1,2}:\d{2} [AP]M ET · All reviewed$/.test(s.cleared.live ?? ''), `the cleared notice reads ${JSON.stringify(s.cleared)}`)
        t.check(s.moved && !s.moved.flag && s.moved.live === 'Now: 4 items waiting for your review', `the moved notice reads ${JSON.stringify(s.moved)}`)
        t.check(!s.dash, 'an em dash on Raven')
        await t.shot(page, 'feeds')
        // the queue empties: the API marks the notice cleared and leaves it out of feeds
        st.messages = st.messages.map((m) => (m.id === 111 ? { ...m, meta: { relay: { ...m.meta.relay, now: undefined, cleared: { at: new Date().toISOString(), note: 'All reviewed' } } } } : m))
        st.feeds = st.feeds.filter((f) => f.from !== 'watchdog')
        st.seq++
        await until(page, () => !document.querySelector('.rv-conn .rv-crow-line[data-feed="watchdog"]'), 'the Watchdog notice stayed under the agent after it cleared')
        const s2 = await page.eval(snap)
        t.check(s2.dogNames === 1 && s2.under === null, `after the clear: Watchdog ${s2.dogNames} times, under it ${JSON.stringify(s2.under)}`)
        t.check(JSON.stringify(s2.feeds) === JSON.stringify(['Watcher']), `after the clear Feeds read ${JSON.stringify(s2.feeds)}`)
        t.check(s2.moved?.flag && /^Cleared .* · All reviewed$/.test(s2.moved.live ?? ''), `after the clear the notice reads ${JSON.stringify(s2.moved)}`)
        await t.shot(page, 'cleared')
        await fits(t, page, `${ROUTE} feeds @${device}`)
      },
    })
  }

  // A picture in the thread opens full size in the app (kit/photo.tsx), never as a page of its own: the iOS app had
  // no way back from one. Out: the X (top-right, a 44 px target, whole on screen, nothing over it), a tap on the dark,
  // Escape, and on touch a swipe down; a tap on the picture, a short drag, or a mouse drag off it keeps it open, and
  // closing taps nothing under it. In the desktop app it starts under the strip, so the window's buttons stay in reach
  for (const device of ['phone', 'ipad', 'desktop', 'app']) {
    const app = device === 'app'
    tests.push({
      name: `raven:photo:${device}`,
      group: 'raven',
      device: app ? 'desktop' : device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page(app ? { scripts: [tauriStub(), TAURI_DRAG] } : {})
        ravenBackend(page)
        // a phone camera's portrait photo, far larger than any screen: it must fit whole
        const BIG = '<svg xmlns="http://www.w3.org/2000/svg" width="3024" height="4032"><rect width="3024" height="4032" fill="#0a3"/><circle cx="1512" cy="2016" r="900" fill="#fd0"/></svg>'
        page.mock('/api/raven/files/f1', () => ({ status: 200, body: BIG, type: 'image/svg+xml' }))
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => !!document.querySelector('.rv-msgs .rv-thumb img')?.complete, 'the thumbnail did not show')
        const touch = device === 'phone' || device === 'ipad'
        const path = await page.path()
        // a plain tap on the thumbnail must not follow its link (a new page, or the iOS app's dead end)
        await page.eval(() => {
          window.__thumbFollowed = []
          document.addEventListener('click', (e) => { if (e.target.closest?.('.rv-thumb')) window.__thumbFollowed.push(!e.defaultPrevented) })
        })
        const shown = () => page.eval(() => !!document.querySelector('.vk-photo'))
        const open = async (why) => {
          await page.tap({ sel: '.rv-msgs .rv-thumb' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.vk-photo .vk-photo-img')?.complete, `${why}: the picture did not open full size`)
          await sleep(300)
        }
        const closed = async (why) => {
          await until(page, () => !document.querySelector('.vk-photo'), why, [], 10_000)
          await sleep(300)
          const after = await page.eval(() => ({ drawer: !!document.querySelector('.rv-drawer'), pal: !!document.querySelector('.vl-pal'), rows: document.querySelectorAll('.rv .rv-msg').length }))
          t.check(!after.drawer && !after.pal && after.rows > 0, `${why}: closing it pressed something under it: ${JSON.stringify(after)}`)
          t.check((await page.path()) === path, `${why}: the page moved to ${await page.path()}`)
        }

        await open('the first tap')
        const v = await page.eval(() => {
          const root = document.querySelector('.vk-photo')
          const x = root.querySelector('.vk-photo-x')
          const img = root.querySelector('.vk-photo-img')
          const thumb = document.querySelector('.rv-msgs .rv-thumb img')
          const W = document.documentElement.clientWidth
          const H = window.innerHeight
          const box = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) } }
          const xr = x.getBoundingClientRect()
          const strip = document.querySelector('.vl-strip')?.getBoundingClientRect()
          const winctl = document.querySelector('.vl-winctl')
          const wr = winctl?.getBoundingClientRect()
          return {
            role: root.getAttribute('role'), modal: root.getAttribute('aria-modal'), label: x.getAttribute('aria-label'),
            src: img.getAttribute('src') === thumb.getAttribute('src'), W, H,
            root: box(root), x: box(x), img: box(img),
            xHit: x.contains(document.elementFromPoint(xr.left + xr.width / 2, xr.top + xr.height / 2)),
            focus: document.activeElement === x,
            stripBottom: strip ? Math.round(strip.bottom) : null,
            winctl: wr ? winctl.contains(document.elementFromPoint(wr.left + wr.width / 2, wr.top + wr.height / 2)) : null,
          }
        })
        t.check(v.role === 'dialog' && v.modal === 'true' && v.label === 'Close' && v.src, `the viewer reads ${JSON.stringify({ role: v.role, modal: v.modal, label: v.label, src: v.src })}`)
        t.check(v.x.w >= 44 && v.x.h >= 44 && v.xHit, `the X is ${v.x.w}x${v.x.h} px${v.xHit ? '' : ', with something over it'}`)
        t.check(v.x.l >= 0 && v.x.t >= v.root.t && v.x.r <= v.W && v.x.b <= v.H && v.x.r >= v.W - 80, `the X is not whole in the top-right corner: ${JSON.stringify(v.x)} in ${v.W}x${v.H}`)
        t.check(v.img.l >= 0 && v.img.r <= v.W && v.img.t >= v.root.t && v.img.b <= v.H && v.img.w > 0, `the picture is not whole on screen: ${JSON.stringify(v.img)}`)
        t.check(v.focus, 'the X does not have the focus')
        if (app) t.check(v.stripBottom !== null && v.root.t >= v.stripBottom - 1 && v.winctl === true, `the viewer covers the strip or the window buttons: top ${v.root.t}, strip ${v.stripBottom}, buttons clear ${v.winctl}`)
        else t.check(v.root.t === 0 && v.root.l === 0 && v.root.r === v.W && v.root.b === v.H, `the viewer does not cover the screen: ${JSON.stringify(v.root)}`)
        t.check((await page.path()) === path, `the tap moved the page to ${await page.path()}`)
        await fits(t, page, `${ROUTE} photo @${device}`)
        await t.shot(page, 'open')

        // the X
        await page.tap({ sel: '.vk-photo-x' }, { wait: 10_000 })
        await closed('the X did not close it')

        // a tap on the picture keeps it; a tap on the dark closes it
        await open('the second tap')
        await page.tap({ sel: '.vk-photo-img' }, { wait: 10_000 })
        await sleep(500)
        t.check(await shown(), 'a tap on the picture closed it')
        if (!touch) {
          // a click zooms in (raven:zoom); 0 brings it back whole, so the dark shows again
          const z = await page.eval(() => document.querySelector('.vk-photo')?.dataset.zoomed)
          t.check(z === '1', `a click on the picture did not zoom in (zoomed=${z})`)
          await page.key('0')
          await sleep(500)
        }
        const dark = await page.eval(() => {
          const r = document.querySelector('.vk-photo').getBoundingClientRect()
          const p = { x: r.left + 8, y: r.bottom - 10 }
          return { ...p, hit: document.elementFromPoint(p.x, p.y)?.className }
        })
        t.check(dark.hit === 'vk-photo', `the bottom-left corner is ${dark.hit}, not the dark around the picture`)
        await page.tap({ x: dark.x, y: dark.y })
        await closed('a tap on the dark did not close it')

        // Escape
        await open('the third tap')
        await page.key('Escape')
        await closed('Escape did not close it')

        const c = await page.eval(() => ({ H: window.innerHeight }))
        await open('the fourth tap')
        const mid = await page.eval(() => { const r = document.querySelector('.vk-photo-img').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })
        if (touch) {
          // a short, slow drag springs back
          await page.swipe(mid.x, mid.y, mid.x, mid.y + 30, { steps: 10, ms: 600 })
          await sleep(500)
          const back = await page.eval(() => ({ open: !!document.querySelector('.vk-photo'), tf: document.querySelector('.vk-photo-img')?.style.transform ?? '' }))
          t.check(back.open && (back.tf === '' || back.tf === 'none'), `a 30 px drag closed it or left the picture moved: ${JSON.stringify(back)}`)
          // a swipe down closes it
          await page.swipe(mid.x, mid.y, mid.x, Math.min(c.H - 4, mid.y + 240), { steps: 12, ms: 240 })
          await closed('a swipe down did not close it')
        } else {
          // the mouse drags nothing: a drag from the picture to the dark keeps it open
          await page.swipe(mid.x, mid.y, mid.x, Math.min(c.H - 4, mid.y + 240))
          await sleep(500)
          t.check(await shown(), 'a mouse drag from the picture to the dark closed it')
          await page.key('Escape')
          await closed('Escape after the drag did not close it')
        }
        const followed = await page.eval(() => window.__thumbFollowed)
        t.check(followed.length >= 4 && followed.every((f) => !f), `a tap on the thumbnail followed its link: ${JSON.stringify(followed)}`)
        await fits(t, page, `${ROUTE} photo closed @${device}`)
      },
    })
  }

  // Zoom in the viewer (kit/photo.tsx), on a message with three pictures: two attachments and a Markdown image. Touch:
  // a pinch to 5x and more, one finger drags it, a double tap steps in and back out, a swipe left or right goes to the
  // next picture, a swipe down closes it. Mouse: the wheel zooms toward the pointer, a drag moves it, a click zooms
  // and a double click zooms back out, the arrow keys go between pictures, Escape closes. The picture is the file
  // itself (the thumbnail's own address, "Open original" too), and the page under it never scrolls or zooms.
  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:zoom:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        const m = st.messages.find((x) => x.id === 106)
        const at = m.meta.files[0].createdAt
        m.meta.files = [...m.meta.files, { id: 'f3', name: 'screen.png', mime: 'image/png', size: 40960, createdAt: at }]
        m.text = 'Here are the photo and the notes\n\n![contact sheet](/api/raven/files/f4)'
        // a phone camera's photo with fine detail (a grid), a wide screenshot, a contact sheet
        const grid = (w, h, bg, fg) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><pattern id="g" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="${fg}" stroke-width="2"/><text x="6" y="26" font-size="14" fill="${fg}">ab</text></pattern></defs><rect width="${w}" height="${h}" fill="${bg}"/><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w / 2}" cy="${h / 2}" r="${Math.min(w, h) / 5}" fill="#fd0" opacity=".8"/></svg>`
        page.mock('/api/raven/files/f1', () => ({ status: 200, body: grid(3024, 4032, '#0a3', '#fff'), type: 'image/svg+xml' }))
        page.mock('/api/raven/files/f3', () => ({ status: 200, body: grid(2560, 1440, '#124', '#9cf'), type: 'image/svg+xml' }))
        page.mock('/api/raven/files/f4', () => ({ status: 200, body: grid(2400, 1600, '#311', '#fc9'), type: 'image/svg+xml' }))
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => [...document.querySelectorAll('.rv-msgs .rv-thumb img')].length >= 2 && [...document.querySelectorAll('.rv-msgs .rv-thumb img')].every((i) => i.complete), 'the thumbnails did not show')
        const touch = device !== 'desktop'
        const behind = () => page.eval(() => ({ y: window.scrollY, msgs: document.querySelector('.rv-msgs')?.scrollTop ?? 0, vv: window.visualViewport?.scale ?? 1 }))
        let was
        const state = () => page.eval(() => {
          const root = document.querySelector('.vk-photo')
          if (!root) return null
          const img = root.querySelector('.vk-photo-img')
          const tf = getComputedStyle(img).transform
          const mx = tf && tf !== 'none' ? new DOMMatrix(tf) : new DOMMatrix()
          const r = img.getBoundingClientRect()
          return {
            s: Math.round(mx.a * 100) / 100, tx: Math.round(mx.e), ty: Math.round(mx.f), zoomed: root.dataset.zoomed,
            src: img.getAttribute('src'), done: img.complete && img.naturalWidth > 0, nw: img.naturalWidth, w: img.offsetWidth,
            count: root.querySelector('.vk-photo-count')?.textContent ?? '', open: root.querySelector('.vk-photo-open')?.getAttribute('href'),
            box: { l: r.left, t: r.top, w: r.width, h: r.height }, overflow: document.documentElement.style.overflow,
          }
        })
        const settle = async () => { await sleep(450) }
        const mid = async () => page.eval(() => { const r = document.querySelector('.vk-photo').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })

        // open: the first picture, the original's own address, 1 of 3
        const thumbSrc = await page.eval(() => document.querySelector('.rv-msgs .rv-thumb img').getAttribute('src'))
        await page.tap({ sel: '.rv-msgs .rv-thumb' }, { wait: 40_000 })
        await until(page, () => !!document.querySelector('.vk-photo .vk-photo-img')?.complete, 'the viewer did not open')
        await settle()
        // where the thread stands once it is open (the harness's tap scrolls the thumbnail to the middle first)
        was = await behind()
        let v = await state()
        t.check(v.src === thumbSrc && /\/api\/raven\/files\/f1/.test(v.src), `the viewer shows ${v.src}, not the thumbnail's file ${thumbSrc}`)
        t.check(v.open === v.src, `Open original goes to ${v.open}, not ${v.src}`)
        t.check(v.nw === 3024, `the viewer's picture is ${v.nw} px wide, not the 3024 px original`)
        t.check(v.count === '1 / 3', `the count reads "${v.count}", not "1 / 3" (two attachments and the Markdown picture)`)
        t.check(v.s === 1 && v.zoomed === '', `it opened zoomed: ${JSON.stringify(v)}`)
        t.check(v.overflow === 'hidden', `the page under it can still scroll (html overflow "${v.overflow}")`)

        // zoom to at least 5x
        const c = await mid()
        if (touch) {
          const two = (d) => [{ x: c.x - d, y: c.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }, { x: c.x + d, y: c.y, radiusX: 4, radiusY: 4, force: 1, id: 2 }]
          await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: two(20) })
          for (let k = 1; k <= 16; k++) {
            await sleep(25)
            await page.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: two(20 + k * 10) })
          }
          await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        } else {
          // toward the pointer: the spot under it stays under it (on the middle line across: a portrait picture
          // reaches the sides of a wide screen, and from there it covers the screen rather than leave a dark gap)
          const p = { x: c.x, y: c.y - 80 }
          const before = await state()
          const fx = (p.x - before.box.l) / before.box.w
          const fy = (p.y - before.box.t) / before.box.h
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y })
          for (let k = 0; k < 12; k++) {
            await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY: -120 })
            await sleep(30)
          }
          await settle()
          const after = await state()
          const gx = (p.x - after.box.l) / after.box.w
          const gy = (p.y - after.box.t) / after.box.h
          t.check(Math.abs(gx - fx) < 0.01 && Math.abs(gy - fy) < 0.01, `the wheel did not zoom toward the pointer: (${fx.toFixed(3)}, ${fy.toFixed(3)}) moved to (${gx.toFixed(3)}, ${gy.toFixed(3)})`)
        }
        await settle()
        v = await state()
        t.check(v.s >= 5 && v.zoomed === '1', `${touch ? 'a pinch' : 'the wheel'} zoomed to ${v.s}x, not 5x or more`)
        const b = await behind()
        t.check(b.y === was.y && b.msgs === was.msgs && b.vv === 1, `the page under the viewer moved or zoomed: ${JSON.stringify({ was, now: b })}`)
        await t.shot(page, 'zoomed')
        if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_zoom_${device}-zoomed.png`)

        // zoomed in, a drag moves the picture, and goes to no other picture
        const z0 = v
        await page.swipe(c.x, c.y, c.x - 120, c.y - 90, { steps: 10, ms: 300 })
        await settle()
        v = await state()
        t.check(v.count === '1 / 3' && v.s === z0.s && (Math.abs(v.tx - z0.tx) > 60 || Math.abs(v.ty - z0.ty) > 40), `a drag zoomed in did not move the picture: ${JSON.stringify({ from: [z0.tx, z0.ty], to: [v.tx, v.ty], count: v.count })}`)
        // a tap while zoomed closes nothing
        await page.tap({ x: c.x, y: c.y })
        await sleep(450)
        t.check(!!(await state()), 'a tap on the zoomed picture closed it')

        // back out, then in and out again: a double tap on touch, a click and a double click with the mouse
        if (touch) {
          await page.tap({ x: c.x, y: c.y })
          await page.tap({ x: c.x, y: c.y })
          await settle()
          v = await state()
          t.check(v.s === 1 && v.tx === 0 && v.ty === 0, `a double tap did not zoom back out: ${v.s}x at ${v.tx},${v.ty}`)
          await sleep(400)
          await page.tap({ x: c.x, y: c.y })
          await page.tap({ x: c.x, y: c.y })
          await settle()
          v = await state()
          t.check(v.s >= 2 && v.s <= 3, `a double tap zoomed to ${v.s}x, not 2.5x`)
          await sleep(400)
          await page.tap({ x: c.x, y: c.y })
          await page.tap({ x: c.x, y: c.y })
          await settle()
          v = await state()
          t.check(v.s === 1, `a second double tap left it at ${v.s}x`)
        } else {
          await page.key('0')
          await settle()
          v = await state()
          t.check(v.s === 1, `0 left it at ${v.s}x`)
          await page.mouse(c.x, c.y)
          await settle()
          v = await state()
          t.check(v.s >= 2 && v.s <= 3, `a click zoomed to ${v.s}x, not 2.5x`)
          await sleep(400)
          await page.mouse(c.x, c.y, { count: 2 })
          await settle()
          v = await state()
          t.check(v.s === 1, `a double click left it at ${v.s}x`)
          await sleep(400)
          await page.mouse(c.x, c.y, { count: 2 })
          await settle()
          v = await state()
          t.check(v.s >= 2 && v.s <= 3, `a double click on the whole picture zoomed to ${v.s}x, not 2.5x`)
          await page.key('0')
          await settle()
        }

        // the next picture and back: a swipe on touch, the arrow keys with a keyboard
        const next = async () => (touch ? page.swipe(c.x + 120, c.y, c.x - 120, c.y, { steps: 10, ms: 200 }) : page.key('ArrowRight'))
        const prev = async () => (touch ? page.swipe(c.x - 120, c.y, c.x + 120, c.y, { steps: 10, ms: 200 }) : page.key('ArrowLeft'))
        await next()
        await until(page, () => !!document.querySelector('.vk-photo .vk-photo-img')?.complete && /f3/.test(document.querySelector('.vk-photo .vk-photo-img').getAttribute('src')), 'the next picture did not come')
        await settle()
        v = await state()
        t.check(v.count === '2 / 3' && v.s === 1, `the next picture: ${JSON.stringify({ count: v.count, s: v.s, src: v.src })}`)
        await next()
        await until(page, () => /f4/.test(document.querySelector('.vk-photo .vk-photo-img')?.getAttribute('src') ?? ''), 'the Markdown picture did not come third')
        await settle()
        await next() // the last: it stays
        await settle()
        v = await state()
        t.check(v.count === '3 / 3' && /f4/.test(v.src) && v.tx === 0, `past the last picture: ${JSON.stringify({ count: v.count, src: v.src, tx: v.tx })}`)
        await prev()
        await settle()
        v = await state()
        t.check(v.count === '2 / 3', `back went to ${v.count}`)
        // the second picture zooms too, and is the one shown zoomed on the desktop shot
        if (!touch) {
          for (let k = 0; k < 14; k++) { await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY: -120 }); await sleep(30) }
          await settle()
          v = await state()
          t.check(v.s >= 5, `the second picture zoomed to ${v.s}x`)
          await t.shot(page, 'zoomed-2')
          if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_zoom_${device}-zoomed-2.png`)
        }

        // out: a swipe down on touch (not zoomed), Escape with a keyboard; the page is as it was
        if (touch) {
          await page.swipe(c.x, c.y - 40, c.x, c.y + 260, { steps: 12, ms: 240 })
        } else {
          await page.key('Escape')
        }
        await until(page, () => !document.querySelector('.vk-photo'), 'it did not close', [], 10_000)
        await sleep(300)
        const end = await page.eval(() => ({ overflow: document.documentElement.style.overflow, path: location.pathname }))
        t.check(end.overflow === '' && end.path === ROUTE, `after closing: ${JSON.stringify(end)}`)
        const b2 = await behind()
        t.check(b2.y === was.y && b2.msgs === was.msgs && b2.vv === 1, `the page under the viewer moved: ${JSON.stringify({ was, now: b2 })}`)
        await fits(t, page, `${ROUTE} zoom closed @${device}`)
      },
    })
  }

  // Needs you: docked at the top of the right column on a wide screen (desktop), else the header's button and a sheet
  // (phone, iPad upright). The scheme runs: a bright accent (White) and a deep one (Violet), overdue still red (acc2).
  const SCHEME_HEX = { white: '#f4f4f4', violet: '#bd00ff' }
  for (const [device, scheme] of [['phone', null], ['ipad', null], ['desktop', null], ['desktop', 'white'], ['phone', 'violet']]) {
    tests.push({
      name: `raven:needs:${device}${scheme ? `:${scheme}` : ''}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page(scheme ? { storage: { 'valkyrie-accent': SCHEME_HEX[scheme] } } : undefined)
        const st = ravenBackend(page)
        st.needs = needsFixture(Date.now())
        await page.goto(ROUTE)
        await threadUp(page)
        const touch = device !== 'desktop'
        const wide = device === 'desktop'
        // the tab's outlined count beside the unread one
        await until(page, () => document.querySelector('.vl-nav .vl-tab-prim .rv-nbadge')?.getAttribute('data-n') === '6', 'the Raven tab does not show 6 waiting on you', [], UP_MS)
        if (scheme) t.check(await page.eval((m) => document.documentElement.dataset.mode === m, scheme), `the scheme is not ${scheme}`)
        if (wide) {
          await until(page, () => !!document.querySelector('.rv-side .rv-needs .nd-row'), 'Needs you is not docked in the right column', [], UP_MS)
          const dock = await page.eval(() => ({
            first: document.querySelector('.rv-side')?.firstElementChild?.classList.contains('rv-needs'),
            btn: !!document.querySelector('.rv-needs-btn'),
            groups: [...document.querySelectorAll('.rv-conn .rv-group h3')].map((h) => h.textContent),
          }))
          t.check(dock.first && !dock.btn, `docked: first in the column ${dock.first}, header button ${dock.btn}`)
          t.check(dock.groups[0] === 'Main terminals', `Connected under it starts with ${JSON.stringify(dock.groups)}`)
        } else {
          await until(page, () => /^Needs you6$/.test(document.querySelector('.rv-head .rv-needs-btn')?.textContent ?? ''), 'the header has no "Needs you 6" button', [], UP_MS)
          const b = await page.eval(() => {
            const el = document.querySelector('.rv-needs-btn')
            const r = el.getBoundingClientRect()
            const cx = r.left + r.width / 2
            const hit = (y) => document.elementFromPoint(cx, y)?.closest('.rv-needs-btn') === el
            // the tap height down its middle: the button and its tap area past its edges, up to whatever sits over it
            let tall = 0
            for (let y = Math.floor(r.top) - 16; y <= r.bottom + 16; y++) if (hit(y)) tall++
            return { expanded: el.getAttribute('aria-expanded'), label: el.getAttribute('aria-label'), tall, right: r.right, W: document.documentElement.clientWidth, side: !!document.querySelector('.rv-side') }
          })
          t.check(b.expanded === 'false' && b.label === 'Needs you, 6' && !b.side && b.right <= b.W, `the button reads ${JSON.stringify(b)}`)
          if (touch) t.check(b.tall >= 44, `the button's tap target is under 44 px: ${JSON.stringify(b)}`)
          await page.tap({ sel: '.rv-needs-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-needs-sheet .nd-row') && document.querySelector('.rv-needs-btn')?.getAttribute('aria-expanded') === 'true', 'the button did not open the sheet')
        }
        const LIST = wide ? '.rv-side .rv-needs' : '.rv-needs-sheet'
        await sleep(300)
        const read = await page.eval((sel) => {
          const box = document.querySelector(sel)
          const br = box.getBoundingClientRect()
          const x = document.createElement('i')
          x.style.color = 'var(--acc2)'
          document.body.append(x)
          const hot = getComputedStyle(x).color
          x.remove()
          return {
            head: box.querySelector('.nd-head h3')?.textContent,
            toggle: box.querySelector('.nd-toggle')?.textContent ?? null,
            rows: [...box.querySelectorAll('.nd-list:not(.nd-done) > .nd-row')].map((li) => {
              const r = li.getBoundingClientRect()
              const main = li.querySelector('.nd-main')
              const due = li.querySelector('.nd-due')
              const title = li.querySelector('.nd-title')
              return {
                title: title?.textContent, meta: [...li.querySelectorAll('.nd-meta > span')].map((x) => x.textContent).join(' · '), tone: li.dataset.tone ?? null,
                dueColor: due ? getComputedStyle(due).color : null, tag: main?.tagName, href: main?.getAttribute('href') ?? null, target: main?.getAttribute('target') ?? null,
                h: Math.round(main?.getBoundingClientRect().height ?? 0), th: Math.round(title?.getBoundingClientRect().height ?? 0),
                inside: r.left >= br.left - 0.5 && r.right <= br.right + 0.5, check: li.querySelector('.nd-check')?.getAttribute('aria-label'),
              }
            }),
            red: hot, W: document.documentElement.clientWidth, right: Math.round(br.right),
          }
        }, LIST)
        t.check(read.head === 'Needs you6' && read.toggle === 'Done (1)', `the heading reads ${read.head}, the toggle ${read.toggle}`)
        const titles = read.rows.map((r) => r.title)
        t.check(JSON.stringify(titles) === JSON.stringify(st.needs.items.map((n) => n.title)), `the rows are not in the backend's order: ${JSON.stringify(titles)}`)
        const [over, today, reply, ask, tickets, long] = read.rows
        t.check(/^Personal · 3h ago · was due Yesterday$/.test(over?.meta ?? '') && over.tone === 'overdue' && over.dueColor === read.red,
          `the overdue row reads ${JSON.stringify(over)} (red ${read.red})`)
        t.check(/^Work area one · 30m ago · due Today$/.test(today?.meta ?? '') && today.tone === 'today', `the row due today reads ${JSON.stringify(today)}`)
        t.check(/^Work area one · 4\dm ago$/.test(reply?.meta ?? '') && reply.tone === null, `the reply row reads ${JSON.stringify(reply)}`)
        t.check(/^Lab · (26h|1d) ago$/.test(ask?.meta ?? ''), `the ask row reads ${JSON.stringify(ask)}`)
        t.check(today?.tag === 'A' && today.href === 'https://example.com/visit' && today.target === '_blank', `a link row is not a link to a new tab: ${JSON.stringify(today)}`)
        t.check(over?.tag === 'BUTTON' && tickets?.tag === 'BUTTON' && long?.tag === 'DIV', `the rows' kinds: ${JSON.stringify(read.rows.map((r) => r.tag))}`)
        t.check((long?.th ?? 0) >= 30, `the long row did not wrap (${long?.th} px tall)`)
        t.check(read.rows.every((r) => r.inside) && read.right <= read.W + 0.5, `a row runs past the list or the screen: ${JSON.stringify(read.rows.map((r) => r.inside))} right ${read.right} W ${read.W}`)
        t.check(read.rows.every((r) => r.h >= 44), `a row is under 44 px tall: ${JSON.stringify(read.rows.map((r) => r.h))}`)
        t.check(reply?.check === 'Done: Reply to Pat Example', `the check reads ${reply?.check}`)
        if (touch) {
          const hit = await page.eval((sel) => {
            const c = document.querySelector(`${sel} .nd-check`)
            const r = c.getBoundingClientRect()
            const at = (x, y) => document.elementFromPoint(x, y)?.closest('.nd-check') === c
            return { up: at(r.left + r.width / 2, r.top - 10), down: at(r.left + r.width / 2, r.bottom + 10), left: at(r.left - 6, r.top + r.height / 2) }
          }, LIST)
          t.check(hit.up && hit.down && hit.left, `the check's tap target is under 44 px: ${JSON.stringify(hit)}`)
        }
        await fits(t, page, `${ROUTE} needs @${device}`)
        await t.shot(page, 'needs')

        // a work area's tickets: the row opens the list, each ticket a link to a new tab
        await page.tap({ sel: `${LIST} .nd-main`, text: '2 tickets need you' }, { wait: 40_000 })
        await until(page, (sel) => document.querySelectorAll(`${sel} .nd-tickets a`).length === 2, 'the tickets row did not list its 2 tickets', [LIST])
        const tk = await page.eval((sel) => [...document.querySelectorAll(`${sel} .nd-tickets a`)].map((a) => `${a.getAttribute('href')}|${a.getAttribute('target')}|${a.innerText.replace(/\s+/g, ' ')}`), LIST)
        t.check(tk[0] === 'https://example.com/t/1|_blank|Printer offline on the third floor T20261202.0001 · In Progress', `the tickets read ${JSON.stringify(tk)}`)
        await fits(t, page, `${ROUTE} needs tickets @${device}`)

        // the check: done posted, the row leaves, the counts follow
        await page.tap({ sel: `${LIST} .nd-check[aria-label="Done: Reply to Pat Example"]` }, { wait: 40_000 })
        await waitFor(() => st.needsDone.length === 1, 20_000, 'POST /api/raven/needs/done').catch((e) => t.check(false, e.message))
        t.check(st.needsDone[0] === 'prop:7', `done sent ${JSON.stringify(st.needsDone)}`)
        await until(page, (sel) => ![...document.querySelectorAll(`${sel} .nd-list:not(.nd-done) .nd-title`)].some((x) => x.textContent === 'Reply to Pat Example')
          && document.querySelector(`${sel} .nd-head h3`)?.textContent === 'Needs you5', 'the checked row did not leave the list', [LIST])
        await until(page, () => document.querySelector('.vl-nav .vl-tab-prim .rv-nbadge')?.getAttribute('data-n') === '5', 'the tab count did not follow the check', [], 60_000)
        if (!wide) await until(page, () => /^Needs you5$/.test(document.querySelector('.rv-needs-btn')?.textContent ?? ''), 'the header button did not follow the check')

        // Done: the last 7 days, struck through; a check there puts one back
        await page.tap({ sel: `${LIST} .nd-toggle` }, { wait: 40_000 })
        await until(page, (sel) => document.querySelectorAll(`${sel} .nd-done .nd-row`).length === 2, 'Done did not show the 2 done rows', [LIST])
        const dn = await page.eval((sel) => [...document.querySelectorAll(`${sel} .nd-done .nd-row`)].map((li) => ({
          title: li.querySelector('.nd-title')?.textContent, strike: getComputedStyle(li.querySelector('.nd-title')).textDecorationLine, meta: [...li.querySelectorAll('.nd-meta > span')].map((x) => x.textContent).join(' · '),
        })), LIST)
        t.check(dn[0]?.title === 'Reply to Pat Example' && /^Work area one · done \d+s ago$/.test(dn[0].meta) && dn.every((d) => d.strike === 'line-through') && dn[1]?.title === 'Send the printer quote?',
          `Done reads ${JSON.stringify(dn)}`)
        await t.shot(page, 'done')
        await page.tap({ sel: `${LIST} .nd-done .nd-check[aria-label="Put back on the list: Send the printer quote?"]` }, { wait: 40_000 })
        await waitFor(() => st.needsReopen.length === 1, 20_000, 'POST /api/raven/needs/reopen').catch((e) => t.check(false, e.message))
        t.check(st.needsReopen[0] === 'r:9', `put back sent ${JSON.stringify(st.needsReopen)}`)
        await until(page, (sel) => [...document.querySelectorAll(`${sel} .nd-list:not(.nd-done) .nd-title`)].some((x) => x.textContent === 'Send the printer quote?'), 'the row put back is not on the list', [LIST])
        await fits(t, page, `${ROUTE} needs done @${device}`)

        // a tap on a row with a message: the sheet closes and the thread lights that message
        await page.tap({ sel: `${LIST} .nd-main`, text: 'Renew the domain before it lapses?' }, { wait: 40_000 })
        await until(page, () => document.querySelector('.rv [data-mid="107"]')?.dataset.flash !== undefined, 'the row did not bring its message into view, lit')
        if (!wide) {
          t.check(await page.eval(() => !document.querySelector('.rv-needs-sheet')), 'the sheet stayed open after a row opened its message')
          // Escape and a tap outside close the sheet
          await page.tap({ sel: '.rv-needs-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-needs-sheet'), 'the button did not open the sheet again')
          await page.key('Escape')
          await until(page, () => !document.querySelector('.rv-needs-sheet'), 'Escape did not close the sheet')
          await page.tap({ sel: '.rv-needs-btn' }, { wait: 40_000 })
          await until(page, () => !!document.querySelector('.rv-needs-sheet'), 'the button did not open the sheet a third time')
          await page.tap({ sel: '.rv-compose textarea' }, { wait: 40_000 })
          await until(page, () => !document.querySelector('.rv-needs-sheet'), 'a tap outside did not close the sheet')
        }
      },
    })
  }

  // the header's usage strip follows the account switcher, fits every screen and opens AI > Usage
  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:usage:${device}`,
      group: 'raven',
      device,
      timeout: 240_000,
      async run(t) {
        const page = await t.page()
        ravenBackend(page)
        const pct = { 'acct-a': [41, 62], 'acct-b': [7, 88] }
        const sw = { thor: { id: 'acct-a', label: 'Account A' } }
        page.mock('/api/ai-usage', () => ok(usageBody(pct)))
        page.mock('/api/account-switch', () => ok({ hosts: [{ host: 'thor', active: sw.thor, adopted: true }, { host: 'odin', active: { id: 'acct-b', label: 'Account B' }, adopted: true }] }))
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => /Account A/.test(document.querySelector('.rv-head > .rv-use')?.textContent ?? ''), 'no usage strip with the account thor is on')
        const s = await page.eval(usageSnap)
        t.check(s.acct === 'Account A' && !s.cut, `the strip's account reads ${JSON.stringify([s.acct, s.cut])}`)
        t.check(JSON.stringify(s.wins.map((w) => [w.pct, w.high])) === JSON.stringify([['41%', false], ['62%', false]]), `the strip's windows read ${JSON.stringify(s.wins)}`)
        t.check(s.inside && !s.hit.length, `the strip is outside the header or over ${JSON.stringify(s.hit)}`)
        if (device === 'phone') {
          t.check(s.own && s.below, `phone: the strip is not on its own line under the status: ${JSON.stringify(s)}`)
        } else {
          t.check(s.own ? s.below : s.beside && s.snug, `the strip is neither right after the status nor under it: ${JSON.stringify(s)}`)
        }
        if (device === 'desktop') {
          // a 1600 px window has the room for the whole strip in the row: both bars and both resets
          const at = /^([A-Z][a-z]{2} \d{1,2} )?\d{1,2}(:\d\d)? (AM|PM)$/
          t.check(!s.own && s.fit === 'full' && s.wins.every((w) => w.bar && at.test(w.at ?? '')), `desktop: the strip is not whole in the row: ${JSON.stringify(s)}`)
          t.check(JSON.stringify(s.wins.map((w) => w.k)) === JSON.stringify(['5h', 'week']), `desktop: the windows are named ${JSON.stringify(s.wins.map((w) => w.k))}`)
          t.check(/^[A-Z][a-z]{2} \d{1,2} /.test(s.wins[1].at ?? ''), `desktop: the week's reset has no date: ${s.wins[1].at}`)
        }
        await fits(t, page, `${ROUTE} usage @${device}`)
        await t.shot(page, 'usage')
        // the switcher moves thor to Account B: the strip follows on its next read (every 15 s)
        sw.thor = { id: 'acct-b', label: 'Account B' }
        await until(page, () => /Account B/.test(document.querySelector('.rv-head > .rv-use > .rv-use-acct')?.textContent ?? ''), 'the strip did not follow the switch to Account B')
        const b = await page.eval(usageSnap)
        t.check(JSON.stringify(b.wins.map((w) => [w.pct, w.high])) === JSON.stringify([['7%', false], ['88%', true]]), `after the switch the windows read ${JSON.stringify(b.wins)} (88% in the alert color)`)
        t.check(b.inside && !b.hit.length, `after the switch the strip is outside the header or over ${JSON.stringify(b.hit)}`)
        // a tap opens AI > Usage, whose card names the same account with the same numbers
        await page.tap({ sel: '.rv-head > .rv-use' }, { wait: 40_000 })
        await until(page, () => location.pathname === '/m/ai/usage' && /Account B/.test(document.querySelector('.vc-u-top .vc-acct')?.textContent ?? ''), 'the strip did not open AI > Usage on Account B')
        const card = await page.eval(() => Array.from(document.querySelectorAll('.vc-u-top .vc-u-meter > b')).map((x) => x.textContent))
        t.check(JSON.stringify(card) === JSON.stringify(['7%', '88%']), `AI > Usage reads ${JSON.stringify(card)}, the strip read 7% and 88%`)
      },
    })
  }

  tests.push({
    name: 'raven:down:phone',
    group: 'raven',
    device: 'phone',
    timeout: 240_000,
    async run(t) {
      const page = await t.page()
      ravenBackend(page, { down: true })
      t.allowProblems.push(/503|Service Unavailable/)
      await page.goto(ROUTE)
      await until(page, () => /Raven is not answering: Raven is restarting/.test(document.querySelector('.rv-msgs')?.innerText ?? '') && document.querySelector('.rv-status')?.textContent === 'not answering', 'no plain line (and header) for a Raven that does not answer', [], UP_MS)
      await fits(t, page, `${ROUTE} down @phone`)
    },
  })


  // copy: a copy button on every line of Raven's side (none on his own), in the line's head or, on a line with no
  // head, under it; hidden until hover or focus with a mouse, always there on a touch screen. It copies the line as
  // plain text (no **, no backticks, no "> ", a link as its words and address); a code block and a quote each have
  // their own button in their top-right corner (the code exactly, the quote's paragraphs with no "> "); inline code
  // copies itself on a tap with "Copied" over it, but not when the tap ends a selection made by hand. Each button shows
  // a check and "Copied", gone again after about 1.5 s. The phone has no navigator.clipboard (plain http on the
  // tailnet, the iOS home-screen app), so its copies go through the hidden-textarea fallback; the desktop's through
  // navigator.clipboard. The proposal cards, the links and the width of the thread stay as they were.
  for (const device of ['phone', 'ipad', 'desktop']) {
    const touch = device !== 'desktop'
    tests.push({
      name: `raven:copy:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        // what reaches the clipboard, by either route, in order
        const recorder = `(() => {
          window.__copies = []
          const rec = (s) => { window.__copies.push(String(s)) }
          if (${touch}) {
            try { Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => undefined }) } catch (e) {}
            const exec = Document.prototype.execCommand
            Document.prototype.execCommand = function (cmd, ...rest) {
              if (cmd !== 'copy') return exec.call(this, cmd, ...rest)
              const el = document.activeElement
              rec(el && el.tagName === 'TEXTAREA' ? el.value.slice(el.selectionStart, el.selectionEnd) : String(document.getSelection()))
              return true
            }
          } else {
            const fake = { writeText: async (s) => { rec(s) }, readText: async () => '' }
            Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => fake })
          }
        })()`
        const page = await t.page({ scripts: [recorder] })
        const st = ravenBackend(page)
        const now = Date.now()
        const RICH = 'Your sign-in code is `483-201`. Details in **the ticket**: [T20261207.0001](https://example.com/t/9).\n\n'
          + 'Run this on the box:\n\n```powershell\nGet-Service Spooler | Restart-Service\n  Write-Host "done"\n```\n\n'
          + 'The reply to Pat:\n\n> Hi Pat,\n>\n> The printer is back **online**.\n> It needed a new tray.\n>\n> Thanks,\n> Sam'
        const RICH_PLAIN = 'Your sign-in code is 483-201. Details in the ticket: T20261207.0001 (https://example.com/t/9).\n\n'
          + 'Run this on the box:\n\nGet-Service Spooler | Restart-Service\n  Write-Host "done"\n\n'
          + 'The reply to Pat:\n\nHi Pat,\n\nThe printer is back online.\nIt needed a new tray.\n\nThanks,\nSam'
        st.messages.push(
          { id: 150, author: 'raven', text: RICH, createdAt: iso(now - 3 * MIN), refs: [], meta: { tier: 'opus', model: 'claude-opus-5-5', effort: 'high' }, proposal: null },
          // the next line from Raven a minute later: a head and a button of its own (only his lines run together)
          { id: 151, author: 'raven', text: 'Also: the device id is `DEV-9F2A`.', createdAt: iso(now - 2 * MIN), refs: [], meta: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'low' }, proposal: null },
        )
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => document.querySelectorAll('.rv .rv-msg').length === 11 && !!document.querySelector('.rv-msg .md-block pre'), 'the eleven lines did not show')
        const copies = () => page.eval(() => window.__copies.slice())
        const rich = '.rv-msg:has(.md-block pre)'
        const snap = () => page.eval((richSel) => {
          const qa = (s, r = document) => [...r.querySelectorAll(s)]
          const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } }
          const row = document.querySelector(richSel)
          const btn = row?.querySelector('.rv-msg-head .rv-copy')
          const time = row?.querySelector('.rv-msg-head time')
          return {
            mine: qa('.rv-msg[data-kind="me"] .cp-btn, .rv-msg[data-kind="me"] .cp-code').length,
            others: qa('.rv-msg:not([data-kind="me"])').map((m) => !!m.querySelector('.rv-copy')),
            btn: btn ? { ...box(btn), op: Number(getComputedStyle(btn).opacity), label: btn.getAttribute('aria-label') } : null,
            time: time ? box(time) : null,
            head: row ? box(row.querySelector('.rv-msg-head')) : null,
            row: row ? box(row) : null,
            blocks: qa('.md-block', row ?? document).map((b) => { const c = b.querySelector(':scope > .cp-btn'); return { tag: b.firstElementChild?.tagName, btn: c ? box(c) : null, box: box(b), op: c ? Number(getComputedStyle(c).opacity) : 0 } }),
            code: qa('.cp-code', row ?? document).map((c) => c.textContent),
            link: row?.querySelector('.rv-md a[href="https://example.com/t/9"]')?.getAttribute('target') ?? null,
            props: qa('.rv-prop').length,
          }
        }, rich)
        const s = await snap()
        t.check(s.mine === 0, `his own lines have ${s.mine} copy buttons`)
        t.check(s.others.length === 9 && s.others.every(Boolean), `a line on Raven's side has no copy button: ${JSON.stringify(s.others)}`)
        t.check(!!s.btn && s.btn.w >= 24 && s.btn.h >= 24 && s.btn.w <= 40, `the line's button is not a small target: ${JSON.stringify(s.btn)}`)
        t.check(!!s.btn && !!s.head && s.btn.r <= s.row.r + 6 && s.btn.l > s.head.l + s.head.w / 2, `the line's button is not at the right end of its head: ${JSON.stringify({ btn: s.btn, head: s.head })}`)
        t.check(!!s.btn && !!s.time && (s.btn.l >= s.time.r || s.btn.t >= s.time.b), `the line's button is over its time: ${JSON.stringify({ btn: s.btn, time: s.time })}`)
        t.check(!!s.head && s.head.h <= 24, `the button made the head taller: ${s.head?.h}px`)
        t.check(JSON.stringify(s.blocks.map((b) => b.tag)) === '["PRE","BLOCKQUOTE"]' && s.blocks.every((b) => b.btn && b.btn.r <= b.box.r + 0.5 && b.btn.t >= b.box.t - 0.5 && b.btn.t - b.box.t < 12 && b.box.r - b.btn.r < 12),
          `the code block and the quote do not each have a button in their top-right corner: ${JSON.stringify(s.blocks)}`)
        t.check(JSON.stringify(s.code) === '["483-201"]', `the inline code that copies itself: ${JSON.stringify(s.code)}`)
        t.check(s.link === '_blank', `the link in the line is not a link that opens: ${s.link}`)
        t.check(s.props === 2, `${s.props} proposal cards, want 2`)
        if (touch) {
          t.check(s.btn?.op >= 0.4 && s.blocks.every((b) => b.op >= 0.4), `on a touch screen a button is hidden: line ${s.btn?.op}, blocks ${s.blocks.map((b) => b.op)}`)
        } else {
          // away from the line: hidden; over it: the line's button; over the code: the code's button too
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
          await sleep(300)
          const away = await snap()
          t.check(away.btn?.op === 0 && away.blocks.every((b) => b.op === 0), `with the mouse away the buttons show: line ${away.btn?.op}, blocks ${away.blocks.map((b) => b.op)}`)
          const at = await page.locate({ sel: `${rich} .md-block pre` })
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y })
          await sleep(300)
          const over = await snap()
          t.check(over.btn?.op === 1 && over.blocks[0].op === 1 && over.blocks[1].op === 0, `hovering the code block: line ${over.btn?.op}, blocks ${over.blocks.map((b) => b.op)}`)
          // keyboard focus shows it too
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
          await page.eval((sel) => document.querySelector(`${sel} .rv-msg-head .rv-copy`)?.focus({ focusVisible: true }), rich)
          await sleep(300)
          const focused = await page.eval((sel) => Number(getComputedStyle(document.querySelector(`${sel} .rv-msg-head .rv-copy`)).opacity), rich)
          t.check(focused === 1, `a focused button is hidden (opacity ${focused})`)
          await page.eval(() => document.activeElement?.blur())
        }

        // the whole line, as plain text; the check and "Copied", then back after about 1.5 s
        const before = (await copies()).length
        await page.tap({ sel: `${rich} .rv-msg-head .rv-copy` }, { wait: 20_000 })
        await until(page, (n) => window.__copies.length > n, 'the line\'s button copied nothing', [before], 10_000)
        const c1 = (await copies()).pop()
        t.check(c1 === RICH_PLAIN, `the line copied as ${JSON.stringify(c1)}`)
        const done = await page.eval((sel) => { const b = document.querySelector(`${sel} .rv-msg-head .rv-copy`); return { state: b?.dataset.state, text: b?.textContent, label: b?.getAttribute('aria-label'), check: !!b?.querySelector('svg.lucide-check') } }, rich)
        t.check(done.state === 'ok' && done.text === 'Copied' && done.label === 'Copied' && done.check, `after the tap the button reads ${JSON.stringify(done)}`)
        await t.shot(page, 'copied')
        await until(page, (sel) => document.querySelector(`${sel} .rv-msg-head .rv-copy`)?.dataset.state === 'idle', 'the button did not go back from Copied', [rich], 4000)

        // the code block: its code exactly
        await page.tap({ sel: `${rich} .md-block:has(pre) > .cp-btn` }, { wait: 20_000 })
        await until(page, (n) => window.__copies.length > n + 1, 'the code block\'s button copied nothing', [before], 10_000)
        const c2 = (await copies()).pop()
        t.check(c2 === 'Get-Service Spooler | Restart-Service\n  Write-Host "done"', `the code block copied as ${JSON.stringify(c2)}`)

        // the quote: the mail's body, no "> ", paragraphs one blank line apart
        await page.tap({ sel: `${rich} .md-block:has(blockquote) > .cp-btn` }, { wait: 20_000 })
        await until(page, (n) => window.__copies.length > n + 2, 'the quote\'s button copied nothing', [before], 10_000)
        const c3 = (await copies()).pop()
        t.check(c3 === 'Hi Pat,\n\nThe printer is back online.\nIt needed a new tray.\n\nThanks,\nSam', `the quote copied as ${JSON.stringify(c3)}`)

        // inline code copies itself, with "Copied" over it
        await page.tap({ sel: `${rich} .cp-code` }, { wait: 20_000 })
        await until(page, (n) => window.__copies.length > n + 3, 'the inline code copied nothing', [before], 10_000)
        const c4 = (await copies()).pop()
        const hint = await page.eval((sel) => { const c = document.querySelector(`${sel} .cp-code`); return { state: c?.dataset.state, after: c ? getComputedStyle(c, '::after').content : '' } }, rich)
        t.check(c4 === '483-201' && hint.state === 'ok' && hint.after === '"Copied"', `the inline code copied ${JSON.stringify(c4)}, hint ${JSON.stringify(hint)}`)

        // the next line copies its own text, its inline code too
        const last = '.rv-msg[data-kind="raven"]:has(.cp-code):not(:has(.md-block))'
        await page.tap({ sel: `${last} .rv-msg-head .rv-copy` }, { wait: 20_000 })
        await until(page, (n) => window.__copies.length > n + 4, 'the next line\'s button copied nothing', [before], 10_000)
        const c5 = (await copies()).pop()
        t.check(c5 === 'Also: the device id is DEV-9F2A.', `the next line copied as ${JSON.stringify(c5)}`)
        await page.tap({ sel: `${last} .cp-code` }, { wait: 20_000 })
        await until(page, (n) => window.__copies.length > n + 5, 'the device id copied nothing', [before], 10_000)
        const c6 = (await copies()).pop()
        t.check(c6 === 'DEV-9F2A', `the device id copied as ${JSON.stringify(c6)}`)

        if (!touch) {
          // a selection made by hand across the inline code is not a copy
          const n0 = (await copies()).length
          const r = await page.eval((sel) => { const c = document.querySelector(`${sel} .cp-code`); const b = c.getBoundingClientRect(); return { x1: b.left + 2, x2: b.right - 2, y: b.top + b.height / 2 } }, rich)
          await page.swipe(r.x1, r.y, r.x2, r.y, { steps: 8, ms: 200 })
          await sleep(300)
          const picked = await page.eval(() => String(window.getSelection()))
          const n1 = (await copies()).length
          t.check(picked.length > 0 && n1 === n0, `a drag over the inline code: selected ${JSON.stringify(picked)}, copies ${n0} -> ${n1}`)
          // a click on the line's button leaves the composer's caret where it was
          await page.eval(() => { window.getSelection()?.removeAllRanges(); document.querySelector('.rv-compose textarea')?.focus() })
          await page.tap({ sel: `${rich} .rv-msg-head .rv-copy` }, { wait: 20_000 })
          await sleep(200)
          const kept = await page.eval(() => document.activeElement?.matches('.rv-compose textarea') ?? false)
          t.check(kept, 'the copy button took the focus from the composer')
          // the screenshot with the mouse on the code block: the line's button and the block's both show
          await until(page, () => !document.querySelector('.rv [data-state="ok"]'), 'a Copied did not go away', [], 4000)
          const at = await page.locate({ sel: `${rich} .md-block pre` })
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y })
          await sleep(300)
        }
        await until(page, () => !document.querySelector('.rv [data-state="ok"]'), 'a Copied did not go away', [], 4000)
        if (touch) await page.eval((sel) => document.querySelector(sel)?.scrollIntoView({ block: 'center', behavior: 'instant' }), rich)
        await sleep(200)
        await fits(t, page, `${ROUTE} copy @${device}`)
        await t.shot(page, 'buttons')
      },
    })
  }

  // copy-email: an email address in Raven's words copies itself on a tap, the way inline code does (Raven #4449 wrote
  // his login as **brendonk+chatgpt@me.com** and on his phone he could not copy it: remark-gfm had made it a mailto
  // link, so a tap opened Mail). Bold, plain (no trailing comma), italic in a list, inside inline code, a + address
  // and a phone number (no trailing period) each copy exactly themselves with "Copied" over them; a tap opens
  // nothing and leaves the page where it was; a [words](mailto:...) link stays a link; his own line's address copies
  // too. The same in the For you DM. Phone through the textarea fallback, desktop through navigator.clipboard.
  for (const device of ['phone', 'ipad', 'desktop']) {
    const touch = device !== 'desktop'
    tests.push({
      name: `raven:copy-email:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const recorder = `(() => {
          window.__copies = []
          const rec = (s) => { window.__copies.push(String(s)) }
          window.__opened = []
          const open = window.open
          window.open = function (...a) { window.__opened.push(String(a[0])); return null }
          document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('a[href^="mailto:"]'); if (a) { window.__opened.push(a.href); e.preventDefault() } }, true)
          if (${touch}) {
            try { Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => undefined }) } catch (e) {}
            const exec = Document.prototype.execCommand
            Document.prototype.execCommand = function (cmd, ...rest) {
              if (cmd !== 'copy') return exec.call(this, cmd, ...rest)
              const el = document.activeElement
              rec(el && el.tagName === 'TEXTAREA' ? el.value.slice(el.selectionStart, el.selectionEnd) : String(document.getSelection()))
              return true
            }
          } else {
            const fake = { writeText: async (s) => { rec(s) }, readText: async () => '' }
            Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, get: () => fake })
          }
        })()`
        const page = await t.page({ scripts: [recorder] })
        const st = ravenBackend(page)
        const now = Date.now()
        const LINE = 'Your login is **brendonk+chatgpt@me.com**.\n\n'
          + 'The backup inbox is ops.team@example.co.uk, and [write to Pat](mailto:pat@example.com) for the rest.\n\n'
          + '- *list.person@example.com* in a list\n- the code `code.user@example.com`\n- or call 732-620-9265.'
        st.messages.push(
          { id: 160, author: 'raven', text: LINE, createdAt: iso(now - 2 * MIN), refs: [], meta: { tier: 'opus', model: 'claude-opus-5-5', effort: 'high' }, proposal: null },
          { id: 161, author: 'brendon', text: 'mine is me.too@example.com', createdAt: iso(now - MIN), refs: [], meta: {}, proposal: null },
        )
        // For you: one item with the address in its detail (the read mark is answered here)
        page.mock('/api/msg/channels/raven-foryou', () => ok({ messages: [
          { id: 900, author: 'raven', text: '**ChatGPT login**\n\nSign in as **brendonk+chatgpt@me.com**, backup ops.team@example.co.uk.', createdAt: iso(now - 3 * MIN), refs: [], meta: { forYou: { title: 'ChatGPT login' } }, proposal: null },
        ] }))
        const prev = page.writeHandler
        page.onWrite((w) => (w.method === 'POST' && w.path === '/api/msg/channels/raven-foryou/read' ? ok({ ok: true }) : prev(w)))

        await page.goto(ROUTE)
        await threadUp(page)
        const row = '.rv-msg[data-kind="raven"]:has(.cp-tap)'
        await until(page, (sel) => !!document.querySelector(sel), 'the line with the addresses did not show', [row])
        const snap = await page.eval((sel) => {
          const r = document.querySelector(sel)
          const taps = [...r.querySelectorAll('.cp-tap')].map((e) => ({ text: e.textContent, copy: e.dataset.copy, in: e.parentElement.tagName, link: !!e.closest('a') }))
          return {
            taps,
            mailto: [...r.querySelectorAll('a[href^="mailto:"]')].map((a) => a.getAttribute('href')),
            code: [...r.querySelectorAll('.cp-code')].map((c) => c.textContent),
            mine: [...document.querySelectorAll('.rv-msg[data-kind="me"] .cp-tap')].map((e) => e.dataset.copy),
          }
        }, row)
        const want = [['brendonk+chatgpt@me.com', 'STRONG'], ['ops.team@example.co.uk', 'P'], ['list.person@example.com', 'EM'], ['732-620-9265', 'LI']]
        t.check(JSON.stringify(snap.taps.map((x) => [x.copy, x.in])) === JSON.stringify(want) && snap.taps.every((x) => x.text === x.copy && !x.link),
          `the addresses that copy themselves: ${JSON.stringify(snap.taps)}`)
        t.check(JSON.stringify(snap.mailto) === '["mailto:pat@example.com"]', `the mail links left in the line: ${JSON.stringify(snap.mailto)}`)
        t.check(JSON.stringify(snap.code) === '["code.user@example.com"]', `the inline code: ${JSON.stringify(snap.code)}`)
        t.check(JSON.stringify(snap.mine) === '["me.too@example.com"]', `his own line's address: ${JSON.stringify(snap.mine)}`)

        const copies = () => page.eval(() => window.__copies.slice())
        const tapAndRead = async (sel, label) => {
          await page.eval((s) => document.querySelector(s)?.scrollIntoView({ block: 'center', behavior: 'instant' }), sel)
          await sleep(150)
          const n = (await copies()).length
          await page.tap({ sel }, { wait: 20_000 })
          await until(page, (k) => window.__copies.length > k, `${label} copied nothing`, [n], 10_000)
          const got = (await copies()).pop()
          const hint = await page.eval((s) => { const c = document.querySelector(s); return { state: c?.dataset.state, after: c ? getComputedStyle(c, '::after').content : '' } }, sel)
          return { got, hint }
        }
        const cases = [
          ['bold', `${row} strong > .cp-tap`, 'brendonk+chatgpt@me.com'],
          ['plain', `${row} p > .cp-tap`, 'ops.team@example.co.uk'],
          ['italic in a list', `${row} li em > .cp-tap`, 'list.person@example.com'],
          ['phone', `${row} li > .cp-tap`, '732-620-9265'],
          ['inline code', `${row} .cp-code`, 'code.user@example.com'],
          ['his own line', '.rv-msg[data-kind="me"] .cp-tap', 'me.too@example.com'],
        ]
        for (const [label, sel, exp] of cases) {
          const { got, hint } = await tapAndRead(sel, label)
          t.check(got === exp && hint.state === 'ok' && hint.after === '"Copied"', `${label}: copied ${JSON.stringify(got)}, want ${JSON.stringify(exp)}, hint ${JSON.stringify(hint)}`)
          if (label === 'bold') await t.shot(page, 'email-copied')
        }
        const after = await page.eval(() => ({ path: location.pathname, opened: window.__opened.slice() }))
        t.check(after.path === ROUTE && after.opened.length === 0, `a tap on an address opened something: ${JSON.stringify(after)}`)
        await until(page, () => !document.querySelector('.rv [data-state="ok"]'), 'a Copied did not go away', [], 4000)
        await fits(t, page, `${ROUTE} copy-email @${device}`)

        // the For you DM: the bold + address and the plain one copy themselves too
        await page.goto('/m/foryou')
        await until(page, () => document.querySelectorAll('.fy-item .cp-tap').length === 2, 'For you did not show its two addresses', [], 20_000)
        const fb = await tapAndRead('.fy-item strong > .cp-tap', 'For you: bold')
        t.check(fb.got === 'brendonk+chatgpt@me.com' && fb.hint.state === 'ok', `For you: bold copied ${JSON.stringify(fb)}`)
        const fp = await tapAndRead('.fy-item p > .cp-tap', 'For you: plain')
        t.check(fp.got === 'ops.team@example.co.uk' && fp.hint.state === 'ok', `For you: plain copied ${JSON.stringify(fp)}`)
        const fyAfter = await page.eval(() => ({ path: location.pathname, opened: window.__opened.slice() }))
        t.check(fyAfter.path === '/m/foryou' && fyAfter.opened.length === 0, `For you: a tap opened something: ${JSON.stringify(fyAfter)}`)
        await t.shot(page, 'foryou-copied')
      },
    })
  }

  // The three shop photos in Raven's line (SHOP_PHOTOS): each tap shows that shop's photo over the thread and the app
  // stays on Raven. Before the fix a tap moved the app to /api/raven/files/<id>: the classic header over a black page
  // (v0.3.257), then "No page here" (v0.3.258). With --shots, one picture per shop.
  for (const device of ['desktop', 'ipad']) {
    tests.push({
      name: `raven:shop-photos:${device}`,
      group: 'raven',
      device,
      timeout: 300_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page, { replyMs: -1, unread: 0 })
        const last = st.messages[st.messages.length - 1]
        st.messages.push({ id: 109, author: 'raven', text: SHOP_TEXT, createdAt: iso(Date.parse(last.createdAt) + MIN), refs: [], meta: { tier: 'sonnet', model: 'claude-sonnet-5-5', effort: 'medium' }, proposal: null })
        const gets = []
        for (const p of SHOP_PHOTOS) {
          page.mock(`/api/raven/files/${p.id}`, () => { gets.push(p.id); return shopPhoto(p) })
        }
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, (ids) => ids.every((id) => document.querySelector(`.rv .rv-md a[data-raven-file="${id}"]`)), 'the three shop links did not show', [SHOP_PHOTOS.map((p) => p.id)], UP_MS)
        const words = await page.eval((ids) => ids.map((id) => document.querySelector(`.rv .rv-md a[data-raven-file="${id}"]`)?.textContent ?? ''), SHOP_PHOTOS.map((p) => p.id))
        t.check(JSON.stringify(words) === JSON.stringify(SHOP_PHOTOS.map((p) => p.alt)), `the links read ${JSON.stringify(words)}`)
        for (const [i, p] of SHOP_PHOTOS.entries()) {
          const sel = `.rv .rv-md a[data-raven-file="${p.id}"]`
          await page.eval((s) => document.querySelector(s)?.scrollIntoView({ block: 'center', behavior: 'instant' }), sel)
          await sleep(300)
          await page.tap({ sel }, { wait: 40_000 })
          await until(page, () => {
            const img = document.querySelector('.vk-photo .vk-photo-img')
            return !!img && img.complete && img.naturalWidth > 0
          }, `${p.alt}: the photo did not open`)
            .catch((e) => t.check(false, e.message))
          const at = await page.eval(() => ({
            path: location.pathname,
            // the classic view ("No page here" lives in its Shell, data-shell): a line of the thread may quote those words
            classic: !!document.querySelector('[data-shell]'),
            name: document.querySelector('.vk-photo')?.getAttribute('aria-label') ?? null,
            src: document.querySelector('.vk-photo .vk-photo-img')?.getAttribute('src') ?? null,
          }))
          t.check(at.path === ROUTE, `${p.alt}: the tap moved the app to ${at.path}`)
          t.check(!at.classic, `${p.alt}: the classic view is showing: ${JSON.stringify(at)}`)
          t.check(at.name === p.alt, `${p.alt}: the viewer is named ${JSON.stringify(at.name)}`)
          t.check(new RegExp(`/api/raven/files/${p.id}(\\?|$)`).test(at.src ?? ''), `${p.alt}: the viewer shows ${at.src}`)
          // the picture whole: after the viewer's own fade-in, not through it
          await until(page, () => !(document.querySelector('.vk-photo')?.getAnimations({ subtree: true }) ?? []).some((x) => x.playState === 'running'), `${p.alt}: the viewer is still fading in`, [], 5000)
            .catch((e) => t.check(false, e.message))
          await t.shot(page, `shop-${'abc'[i]}`)
          if (device === 'desktop') await page.key('Escape')
          else await page.tap({ sel: '.vk-photo-x' }, { wait: 40_000 })
          await until(page, () => !document.querySelector('.vk-photo'), `${p.alt}: the viewer did not close`)
        }
        for (const p of SHOP_PHOTOS) t.check(gets.includes(p.id), `${p.alt}: the photo was never read from /api/raven/files/${p.id}`)
        const end = await page.eval(() => location.pathname)
        t.check(end === ROUTE, `the thread ended at ${end}`)
        await fits(t, page, `${ROUTE} shop photos @${device}`)
      },
    })
  }

  // ENGINE: the engine pick in the composer (Claude, the default, or ChatGPT; work stays on Claude) and Raven's color
  // with it: orange (the app's Orange preset) on Claude, purple (its Violet preset) on ChatGPT, over the Raven tab only
  // while the app keeps its own accent; the pick saved for every device, the badge poll carrying it, back to Claude;
  // a screenshot of each color (phone, ipad, desktop)
  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:engine:${device}`,
      group: 'raven',
      device,
      timeout: 240_000,
      async run(t) {
        const page = await t.page({ storage: { 'valkyrie-accent': '#3d9eff' } })
        const st = ravenBackend(page)
        await page.goto(ROUTE)
        await threadUp(page)
        const snap = () => page.eval(() => {
          const rv = document.querySelector('.rv')
          const fg = (el) => (el ? getComputedStyle(el).getPropertyValue('--fg').trim().toLowerCase() : '')
          const btn = [...document.querySelectorAll('.rv .rv-pickb')].find((b) => b.dataset.engine)
          const head = document.querySelector('.rv .rv-msg[data-kind="raven"] .rv-msg-head b')
          return {
            rv: fg(rv), root: fg(document.documentElement), tone: rv?.dataset.rvTone ?? '', button: btn?.textContent.trim() ?? '',
            label: btn?.getAttribute('aria-label') ?? '', name: head ? getComputedStyle(head).color : '',
            menu: [...document.querySelectorAll('.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]')].map((i) => `${i.querySelector('.rv-menu-label')?.textContent}${i.getAttribute('aria-checked') === 'true' ? '*' : ''}`),
            note: document.querySelectorAll('.rv .rv-menu[aria-label="Engine"] .rv-menu-note')[1]?.textContent ?? '',
          }
        })
        const is = (v, hex, rgb) => v === hex || v.replace(/\s+/g, '') === rgb
        await until(page, () => document.querySelector('.rv')?.dataset.rvTone === 'claude', 'the Raven tab did not take the Claude color')
        await sleep(700)
        let s = await snap()
        t.check(is(s.rv, '#ff6b1a', 'rgb(255,107,26)') && s.button === 'Claude' && s.label === 'Engine: Claude', `on Claude the tab reads ${JSON.stringify(s)}`)
        t.check(s.name.replace(/\s+/g, '') === 'rgb(255,107,26)', `Raven's name is not orange on Claude: ${s.name}`)
        t.check(is(s.root, '#3d9eff', 'rgb(61,158,255)'), `the app's own accent changed: ${s.root}`)
        if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_engine_claude_${device}.png`)
        await page.tap({ sel: '.rv .rv-pickb', index: 2 }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]').length === 2, 'the engine menu did not open')
        s = await snap()
        t.check(JSON.stringify(s.menu) === JSON.stringify(['Claude*', 'ChatGPT']) && /GPT-6\.3-Astra\. Work stays on Claude/.test(s.note), `the engine menu reads ${JSON.stringify([s.menu, s.note])}`)
        await page.tap({ sel: '.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]', index: 1 }, { wait: 40_000 })
        await waitFor(() => st.picks.some((p) => p.engine === 'chatgpt'), 20_000, 'POST /api/raven/settings with the engine')
        await until(page, () => document.querySelector('.rv')?.dataset.rvTone === 'chatgpt' && !document.querySelector('.rv .rv-menu'), 'the Raven tab did not turn purple on ChatGPT')
        await sleep(700)
        s = await snap()
        t.check(is(s.rv, '#bd00ff', 'rgb(189,0,255)') && s.button === 'ChatGPT' && s.name.replace(/\s+/g, '') === 'rgb(189,0,255)', `on ChatGPT the tab reads ${JSON.stringify(s)}`)
        t.check(is(s.root, '#3d9eff', 'rgb(61,158,255)'), `the app's own accent changed on ChatGPT: ${s.root}`)
        t.check(JSON.stringify(st.picks.at(-1)) === JSON.stringify({ engine: 'chatgpt' }), `the save sent ${JSON.stringify(st.picks.at(-1))}`)
        if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_engine_chatgpt_${device}.png`)
        // back to Claude: orange again
        await page.tap({ sel: '.rv .rv-pickb', index: 2 }, { wait: 40_000 })
        await until(page, () => document.querySelectorAll('.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]').length === 2, 'the engine menu did not open again')
        await page.tap({ sel: '.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]', index: 0 }, { wait: 40_000 })
        await until(page, () => document.querySelector('.rv')?.dataset.rvTone === 'claude', 'the Raven tab did not go back to orange')
        t.check(st.settings.engine === 'claude', `the fake's engine is ${st.settings.engine}`)
      },
    })
  }

  // ENGINE MODELS (Brendon, 2026-12-15: "when i switched to chatgpt the model options didnt change"): with ChatGPT
  // picked the model and effort pills and menus are his ChatGPT pick and Codex's models only (no Claude model, no
  // Automatic, no Automatic rules), they change at once on the switch, each engine keeps its own pick, and a pick
  // saves as { chatgpt }. Screenshots of each open model menu (phone, ipad, desktop)
  for (const device of ['phone', 'ipad', 'desktop']) {
    tests.push({
      name: `raven:engine-models:${device}`,
      group: 'raven',
      device,
      timeout: 240_000,
      async run(t) {
        const page = await t.page()
        const st = ravenBackend(page)
        st.settings = { ...st.settings, model: 'fable-5-2', effort: 'auto' }
        await page.goto(ROUTE)
        await threadUp(page)
        await until(page, () => document.querySelectorAll('.rv .rv-compose .rv-pickb').length === 3, 'the three pick buttons did not show')
        const snap = () => page.eval(() => {
          const menu = document.querySelector('.rv .rv-menu')
          return {
            pills: [...document.querySelectorAll('.rv .rv-compose .rv-pickb')].map((b) => b.innerText.trim()),
            menu: menu?.getAttribute('aria-label') ?? '',
            items: menu ? [...menu.querySelectorAll('[role="menuitemradio"],[role="menuitem"]')].map((i) => `${i.querySelector('.rv-menu-label')?.textContent ?? i.textContent.trim()}${i.getAttribute('aria-checked') === 'true' ? '*' : ''}`) : [],
          }
        })
        const openMenu = async (index, label) => {
          await page.tap({ sel: '.rv .rv-compose .rv-pickb', index }, { wait: 40_000 })
          await until(page, (l) => document.querySelector('.rv .rv-menu')?.getAttribute('aria-label') === l, `the ${label} menu did not open`, [label])
          await sleep(300)
        }
        const CLAUDE = ['Automatic', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.2*', 'Fable 5.1', 'Automatic rules']
        // Claude: the Claude list, his Fable 5.2 checked
        let s = await snap()
        t.check(JSON.stringify(s.pills) === JSON.stringify(['Fable 5.2', 'auto', 'Claude']), `on Claude the pills read ${JSON.stringify(s.pills)}`)
        await openMenu(0, 'Model')
        s = await snap()
        t.check(JSON.stringify(s.items) === JSON.stringify(CLAUDE), `on Claude the model menu reads ${JSON.stringify(s.items)}`)
        if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_models_claude_${device}.png`)
        await page.key('Escape')
        // switch to ChatGPT: the pills change at once, no reload
        await openMenu(2, 'Engine')
        await page.tap({ sel: '.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]', index: 1 }, { wait: 40_000 })
        await until(page, () => [...document.querySelectorAll('.rv .rv-compose .rv-pickb')][0]?.textContent.includes('GPT-6.3-Astra'), 'the model pill did not turn to GPT-6.3-Astra on the switch')
        s = await snap()
        t.check(JSON.stringify(s.pills) === JSON.stringify([device === 'phone' ? '6.3-Astra' : 'GPT-6.3-Astra', 'medium', 'ChatGPT']), `on ChatGPT the pills read ${JSON.stringify(s.pills)}`)
        await openMenu(0, 'ChatGPT model')
        s = await snap()
        t.check(JSON.stringify(s.items) === JSON.stringify(['GPT-6.3-Astra*', 'GPT-6.2-Sol', 'GPT-6-Luna']), `on ChatGPT the model menu reads ${JSON.stringify(s.items)} (no Claude model, no Automatic)`)
        if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_models_chatgpt_${device}.png`)
        // pick GPT-6-Luna, then its effort: only the levels it takes
        await page.tap({ sel: '.rv .rv-menu[aria-label="ChatGPT model"] [role="menuitemradio"]', index: 2 }, { wait: 40_000 })
        await waitFor(() => st.picks.some((p) => p.chatgpt?.model === 'gpt-6-luna'), 20_000, 'POST /api/raven/settings with the ChatGPT model')
        await until(page, () => [...document.querySelectorAll('.rv .rv-compose .rv-pickb')][0]?.textContent.includes('GPT-6-Luna'), 'the model pill did not show GPT-6-Luna')
        await openMenu(1, 'ChatGPT effort')
        s = await snap()
        t.check(JSON.stringify(s.items) === JSON.stringify(['Low', 'Medium*', 'High']), `GPT-6-Luna's effort menu reads ${JSON.stringify(s.items)}`)
        if (t.env?.shots) await page.screenshot(`${t.env.shots}/raven_effort_chatgpt_${device}.png`)
        await page.tap({ sel: '.rv .rv-menu[aria-label="ChatGPT effort"] [role="menuitemradio"]', index: 2 }, { wait: 40_000 })
        await waitFor(() => st.picks.some((p) => p.chatgpt?.effort === 'high'), 20_000, 'POST /api/raven/settings with the ChatGPT effort')
        t.check(JSON.stringify(st.settings.chatgpt) === JSON.stringify({ model: 'gpt-6-luna', effort: 'high' }) && st.settings.model === 'fable-5-2' && st.settings.effort === 'auto',
          `the saved pick is ${JSON.stringify(st.settings)}`)
        // back to Claude: his Claude pick as he left it; then ChatGPT again: his ChatGPT pick
        await openMenu(2, 'Engine')
        await page.tap({ sel: '.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]', index: 0 }, { wait: 40_000 })
        await until(page, () => [...document.querySelectorAll('.rv .rv-compose .rv-pickb')][0]?.textContent.trim() === 'Fable 5.2', 'the model pill did not go back to Fable 5.2')
        s = await snap()
        t.check(JSON.stringify(s.pills) === JSON.stringify(['Fable 5.2', 'auto', 'Claude']), `back on Claude the pills read ${JSON.stringify(s.pills)}`)
        await openMenu(0, 'Model')
        s = await snap()
        t.check(JSON.stringify(s.items) === JSON.stringify(CLAUDE), `back on Claude the model menu reads ${JSON.stringify(s.items)}`)
        await page.key('Escape')
        await openMenu(2, 'Engine')
        await page.tap({ sel: '.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]', index: 1 }, { wait: 40_000 })
        await until(page, () => [...document.querySelectorAll('.rv .rv-compose .rv-pickb')][0]?.textContent.includes('GPT-6-Luna'), 'ChatGPT again did not show his GPT-6-Luna')
        s = await snap()
        t.check(JSON.stringify(s.pills) === JSON.stringify([device === 'phone' ? '6-Luna' : 'GPT-6-Luna', 'high', 'ChatGPT']), `ChatGPT again: the pills read ${JSON.stringify(s.pills)}`)
        await openMenu(2, 'Engine')
        await page.tap({ sel: '.rv .rv-menu[aria-label="Engine"] [role="menuitemradio"]', index: 0 }, { wait: 40_000 })
      },
    })
  }

  return tests
}
