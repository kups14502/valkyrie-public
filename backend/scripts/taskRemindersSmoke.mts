/**
 * Task reminder push smoke test (lib/taskReminders.ts, 2026-12-09).
 *
 * Over a scratch data dir with a capturing sender (nothing reaches a device):
 * a timed task pushes once at its due time and not before, a second pass does
 * not repeat it, a fresh process (module reloaded, same data dir, as after a
 * restart) does not repeat it, a done task and a date-only task never push,
 * a long-overdue task does not fire, and re-dating a task fires it again.
 *
 *   T=$(mktemp -d); printf '#!/bin/sh\necho ok\n' > $T/lk; chmod +x $T/lk
 *   VALKYRIE_DATA_DIR=$T LILKUPS_BIN=$T/lk node --import tsx scripts/taskRemindersSmoke.mts
 *
 * With LIVE_WAIT=1 it also adds a task due 2 minutes out, runs the real
 * 30-second ticker and waits for it to fire, then removes the task.
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import type { PushPayload, PushResult } from '../src/routes/push.ts'

const LIVE_DIR = path.join(homedir(), 'valkyrie', 'backend', 'data')
const real = (p: string) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const dataDir = process.env.VALKYRIE_DATA_DIR
if (!dataDir || real(dataDir) === real(LIVE_DIR) || !process.env.LILKUPS_BIN) {
  console.error('taskRemindersSmoke: set VALKYRIE_DATA_DIR to a scratch directory and LILKUPS_BIN to a fake lilkups')
  process.exit(2)
}
process.env.LILKUPS_STORE ||= path.join(dataDir, 'reminders.json')
process.env.PROJECT_AREAS_FILE = path.join(dataDir, 'no-areas.json')
// push.ts must never be configured here: even a stray pushToAll call has no keys
delete process.env.VAPID_PUBLIC_KEY
delete process.env.VAPID_PRIVATE_KEY

const tasks = await import('../src/lib/tasksStore.ts')
const rem = await import('../src/lib/taskReminders.ts')

let pass = 0, fail = 0
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) { pass += 1; console.log('ok  ', name) } else { fail += 1; console.log('FAIL', name, JSON.stringify(got)?.slice(0, 400)) }
}
const sent: PushPayload[] = []
const capture = async (p: PushPayload): Promise<PushResult> => { sent.push(p); return { ok: true, sent: 1, failed: 0, removed: 0, detail: 'captured' } }
const ctx = { actor: 'smoke' } as Parameters<typeof tasks.addTask>[1]

// a fixed instant: 2026-12-09 10:00 New York (EST, UTC-5)
const T10 = Date.parse('2026-12-09T15:00:00Z')
check('nyWall reads New York time', rem.nyWall(T10) === '2026-12-09T10:00', rem.nyWall(T10))

const timed = tasks.addTask({ text: 'Call the eye doctor', due: '2026-12-09T10:00' }, ctx, false)
const done = tasks.addTask({ text: 'Already done', due: '2026-12-09T10:00' }, ctx, false)
tasks.updateTask(done.ref, { done: true }, ctx, false)
tasks.addTask({ text: 'Date only', due: '2026-12-09' }, ctx, false)
tasks.addTask({ text: 'Long overdue', due: '2026-12-08T09:00' }, ctx, false)

let fired = await rem.checkDueTasks(T10 - 60_000, capture)
check('nothing fires a minute early', fired.length === 0 && sent.length === 0, sent)

fired = await rem.checkDueTasks(T10, capture)
check('fires once at the due time, with the task text', fired.length === 1 && sent.length === 1 && sent[0].body === 'Call the eye doctor' && sent[0].url === '/m/tasks', sent)
check('not for the done task, the date-only task or the long-overdue one', !sent.some((p) => /Already done|Date only|Long overdue/.test(p.body)), sent)

fired = await rem.checkDueTasks(T10 + 30_000, capture)
check('the next tick does not send it again', fired.length === 0 && sent.length === 1, sent)

// a restart: a separate node process over the same data dir runs one pass and counts what it would send
const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
  const rem = await import(${JSON.stringify(path.resolve('src/lib/taskReminders.ts'))})
  let n = 0
  await rem.checkDueTasks(${T10 + 90_000}, async () => { n += 1; return { ok: true, sent: 1, failed: 0, removed: 0, detail: 'captured' } })
  console.log('SENT=' + n)`], { env: process.env, encoding: 'utf8' })
check('after a restart (new process) it is not sent twice', /SENT=0/.test(child.stdout), child.stdout + child.stderr)

tasks.updateTask(timed.ref, { due: '2026-12-09T10:05' }, ctx, false)
fired = await rem.checkDueTasks(T10 + 5 * 60_000, capture)
check('re-dated to 10:05, it fires again at 10:05', fired.length === 1 && sent.length === 2, sent)

if (process.env.LIVE_WAIT === '1') {
  const due = rem.nyWall(Date.now() + 2 * 60_000)
  const t = tasks.addTask({ text: 'Smoke: live reminder test', due }, ctx, false)
  console.log(`live: task ${t.ref.kind === 'loose' ? t.ref.id : ''} due ${due} New York; waiting on the real ticker`)
  const before = sent.length
  const stop = rem.startTaskReminders(capture)
  const until = Date.now() + 4 * 60_000
  while (Date.now() < until && !sent.slice(before).some((p) => p.body === 'Smoke: live reminder test')) await new Promise((r) => setTimeout(r, 5_000))
  stop()
  const hit = sent.slice(before).filter((p) => p.body === 'Smoke: live reminder test')
  check(`live: the ticker pushed the 2-minute task once (at ${rem.nyWall(Date.now())})`, hit.length === 1, hit)
  tasks.removeTask(t.ref, ctx, false)
  check('live: test task removed', !tasks.listTasks({ view: 'open', hideTailnet: false }).some((x) => x.text === 'Smoke: live reminder test'))
}

console.log(`\ntaskRemindersSmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
