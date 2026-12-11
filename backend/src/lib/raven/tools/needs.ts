import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  addNeed, getNeed, NEED_DETAIL_MAX, NEED_PROSE_MAX, NEED_TITLE_MAX, NeedsError, needAreas, needDone, needsPromptLines, needsView, updateNeed, type NeedView,
} from '../needs.js'
import { RAVEN_NEED_KINDS, type RavenNeedKind, type RavenToolCtx } from '../types.js'
import { ago, dueLabel, toolRun } from './util.js'
import { NOTIFY_IMAGES_MAX, NOTIFY_PROSE_MAX, NOTIFY_TEXT_MAX, NOTIFY_TITLE_MAX, notifyBrendon, notifyLog } from '../notify.js'
import { proseOf } from '../draftBox.js'

// Needs you (lib/raven/needs.ts): the list beside Raven's thread of what waits on Brendon. Raven keeps its own rows
// with these tools: a "send it", a yes or no or a purchase answer it asked him for, a time a client confirmed. They
// run in any run, a relay's too (a client's confirmation comes in through an agent), and never reach anyone else.

const KINDS = RAVEN_NEED_KINDS as [RavenNeedKind, ...RavenNeedKind[]]
const DUE = 'New York time: YYYY-MM-DD, or YYYY-MM-DDTHH:mm for a time (2026-12-03T14:30)'
const REF = 'what a tap opens: a message # in your thread (the one that asks him), an app path (/m/...) or an https:// link'
const IMAGES = 'images to show him (at most 4), only when one helps: a screenshot of an error, a page to check, a photo. Each is a file id (a file he '
  + 'sent you, attachments lists them; the file a thor_screen shot answers with) or an image file\'s absolute path on odin (a screenshot a session saved).'
const DRAFT = 'A mail you propose to send goes in whole, between a line DRAFT START and a line DRAFT END: first its header lines '
  + '(What: what it is, To:, Cc:, Subject:, Status: e.g. "Not sent, waits on your yes"; From: only when not his usual address), a blank line, then the body '
  + 'with blank lines between paragraphs, ending at the last real sentence: never a sign-off or his name, the send path adds "Thank you," and his signature, '
  + 'and he sees them in the box. He sees each draft in a box of its own; keep your own words outside it short.'
/** Raven's words outside a draft, over the limit: refused, nothing changed or sent. */
function proseCheck(text: string | undefined, max: number, what: string): void {
  const n = proseOf(text).length
  if (n > max) throw new NeedsError(400, `${what} outside a draft is ${n} characters, over ${max}: keep your own words short, and put a whole mail between DRAFT START and DRAFT END lines. Nothing was changed.`)
}
const imagesSchema = z.array(z.string().min(1).max(500)).max(NOTIFY_IMAGES_MAX).optional().describe(IMAGES)

/** One row as the tools show it: the wall-clock due in words, the age, where it opens. */
function line(n: NeedView, now = Date.now()) {
  return {
    ...(n.id !== undefined ? { id: n.id } : { key: n.key }),
    title: n.title, ...(n.detail ? { detail: n.detail } : {}), area: n.areaLabel, kind: n.kind,
    ...(n.due ? { due: dueLabel(n.due), ...(n.dueState === 'overdue' ? { overdue: true } : n.dueState === 'today' ? { today: true } : {}) } : {}),
    ...(n.at ? { waiting: ago(now - Date.parse(n.at)) } : {}),
    ...(n.open ? { opens: n.open } : {}),
    ...(n.count !== undefined ? { count: n.count } : {}),
    ...(n.source === 'auto' ? { listedBy: 'itself' } : {}),
  }
}

/** Raven's prompt: how many rows wait and its own open ones. Never throws. */
export function needsSnapshot(): string {
  try {
    return needsPromptLines(dueLabel)
  } catch (e) {
    return `Needs you: not available (${(e as Error).message.slice(0, 80)}).`
  }
}

