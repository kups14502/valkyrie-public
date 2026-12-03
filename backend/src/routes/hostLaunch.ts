import { randomBytes } from 'node:crypto'
import express, { Router } from 'express'
import { Agent, fetch as undiciFetch } from 'undici'
import { sessionArea } from '../lib/projectAreas.js'
import { originOf, ravenStartedIds } from '../lib/sessionOrigin.js'

// Proxy to thor's session launcher agent.
//
// This is the only route in Valkyrie that causes something to be executed on
// another machine, so it is deliberately thin and deliberately dumb: it forwards
// a session id and nothing else. The cwd is resolved on thor from its own local
// state, never from anything a client sends here. That means a caller who fully
// controls this endpoint can only reopen a Claude session in a directory that
// already had one, which is a much smaller surface than "run a command on thor".
//
// requireAuth still applies (index.ts mounts this behind it), but note that
// middleware trusts any tailnet peer without a credential. That is acceptable for
// the read-only routes; for this one the launcher enforces its own bearer token
// on the thor side, which is a credential the tailnet alone does not grant.
const router = Router()

const LAUNCHER_HOST = process.env.THOR_LAUNCHER_HOST || '100.118.7.57'
const LAUNCHER_PORT = Number(process.env.THOR_LAUNCHER_PORT || 8766)
const LAUNCHER_TOKEN = process.env.THOR_LAUNCHER_TOKEN || ''
const BASE = `http://${LAUNCHER_HOST}:${LAUNCHER_PORT}`

// Which machines Valkyrie will address. EVERYTHING RUNS ON THOR: it is always
// on, it holds the work, and its sessions are reachable from anywhere through
// the in-page terminal. mimir was wired up as a second host on 2026-09-10 and
// taken back out the same day, because a laptop on another network is off
// exactly when you would want to reach it and a transcript never leaves the
// machine that wrote it, so a session there is work that can hide.
//
// The plumbing stays host-addressed rather than re-hardcoded, since that is
// what lets a row's resume, stop and done follow the machine it belongs to. A
// second host is opt-in: name it in LAUNCHER_HOSTS and give it
// <HOST>_LAUNCHER_HOST and <HOST>_LAUNCHER_TOKEN. With none named, this is a
// one-entry table and /session-board is thor's list.
type Launcher = { host: string; port: number; token: string; env: string }

const LAUNCHERS: Record<string, Launcher> = {
  thor: { host: LAUNCHER_HOST, port: LAUNCHER_PORT, token: LAUNCHER_TOKEN, env: 'THOR_LAUNCHER_TOKEN' },
}

for (const name of (process.env.LAUNCHER_HOSTS || '').split(',').map((h) => h.trim().toLowerCase())) {
  if (!name || name === 'thor') continue
  const prefix = name.toUpperCase()
  const host = process.env[`${prefix}_LAUNCHER_HOST`]
  if (!host) {
    console.error(`[hosts] ${name} is in LAUNCHER_HOSTS but ${prefix}_LAUNCHER_HOST is not set, skipping it`)
    continue
  }
  LAUNCHERS[name] = {
    host,
    port: Number(process.env[`${prefix}_LAUNCHER_PORT`] || 8766),
    token: process.env[`${prefix}_LAUNCHER_TOKEN`] || '',
    env: `${prefix}_LAUNCHER_TOKEN`,
  }
}
// The in-page terminal is a tmux pane SSHing into thor (terminal/tmux.ts), so
// only thor can host one today. Every other host opens on its own screen.
const PAGE_HOSTS = new Set((process.env.TERMINAL_HOSTS || 'thor').split(',').map((h) => h.trim()).filter(Boolean))

// thor is on the tailnet, not the internet: a slow reply means it is asleep or
// gone, not that it needs longer.
const TIMEOUT_MS = 8_000
// Except for an action. thor's agent serves one request at a time, so a stop or
// a launch waits behind whatever runs ahead of it, then takes its own time: on
// 2026-12-03, a disk-bound thor took 37 s for one Kill-Session.ps1, and a
// launch queued behind Raven's stops took longer than 8 s. Both still happened
// on thor after this side gave up, so the page called a stop and an open that
// had worked failures. Under Cloudflare's 100 s, with room to answer.
const ACTION_TIMEOUT_MS = Number(process.env.THOR_ACTION_TIMEOUT_MS || 60_000)
// Restoring a whole desk opens tabs serially with a deliberate pause between
// them, so that call legitimately takes longer.
const RESTORE_TIMEOUT_MS = 60_000

const agent = new Agent({ connect: { timeout: 3_000 } })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type LauncherResult = { status: number; body: unknown }

/** The host took longer than the leash: it can still be doing what was asked. */
class LauncherTimeout extends Error {}

const noAnswer = (timeoutMs: number) => new LauncherTimeout(`no answer in ${Math.round(timeoutMs / 1000)} s`)

