import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getRavenFile } from '../files.js'
import { addItem, BACKLOG_NOTE, changeBacklog, findItem, markItem, pickSection, readBacklog, sectionsOf } from '../backlog.js'
import { addNightLog, clock12, etParts, jobsLeft, PROACTIVE_TARGETS, ravenSchedule } from '../schedule.js'
import type { RavenToolCtx } from '../types.js'
import { clip, RavenToolError, toolRun } from './util.js'

// The night shift's tools (lib/raven/schedule.ts, lib/raven/backlog.ts): the backlog Raven picks jobs from, and the
// record of what a job shipped, which the 7:30 AM ET report reads. They change only Raven's own note and log, so they
// run in any run: a job's answer that reports it shipped wakes Raven without Brendon.

const stampNow = () => {
  const { day, min } = etParts(Date.now())
  return { day, time: `${clock12(`${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`)} ET` }
}

const FILE_ID = /^[a-f0-9]{24}$/

export function registerNightTools(server: McpServer, ctx: RavenToolCtx): void {
  server.registerTool('backlog', {
    description: `Your backlog (${BACKLOG_NOTE} in his vault): the work your night shift and day checks pick jobs from. `
      + 'Lists the items with their id, section and state (open, started, done), in the order of its sections, the first the one he most '
      + 'wants. all: true lists done ones too. '
      + (ctx.scheduled ? `This scheduled run may start ${jobsLeft(ctx.scheduled)} more job(s) with session_start. ` : ''),
    inputSchema: { all: z.boolean().optional() },
  }, (a) => toolRun(async () => {
    const b = await readBacklog()
    const items = b.items.filter((x) => a.all || x.state !== 'done')
    return {
      sections: [...new Set(b.items.map((x) => x.section))],
      items: items.map((x) => ({ id: x.id, section: x.section, text: x.text, state: x.state, ...(x.started ? { started: x.started } : {}) })),
      open: b.items.filter((x) => x.state === 'open').length,
      ...(b.source === 'copy' ? { source: b.why } : {}),
      ...(ctx.scheduled ? { jobsLeft: jobsLeft(ctx.scheduled), targets: PROACTIVE_TARGETS } : {}),
    }
  }))

  server.registerTool('backlog_add', {
    description: `Add an item to your backlog (${BACKLOG_NOTE}). section: one of its headings, or a word of one (backlog lists them: `
      + 'visual, bugs, optimizations, the lab, app ideas). text: one line a session can act on: what, where, and how to tell it is done. '
      + 'Never work for his employer: the backlog is his own apps and Valkyrie with its features. Use it when he names something for later, '
      + 'or a job finds work it left.',
    inputSchema: { section: z.string().min(2).max(60), text: z.string().min(8).max(400) },
  }, (a) => toolRun(async () => {
    const words = a.text.trim()
    const { day } = etParts(Date.now())
    let heading = ''
    const r = await changeBacklog((text, items) => {
      heading = pickSection(sectionsOf(text), a.section)
      const id = items.find((x) => x.text.toLowerCase() === words.toLowerCase())?.id
      if (id) return { text, result: { added: false, id, note: 'that item is in the backlog already' } }
      const next = addItem(text, heading, words, day)
      return { text: next, result: { added: true, id: '', note: '' } }
    })
    ctx.acted()
    if (!r.added) return { added: false, id: r.id, note: r.note }
    const b = await readBacklog()
    const hit = b.items.find((x) => x.text.toLowerCase() === words.toLowerCase())
    return { added: true, id: hit?.id, section: heading }
  }))

  server.registerTool('backlog_mark', {
    description: 'Change one backlog item: started (when a job takes it: note the session or pane), done (it shipped: note the version or '
      + 'commit), open (the job failed or stopped: note why, so the next shift knows), dropped (not worth doing: note why). item: its id or a '
      + 'part of its words.',
    inputSchema: { item: z.string().min(1).max(200), mark: z.enum(['started', 'done', 'open', 'dropped']), note: z.string().max(300).optional() },
  }, (a) => toolRun(async () => {
    const stamp = stampNow()
    const r = await changeBacklog((text, items) => {
      const it = findItem(items, a.item)
      if (a.mark === 'started' && it.state === 'started') throw new RavenToolError(`${it.id} is started already (${it.started}): pick another item`)
      if ((a.mark === 'started' || a.mark === 'done') && it.state === 'done') throw new RavenToolError(`${it.id} is done already`)
      return { text: markItem(text, it, a.mark, a.note ?? '', stamp), result: { id: it.id, text: it.text } }
    })
    ctx.acted()
    return { id: r.id, item: clip(r.text, 120), mark: a.mark }
  }))

  server.registerTool('night_log', {
    description: 'Record what a job you started on your own did, once it reports: what changed (one line he reads in the morning), shipped '
      + '(true only when it is live and its tests passed), version or commit, undo (the one command that puts it back), and its screenshot '
      + 'file ids (the job uploads them and gives the ids). The 7:30 AM ET report posts every shipped one since the last report, with its '
      + 'screenshots and undo; a job that did not ship is kept for the record and not posted.',
    inputSchema: {
      title: z.string().min(4).max(200), shipped: z.boolean(), version: z.string().max(40).optional(), commit: z.string().max(40).optional(),
      undo: z.string().max(300).optional(), files: z.array(z.string().max(40)).max(6).optional(), session: z.string().max(120).optional(),
      note: z.string().max(400).optional(),
    },
  }, (a) => toolRun(async () => {
    const files = (a.files ?? []).map((f) => f.trim()).filter(Boolean)
    const bad = files.filter((f) => !FILE_ID.test(f) || !getRavenFile(f))
    if (bad.length) throw new RavenToolError(`no screenshot with id ${bad.join(', ')}: the job uploads each with POST /api/raven/files and gives the id it answers`)
    if (a.shipped && !a.undo?.trim()) throw new RavenToolError('a shipped job needs its undo command: ask the job for it before you log it')
    const e = addNightLog({
      title: a.title.trim(), shipped: a.shipped, version: a.version?.trim() || undefined, commit: a.commit?.trim() || undefined,
      undo: a.undo?.trim() || undefined, files, session: a.session?.trim() || undefined, note: a.note?.trim() || undefined,
    })
    ctx.acted()
    const s = ravenSchedule()
    return {
      logged: true, at: e.at, shipped: e.shipped,
      note: e.shipped ? (s.on && s.report ? `in the ${clock12(s.report)} ET report` : 'the morning report is off, so nothing posts it') : 'kept for the record, not posted',
    }
  }))
}

