import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  addNeed, getNeed, NEED_DETAIL_MAX, NEED_TITLE_MAX, needAreas, needDone, needsPromptLines, needsView, updateNeed, type NeedView,
} from '../needs.js'
import { RAVEN_NEED_KINDS, type RavenNeedKind, type RavenToolCtx } from '../types.js'
import { ago, dueLabel, toolRun } from './util.js'

// Needs you (lib/raven/needs.ts): the list beside Raven's thread of what waits on Brendon. Raven keeps its own rows
// with these tools: a "send it", a yes or no or a purchase answer it asked him for, a time a client confirmed. They
// run in any run, a relay's too (a client's confirmation comes in through an agent), and never reach anyone else.

const KINDS = RAVEN_NEED_KINDS as [RavenNeedKind, ...RavenNeedKind[]]
const DUE = 'New York time: YYYY-MM-DD, or YYYY-MM-DDTHH:mm for a time (2026-12-03T14:30)'
const REF = 'what a tap opens: a message # in your thread (the one that asks him), an app path (/m/...) or an https:// link'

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
      + 'the same area answers its id instead of a second row. Proposal cards waiting on him, feature asks and tickets that need him are on the list '
      + 'by themselves: never add those.',
    inputSchema: {
      title: z.string().min(3).max(NEED_TITLE_MAX),
      detail: z.string().max(NEED_DETAIL_MAX).optional(),
      area: z.string().min(2).max(40),
      kind: z.enum(KINDS),
      due: z.string().max(16).optional().describe(DUE),
      ref: z.union([z.string().max(1000), z.number().int().positive()]).optional().describe(REF),
    },
  }, (a) => toolRun(() => {
    const r = addNeed({ title: a.title, detail: a.detail, area: a.area, kind: a.kind, due: a.due, ref: a.ref })
    if (r.added) {
      ctx.acted()
      return { id: r.id, added: true }
    }
    if (r.why === 'proposal') return { added: false, listed: r.key, note: 'that message carries a proposal card that waits on him: the card is on the list by itself' }
    return { id: r.id, added: false, note: 'already open with that title in that area' }
  }))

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
    description: 'Change one of your Needs you rows by its id: any of title, detail, area, kind, due, ref. An empty string clears detail, due or ref.',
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
