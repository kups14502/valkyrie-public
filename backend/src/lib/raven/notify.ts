import { openDb } from '../db.js'
// first, so agents.sqlite is opened with its schema before this file adds tables to it
import { addMessage, getChannel, getKv, nowIso, queueAction, setKv, upsertChannel, type Ref } from '../agentsStore.js'
import { workConf } from '../workConfig.js'
import { kickThor } from '../thorMail.js'
import { pushToAll, type PushPayload, type PushResult } from '../../routes/push.js'
import { areaLabel, needsView, openOf, parseArea, parseRef, NeedsError } from './needs.js'
import { getRavenFile, imageSize, RavenFileError, ravenFilesFor, saveImageFromPath, sendableImage } from './files.js'
import { draftCardMailHtml, draftPartsOf, hasDraft, proseOf, splitDrafts } from './draftBox.js'
import { FOR_YOU_CHANNEL, FOR_YOU_NAME, RAVEN_ID, type ForYouMeta, type RavenFile } from './types.js'

// "Raven: For you" (Brendon, 2026-12-11, thread #4036): "whenever you need me to reply to something, or something
// needs my attention or I need to see it, send it to me via a separate DM, and if it's work related send it via my
// work email (unless it is super urgent, then send it in a separate Valkyrie DM). Then I need all my notifications on
// Valkyrie on my phone to just be those separate DMs."
//
// One way in, notifyBrendon(), used by:
//   Raven's notify tool      (lib/raven/tools/needs.ts)
//   needs_add                every Needs you row Raven adds, once
//   the auto watcher below   each proposal card and feature ask that lands on Needs you by itself, once
//   task reminders           a timed task coming due (lib/taskReminders.ts), straight to the DM
//
// Where it goes:
//   a work area (a franchise in work-agents.json), not urgent                 -> mail to his own work mailbox: a
//       mail_new action thor's Work-Bridge claims and sends with clientmail.ps1 Send-ClientNew, from and to the
//       mailOut address, app-only Graph in his work tenant (the certificate never leaves thor; its send ledger
//       refuses the same mail twice in 24 h). No Cc. Mail that thor reports failed comes to the DM instead.
//   a work area, urgent; anything else                                     -> one message in the For you DM,
//       and a push: the only push that still reaches the phone in push mode 'foryou' (routes/push.ts).
// The same title in the same area goes once in 24 h: the check and the log row are one transaction, and a check that
// cannot run sends nothing (fail closed). Every call is logged in raven_notify (what, where, when, result).

const db = openDb('agents', '')
db.exec(`
  CREATE TABLE IF NOT EXISTS raven_notify (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    title     TEXT NOT NULL,
    text      TEXT NOT NULL DEFAULT '',
    area      TEXT NOT NULL,
    urgent    INTEGER NOT NULL DEFAULT 0,
    open      TEXT,
    source    TEXT NOT NULL,
    route     TEXT NOT NULL,
    dkey      TEXT NOT NULL,
    result    TEXT NOT NULL,
    detail    TEXT NOT NULL DEFAULT '',
    messageId INTEGER,
    actionId  INTEGER,
    doneAt    TEXT,
    images    TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS ix_raven_notify_dkey ON raven_notify (dkey, at);
  CREATE INDEX IF NOT EXISTS ix_raven_notify_action ON raven_notify (actionId);
  CREATE TABLE IF NOT EXISTS raven_notify_auto (
    key TEXT PRIMARY KEY,
    at  TEXT NOT NULL
  );
`)

export const NOTIFY_TITLE_MAX = 120
/** The whole text, a draft between DRAFT START and DRAFT END lines included (draftBox.ts) */
export const NOTIFY_TEXT_MAX = 5000
/** Raven's own words outside any draft */
export const NOTIFY_PROSE_MAX = 1000
const DUP_MS = 24 * 3_600_000
const KEEP_LOG_MS = 90 * 86_400_000
const SEEDED = 'raven:notify:auto-seeded'

export type NotifyRoute = 'dm' | 'email'
export type NotifySource = 'raven' | 'needs' | 'auto' | 'reminder'
export type NotifyInput = {
  title: string
  text?: string | null
  area: string
  urgent?: boolean
  /** a message # in the Raven thread, an app path (/m/...) or an https link */
  ref?: string | number | null
  source?: NotifySource
  /** images to show: a file id (one he sent, or a thor_screen shot), or an image file's absolute path on odin */
  images?: string[]
}
export type NotifyResult =
  | { sent: true; id: number; route: NotifyRoute; to: string; messageId?: number; actionId?: number; push?: string }
  | { sent: false; id: number | null; route: NotifyRoute | null; why: string }

