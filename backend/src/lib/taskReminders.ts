import { openDb } from './db.js'
import { listTasks, type Task } from './tasksStore.js'
import { pushToAll, type PushPayload, type PushResult } from '../routes/push.js'

// A task with a due TIME pushes to Brendon's devices when that time arrives.
//
// WHY. "Remind me at 10" became a loose task due 2026-12-09T10:00; it showed
// in the 7:30 brief and nothing else happened at 10, so he missed it. This
// sends one Web Push per task per due time through the same pushToAll the
// inbox and Raven use; a tap opens the Tasks page.
//
// Rules:
//   * Only open tasks whose due has a time ('YYYY-MM-DDTHH:mm', New York wall
//     clock). A date-only due never pushes; a done or removed task is not
//     listed, so it never pushes.
//   * At most once per (task, due). The claim row is written BEFORE the push,
//     so a restart mid-send cannot send it twice. Re-dating a task gives it a
//     new due, so it fires again at the new time.
//   * A due is only acted on within CATCHUP_MIN after it passed: covers a
//     restart or a slow tick, and stops a backlog of old overdue tasks all
//     buzzing at once the first time this runs.

const TICK_MS = 30_000
const CATCHUP_MIN = 60
const KEEP_DAYS = 30

const db = openDb('taskReminders', `
  CREATE TABLE IF NOT EXISTS task_pushes (
    key     TEXT PRIMARY KEY,
    text    TEXT NOT NULL,
    firedAt TEXT NOT NULL,
    detail  TEXT
  );
`)

export type Sender = (p: PushPayload) => Promise<PushResult>

/** New York wall clock as 'YYYY-MM-DDTHH:mm', the shape task dues are stored in. */
export function nyWall(now: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now)
  const g = (t: string) => parts.find((p) => p.type === t)!.value
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}`
}

const refKey = (t: Task): string => (t.ref.kind === 'loose'
  ? `loose:${t.ref.id}`
  : `project:${t.ref.projectId}:${t.ref.tabId}:${t.ref.id}`)

/** One pass: push every timed task that has come due and has not been pushed for that due. Returns the keys fired. */
export async function checkDueTasks(now = Date.now(), send: Sender = pushToAll): Promise<string[]> {
  const wall = nyWall(now)
  const floor = nyWall(now - CATCHUP_MIN * 60_000)
  const fired: string[] = []
  for (const t of listTasks({ view: 'open', hideTailnet: false })) {
    if (t.done || !t.due || t.due.length <= 10) continue
    if (t.due > wall || t.due < floor) continue
    const key = `${refKey(t)}@${t.due}`
    const claimed = db.prepare('INSERT OR IGNORE INTO task_pushes (key, text, firedAt) VALUES (?, ?, ?)')
      .run(key, t.text, new Date(now).toISOString()).changes === 1
    if (!claimed) continue
    const time = t.due.slice(11)
    let detail: string
    try {
      const r = await send({
        title: t.project ? `Due ${time} · ${t.project.name}` : `Reminder · ${time}`,
        body: t.text.slice(0, 180),
        tag: `task-${key}`.slice(0, 60),
        url: '/m/tasks',
      })
      detail = r.detail
    } catch (err) {
      detail = `error: ${String((err as Error)?.message ?? err).slice(0, 160)}`
    }
    db.prepare('UPDATE task_pushes SET detail = ? WHERE key = ?').run(detail, key)
    console.log(`[task-push] ${key} "${t.text.slice(0, 60)}" -> ${detail}`)
    fired.push(key)
  }
  db.prepare('DELETE FROM task_pushes WHERE firedAt < ?').run(new Date(now - KEEP_DAYS * 86_400_000).toISOString())
  return fired
}

export function startTaskReminders(send: Sender = pushToAll): () => void {
  let running = false
  const tick = () => {
    if (running) return
    running = true
    checkDueTasks(Date.now(), send)
      .catch((err) => console.error('[task-push] tick failed', err))
      .finally(() => { running = false })
  }
  const first = setTimeout(tick, 5_000)
  const every = setInterval(tick, TICK_MS)
  every.unref()
  console.log('[task-push] timed tasks push at their due time')
  return () => { clearTimeout(first); clearInterval(every) }
}
