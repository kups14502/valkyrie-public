/**
 * Raven's schedule smoke test (lib/raven/schedule.ts, lib/raven/backlog.ts, the morning report in lib/raven/run.ts):
 * the settings and their checks, which slot is due when (New York time, both sides of daylight saving), a slot firing
 * once a day, the job caps per wake, the job rules, the backlog's lines (parse, add, mark, a write that lost to
 * another writer), and the 7:30 AM report (a post only when a job shipped, its screenshots attached, never twice).
 *
 * No thor, no tmux, no Claude: the backlog's thor calls are swapped for a fake. Runs on thor or odin over a scratch
 * data dir:
 *   VALKYRIE_DATA_DIR=<scratch> npx tsx scripts/ravenScheduleSmoke.mts
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { Readable } from 'node:stream'

const LIVE_DIR = path.join(homedir(), 'valkyrie', 'backend', 'data')
const real = (p: string) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const dataDir = process.env.VALKYRIE_DATA_DIR
if (!dataDir || real(dataDir) === real(LIVE_DIR) || dataDir.includes('valkyrie/backend/data')) {
  console.error('ravenScheduleSmoke: set VALKYRIE_DATA_DIR to a scratch directory')
  process.exit(2)
}
fs.mkdirSync(dataDir, { recursive: true })
process.env.TAILNET_BIND = '100.64.0.9'
process.env.TAILNET_PORT = '8420'
delete process.env.RAVEN_FILES_URL

const sched = await import('../src/lib/raven/schedule.ts')
const backlog = await import('../src/lib/raven/backlog.ts')
const store = await import('../src/lib/agentsStore.ts')
const files = await import('../src/lib/raven/files.ts')
const run = await import('../src/lib/raven/run.ts')

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) pass += 1
  else { fail += 1; console.log('FAIL', name, JSON.stringify(got)?.slice(0, 700)) }
}
const throws = (fn: () => unknown, re: RegExp): boolean => {
  try { fn() } catch (e) { return re.test((e as Error).message) }
  return false
}

// New York 1:00 AM on a winter night (EST, UTC-5) and a summer one (EDT, UTC-4)
const WINTER = (hh: number, mm = 0, day = 7) => Date.UTC(2026, 11, day, hh + 5, mm)
const SUMMER = (hh: number, mm = 0) => Date.UTC(2026, 6, 1, hh + 4, mm)

// ------------------------------------------------------------ settings ---
{
  const d = sched.ravenSchedule()
  check('settings: the defaults', d.on && d.night === '01:00' && d.watch.join() === '09:00,13:00,18:00' && d.report === '07:30', d)
  check('time: loose input is cleaned', sched.cleanTime('9') === '09:00' && sched.cleanTime(' 21:30 ') === '21:30' && sched.cleanTime('') === ''
    && sched.cleanTime('24:00') === null && sched.cleanTime('7pm') === null, [sched.cleanTime('9'), sched.cleanTime('24:00')])
  let s = sched.setRavenSchedule({ watch: ['18:00', '9', '09:00'] })
  check('settings: watch times sorted, repeats dropped', s.watch.join() === '09:00,18:00', s)
  check('settings: a bad time is refused, nothing changed', throws(() => sched.setRavenSchedule({ night: '25:00' }), /night is a time/)
    && sched.ravenSchedule().night === '01:00')
  check('settings: a bad watch list is refused', throws(() => sched.setRavenSchedule({ watch: ['09:00', 'noon'] }), /every watch time/)
    && throws(() => sched.setRavenSchedule({ watch: '09:00' }), /list/))
  check('settings: on must be a boolean', throws(() => sched.setRavenSchedule({ on: 'yes' }), /true or false/))
  s = sched.setRavenSchedule({ report: '' })
  check('settings: an empty time removes that slot', s.report === '' && !sched.slotsOf(s).some((x) => x.kind === 'report'), sched.slotsOf(s))
  s = sched.setRavenSchedule({ reset: true })
  check('settings: reset gives the defaults back', s.report === '07:30' && s.watch.length === 3, s)
  store.setKv('raven:schedule', '{not json')
  check('settings: a broken stored value reads as the defaults', sched.ravenSchedule().night === '01:00')
  store.setKv('raven:schedule', JSON.stringify({ on: true, night: 'x', watch: ['13:00'], report: '07:30' }))
  check('settings: one broken field falls back alone', sched.ravenSchedule().night === '01:00' && sched.ravenSchedule().watch.join() === '13:00')
  sched.setRavenSchedule({ reset: true })
  check('slots: in time order with their ids', sched.slotsOf(sched.ravenSchedule()).map((x) => x.id).join() === 'night,report,watch-0900,watch-1300,watch-1800')
}

// ------------------------------------------------------------ due slots ---
{
  const s = sched.SCHEDULE_DEFAULT
  const due = (ms: number, fired: Record<string, string> = {}) => sched.dueSlots(s, fired, ms).map((x) => x.id).join()
  check('ET: 1:00 AM in winter', JSON.stringify(sched.etParts(WINTER(1))) === JSON.stringify({ day: '2026-12-07', min: 60 }), sched.etParts(WINTER(1)))
  check('ET: 1:00 AM in summer', JSON.stringify(sched.etParts(SUMMER(1))) === JSON.stringify({ day: '2026-07-01', min: 60 }), sched.etParts(SUMMER(1)))
  check('due: nothing at 12:59 AM', due(WINTER(0, 59)) === '')
  check('due: the night shift at 1:00 AM, winter and summer', due(WINTER(1)) === 'night' && due(SUMMER(1)) === 'night', [due(WINTER(1)), due(SUMMER(1))])
  check('due: still due 2 h late (a restart over it)', due(WINTER(3)) === 'night')
  check('due: not 3 h 1 min late', due(WINTER(4, 1)) === '')
  check('due: not twice the same day', due(WINTER(1, 30), { night: '2026-12-07' }) === '')
  check('due: again the next day', due(WINTER(1, 0, 8), { night: '2026-12-07' }) === 'night')
  check('due: the report at 7:30 AM', due(WINTER(7, 30)) === 'report')
  check('due: the report is still due at 9:00 AM when it never fired (its 150 min grace)', due(WINTER(9)) === 'report,watch-0900', due(WINTER(9)))
  check('due: each day check', due(WINTER(9), { report: '2026-12-07' }) === 'watch-0900' && due(WINTER(13, 5)) === 'watch-1300' && due(WINTER(18)) === 'watch-1800')
  check('due: a watch only 90 min late', due(WINTER(10, 31)) === '' && due(WINTER(10, 30)) === 'watch-0900')
  check('due: nothing when the schedule is off', sched.dueSlots({ ...s, on: false }, {}, WINTER(1)).length === 0)
}

// --------------------------------------------------------------- clock ---
{
  sched.setRavenSchedule({ reset: true })
  store.setKv('raven:schedule-fired', '{}')
  const wakes: unknown[] = []
  const reports: number[] = []
  let now = WINTER(1, 0)
  const h = { wake: (w: unknown) => { wakes.push(w) }, report: (n: number) => { reports.push(n) }, now: () => now }
  sched.scheduleTick(h)
  check('clock: 1:00 AM wakes the night shift with its wake key', wakes.length === 1
    && JSON.stringify(wakes[0]) === JSON.stringify({ wake: 'night@2026-12-07', kind: 'night', at: '01:00', day: '2026-12-07' }), wakes)
  now = WINTER(1, 1)
  sched.scheduleTick(h)
  check('clock: the next tick fires nothing', wakes.length === 1)
  now = WINTER(7, 31)
  sched.scheduleTick(h)
  check('clock: 7:31 AM runs the report', reports.length === 1 && wakes.length === 1)
  now = WINTER(9, 0)
  const thrower = { ...h, wake: () => { throw new Error('boom') } }
  sched.scheduleTick(thrower)
  now = WINTER(9, 1)
  sched.scheduleTick(h)
  check('clock: a wake that threw is not fired again', wakes.length === 1)
  sched.setRavenSchedule({ on: false })
  now = WINTER(1, 0, 8)
  sched.scheduleTick(h)
  check('clock: off fires nothing', wakes.length === 1)
  sched.setRavenSchedule({ on: true })
  sched.scheduleTick(h)
  check('clock: back on, the next night fires', wakes.length === 2 && (wakes[1] as { wake: string }).wake === 'night@2026-12-08', wakes)
}

// ------------------------------------------------------------ job caps ---
{
  const night = { wake: 'night@2026-12-09', kind: 'night' as const, at: '01:00', day: '2026-12-09' }
  const watch = { wake: 'watch-0900@2026-12-09', kind: 'watch' as const, at: '09:00', day: '2026-12-09' }
  check('caps: 2 per night shift, 1 per watch', sched.JOB_CAP.night === 2 && sched.JOB_CAP.watch === 1)
  const n = [sched.takeJob(night, WINTER(1, 0, 9)), sched.takeJob(night, WINTER(1, 0, 9)), sched.takeJob(night, WINTER(1, 0, 9))]
  check('caps: the night shift takes two jobs, then no more', n.join() === 'true,true,false' && sched.jobsLeft(night) === 0, n)
  const w = [sched.takeJob(watch, WINTER(9, 0, 9)), sched.takeJob(watch, WINTER(9, 0, 9))]
  check('caps: a watch takes one', w.join() === 'true,false', w)
  sched.returnJob(night)
  check('caps: a job given back (its pane never opened) can be taken again', sched.jobsLeft(night) === 1 && sched.takeJob(night, WINTER(1, 0, 9)))
  check('caps: another wake has its own count', sched.jobsLeft({ ...night, wake: 'night@2026-12-10', day: '2026-12-10' }) === 2)
  sched.takeJob({ ...night, wake: 'night@2026-12-20', day: '2026-12-20' }, WINTER(1, 0, 20))
  const kept = Object.keys(JSON.parse(store.getKv('raven:schedule-starts') ?? '{}'))
  check('caps: counts older than 3 days are dropped', !kept.includes('night@2026-12-09') && kept.includes('night@2026-12-20'), kept)
  check('caps: the targets are valkyrie and personal only', sched.PROACTIVE_TARGETS.join() === 'valkyrie,personal')
}

// ----------------------------------------------------------- job rules ---
{
  const rules = sched.jobRules({ wake: 'night@2026-12-09', kind: 'night', at: '01:00', day: '2026-12-09' })
  const need = ['own branch', 'Tests must pass', 'Ship it live', 'Never restart valkyrie-api from 4:35 to 4:55 AM ET', 'one-command undo',
    'before and an after screenshot', 'http://100.64.0.9:8420/api/raven/files', 'thor or mimir, never on odin', 'Never spend money',
    'never send anything outward', "never touch his employer's work", 'SHIPPED or NOT SHIPPED']
  check('rules: every rule is in the job prompt', need.every((x) => rules.includes(x)), need.filter((x) => !rules.includes(x)))
  check('rules: one line (a pane takes one line)', !rules.includes('\n'))
  check('rules: a day check names itself', sched.jobRules({ wake: 'w', kind: 'watch', at: '09:00', day: 'd' }).startsWith("Raven's day check"))
  sched.setWatchLabel('lab watch')
  check('rules: by the name a feature gives it', sched.jobRules({ wake: 'w', kind: 'watch', at: '09:00', day: 'd' }).startsWith("Raven's lab watch") && sched.scheduleView().watchLabel === 'lab watch')
  sched.setWatchLabel(undefined)
  check('rules: no name given is the day check again', sched.watchLabel() === 'day check')
  const fu = sched.jobFollowUp('Sessions page fix', 'Check the Desk too.')
  check('rules: the follow-up keeps Raven\'s and adds the log steps', fu.startsWith('Check the Desk too.') && /night_log/.test(fu) && /backlog_mark/.test(fu) && /session_stop/.test(fu), fu)
  check('rules: no em dash anywhere', !/—/.test(rules + fu))
}

// ------------------------------------------------------------- backlog ---
const NOTE = [
  '---', 'title: Backlog', '---', '', '# Raven Backlog', '', 'Up: [[35-Raven]]', '',
  '## Valkyrie visual', '', '- [ ] Desk tabs: show the working dot (added 2026-12-06)', '- [x] Old one (added 2026-12-01) (done 2026-12-02: v0.3.240)', '',
  '## Bugs', '', '- [ ] Sessions page: ended panes linger after a thor restart (added 2026-12-06) (started 2026-12-07 1:04 AM ET, vk-0123456789)', '',
  '## Optimizations', '',
  '## App ideas', '', '- [ ] A tiny app (added 2026-12-06)', '',
].join('\n')
{
  const items = backlog.parseBacklog(NOTE)
  check('backlog: every item, its section and state', items.map((x) => `${x.section}|${x.state}`).join() === 'Valkyrie visual|open,Valkyrie visual|done,Bugs|started,App ideas|open', items)
  check('backlog: the words without the markers', items[0].text === 'Desk tabs: show the working dot' && items[2].started === '2026-12-07 1:04 AM ET, vk-0123456789', items[2])
  check('backlog: ids are stable across markers', backlog.itemId('Desk tabs: show the working dot (added 2026-12-01)') === items[0].id && /^[0-9a-f]{6}$/.test(items[0].id))
  check('backlog: found by id or by words', backlog.findItem(items, items[3].id).text === 'A tiny app' && backlog.findItem(items, 'ended panes').section === 'Bugs')
  check('backlog: an unknown or loose name is refused', throws(() => backlog.findItem(items, 'nothing like it'), /no backlog item/) && throws(() => backlog.findItem(items, 'a'), /matches \d+ items/))
  const secs = backlog.sectionsOf(NOTE)
  check('backlog: the sections are the note\'s headings, in order', secs.join() === 'Valkyrie visual,Bugs,Optimizations,App ideas', secs)
  check('backlog: a section by a word of its heading', backlog.pickSection(secs, 'bug') === 'Bugs' && backlog.pickSection(secs, 'visual') === 'Valkyrie visual'
    && backlog.pickSection(secs, 'optimization') === 'Optimizations' && backlog.pickSection(secs, 'APP IDEAS') === 'App ideas' && backlog.pickSection(secs, 'idea') === 'App ideas')
  check('backlog: an unknown section lists the headings', throws(() => backlog.pickSection(secs, 'music'), /no section "music"\. Sections: Valkyrie visual, Bugs/))
  let t = backlog.addItem(NOTE, 'Optimizations', 'Cache the session board read', '2026-12-07')
  let after = backlog.parseBacklog(t)
  check('backlog: added under its heading, with a blank line first', after.some((x) => x.section === 'Optimizations' && x.text === 'Cache the session board read')
    && t.includes('## Optimizations\n\n- [ ] Cache the session board read (added 2026-12-07)\n\n## App ideas'), t.split('## Optimizations')[1]?.slice(0, 120))
  t = backlog.addItem(t, 'Bugs', 'Second bug', '2026-12-07')
  check('backlog: added after the last item of a section', t.includes('vk-0123456789)\n- [ ] Second bug (added 2026-12-07)\n\n## Optimizations'))
  t = backlog.addItem(t, 'Lab work', 'A new section', '2026-12-07')
  check('backlog: a missing section is made at the end', t.trimEnd().endsWith('## Lab work\n\n- [ ] A new section (added 2026-12-07)'))
  check('backlog: a marker in his words is not read as one', backlog.parseBacklog(backlog.addItem(NOTE, 'Bugs', 'Fix it (started yesterday)', 'd')).find((x) => x.text.startsWith('Fix it'))?.state === 'open')
  const stamp = { day: '2026-12-07', time: '1:05 AM ET' }
  after = backlog.parseBacklog(t)
  const tiny = backlog.findItem(after, 'tiny app')
  t = backlog.markItem(t, tiny, 'started', 'vk-00000000aa', stamp)
  let x = backlog.findItem(backlog.parseBacklog(t), 'tiny app')
  check('backlog: started keeps its id and says when', x.state === 'started' && x.id === tiny.id && x.started === '2026-12-07 1:05 AM ET, vk-00000000aa', x)
  t = backlog.markItem(t, x, 'done', 'shipped in v0.3.251', stamp)
  x = backlog.findItem(backlog.parseBacklog(t), 'tiny app')
  check('backlog: done is checked, with the result, no started marker left', x.state === 'done' && t.includes('- [x] A tiny app (added 2026-12-06) (done 2026-12-07: shipped in v0.3.251)'), x)
  const panes = backlog.findItem(backlog.parseBacklog(t), 'ended panes')
  t = backlog.markItem(t, panes, 'open', 'tests failed on the Desk', stamp)
  x = backlog.findItem(backlog.parseBacklog(t), 'ended panes')
  check('backlog: open again drops the marker and keeps why', x.state === 'open' && t.includes('(not done 2026-12-07: tests failed on the Desk)'), x)
  check('backlog: a stale item line is refused', throws(() => backlog.markItem(NOTE, { ...panes, line: 0 }, 'done', '', stamp), /changed under/))
  check('backlog: CRLF stays CRLF', backlog.addItem(NOTE.replace(/\n/g, '\r\n'), 'Bugs', 'crlf one', 'd').split('\r\n').length > 10 && !/[^\r]\n/.test(backlog.addItem(NOTE.replace(/\n/g, '\r\n'), 'Bugs', 'crlf one', 'd')))

  // the io: a write that lost to another writer reads again and goes again once
  let text = NOTE
  let writes = 0
  let race = true
  backlog.setBacklogIo({
    read: async () => ({ ok: true, text, hash: `h${text.length}` }),
    write: async (next, base) => {
      writes += 1
      if (race) { race = false; text = backlog.addItem(text, 'Bugs', 'written by another', 'd'); return { ok: false, why: 'thor: the backlog changed since it was read', conflict: true } }
      if (base !== `h${text.length}`) return { ok: false, why: 'stale', conflict: true }
      text = next
      return { ok: true }
    },
    copy: async () => null,
  })
  const got = await backlog.changeBacklog((t0) => ({ text: backlog.addItem(t0, 'Bugs', 'mine', 'd'), result: 'done' }))
  const words = backlog.parseBacklog(text).map((i) => i.text)
  check('backlog io: a lost write goes again, both lines kept', got === 'done' && writes === 2 && words.includes('mine') && words.includes('written by another'), { writes, words })
  backlog.setBacklogIo({ read: async () => ({ ok: false, why: 'thor is not answering' }), copy: async () => NOTE })
  const off = await backlog.readBacklog()
  check('backlog io: thor off reads odin\'s copy and says so', off.source === 'copy' && off.items.length === 4 && /nightly copy/.test(off.why ?? ''), off)
  let refused = ''
  try { await backlog.changeBacklog((t0) => ({ text: `${t0}x`, result: 1 })) } catch (e) { refused = (e as Error).message }
  check('backlog io: thor off writes nothing and queues nothing', /not changed\. Nothing is queued/.test(refused), refused)
  backlog.setBacklogIo(null)
}

// ------------------------------------------------------- morning report ---
{
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')
  const shot = await files.saveRavenFile(Readable.from([png]), { name: 'after.png', mime: 'image/png' })
  const fileOf = (id: string) => files.getRavenFile(id)?.file ?? null
  const t0 = WINTER(7, 30, 11)
  store.setKv('raven:night-reported', String(t0 - 86_400_000))
  check('report: nothing logged, nothing to post', sched.morningReport(t0, fileOf) === null)
  sched.addNightLog({ title: 'Tried the Desk tabs', shipped: false, files: [], at: new Date(t0 - 5 * 3_600_000).toISOString() })
  check('report: a job that did not ship is not posted', sched.morningReport(t0, fileOf) === null)
  sched.addNightLog({ title: 'Sessions page: ended panes leave after a thor restart.', shipped: true, version: 'v0.3.251', commit: 'abc1234', undo: 'git revert --no-edit abc1234', files: [shot.id, 'f'.repeat(24)], at: new Date(t0 - 4 * 3_600_000).toISOString() })
  sched.addNightLog({ title: 'Faster board read', shipped: true, files: [], undo: 'git revert --no-edit def5678', at: new Date(t0 - 3 * 3_600_000).toISOString() })
  sched.addNightLog({ title: 'From two days ago', shipped: true, files: [], undo: 'x', at: new Date(t0 - 2 * 86_400_000).toISOString() })
  const r = sched.morningReport(t0, fileOf)
  check('report: one line per shipped job, version, screenshot and undo', r !== null && r.count === 2
    && r.text === 'Shipped overnight (2):\n- Sessions page: ended panes leave after a thor restart (v0.3.251, abc1234). Screenshot: after.png. Undo: `git revert --no-edit abc1234`\n- Faster board read. Undo: `git revert --no-edit def5678`', r?.text)
  check('report: the screenshot that exists is attached, a missing one skipped', r?.files.length === 1 && r.files[0].id === shot.id, r?.files)

  store.setKv('raven:night-reported', String(t0 - 86_400_000))
  const msg = run.postMorningReport(t0)
  check('report: posted in the Raven thread as the night shift, with the picture', msg !== null && msg.channelId === 'raven' && msg.author === 'raven'
    && msg.meta.relay?.from === 'nightshift' && msg.meta.files?.[0]?.id === shot.id && msg.text.startsWith('Shipped overnight (2):'), msg)
  check('report: never twice', run.postMorningReport(t0 + 60_000) === null)
  sched.addNightLog({ title: 'Late one', shipped: true, files: [], undo: 'y', at: new Date(t0 + 120_000).toISOString() })
  check('report: the next morning has only what came after', sched.morningReport(t0 + 86_400_000, fileOf)?.text.includes('Late one') === true
    && !sched.morningReport(t0 + 86_400_000, fileOf)?.text.includes('Faster board read'))
  check('report: no em dash in the post', !/—/.test(msg?.text ?? ''))
}

// ---------------------------------------------------------------- view ---
{
  sched.setRavenSchedule({ reset: true })
  const v = sched.scheduleView(WINTER(2, 0))
  check('view: the next slot after 2 AM is the report', v.next?.kind === 'report' && v.next.label === '7:30 AM ET', v.next)
  check('view: after 6 PM the next is tomorrow\'s night shift', sched.scheduleView(WINTER(19, 0)).next?.label === '1:00 AM ET')
  check('view: caps, targets and the latest jobs first', v.caps.night === 2 && v.targets.join() === 'valkyrie,personal' && v.recent[0]?.title === 'Late one', v)
  sched.setRavenSchedule({ on: false })
  check('view: off has no next', sched.scheduleView(WINTER(2, 0)).next === null)
  sched.setRavenSchedule({ reset: true })
}

console.log(`ravenScheduleSmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