type LogRow = {
  id: number; at: string; title: string; text: string; area: string; urgent: number; open: string | null; source: string
  route: NotifyRoute; dkey: string; result: string; detail: string; messageId: number | null; actionId: number | null; doneAt: string | null
  /** JSON: the stored image file ids */
  images: string
}

export const NOTIFY_IMAGES_MAX = 4
const MAIL_IMAGES_BYTES = 3.5 * 1024 * 1024

/** The images as stored files, in order: an id is checked, a path on odin is copied in. Refused (nothing sent) when one is not an image. */
export async function resolveImages(list: string[] | undefined): Promise<RavenFile[]> {
  const out: RavenFile[] = []
  for (const raw of (list ?? []).slice(0, NOTIFY_IMAGES_MAX)) {
    const v = String(raw ?? '').trim()
    if (!v) continue
    try {
      if (/^[a-f0-9]{24}$/.test(v)) {
        const f = getRavenFile(v)?.file
        if (!f) throw new RavenFileError(404, `no file ${v}`)
        if (!f.mime.startsWith('image/') || f.mime === 'image/svg+xml') throw new RavenFileError(400, `file ${v} (${f.name}) is not an image`)
        out.push(f)
      } else {
        out.push(await saveImageFromPath(v))
      }
    } catch (e) {
      throw new NotifyError(e instanceof RavenFileError ? e.status : 400, `image ${v.slice(0, 120)}: ${(e as Error).message}. Nothing was sent.`)
    }
  }
  return out
}

const imagesOf = (row: Pick<LogRow, 'images'>): RavenFile[] => {
  try {
    return ravenFilesFor(JSON.parse(row.images || '[]') as string[])
  } catch {
    return []
  }
}

/** Refused before anything was sent: the caller reads it as is. */
export class NotifyError extends NeedsError {}

// ------------------------------------------------------------ text ----

