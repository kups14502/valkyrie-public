import { Router } from 'express'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../lib/db.js'

// POST /api/client-crash: what the app could not draw (frontend/src/lib/crashLog.ts), one JSON line
// each in DATA_DIR/client-crash.log (on odin ~/valkyrie/backend/data/client-crash.log). Added after a
// black page in the desktop app on 2026-12-10 that left no trace anywhere: every render crash, uncaught
// error, unhandled rejection, failed lazy chunk and unknown address lands here. Behind requireAuth like
// every /api route. The file rolls to client-crash.log.1 at 5 MB, so it never grows without end.

export const CLIENT_CRASH_LOG = path.join(DATA_DIR, 'client-crash.log')
const MAX_BYTES = 5 * 1024 * 1024
const KINDS = new Set(['render', 'error', 'rejection', 'chunk', 'no-route'])

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null)

const router = Router()

router.post('/client-crash', (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const kind = typeof b.kind === 'string' && KINDS.has(b.kind) ? b.kind : 'error'
  const row = {
    at: new Date().toISOString(),
    clientAt: str(b.at, 40),
    kind,
    message: str(b.message, 2000) ?? 'unknown',
    route: str(b.route, 500),
    version: str(b.version, 40),
    app: str(b.app, 20),
    ui: str(b.ui, 20),
    where: str(b.where, 300),
    size: str(b.size, 20),
    ua: str(b.ua, 300),
    ip: req.socket.remoteAddress ?? null,
    stack: str(b.stack, 8000),
    componentStack: str(b.componentStack, 8000),
  }
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    try { if (statSync(CLIENT_CRASH_LOG).size > MAX_BYTES) renameSync(CLIENT_CRASH_LOG, `${CLIENT_CRASH_LOG}.1`) } catch { /* no file yet */ }
    appendFileSync(CLIENT_CRASH_LOG, `${JSON.stringify(row)}\n`)
    console.warn(`[client-crash] ${row.kind} ${row.version ?? ''} ${row.route ?? ''}: ${row.message.slice(0, 200)}`)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, detail: (e as Error).message })
  }
})

export default router