async function callLauncher(path: string, init: { method: string; body?: unknown }, timeoutMs = TIMEOUT_MS): Promise<LauncherResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const r = await undiciFetch(`${BASE}${path}`, {
      method: init.method,
      signal: controller.signal,
      dispatcher: agent,
      headers: {
        Authorization: `Bearer ${LAUNCHER_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    let body: unknown = null
    try { body = await r.json() } catch { body = null }
    return { status: r.status, body }
  } catch (err) {
    throw controller.signal.aborted ? noAnswer(timeoutMs) : err
  } finally {
    clearTimeout(timer)
  }
}

// Resolve a :host param to its launcher, or answer for itself. 404 for a name
// with no launcher, 501 when the token is missing, so the frontend can tell
// "no such machine" from "that machine needs setting up".
function resolveLauncher(req: import('express').Request, res: import('express').Response): Launcher | null {
  const name = String(req.params.host ?? '')
  const launcher = LAUNCHERS[name]
  if (!launcher) {
    res.status(404).json({ error: `no launcher for ${name}` })
    return null
  }
  if (!launcher.token) {
    res.status(501).json({ error: 'launcher not configured', detail: `${launcher.env} is not set on the api host` })
    return null
  }
  return launcher
}

// Same call, aimed at a named host rather than the thor constants.
async function callHostLauncher(
  launcher: Launcher,
  path: string,
  init: { method: string; body?: unknown },
  timeoutMs = TIMEOUT_MS,
): Promise<LauncherResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const r = await undiciFetch(`http://${launcher.host}:${launcher.port}${path}`, {
      method: init.method,
      signal: controller.signal,
      dispatcher: agent,
      headers: {
        Authorization: `Bearer ${launcher.token}`,
        'Content-Type': 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    let body: unknown = null
    try { body = await r.json() } catch { body = null }
    return { status: r.status, body }
  } catch (err) {
    throw controller.signal.aborted ? noAnswer(timeoutMs) : err
  } finally {
    clearTimeout(timer)
  }
}

// An action the host did not answer in time: 504 and slow, because it can still
// land on the host (the page waits for it rather than calling it failed). 502 is
// a host that could not be reached at all.
function actionFailed(res: import('express').Response, host: string, err: unknown) {
  if (err instanceof LauncherTimeout) return res.status(504).json({ error: `${host} is slow to answer`, detail: err.message, slow: true })
  return res.status(502).json({ error: `${host} is not answering`, detail: (err as Error).message })
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ----------------------------------------------------------------- stops ----
// thor's agent runs a stop in the background when asked (POST /stop with async,
// Stop-SessionJob.ps1, since 2026-12-03) and answers 202 at once, so a slow kill
// no longer holds every request behind it. stopOn polls GET /stop-status for the
// answer, which thor gives by what it shows afterwards: no live Claude is
// stopped. An agent without it answers the stop itself, as before.
const STOP_POLL_MS = 1_000

async function stopOn(launcher: Launcher, sessionId: string, timeoutMs = ACTION_TIMEOUT_MS): Promise<LauncherResult> {
  const until = Date.now() + timeoutMs
  const r = await callHostLauncher(launcher, '/stop', { method: 'POST', body: { sessionId, async: true } }, timeoutMs)
  if (r.status !== 202) return r
  for (;;) {
    await sleep(STOP_POLL_MS)
    const left = until - Date.now()
    if (left <= 0) throw noAnswer(timeoutMs)
    let s: LauncherResult
    try {
      s = await callHostLauncher(launcher, `/stop-status?sessionId=${sessionId}`, { method: 'GET' }, Math.min(left, TIMEOUT_MS))
    } catch {
      // the agent restarting or busy for a moment: the job goes on there, so ask again
      continue
    }
    const j = (s.body ?? {}) as { state?: unknown; detail?: unknown }
    const detail = typeof j.detail === 'string' && j.detail ? j.detail : null
    if (s.status !== 200 || j.state === 'running') continue
    if (j.state === 'stopped') return { status: 200, body: { ok: true, detail: 'stopped' } }
    if (j.state === 'none') return { status: 404, body: { ok: false, detail: detail ?? 'no live process for that session' } }
    return { status: 500, body: { ok: false, detail: detail ?? 'could not stop the session' } }
  }
}

// Brendon's actions first. Raven's stops and launches go to thor one at a time,
// and none starts while one of his is on its way: on 2026-12-03 his launch
// waited behind Raven's twelve stops and failed. One already running on thor
// still finishes first (thor does one launch at a time, and one elevated kill).
let hisActions = 0
let ravenChain: Promise<unknown> = Promise.resolve()

async function his<T>(fn: () => Promise<T>): Promise<T> {
  hisActions++
  try {
    return await fn()
  } finally {
    hisActions--
  }
}

function ravens<T>(fn: () => Promise<T>): Promise<T> {
  const run = ravenChain.then(async () => {
    while (hisActions > 0) await sleep(500)
    return fn()
  })
  ravenChain = run.catch(() => undefined)
  return run
}

// 501 rather than 500 when the token is absent, because the frontend treats
// 404/501 as "launcher not installed" and shows a calm banner instead of an error.
function notConfigured(res: import('express').Response) {
  return res.status(501).json({
    error: 'launcher not configured',
    detail: 'THOR_LAUNCHER_TOKEN is not set on the api host',
  })
}

router.get('/hosts/thor/launcher', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLauncher('/health', { method: 'GET' })
    return res.status(r.status === 200 ? 200 : 502).json({ reachable: r.status === 200, detail: r.body })
  } catch (err) {
    return res.status(502).json({ reachable: false, error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.get('/hosts/thor/desk', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLauncher('/desk', { method: 'GET' })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/capture', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLauncher('/capture', { method: 'POST', body: {} }, 30_000)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/restore-desk', async (req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  const raw = (req.body ?? {}).sessionIds
  let sessionIds: string[] | undefined
  if (raw !== undefined) {
    if (!Array.isArray(raw)) return res.status(400).json({ error: 'sessionIds must be an array' })
    if (raw.length > 40) return res.status(400).json({ error: 'too many sessions' })
    sessionIds = raw.map((x) => String(x))
    const bad = sessionIds.find((s) => !UUID_RE.test(s))
    if (bad) return res.status(400).json({ error: 'every sessionId must be a uuid' })
  }
  try {
    const r = await callLauncher('/restore', { method: 'POST', body: sessionIds ? { sessionIds } : {} }, RESTORE_TIMEOUT_MS)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

// ----------------------------------------------------------- new session ----
// Start a session on thor without remoting in first. The client sends a KEY
// from thor's own list, never a path, so this route cannot widen where the
// launcher may open a terminal: thor resolves the directory locally, exactly as
// it does for resume.

const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

// A row on the board resumes, stops, lists and dispositions on ITS OWN machine.
// These four used to be thor-only, which is why merging mimir into the list had
// to wait: a mimir session id sent to thor resolves to nothing.
router.post('/hosts/:host/launch', async (req, res) => {
  const launcher = resolveLauncher(req, res)
  if (!launcher) return
  const sessionId = String((req.body ?? {}).sessionId ?? '')
  if (!UUID_RE.test(sessionId)) return res.status(400).json({ error: 'sessionId must be a uuid' })
  // Note what is NOT forwarded: any cwd the caller sent. The host resolves it.
  try {
    const r = await his(() => callHostLauncher(launcher, '/launch', { method: 'POST', body: { sessionId } }, ACTION_TIMEOUT_MS))
    return res.status(r.status).json(r.body)
  } catch (err) {
    return actionFailed(res, String(req.params.host), err)
  }
})

router.post('/hosts/:host/stop', async (req, res) => {
  const launcher = resolveLauncher(req, res)
  if (!launcher) return
  const sessionId = String((req.body ?? {}).sessionId ?? '')
  if (!UUID_RE.test(sessionId)) return res.status(400).json({ error: 'sessionId must be a uuid' })
  try {
    const r = await his(() => stopOn(launcher, sessionId))
    return res.status(r.status).json(r.body)
  } catch (err) {
    return actionFailed(res, String(req.params.host), err)
  }
})

router.get('/hosts/:host/sessions', async (req, res) => {
  const launcher = resolveLauncher(req, res)
  if (!launcher) return
  try {
    // Reading transcripts is cached on the host but a cold call still walks the
    // tree, so this gets a longer leash than the other proxies.
    const r = await callHostLauncher(launcher, '/sessions', { method: 'GET' }, 60_000)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: `${req.params.host} is not answering`, detail: (err as Error).message })
  }
})

// One id or a whole checkbox selection. The host rewrites its disposition file
// whole, so the page has to send the batch in one request: twenty parallel
// calls each read the same copy of that file and the last write wins.
router.post('/hosts/:host/sessions/disposition', async (req, res) => {
  const launcher = resolveLauncher(req, res)
  if (!launcher) return
  const body = (req.body ?? {}) as { sessionId?: unknown; sessionIds?: unknown; disposition?: unknown }
  const ids = Array.isArray(body.sessionIds) ? body.sessionIds.map((v) => String(v)) : [String(body.sessionId ?? '')]
  const disposition = String(body.disposition ?? '')
  if (ids.length === 0 || ids.length > 200) return res.status(400).json({ error: 'send 1 to 200 session ids' })
  if (!ids.every((id) => UUID_RE.test(id))) return res.status(400).json({ error: 'sessionId must be a uuid' })
  if (!SESSION_DISPOSITIONS.has(disposition)) return res.status(400).json({ error: 'disposition must be open or done' })
  try {
    // sessionId as well, so a host still running the older agent marks the
    // first row instead of answering 400.
    const r = await callHostLauncher(launcher, '/sessions/disposition', { method: 'POST', body: { sessionId: ids[0], sessionIds: ids, disposition } }, 60_000)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: `${req.params.host} is not answering`, detail: (err as Error).message })
  }
})

// The board's list: thor in full, every other machine only where it is still
// current. Brendon's rule for the second host, in his words: they should show
// up in the list, but not old ones. thor is the desk and keeps its own
// disposition-driven list, where "done" is the only thing that takes a row off.
const MERGE_DAYS = Number(process.env.SESSION_MERGE_DAYS || 7)

type BoardRow = Record<string, unknown> & { host?: string; live?: boolean; lastActivityUtc?: string | null }

router.get('/session-board', async (_req, res) => {
  const names = Object.keys(LAUNCHERS)
  const cutoff = Date.now() - MERGE_DAYS * 86_400_000
  // the conversations Raven started (lib/sessionOrigin.ts): the Desk lists a closed one of those apart from his
  const raven = ravenStartedIds()
  const results = await Promise.all(names.map(async (name) => {
    const launcher = LAUNCHERS[name]
    if (!launcher.token) return { host: name, ok: false, status: 501, rows: [] as BoardRow[], detail: `${launcher.env} is not set on the api host` }
    try {
      const askedAt = Date.now()
      const r = await callHostLauncher(launcher, '/sessions', { method: 'GET' }, 60_000)
      const body = (r.body ?? {}) as { sessions?: unknown }
      if (r.status !== 200 || !Array.isArray(body.sessions)) {
        return { host: name, ok: false, status: r.status, rows: [] as BoardRow[], detail: 'no session list' }
      }
      const rows = (body.sessions as BoardRow[])
        // odin's area table can split one host area into two (lib/projectAreas.ts).
        .map((row) => ({
          ...row, host: name, area: sessionArea(String(row.area ?? ''), typeof row.cwd === 'string' ? row.cwd : null),
          startedBy: originOf(raven, typeof row.sessionId === 'string' ? row.sessionId : ''),
        }))
        // thor is the desk: everything open stays. Elsewhere, recent or running.
        .filter((row) => {
          if (name === 'thor') return true
          if (row.live === true) return true
          const at = row.lastActivityUtc ? Date.parse(String(row.lastActivityUtc)) : NaN
          return Number.isFinite(at) && at >= cutoff
        })
      if (name === 'thor') keepBoard(rows, askedAt)
      return { host: name, ok: true, status: 200, rows, detail: null as string | null }
    } catch (err) {
      return { host: name, ok: false, status: 502, rows: [] as BoardRow[], detail: (err as Error).message }
    }
  }))

  const thor = results.find((r) => r.host === 'thor')
  // thor failing is the list failing: it holds the desk. Another host failing is
  // a note on an otherwise complete list, never an error page.
  if (!thor?.ok) {
    return res.status(thor?.status === 501 ? 501 : 502).json({
      error: 'session list unavailable',
      detail: thor?.detail ?? 'thor is not answering',
    })
  }

  const sessions = results
    .flatMap((r) => r.rows)
    .sort((a, b) => Date.parse(String(b.lastActivityUtc ?? 0)) - Date.parse(String(a.lastActivityUtc ?? 0)))

  res.json({
    version: 1,
    generatedAt: new Date().toISOString(),
    mergeDays: MERGE_DAYS,
    hosts: results.map((r) => ({ host: r.host, ok: r.ok, detail: r.detail })),
    sessions,
  })
})

// Which machines can start a session, and what each one can do. The menu draws
// itself from this rather than assuming thor.
type HostProbe = { at: number; reachable: boolean; detail: string | null }
const PROBE_TTL_MS = 30_000
const probes = new Map<string, HostProbe>()

async function probeHost(name: string, launcher: Launcher): Promise<HostProbe> {
  const held = probes.get(name)
  if (held && Date.now() - held.at < PROBE_TTL_MS) return held
  let probe: HostProbe
  try {
    const r = await callHostLauncher(launcher, '/health', { method: 'GET' }, 3_000)
    probe = r.status === 200
      ? { at: Date.now(), reachable: true, detail: null }
      : { at: Date.now(), reachable: false, detail: `agent answered ${r.status}` }
  } catch (err) {
    probe = { at: Date.now(), reachable: false, detail: (err as Error).message }
  }
  probes.set(name, probe)
  return probe
}

router.get('/session-hosts', async (_req, res) => {
  const hosts = await Promise.all(Object.keys(LAUNCHERS).map(async (name) => {
    const launcher = LAUNCHERS[name]
    if (!launcher.token) {
      return {
        host: name,
        configured: false,
        reachable: false,
        canLaunch: false,
        canPage: PAGE_HOSTS.has(name),
        detail: `${launcher.env} is not set on the api host`,
      }
    }
    const probe = await probeHost(name, launcher)
    return {
      host: name,
      configured: true,
      reachable: probe.reachable,
      canLaunch: probe.reachable,
      canPage: PAGE_HOSTS.has(name),
      detail: probe.detail,
    }
  }))
  res.json({ hosts })
})

export type LaunchTargetInfo = { key: string; label: string; exists: boolean; phone: boolean; project: boolean }

// thor's launch targets as its agent lists them (Raven's main terminals are
// the phone ones that are not project targets). null when thor cannot say.
export async function launchTargets(host = 'thor', timeoutMs = 10_000): Promise<LaunchTargetInfo[] | null> {
  const launcher = LAUNCHERS[host]
  if (!launcher?.token) return null
  try {
    const r = await callHostLauncher(launcher, '/launch-targets', { method: 'GET' }, timeoutMs)
    const targets = (r.body as { targets?: unknown } | null)?.targets
    if (r.status !== 200 || !Array.isArray(targets)) return null
    return targets.map((raw) => {
      const t = (raw ?? {}) as Record<string, unknown>
      const key = String(t.key ?? '')
      return { key, label: typeof t.label === 'string' && t.label ? t.label : key, exists: t.exists !== false, phone: t.phone === true, project: t.project === true }
    }).filter((t) => TARGET_RE.test(t.key))
  } catch {
    return null
  }
}

// The keys thor will launch a session in, for a session creating a project:
// a project on a key thor does not have could never start a session. null
// when thor cannot say, so a sleeping thor does not block the create.
export async function launchTargetKeys(host = 'thor'): Promise<string[] | null> {
  return (await launchTargets(host))?.map((t) => t.key) ?? null
}

// thor's session board rows, as GET /session-board has them for thor (area
// mapped the same way). null when thor cannot say.
export async function boardSessions(timeoutMs = 60_000): Promise<BoardRow[] | null> {
  const launcher = LAUNCHERS.thor
  if (!launcher.token) return null
  try {
    const askedAt = Date.now()
    const r = await callHostLauncher(launcher, '/sessions', { method: 'GET' }, timeoutMs)
    const body = (r.body ?? {}) as { sessions?: unknown }
    if (r.status !== 200 || !Array.isArray(body.sessions)) return null
    const rows = (body.sessions as BoardRow[]).map((row) => ({ ...row, host: 'thor', area: sessionArea(String(row.area ?? ''), typeof row.cwd === 'string' ? row.cwd : null) }))
    keepBoard(rows, askedAt)
    return rows
  } catch {
    return null
  }
}

/**
 * Marks sessions done on a host's board, as the Desk's checkbox does: a done
 * row leaves the closed list and Recover all. false when the host cannot say.
 */
export async function markSessionsDone(ids: string[], host = 'thor'): Promise<boolean> {
  const launcher = LAUNCHERS[host]
  const list = ids.filter((id) => UUID_RE.test(id))
  if (!launcher?.token || !list.length) return false
  try {
    const r = await callHostLauncher(launcher, '/sessions/disposition', { method: 'POST', body: { sessionId: list[0], sessionIds: list, disposition: 'done' } }, 15_000)
    return r.status === 200
  } catch {
    return false
  }
}

/**
 * Ends a conversation's Claude on its machine, background shells and monitors first (thor's Kill-Session.ps1),
 * the same call as the board's stop. 'stopped', 'none' when nothing runs it there, 'failed' when the host cannot say.
 * An SSH-opened session is killed elevated through a scheduled task, which can take about 12 s, and 40 s on a busy thor.
 */
export async function stopSessionOnHost(sessionId: string, host = 'thor'): Promise<'stopped' | 'none' | 'failed'> {
  const launcher = LAUNCHERS[host]
  if (!launcher?.token || !UUID_RE.test(sessionId)) return 'failed'
  try {
    const r = await ravens(() => stopOn(launcher, sessionId))
    return r.status === 200 ? 'stopped' : r.status === 404 ? 'none' : 'failed'
  } catch {
    return 'failed'
  }
}

export type ScreenLaunch = { ok: true; already: boolean } | { ok: false; slow: boolean; detail: string }

/**
 * Raven's open of a session in a window on thor's screen, the way his Sessions tab's "On thor's screen" opens one
 * (POST /launch), after any action of his. already: thor says it runs (a window, or a pane here). slow: no answer
 * in time, and the window can still open.
 */
export async function launchOnScreen(sessionId: string, host = 'thor'): Promise<ScreenLaunch> {
  const launcher = LAUNCHERS[host]
  if (!launcher?.token) return { ok: false, slow: false, detail: `${host} has no launcher set up on the api host` }
  if (!UUID_RE.test(sessionId)) return { ok: false, slow: false, detail: 'not a conversation id' }
  try {
    const r = await ravens(() => callHostLauncher(launcher, '/launch', { method: 'POST', body: { sessionId } }, ACTION_TIMEOUT_MS))
    const b = (r.body ?? {}) as { detail?: unknown; error?: unknown }
    if (r.status === 200) return { ok: true, already: false }
    if (r.status === 409) return { ok: true, already: true }
    const said = typeof b.detail === 'string' && b.detail ? b.detail : typeof b.error === 'string' && b.error ? b.error : `${host} answered ${r.status}`
    return { ok: false, slow: r.status === 503, detail: said }
  } catch (err) {
    return { ok: false, slow: err instanceof LauncherTimeout, detail: (err as Error).message }
  }
}

/**
 * Raven's hands on thor (the launcher agent's /hands/* routes, Raven-Hands.ps1): console screens and typing for
 * Claude windows, screenshots, clicks, keys, dialog buttons. null when thor has no launcher or does not answer.
 */
export async function thorHands(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 25_000): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const launcher = LAUNCHERS.thor
  if (!launcher?.token || !/^\/[a-z/]+$/.test(path)) return null
  try {
    const r = await callHostLauncher(launcher, `/hands${path}`, { method, body }, timeoutMs)
    return { status: r.status, body: (r.body && typeof r.body === 'object' ? r.body : {}) as Record<string, unknown> }
  } catch {
    return null
  }
}

// One copy of thor's board rows for this whole box. Every read of thor's
// /sessions here refreshes it: GET /session-board, which the Sessions screens
// poll, and boardSessions (Raven's tools). boardNow answers from the copy at
// once and never waits on thor. It asks thor itself, in the background and one
// read at a time, only when nothing has refreshed the copy for 20 s, or once
// when a pane's turn ended after the copy was read (a permission prompt shows
// up as a turn end, and the old copy cannot know about it). So it adds no
// poller of its own. A copy older than a minute is "unknown": a thor that
// stopped answering has nobody waiting on it.
const BOARD_FRESH_MS = 20_000
const BOARD_KEEP_MS = 60_000
export type BoardCopy = { at: number; rows: BoardRow[] }
let boardCopy: BoardCopy | null = null
let boardLoad: Promise<unknown> | null = null
let boardAskedAt = 0

// `at` is when the read started: what thor said can be no newer than that. Two
// reads that land out of order keep the newer one.
function keepBoard(rows: BoardRow[], at: number): void {
  if (!boardCopy || at >= boardCopy.at) boardCopy = { at, rows }
}

/**
 * thor's board rows as last read, with when that read started, or null when no
 * read in the last minute worked. Never waits. `after`: a turn ended then; a
 * copy read before it is stale, so one fresh read starts.
 */
export function boardNow(after = 0): BoardCopy | null {
  const now = Date.now()
  const at = boardCopy?.at ?? 0
  const stale = now - at > BOARD_FRESH_MS && now - boardAskedAt > BOARD_FRESH_MS
  const behind = after > at && after > boardAskedAt && now - after <= BOARD_KEEP_MS
  if ((stale || behind) && !boardLoad) {
    boardAskedAt = now
    boardLoad = boardSessions(20_000).finally(() => { boardLoad = null })
  }
  return boardCopy && now - at <= BOARD_KEEP_MS ? boardCopy : null
}

router.get('/hosts/:host/launch-targets', async (req, res) => {
  const name = String(req.params.host ?? '')
  const launcher = LAUNCHERS[name]
  if (!launcher) return res.status(404).json({ error: `no launcher for ${name}` })
  if (!launcher.token) {
    return res.status(501).json({ error: 'launcher not configured', detail: `${launcher.env} is not set on the api host` })
  }
  try {
    const r = await callHostLauncher(launcher, '/launch-targets', { method: 'GET' })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: `${name} is not answering`, detail: (err as Error).message })
  }
})

router.post('/hosts/:host/launch-new', async (req, res) => {
  const name = String(req.params.host ?? '')
  const launcher = LAUNCHERS[name]
  if (!launcher) return res.status(404).json({ error: `no launcher for ${name}` })
  if (!launcher.token) {
    return res.status(501).json({ error: 'launcher not configured', detail: `${launcher.env} is not set on the api host` })
  }
  const target = String((req.body ?? {}).target ?? '')
  if (!TARGET_RE.test(target)) return res.status(400).json({ error: 'target must be a launch-target key' })
  try {
    const r = await his(() => callHostLauncher(launcher, '/launch-new', { method: 'POST', body: { target } }, ACTION_TIMEOUT_MS))
    return res.status(r.status).json(r.body)
  } catch (err) {
    return actionFailed(res, name, err)
  }
})

// -------------------------------------------------------------- desk RGB ----
// thor's desk lighting: the same two actions as its "Relight Thor" and "Dark
// Thor" desktop buttons, plus screen sync on and off (the desk and the bulbs
// follow thor's main monitor; routes/screenSync.ts has the bulbs' side). Same rule as the launch routes above: the client sends
// a MODE from a fixed list, never a task name, and thor maps it to a scheduled
// task out of its own local table.

const RGB_MODES = new Set(['relight', 'dark', 'screen', 'screen-off'])

router.get('/hosts/thor/rgb', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLauncher('/rgb', { method: 'GET' })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/rgb', async (req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  const mode = String((req.body ?? {}).mode ?? '')
  if (!RGB_MODES.has(mode)) return res.status(400).json({ error: 'mode must be relight, dark, screen or screen-off' })
  // The reply comes back as soon as the task is STARTED. A relight runs two
  // full OpenRGB cycles and takes about 45 seconds, so the page polls the
  // status route instead of holding a request open for it.
  try {
    const r = await callLauncher('/rgb', { method: 'POST', body: { mode } })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

// ---------------------------------------------------------------- hotkeys ----
// Dashboard > Hotkeys (the iPad under the main monitor): thor's keyboard actions
// as buttons. Same rule as the routes above: the client sends an action ID from
// a fixed list, never a key, and thorkeys.ahk runs it out of its own table
// (Start-LauncherAgent.ps1, POST /hotkey).

const HOTKEY_IDS = new Set([
  'mic', 'discordmute', 'discorddeafen', 'claude1', 'claude2', 'claude3', 'dim', 'shot', 'clip',
  'play', 'prev', 'next', 'output', 'voldown', 'volup', 'volmute', 'mode', 'vr', 'lock',
])

// The hotkeys lane (Start-LauncherAgent.ps1 -Lane hotkeys, thor task Thor-HotkeysLane): a
// second copy of the agent serving only these routes, under /lane/ on the agent's own port
// (http.sys hands it the longer prefix). The main copy handles one request at a time and its
// /sessions, /desk and /threads take seconds, so a tap queued behind them; through the lane it
// answers in ~20 ms. While the lane is down the main copy answers /lane/* itself.
const callLane = (path: string, init: { method: string; body?: unknown }) => callLauncher(`/lane${path}`, init)

router.get('/hosts/thor/hotkeys', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLane('/hotkeys', { method: 'GET' })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/hotkey', async (req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  const id = String((req.body ?? {}).id ?? '')
  if (!HOTKEY_IDS.has(id)) return res.status(400).json({ error: 'unknown hotkey' })
  try {
    const r = await callLane('/hotkey', { method: 'POST', body: { id } })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

// The soundboard keys on the same page: clips mixed into thor's mic. The client
// names a clip from the list thor sent, never a path; thor checks it again.
const CLIP_NAME_RE = /^[\w .()'&+-]{1,80}$/

router.get('/hosts/thor/soundboard', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLane('/soundboard', { method: 'GET' })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/soundboard/play', async (req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  const name = String((req.body ?? {}).name ?? '')
  if (!CLIP_NAME_RE.test(name)) return res.status(400).json({ error: 'clip name not allowed' })
  try {
    const r = await callLane('/soundboard/play', { method: 'POST', body: { name } })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/soundboard/stop', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLane('/soundboard/stop', { method: 'POST', body: {} })
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

// ---------------------------------------------------------------- uploads ----
// Photos and videos from the phone into C:\Thor\uploads, so a Claude session on
// thor can read them by path. The page sends a file in 8 MB chunks
// (frontend/src/lib/upload.ts) and thor appends them (Receive-UploadChunk in
// Start-LauncherAgent.ps1). Same rule as the launch routes: the client names a
// FILE, never a folder. thor picks the folder and cuts the name down again.
//
// Each chunk is buffered here before it goes on, on purpose. The agent serves
// one request at a time, and the slow leg is the phone's uplink: streaming it
// through would hold the session list and every launch for as long as a
// cellular upload takes. Buffered, thor spends well under a second per chunk.

const UPLOAD_ID_RE = /^[0-9a-f]{32}$/
const UPLOAD_CHUNK_MAX = 8 * 1024 * 1024
const UPLOAD_MAX = 8 * 1024 ** 3

router.post(
  '/hosts/thor/upload',
  express.raw({ type: () => true, limit: UPLOAD_CHUNK_MAX + 64 * 1024 }),
  async (req, res) => {
    if (!LAUNCHER_TOKEN) return notConfigured(res)
    const id = String(req.query.id ?? '')
    const name = String(req.query.name ?? '')
    const offset = Number(req.query.offset)
    const total = Number(req.query.total)
    const chunk = Buffer.isBuffer(req.body) ? req.body : null
    if (!UPLOAD_ID_RE.test(id)) return res.status(400).json({ error: 'id must be 32 hex characters' })
    if (!name || name.length > 255) return res.status(400).json({ error: 'name is required' })
    if (!Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'bad offset' })
    if (!Number.isSafeInteger(total) || total <= 0 || total > UPLOAD_MAX) return res.status(400).json({ error: 'bad total' })
    if (!chunk || chunk.length === 0) return res.status(400).json({ error: 'empty chunk' })
    const qs = new URLSearchParams({ id, name, offset: String(offset), total: String(total) })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60_000)
    try {
      const r = await undiciFetch(`${BASE}/upload?${qs}`, {
        method: 'POST',
        signal: controller.signal,
        dispatcher: agent,
        headers: { Authorization: `Bearer ${LAUNCHER_TOKEN}`, 'Content-Type': 'application/octet-stream' },
        body: chunk,
      })
      let body: unknown = null
      try { body = await r.json() } catch { body = null }
      return res.status(r.status).json(body)
    } catch (err) {
      return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
    } finally {
      clearTimeout(timer)
    }
  },
)

// The same upload from inside the API (Raven hands a DM attachment to a
// session on thor): the chunks the page would send, and the path thor saved
// it under. Throws with thor's own words when it refuses the file.
//
// thor's agent answers one request at a time, and its repair task restarts it
// when /health is slow, so a chunk can time out or arrive cut short while it
// is busy or coming back (2026-11-20, 2:03 PM ET: "chunk arrived short", then
// a restart, and the screenshot never reached the session). A chunk that fails
// that way is sent again, for about a minute and a half, from wherever thor
// says its copy stands: the half file stays on thor's disk across a restart.
const UPLOAD_RETRY_MS = [1_500, 3_000, 6_000, 12_000, 20_000, 30_000]
const UPLOAD_CHUNK_TIMEOUT_MS = Number(process.env.THOR_UPLOAD_CHUNK_TIMEOUT_MS || 60_000)
const UPLOAD_RETRY_SCALE = Number(process.env.THOR_UPLOAD_RETRY_SCALE || 1)

type ChunkAnswer = { status: number; body: Record<string, unknown> | null } | { error: string }

async function sendChunk(qs: URLSearchParams, chunk: Buffer): Promise<ChunkAnswer> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPLOAD_CHUNK_TIMEOUT_MS)
  try {
    const r = await undiciFetch(`${BASE}/upload?${qs}`, {
      method: 'POST',
      signal: controller.signal,
      dispatcher: agent,
      headers: { Authorization: `Bearer ${LAUNCHER_TOKEN}`, 'Content-Type': 'application/octet-stream' },
      body: chunk,
    })
    let body: Record<string, unknown> | null = null
    try { body = (await r.json()) as Record<string, unknown> } catch { body = null }
    return { status: r.status, body }
  } catch (err) {
    return { error: controller.signal.aborted ? `no answer in ${Math.round(UPLOAD_CHUNK_TIMEOUT_MS / 1000)} s` : (err as Error).message }
  } finally {
    clearTimeout(timer)
  }
}

/** A failed chunk worth sending again: no answer, thor busy or restarting, a cut-short chunk, an offset thor disagrees with. */
function chunkRetryable(a: ChunkAnswer): boolean {
  if ('error' in a) return true
  if (a.status === 409 || a.status === 408 || a.status === 429) return true
  if (a.status === 400) return /arrived short/i.test(String(a.body?.error ?? ''))
  return a.status >= 500 && a.status !== 507
}

export async function uploadToThor(name: string, data: Buffer): Promise<{ path: string; name: string; size: number }> {
  if (!LAUNCHER_TOKEN) throw new Error('THOR_LAUNCHER_TOKEN is not set on the api host')
  if (!data.length || data.length > UPLOAD_MAX) throw new Error('the file is empty or too large for thor')
  const id = randomBytes(16).toString('hex')
  let offset = 0
  let fails = 0
  for (;;) {
    const chunk = data.subarray(offset, offset + UPLOAD_CHUNK_MAX)
    const qs = new URLSearchParams({ id, name: name.slice(0, 255), offset: String(offset), total: String(data.length) })
    const a = await sendChunk(qs, chunk)
    if (!('error' in a) && a.status === 200 && a.body) {
      if (a.body.done === true && typeof a.body.path === 'string') {
        return { path: a.body.path, name: String(a.body.name ?? name), size: Number(a.body.size) || data.length }
      }
      const received = Number(a.body.received)
      if (!Number.isSafeInteger(received) || received <= offset || received > data.length) throw new Error('thor did not take the chunk')
      offset = received
      fails = 0
      continue
    }
    if (!chunkRetryable(a) || fails >= UPLOAD_RETRY_MS.length) {
      if ('error' in a) throw new Error(`thor is not answering (${a.error})`)
      throw new Error(String(a.body?.error ?? `thor answered ${a.status}`))
    }
    const why = 'error' in a ? a.error : `${a.status} ${String(a.body?.error ?? '')}`.trim()
    console.warn(`[upload] ${name} to thor: ${why}; sending again from ${offset} (try ${fails + 2})`)
    await new Promise((r) => setTimeout(r, UPLOAD_RETRY_MS[fails] * UPLOAD_RETRY_SCALE))
    fails++
    // thor says where its half file stands (a 409, or the 400 that put it back); resume from there
    const said = 'error' in a ? NaN : Number(a.body?.received)
    if (Number.isSafeInteger(said) && said >= 0 && said <= data.length) offset = said
  }
}

// --------------------------------------------------------------- sessions ----
// The list the page draws: real sessions, newest first, one row per session.
//
// This replaces the thread grouping. Threads existed to tame 455 rows, but 92%
// of those were the Obsidian hook's summariser runs; filtered out, only 265 are
// real. Grouping also had to guess which session a folder meant, and guessed
// wrong: it resumed a hook run and showed its own JSON prompt as the
// conversation. One row per session leaves nothing to guess.

const SESSION_DISPOSITIONS = new Set(['open', 'done'])

// ---------------------------------------------------------------- threads ----
// A thread is the unit above a session: the folder, with every session that ran
// in it. 455 sessions in a week is unreadable; 29 threads is a list. Disposition
// (active / parked / done) is the part no process state can tell you, because
// "closed" is a fact and "done" is a decision.
//
// Labels for client threads default to the business root. If one carries a real
// name it is because Brendon typed it, having decided it was safe to publish.

const THREAD_ID_RE = /^[0-9a-f]{6,32}$/
const DISPOSITIONS = new Set(['active', 'parked', 'done'])

router.get('/hosts/thor/threads', async (_req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  try {
    const r = await callLauncher('/threads', { method: 'GET' }, 30_000)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/threads/disposition', async (req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  const threadId = String((req.body ?? {}).threadId ?? '')
  const disposition = String((req.body ?? {}).disposition ?? '')
  if (!THREAD_ID_RE.test(threadId)) return res.status(400).json({ error: 'threadId must be hex' })
  if (!DISPOSITIONS.has(disposition)) return res.status(400).json({ error: 'disposition must be active, parked or done' })
  try {
    const r = await callLauncher('/threads/disposition', { method: 'POST', body: { threadId, disposition } }, 30_000)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

router.post('/hosts/thor/threads/label', async (req, res) => {
  if (!LAUNCHER_TOKEN) return notConfigured(res)
  const threadId = String((req.body ?? {}).threadId ?? '')
  const label = String((req.body ?? {}).label ?? '')
  if (!THREAD_ID_RE.test(threadId)) return res.status(400).json({ error: 'threadId must be hex' })
  if (label.length > 60) return res.status(400).json({ error: 'label too long' })
  // eslint-disable-next-line no-control-regex
  if (/[\x00-]/.test(label)) return res.status(400).json({ error: 'label has control characters' })
  try {
    const r = await callLauncher('/threads/label', { method: 'POST', body: { threadId, label } }, 30_000)
    return res.status(r.status).json(r.body)
  } catch (err) {
    return res.status(502).json({ error: 'thor is not answering', detail: (err as Error).message })
  }
})

export default router