/** No em or en dashes in anything he reads (his rule); control characters out. */
const noDash = (s: string) => s.replace(/\s*[—–]\s*/g, ', ')
const oneLine = (s: unknown, max: number) => noDash(typeof s === 'string' ? s : '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
const block = (s: unknown, max: number) => noDash(typeof s === 'string' ? s : '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n').trim().slice(0, max)
const same = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const etStamp = (ms = Date.now()) => `${ET.format(ms).replace(',', '')} ET`

/** The app's own origin on the tailnet (TAILNET_ORIGINS in .env), for a link in mail: the Raven DMs are tailnet only. */
export function appOrigin(): string {
  const tail = (process.env.TAILNET_ORIGINS ?? '').split(',').map((x) => x.trim().replace(/\/+$/, '')).find((x) => /^https:\/\/[a-z0-9.-]+\.ts\.net$/.test(x))
  return tail || (process.env.VALKYRIE_PUBLIC_URL || '').replace(/\/+$/, '')
}

const absolute = (open: string) => (/^https:\/\//.test(open) ? open : `${appOrigin()}${open}`)

// ------------------------------------------------------------ route ----

/** A work area: one of the franchises in work-agents.json (his day job). */
export const isWorkArea = (area: string): boolean => workConf().franchises.some((f) => f.key === area)

/** His own work mailbox: what thor's send path sends from (work-agents.json mailOut.from). */
export function workMailbox(): string {
  const a = (workConf().mailOut.from || '').trim().toLowerCase()
  return /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i.test(a) ? a : ''
}

export function routeFor(area: string, urgent: boolean): NotifyRoute {
  return isWorkArea(area) && !urgent ? 'email' : 'dm'
}

// ------------------------------------------------------------- the DM ----

/** The For you DM as a channel row, made on first use. Area raven: hidden through Cloudflare like the thread. */
export function ensureForYouChannel(): void {
  if (getChannel(FOR_YOU_CHANNEL)) return
  // no agents: nothing wakes on a post here (routes/msg.ts refuses his posts; he answers in the Raven thread)
  upsertChannel({ id: FOR_YOU_CHANNEL, name: FOR_YOU_NAME, kind: 'home', area: 'raven', topic: 'What needs your reply, attention or eyes', agentIds: [], sortOrder: -9 })
}

/** The first plain line, for the push body. */
const firstLine = (text: string) => text.split('\n').map((l) => l.replace(/[*_`#>]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim()).find(Boolean)?.slice(0, 160) ?? ''

/** One item in the DM, and its push. */
type Item = { id: number; title: string; text: string; area: string; urgent: boolean; open: string | null; source: string; images: RavenFile[] }

async function postDm(log: Item, note?: string)
  : Promise<{ messageId: number; push: PushResult }> {
  ensureForYouChannel()
  const open = log.open || '/m/raven'
  const refs: Ref[] = [{ type: 'link', url: open, label: openLabel(open) }]
  const meta: ForYouMeta = {
    notifyId: log.id, title: log.title, area: log.area, areaLabel: areaLabel(log.area), ...(log.urgent ? { urgent: true } : {}), open, source: log.source,
    ...(note ? { note } : {}),
  }
  const parts = draftPartsOf(log.text, log.area)
  if (parts) meta.parts = parts
  const body = [`**${log.title}**`, log.text, note ? `_${note}_` : ''].filter(Boolean).join('\n\n')
  const m = addMessage({
    channelId: FOR_YOU_CHANNEL, author: RAVEN_ID, text: body, refs, notify: true, meta: { forYou: meta, ...(log.images.length ? { files: log.images } : {}) },
  })
  const push = await pushToAll({
    title: `${log.urgent ? 'Urgent: ' : ''}${log.title}`.slice(0, 80),
    body: firstLine(proseOf(log.text)) || (parts ? 'A draft to check: tap to open' : `${areaLabel(log.area)}: tap to open`),
    tag: `foryou-${m.id}`,
    url: `/m/foryou?msg=${m.id}`,
    // shown where the platform shows a notification image (Android, desktop Chrome); iOS shows the text alone
    ...(log.images[0] ? { image: `/api/raven/files/${log.images[0].id}` } : {}),
    forYou: true,
  }).catch((e: Error) => ({ ok: false, sent: 0, failed: 0, removed: 0, detail: e.message.slice(0, 160) }) as PushResult)
  return { messageId: m.id, push }
}

function openLabel(open: string): string {
  if (/^\/m\/raven\?.*prop=/.test(open)) return 'Open the card'
  if (/^\/m\/raven\?.*msg=/.test(open)) return 'Open in the thread'
  if (/^\/m\/raven\?.*needs=1/.test(open)) return 'Open Needs you'
  if (/^https:\/\//.test(open)) return 'Open the link'
  return 'Open'
}

// ------------------------------------------------------------ the mail ----

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

type MailImage = { name: string; contentType: string; contentBytes: string; contentId: string; width: number }

/**
 * The mail as simple HTML for the send path's Outlook normalizer: Raven's words one <p> a paragraph (it turns them into
 * spaced blocks), each draft as its own bordered card with his sign-off and signature inside it (draftBox.ts), each
 * image inline by cid:, then a small footer under a rule: Raven, the link and the time. No blank lines between blocks
 * (it refuses those). The mail itself carries no signature: it is Raven's note to him (thor sends it with none).
 */
function mailBody(log: { title: string; text: string; area: string; open: string | null }, images: MailImage[], left: number): string {
  const link = absolute(log.open || '/m/raven')
  const parts = splitDrafts(log.text || log.title, log.area)
  if (!parts.some((p) => p.kind === 'text')) parts.unshift({ kind: 'text', text: log.title })
  const para = (p: string) => `<p>${p.split('\n').map(esc).join('<br>')}</p>`
  const small = 'font-size:9pt;color:#6b7280;'
  return [
    ...parts.map((p) => (p.kind === 'text'
      ? p.text.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean).map(para).join('')
      : `<div>&nbsp;</div>${draftCardMailHtml(p.draft)}<div>&nbsp;</div>`)),
    ...images.map((i) => `<p><img src="cid:${i.contentId}" alt="${esc(i.name)}" width="${i.width}"></p>`),
    left ? `<p>${left} more image${left === 1 ? ' is' : 's are'} on the item in Valkyrie.</p>` : '',
    '<div>&nbsp;</div>',
    '<hr style="border:0;border-top:1px solid #c3c8cf;height:1px;margin:0">',
    `<div style="${small}padding-top:6px"><b>Raven</b><br>Open in Valkyrie: <a href="${esc(link)}">${esc(link)}</a><br>`
      + `${esc(areaLabel(log.area))}, from Raven at ${esc(etStamp())}.</div>`,
  ].filter(Boolean).join('')
}

/** The images as inline mail attachments, downscaled; what does not fit in 3.5 MB in all stays in Valkyrie. */
async function mailImages(files: RavenFile[]): Promise<{ images: MailImage[]; left: number }> {
  const images: MailImage[] = []
  let total = 0
  let left = 0
  for (const f of files) {
    const got = await sendableImage(f.id).catch(() => null)
    if (!got || total + got.data.length > MAIL_IMAGES_BYTES) { left += 1; continue }
    total += got.data.length
    const w = imageSize(got.data)?.w ?? 700
    images.push({ name: got.name, contentType: got.mime, contentBytes: got.data.toString('base64'), contentId: `raven-img${images.length + 1}`, width: Math.min(w, 700) })
  }
  return { images, left }
}

/** Queues the mail for thor. Thor reports back through actionResult (lib/agentActions.ts), then mailResult below. */
async function queueMail(log: Item): Promise<{ actionId: number; to: string; images: number }> {
  const to = workMailbox()
  if (!to) throw new NotifyError(503, 'no work mailbox is set (work-agents.json mailOut.from), so the mail cannot go')
  const { images, left } = await mailImages(log.images)
  // proposal 0: no card stands behind it; thor's mail_new sends from its one mailbox, with no Cc
  const actionId = queueAction(0, 'thor', 'mail_new', {
    to: [to], cc: [], from: to, subject: `Raven: ${log.title}`, body: mailBody(log, images, left), notify: log.id,
    // a note to himself: thor sends it without his signature (a draft card inside carries its own)
    noSignature: true,
    ...(images.length ? { attachments: images.map(({ width: _w, ...a }) => a) } : {}),
  })
  kickThor()
  return { actionId, to, images: images.length }
}

/**
 * Thor's answer for a notify mail (an action with no proposal). Sent: the log says so. Failed: the item comes to the DM
 * instead, saying why, so it still reaches him once. Answers whether the action was a notify mail.
 */
export async function notifyMailResult(actionId: number, ok: boolean, result: string): Promise<boolean> {
  const row = db.prepare('SELECT * FROM raven_notify WHERE actionId = ?').get(actionId) as LogRow | undefined
  if (!row) return false
  if (ok) {
    db.prepare("UPDATE raven_notify SET result = 'sent', detail = ?, doneAt = ? WHERE id = ?").run(`mail ${result}`.slice(0, 500), nowIso(), row.id)
    return true
  }
  const why = oneLine(result, 200) || 'thor reported a failure'
  try {
    const dm = await postDm({ id: row.id, title: row.title, text: row.text, area: row.area, urgent: !!row.urgent, open: row.open, source: row.source, images: imagesOf(row) },
      `The work email did not go out (${why}), so it is here.`)
    db.prepare("UPDATE raven_notify SET result = 'sent', route = 'dm', detail = ?, messageId = ?, doneAt = ? WHERE id = ?")
      .run(`mail failed (${why}); DM instead, push ${dm.push.detail}`.slice(0, 500), dm.messageId, nowIso(), row.id)
  } catch (e) {
    db.prepare("UPDATE raven_notify SET result = 'failed', detail = ?, doneAt = ? WHERE id = ?").run(`mail failed (${why}); DM failed: ${(e as Error).message}`.slice(0, 500), nowIso(), row.id)
  }
  return true
}

// ------------------------------------------------------------- notify ----

/** Claims the send: refused when the same title and area went (or is going) in the last 24 h. One transaction. */
const claim = db.transaction((r: Omit<LogRow, 'id' | 'messageId' | 'actionId' | 'doneAt'>): { id: number; dup: LogRow | null } => {
  const since = new Date(Date.now() - DUP_MS).toISOString()
  const dup = db.prepare("SELECT * FROM raven_notify WHERE dkey = ? AND at >= ? AND result IN ('sending', 'queued', 'sent') ORDER BY id DESC LIMIT 1")
    .get(r.dkey, since) as LogRow | undefined
  const result = dup ? 'duplicate' : 'sending'
  const detail = dup ? `same title and area went at ${etStamp(Date.parse(dup.at))} (#${dup.id})` : ''
  const info = db.prepare(`INSERT INTO raven_notify (at, title, text, area, urgent, open, source, route, dkey, result, detail, images)
    VALUES (@at, @title, @text, @area, @urgent, @open, @source, @route, @dkey, @result, @detail, @images)`).run({ ...r, result, detail })
  return { id: Number(info.lastInsertRowid), dup: dup ?? null }
})

const setRow = (id: number, p: Partial<Pick<LogRow, 'result' | 'detail' | 'messageId' | 'actionId' | 'doneAt' | 'route'>>) => {
  const keys = Object.keys(p) as (keyof typeof p)[]
  if (!keys.length) return
  db.prepare(`UPDATE raven_notify SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...p, id })
}

/**
 * Tell Brendon something that needs his reply, attention or eyes: work and not urgent by mail to his own work
 * mailbox, the rest in the For you DM with a push. Never twice in 24 h for the same title and area.
 */
export async function notifyBrendon(input: NotifyInput): Promise<NotifyResult> {
  // a draft put in the title: the title keeps the words before it, the draft goes to the top of the text
  let rawTitle = typeof input.title === 'string' ? input.title : ''
  let rawText = typeof input.text === 'string' ? input.text : ''
  const inTitle = rawTitle.search(/DRAFT START/i)
  if (inTitle >= 0) {
    rawText = [rawTitle.slice(inTitle), rawText].filter((x) => x.trim()).join('\n\n')
    rawTitle = rawTitle.slice(0, inTitle).trim() || 'A draft to check'
  }
  const title = oneLine(rawTitle, NOTIFY_TITLE_MAX)
  if (title.length < 3) throw new NotifyError(400, 'title is one short plain line')
  // a row listed by itself is cut as before; Raven's own words over the limit are refused
  const text = block(rawText, input.source === 'auto' && !hasDraft(rawText) ? NOTIFY_PROSE_MAX : NOTIFY_TEXT_MAX)
  if (input.source !== 'auto' && proseOf(text).length > NOTIFY_PROSE_MAX) {
    throw new NotifyError(400, `the text outside a draft is ${proseOf(text).length} characters, over ${NOTIFY_PROSE_MAX}: keep your own words short (a whole mail goes between DRAFT START and DRAFT END lines). Nothing was sent.`)
  }
  const area = parseArea(String(input.area ?? ''))
  const urgent = input.urgent === true
  const source: NotifySource = input.source ?? 'raven'
  let open: string | null = null
  if (input.ref !== undefined && input.ref !== null && input.ref !== '') open = openOf(parseRef(input.ref))
  const route = routeFor(area, urgent)
  // checked (and a path copied in) before anything is claimed: a bad image refuses the whole notify
  const images = await resolveImages(input.images)
  const at = nowIso()
  const dkey = `${area}|${same(title)}`

  let claimed: { id: number; dup: LogRow | null }
  try {
    if (Math.random() < 0.05) db.prepare('DELETE FROM raven_notify WHERE at < ?').run(new Date(Date.now() - KEEP_LOG_MS).toISOString())
    claimed = claim({ at, title, text, area, urgent: urgent ? 1 : 0, open, source, route, dkey, result: '', detail: '', images: JSON.stringify(images.map((f) => f.id)) })
  } catch (e) {
    // fail closed: no duplicate check, no send
    console.error('[raven-notify] the duplicate check failed, nothing sent:', (e as Error).message)
    return { sent: false, id: null, route: null, why: 'the duplicate check could not run, so nothing was sent' }
  }
  if (claimed.dup) {
    console.log(`[raven-notify] #${claimed.id} duplicate of #${claimed.dup.id}: ${area} "${title}"`)
    return { sent: false, id: claimed.id, route, why: `already sent in the last 24 hours (#${claimed.dup.id}, ${etStamp(Date.parse(claimed.dup.at))})` }
  }
  const id = claimed.id
  const log: Item = { id, title, text, area, urgent, open, source, images }
  try {
    if (route === 'email') {
      const { actionId, to, images: inline } = await queueMail(log)
      setRow(id, { result: 'queued', actionId, detail: `mail to ${to} queued for thor${inline ? `, ${inline} inline image${inline === 1 ? '' : 's'}` : ''}` })
      console.log(`[raven-notify] #${id} ${area} mail queued (action ${actionId}): "${title}"`)
      return { sent: true, id, route, to: `email ${to}`, actionId }
    }
    const dm = await postDm(log)
    setRow(id, { result: 'sent', messageId: dm.messageId, detail: `push ${dm.push.detail}`.slice(0, 500), doneAt: nowIso() })
    console.log(`[raven-notify] #${id} ${area} DM #${dm.messageId}, push ${dm.push.detail}: "${title}"`)
    return { sent: true, id, route, to: FOR_YOU_NAME, messageId: dm.messageId, push: dm.push.detail }
  } catch (e) {
    const why = (e as Error).message.slice(0, 300)
    setRow(id, { result: 'failed', detail: why, doneAt: nowIso() })
    console.error(`[raven-notify] #${id} failed: ${why}`)
    if (e instanceof NeedsError) throw e
    return { sent: false, id, route, why }
  }
}

/** The log, newest first (the notify_log tool, GET /api/raven/notify). */
export function notifyLog(limit = 30): LogRow[] {
  return db.prepare('SELECT * FROM raven_notify ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(200, limit))) as LogRow[]
}

// ------------------------------------------------------ task reminders ----

/**
 * A timed task coming due (lib/taskReminders.ts): straight to the DM with its push, since the phone hears nothing
 * else. Task reminders keep their own once-per-due guard, so the 24 h title guard is not applied here.
 */
export async function forYouReminder(p: PushPayload): Promise<PushResult> {
  const title = oneLine(p.title, NOTIFY_TITLE_MAX) || 'Reminder'
  const text = block(p.body, NOTIFY_TEXT_MAX)
  const open = p.url && /^\/m\//.test(p.url) ? p.url : '/m/tasks'
  const info = db.prepare(`INSERT INTO raven_notify (at, title, text, area, urgent, open, source, route, dkey, result)
    VALUES (?, ?, ?, 'personal', 0, ?, 'reminder', 'dm', ?, 'sending')`).run(nowIso(), title, text, open, `reminder|${same(title)}|${Date.now()}`)
  const id = Number(info.lastInsertRowid)
  try {
    const dm = await postDm({ id, title, text, area: 'personal', urgent: false, open, source: 'reminder', images: [] })
    setRow(id, { result: 'sent', messageId: dm.messageId, detail: `push ${dm.push.detail}`, doneAt: nowIso() })
    return dm.push
  } catch (e) {
    setRow(id, { result: 'failed', detail: (e as Error).message.slice(0, 300), doneAt: nowIso() })
    return { ok: false, sent: 0, failed: 0, removed: 0, detail: (e as Error).message.slice(0, 160) }
  }
}

// ------------------------------------------------- automatic Needs you ----

const KIND_WORD: Record<string, string> = {
  reply: 'A client waits on your reply.', decision: 'Needs your yes or no.', approve: 'Waits on your go-ahead.', look: 'Something to look at.',
  appointment: 'A confirmed time.',
}

/**
 * Proposal cards and feature asks that land on Needs you by themselves: each one notified once (its key in
 * raven_notify_auto). The first pass ever only records what is already there, so turning this on sends nothing old.
 * The tickets rows (a count per work area) are left out. Never throws.
 */
export async function notifyNewAutoNeeds(): Promise<number> {
  let sent = 0
  try {
    const autos = needsView().items.filter((i) => i.source === 'auto' && !i.key.startsWith('tickets:'))
    const known = db.prepare('SELECT 1 FROM raven_notify_auto WHERE key = ?')
    const mark = db.prepare('INSERT OR IGNORE INTO raven_notify_auto (key, at) VALUES (?, ?)')
    if (getKv(SEEDED) !== '1') {
      db.transaction(() => { for (const a of autos) mark.run(a.key, nowIso()) })()
      setKv(SEEDED, '1')
      console.log(`[raven-notify] auto rows seeded: ${autos.length} already on Needs you, none sent`)
      return 0
    }
    for (const a of autos) {
      if (known.get(a.key)) continue
      // marked first: once each, even if the send fails
      mark.run(a.key, nowIso())
      try {
        const r = await notifyBrendon({
          title: a.title, text: [a.detail, KIND_WORD[a.kind]].filter(Boolean).join('\n\n'), area: a.area, ref: a.open ?? '/m/raven?needs=1', source: 'auto',
        })
        if (r.sent) sent += 1
      } catch (e) {
        console.error(`[raven-notify] auto ${a.key}:`, (e as Error).message)
      }
    }
    db.prepare('DELETE FROM raven_notify_auto WHERE at < ?').run(new Date(Date.now() - KEEP_LOG_MS).toISOString())
  } catch (e) {
    console.error('[raven-notify] auto rows:', (e as Error).message)
  }
  return sent
}

let started = false
/** The auto watcher: a pass a minute (and one shortly after start). Called once by startRaven. */
export function startNotifyWatcher(): void {
  if (started) return
  started = true
  ensureForYouChannel()
  let busy = false
  const tick = () => {
    if (busy) return
    busy = true
    void notifyNewAutoNeeds().finally(() => { busy = false })
  }
  setTimeout(tick, 15_000).unref()
  setInterval(tick, 60_000).unref()
}