export function registerNeedsTools(server: McpServer, ctx: RavenToolCtx): void {
  server.registerTool('needs_add', {
    description: 'Put something on Needs you, the list beside your thread of what waits on Brendon. Add one every time you ask him for a "send it", '
      + 'a yes or no, or a purchase answer, and when a client confirms a time (kind appointment, due that time). title: one short plain line '
      + `(at most ${NEED_TITLE_MAX} characters), what he must do ("Send the laptop quote to the client?"). area: a work area by its key or name, `
      + 'personal, server, or an agent\'s own area. kind: reply (a client waits on his answer), decision (a yes or no, a purchase answer), approve '
      + '(a "send it", a go-ahead), look (something to see), appointment (a confirmed time). Answers its id. One already open with the same title in '
      + 'the same area answers its id instead of a second row. Every row added is sent to him once by itself, the way notify sends (work to his mail, '
      + 'the rest to his For you DM): never notify it as well. Proposal cards waiting on him, feature asks and tickets that need him are on the list '
      + `by themselves: never add those. detail: at most ${NEED_PROSE_MAX} characters of your own words, plus a whole draft (${NEED_DETAIL_MAX} in all). ` + DRAFT,
    inputSchema: {
      title: z.string().min(3).max(NEED_TITLE_MAX),
      detail: z.string().max(NEED_DETAIL_MAX).optional(),
      area: z.string().min(2).max(40),
      kind: z.enum(KINDS),
      due: z.string().max(16).optional().describe(DUE),
      ref: z.union([z.string().max(1000), z.number().int().positive()]).optional().describe(REF),
      urgent: z.boolean().optional().describe('work that cannot wait for his mail: it goes to the For you DM instead'),
      images: imagesSchema,
    },
  }, (a) => toolRun(async () => {
    proseCheck(a.detail, NEED_PROSE_MAX, 'detail')
    const r = addNeed({ title: a.title, detail: a.detail, area: a.area, kind: a.kind, due: a.due, ref: a.ref })
    if (r.added) {
      ctx.acted()
      // every row you add reaches him once, by the notify routing (work by mail, the rest in the For you DM)
      let told: unknown
      try {
        told = await notifyBrendon({
          title: a.title, text: a.detail ?? '', area: a.area, urgent: a.urgent, ref: a.ref ?? '/m/raven?needs=1', source: 'needs', images: a.images,
        })
      } catch (e) {
        told = { sent: false, why: (e as Error).message }
      }
      return { id: r.id, added: true, notified: told }
    }
    if (r.why === 'proposal') return { added: false, listed: r.key, note: 'that message carries a proposal card that waits on him: the card is on the list by itself' }
    return { id: r.id, added: false, note: 'already open with that title in that area' }
  }))

  server.registerTool('notify', {
    description: 'Tell Brendon something that needs his reply, his attention or his eyes, as one item apart from this thread. Work (area a work area) '
      + 'goes to his work mail; urgent work and everything else to his "Raven: For you" DM, the only thing that buzzes his phone. '
      + `title: one short plain line (at most ${NOTIFY_TITLE_MAX} characters), what it is or what he must do. text: the detail (at most `
      + `${NOTIFY_PROSE_MAX} characters of your own words, plus a whole draft, ${NOTIFY_TEXT_MAX} in all). area: a work area by key or name, personal, server, or an agent's own area. urgent: only for work `
      + 'that cannot wait for his mail. ref: what a tap opens (the thread message, a proposal card, an app path). The same title in the same area goes '
      + 'once in 24 hours. needs_add tells him by itself: do not notify a row you just added. ' + DRAFT,
    inputSchema: {
      title: z.string().min(3).max(NOTIFY_TITLE_MAX),
      text: z.string().max(NOTIFY_TEXT_MAX).optional(),
      area: z.string().min(2).max(40),
      urgent: z.boolean().optional(),
      ref: z.union([z.string().max(1000), z.number().int().positive()]).optional().describe(REF),
      images: imagesSchema,
    },
  }, (a) => toolRun(async () => {
    proseCheck(a.text, NOTIFY_PROSE_MAX, 'text')
    const r = await notifyBrendon({ title: a.title, text: a.text, area: a.area, urgent: a.urgent, ref: a.ref, images: a.images, source: 'raven' })
    if (r.sent) ctx.acted()
    return r
  }))

  server.registerTool('notify_log', {
    description: 'What notify sent lately, newest first: when (ET), where (mail or the For you DM), the result (sent, queued for thor, duplicate, failed).',
    inputSchema: { limit: z.number().int().min(1).max(100).optional() },
  }, (a) => toolRun(() => notifyLog(a.limit ?? 20).map((r) => ({
    id: r.id, at: ago(Date.now() - Date.parse(r.at)), title: r.title, area: r.area, route: r.route, result: r.result, ...(r.detail ? { detail: r.detail } : {}),
    source: r.source, ...(r.urgent ? { urgent: true } : {}),
  }))))

  server.registerTool('needs_list', {
    description: 'What is on Needs you now, in its order: overdue or due today first, then a client waiting on a reply, then yes or no, then things '
      + 'to look at. Your own rows carry an id (needs_update, needs_done); the ones listed by themselves carry a key and go away once handled. '
      + 'done adds what was done in the last 7 days.',
    inputSchema: { done: z.boolean().optional() },
  }, (a) => toolRun(() => {
    const v = needsView()
    const out: Record<string, unknown> = { open: v.items.map((n) => line(n)) }
    if (!v.items.length) out.note = 'Nothing waits on Brendon.'
    if (a.done) out.done = v.done.map((n) => ({ ...line(n), doneBy: n.doneBy }))
    out.areas = needAreas().map((x) => `${x.key} (${x.label})`).join(', ')
    return out
  }))

  server.registerTool('needs_update', {
    description: 'Change one of your Needs you rows by its id: any of title, detail, area, kind, due, ref. An empty string clears detail, due or ref. '
      + `detail: at most ${NEED_PROSE_MAX} characters of your own words, plus a whole draft (${NEED_DETAIL_MAX} in all). ` + DRAFT,
    inputSchema: {
      id: z.number().int().positive(),
      title: z.string().min(3).max(NEED_TITLE_MAX).optional(),
      detail: z.string().max(NEED_DETAIL_MAX).optional(),
      area: z.string().min(2).max(40).optional(),
      kind: z.enum(KINDS).optional(),
      due: z.string().max(16).optional().describe(`${DUE}; "" clears it`),
      ref: z.union([z.string().max(1000), z.number().int().positive()]).optional().describe(`${REF}; "" clears it`),
    },
  }, (a) => toolRun(() => {
    proseCheck(a.detail, NEED_PROSE_MAX, 'detail')
    const { id, ...patch } = a
    updateNeed(id, patch)
    ctx.acted()
    const n = needsView().items.find((x) => x.id === id) ?? needsView().done.find((x) => x.id === id)
    return n ? line(n) : { id, updated: true }
  }))

  server.registerTool('needs_done', {
    description: 'Mark one of your Needs you rows done by its id, once he answered it or it is handled: it leaves the list (the app keeps it 7 days under Done).',
    inputSchema: { id: z.number().int().positive() },
  }, (a) => toolRun(() => {
    const was = getNeed(a.id)
    const changed = needDone(a.id, 'raven')
    if (changed) ctx.acted()
    return changed ? { id: a.id, done: true, title: was?.title } : `Item ${a.id} was done already.`
  }))
}
