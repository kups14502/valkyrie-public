/**
 * The pane cap after a thor restart: every thor pane's ssh drops, tmux keeps
 * each one as an ended pane (remain-on-exit), and the Sessions page stops
 * listing the ones whose conversation has its own row. Those ended panes run
 * nothing, so they must never fill MAX_SESSIONS and refuse a new pane or a
 * Recover. Pure: no tmux, no network. Runs on thor or odin:
 *   npx tsx scripts/paneCapSmoke.mts
 */
import assert from 'node:assert/strict'
import { MAX_SESSIONS, runningPanes } from '../src/terminal/tmux.js'

const pane = (dead: boolean) => ({ dead })
const rows = (dead: number, live: number) => [...Array.from({ length: dead }, () => pane(true)), ...Array.from({ length: live }, () => pane(false))]

let n = 0
const check = (name: string, fn: () => void) => {
  fn()
  n += 1
  console.log(`ok  ${name}`)
}

check('no panes: nothing counts', () => assert.equal(runningPanes([]), 0))
check('ended panes after two restarts do not count toward the cap', () => {
  const r = rows(MAX_SESSIONS + 4, 1)
  assert.equal(runningPanes(r), 1)
  assert.ok(runningPanes(r) < MAX_SESSIONS, 'ended panes filled the cap')
})
check('a live pane always counts', () => assert.equal(runningPanes(rows(3, 5)), 5))
check('a full set of live panes still hits the cap', () => assert.ok(runningPanes(rows(0, MAX_SESSIONS)) >= MAX_SESSIONS))

console.log(`paneCapSmoke: ${n} passed`)
