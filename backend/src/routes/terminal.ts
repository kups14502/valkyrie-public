import { Router, type Request } from 'express'
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import ptyModule from 'node-pty'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { requireStrongAuth, authorizeStrongUpgrade, viaCloudflare } from '../middleware/auth.js'
import { isAllowedHost, isAllowedOrigin } from '../middleware/origin.js'
import {
  MAX_SESSIONS, MODES, SESSION_NAME_RE, TARGET_RE, TERM_HOSTS, TMUX_BIN, UUID_RE,
  APP_SCROLL_END, attachArgs, capturePane, createSession, endScroll, ensureServer, findOdinTarget, hasSession, killSession, listSessions,
  odinClaudeReady, odinTargets, paneTakesWheel, remoteLabel, scrollPane, serverUp, sshPresent, tmuxVersion, wheelInput,
  type TermHost, type TermMode, type TermSession,
} from '../terminal/tmux.js'
import { attachRun, createRun, failRun, failRunsForTmux, getProject, linkSession } from '../lib/projectsStore.js'
import { KEY_RE, ProjError, type Ctx, type Project, type Run } from '../lib/projectTypes.js'
import { DESK_PROMPT_MAX, createDeskBrief, noteDeskPane } from '../lib/projectDesk.js'
import { paneOrigins } from '../lib/sessionOrigin.js'
import { paneTranscript } from '../terminal/transcriptFeed.js'
import { resumeProject } from '../terminal/resume.js'
import { paneStateTracker } from '../terminal/paneState.js'
import { boardNow, launchTargets } from './hostLaunch.js'

// The phone terminal. REST here is only bookkeeping — list, open, close; the
// session itself is tmux (see terminal/tmux.ts) holding an SSH client into
// thor, and the bytes ride a websocket. A pane opened with host 'odin' runs its
// program on this box instead (the backup when thor is down); everything after
// the open (list, attach, scroll, kill) treats it like any other pane.
//
// What to open comes from elsewhere: the launch targets from thor's launcher
// agent (GET /hosts/thor/launch-targets, filtered to the ones flagged for the
// phone) and the conversations to resume from the session board
// (GET /hosts/thor/sessions). Transcripts are read for the session view,
// through terminal/transcriptFeed.ts, and once per turn end for the list's
// state (terminal/paneState.ts).
//
// Every route in here is behind requireStrongAuth, NOT the app-wide requireAuth,
// so the media-scoped query token that opens a poster can never open a shell.
// It asks for a real credential: the tailnet, loopback, an app token, or a
// Cloudflare Access JWT.

const router = Router()

router.use('/terminal', requireStrongAuth)

// The label is cosmetic (the chip in the session strip) but it is also the one
// free-text field a client can hand this box, so it is cut to something a
// terminal can print and a tmux option can hold.
function cleanLabel(v: unknown, fallback: string): string {
  const s = typeof v === 'string' ? v : ''
  // eslint-disable-next-line no-control-regex
  const printable = s.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
  return (printable || fallback).slice(0, 60)
}

router.get('/terminal/status', async (_req, res) => {
  const version = await tmuxVersion()
  const ssh = sshPresent()
  res.json({
    ok: Boolean(version) && ssh,
    tmux: version || null,
    ssh,
    remote: remoteLabel(),
    serverUp: serverUp(),
    maxSessions: MAX_SESSIONS,
  })
})

// The backup host's launch targets (odin-targets.json on this box, see
// terminal/tmux.ts). Keys and labels only: the directories never leave here,
// and an open names a key, exactly as a thor open does.
router.get('/terminal/odin-targets', (_req, res) => {
  const { targets, source } = odinTargets()
  const ready = odinClaudeReady()
  res.json({
    host: 'odin',
    ready,
    detail: ready ? null : 'the claude CLI is not installed on odin',
    source,
    targets: targets.map(({ key, label }) => ({ key, label })),
  })
})

// A tailnet-only project answers a Cloudflare request as if it did not exist,
// and a pane opened for one carries the project's name as its label. Through
// Cloudflare that pane keeps its row, since it is still a terminal Brendon can
// attach to, but loses the name and the project id.
const hiddenFrom = (req: Request) => {
  const cf = viaCloudflare(req)
  const seen = new Map<string, boolean>()
  return (projectId: string): boolean => {
    if (!cf || !projectId) return false
    if (!seen.has(projectId)) {
      const p = getProject(projectId)
      seen.set(projectId, !p || p.exposure === 'tailnet')
    }
    return seen.get(projectId) as boolean
  }
}

// The title Claude gave the session and its follow-up line can name the
// project as plainly as the label, so they go with it.
const maskRow = (hidden: (projectId: string) => boolean) => <T extends TermSession & { ask?: string }>(s: T): T =>
  (hidden(s.projectId) ? { ...s, projectId: '', label: s.target || s.name, title: '', ...(s.ask === undefined ? {} : { ask: '' }) } : s)

// Each pane's state (working, asking, idle, shell, dead), its follow-up line
// and since when, for the Desk's tabs (terminal/paneState.ts). Its screen is
// read with a short timeout, its transcript once per turn end, and thor's
// board from the copy this box already keeps.
const paneStates = paneStateTracker({
  capture: (name) => capturePane(name, 2_000),
  transcript: (name) => paneTranscript(name, ''),
  board: boardNow,
  now: () => Date.now(),
})

router.get('/terminal/sessions', async (req, res) => {
  const project = req.query.project
  if (project !== undefined && (typeof project !== 'string' || !TARGET_RE.test(project))) {
    return res.status(400).json({ error: 'project must be a project id' })
  }
  const hidden = hiddenFrom(req)
  if (project !== undefined && hidden(project)) return res.json([])
  try {
    // A project the caller may not see was answered [] above, so filtering on
    // the unmasked id picks the same rows masking first did.
    const all = await listSessions()
    const rows = project === undefined ? all : all.filter((s) => s.projectId === project)
    // Raven's when it started the conversation, or reopened it in this pane (session_recover): the Desk lists both under Raven
    const origin = paneOrigins()
    res.json((await paneStates.annotate(rows)).map(maskRow(hidden)).map((s) => ({ ...s, startedBy: origin(s.name, s.sessionId) })))
  } catch (err) {
    console.error('[terminal] list failed', err)
    res.status(500).json({ error: 'could not list sessions' })
  }
})

// Where a new-project session starts, before it knows its project's folder.
// It can read any folder from there; the project's own sessions run in its folder.
const DESK_TARGET = process.env.PROJECT_DESK_TARGET || 'personal'

router.post('/terminal/sessions', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const mode = String(body.mode ?? 'new') as TermMode
  if (!MODES.includes(mode)) return res.status(400).json({ error: `mode must be one of ${MODES.join(', ')}` })

  // Both are keys, never paths. The project id rides the ssh line to thor; the
  // agent key does not, only the run id minted from it.
  const projectKey = body.project == null ? undefined : String(body.project)
  if (projectKey !== undefined && !TARGET_RE.test(projectKey)) return res.status(400).json({ error: 'project must be a project id' })
  const automation = body.automation == null ? undefined : String(body.automation)
  if (automation !== undefined && (!KEY_RE.test(automation) || !projectKey || mode !== 'new')) {
    return res.status(400).json({ error: 'an agent or workflow run needs a project and mode new' })
  }
  // The rev of the brief the run sheet showed. The run starts from that
  // version or not at all: a session can rewrite the body between Brendon's
  // read and this request, and the run is elevated with no prompts.
  const automationRev = body.automationRev
  if (automation !== undefined && (typeof automationRev !== 'number' || !Number.isInteger(automationRev) || automationRev < 0)) {
    return res.status(400).json({ error: 'an agent or workflow run needs the rev that was shown' })
  }
  // A desk session sets up a project that does not exist yet (lib/projectDesk.ts).
  const desk = body.desk === true
  const prompt = typeof body.prompt === 'string' ? body.prompt : ''
  if (desk && (mode !== 'new' || projectKey !== undefined || automation !== undefined)) {
    return res.status(400).json({ error: 'a new-project session is mode new, with no project or agent' })
  }
  if (prompt.length > DESK_PROMPT_MAX) return res.status(400).json({ error: `the description is longer than ${DESK_PROMPT_MAX} characters` })
  // Where the pane's program runs. Absent is thor, so every older client sends
  // exactly what it always did. Odin is the backup: a new Claude or a shell in
  // one of its own targets, nothing that needs thor's project wiring.
  const host = (body.host == null ? 'thor' : String(body.host)) as TermHost
  if (!TERM_HOSTS.includes(host)) return res.status(400).json({ error: `host must be one of ${TERM_HOSTS.join(', ')}` })
  if (host === 'odin') {
    if (mode === 'resume') return res.status(400).json({ error: 'odin opens new sessions and shells, not resumes' })
    if (projectKey !== undefined || automation !== undefined || desk) {
      return res.status(400).json({ error: 'projects, agent runs and new-project sessions start on thor' })
    }
  }
  const hidden = hiddenFrom(req)
  let project: Project | null = null
  if (projectKey !== undefined) {
    project = getProject(projectKey)
    if (!project || project.status === 'archived' || hidden(project.id)) return res.status(404).json({ error: 'no such project' })
  }

  let target: string | undefined
  let resumeId: string | undefined
  let newId: string | undefined
  let fallback: string

  if (mode === 'resume') {
    resumeId = String(body.sessionId ?? '')
    if (!UUID_RE.test(resumeId)) return res.status(400).json({ error: 'sessionId must be a uuid' })
    fallback = resumeId.slice(0, 8)
    // A project conversation reopened from anywhere but its project page (the
    // Sessions page, the phone's dead-pane reopen, a resume picker, an older
    // app) would otherwise come back with no MCP channel and nothing on screen
    // to say so. Only an unambiguous link counts: a conversation linked to two
    // projects is left alone.
    // (terminal/resume.ts, which Raven's session_recover reopens through too)
    if (!project) project = resumeProject(resumeId, hidden)
  } else {
    // A project session always runs in the project's own folder, whatever the
    // client sent: the pinned relPaths and the session's work are relative to it.
    target = project ? project.targetKey : desk ? DESK_TARGET : String(body.target ?? '')
    if (!TARGET_RE.test(target)) return res.status(400).json({ error: 'target must be a launch-target key' })
    fallback = target
    if (host === 'odin') {
      const t = findOdinTarget(target)
      if (!t) return res.status(400).json({ error: `no odin target named '${target}'` })
      fallback = t.label
    } else if (host === 'thor' && !project && !desk && typeof body.label !== 'string') {
      // the target's own name from thor's launch-targets.json, not its bare key; the key if thor is slow
      fallback = (await launchTargets('thor', 3000))?.find((t) => t.key === target)?.label ?? target
    }
    // The conversation id is minted HERE and handed to claude, rather than read
    // back afterwards. A chip opened on a target could otherwise never name the
    // conversation running in it: the label froze at 'personal' for the life of
    // the terminal, and only closing and reopening it as a resume picked up the
    // real title. Never taken from the request: a client choosing session ids
    // could collide with a conversation that already exists.
    if (mode === 'new') newId = randomUUID()
  }

  const ctx: Ctx = { actor: 'ui', via: 'terminal' }
  try {
    const run: Run | null = project && automation ? createRun(project.id, automation, automationRev as number, ctx) : null
    const deskRun = desk ? createDeskBrief(prompt) : null
    const label = cleanLabel(body.label, run && project ? `${project.name}: ${run.name}` : project ? project.name : desk ? 'new project' : fallback)
    let name: string
    try {
      name = await createSession({
        mode, host, target, resumeId, newId, label,
        cols: Number(body.cols), rows: Number(body.rows),
        projectId: project?.id, runId: run?.id ?? deskRun ?? undefined, desk,
      })
    } catch (err) {
      if (run) failRun(run.id, 'could not start: ' + (err as Error).message)
      throw err
    }
    if (project && mode !== 'shell') {
      // Linked here, at creation, rather than left to thor's SessionStart hook:
      // the page shows the session the moment it opens, and a hook that never
      // fires (an old thor, a launch that dies early) cannot orphan it. The
      // pane is already running, so a failure here is logged, not returned.
      const sid = (newId ?? resumeId) as string
      try {
        linkSession(project.id, {
          sessionId: sid, launchSessionId: sid, tmuxName: name, mode,
          runId: run?.id ?? null, via: mode === 'resume' ? 'resume' : 'launch',
        }, ctx)
        if (run) attachRun(run.id, sid, name)
      } catch (err) {
        console.error('[terminal] project link failed', (err as Error).message)
      }
    }
    if (desk && newId) noteDeskPane(newId, name)
    const row = (await listSessions()).find((s) => s.name === name)
    const session = row ? { ...maskRow(hidden)(row), startedBy: paneOrigins()(row.name, row.sessionId) } : null
    res.status(201).json({ name, session, conversationId: newId ?? resumeId ?? null, runId: run?.id ?? null })
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500
    if (status >= 500) console.error('[terminal] create failed', err)
    // A run whose brief changed since the sheet opened answers 409 with the
    // current rev, which the sheet uses to show the new text.
    res.status(status).json({ error: (err as Error).message, ...(err instanceof ProjError ? err.body : undefined) })
  }
})

// The session view: the pane's conversation as Claude Code wrote it, parsed
// and trimmed here (terminal/transcript.ts, terminal/transcriptFeed.ts). The
// page polls about once a second while it is visible. No cursor answers the
// newest entries; a cursor answers what was appended since, or the newest
// entries with reset when the pane is on another transcript now (/clear) or
// the conversation was rewound (Esc Esc, /rewind), so what the page holds is
// off the live branch. Read-only: the pane is never attached to, typed into
// or resized from here.
router.get('/terminal/sessions/:name/transcript', async (req, res) => {
  const name = String(req.params.name)
  if (!SESSION_NAME_RE.test(name)) return res.status(400).json({ error: 'not a session name' })
  const after = typeof req.query.after === 'string' ? req.query.after.slice(0, 128) : ''
  try {
    const page = await paneTranscript(name, after)
    if (!page) return res.status(404).json({ error: 'no such session' })
    res.set('Cache-Control', 'no-store').json(page)
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500
    if (status === 500) console.error('[terminal] transcript failed', err)
    res.status(status).json({ error: (err as Error).message })
  }
})

router.post('/terminal/sessions/:name/kill', async (req, res) => {
  const name = String(req.params.name)
  if (!SESSION_NAME_RE.test(name)) return res.status(400).json({ error: 'not a session name' })
  const killed = await killSession(name)
  // A run stopped from here never gets to call run_report, and would sit at
  // 'running' on the page forever.
  if (killed) {
    try {
      failRunsForTmux(name, 'stopped before it reported')
    } catch (err) {
      console.error('[terminal] could not close runs for', name, (err as Error).message)
    }
  }
  // 404 is a pane that is not there (dead and gone, or never was): closed either way, so the page clears it
  res.status(killed ? 200 : 404).json({ killed, gone: true, ...(killed ? {} : { error: 'no such terminal: it had already closed' }) })
})

export default router

// -------------------------------------------------------------- websocket ----

const WS_PATH = '/ws/terminal'
// Cloudflare drops an idle websocket at 100s, and a session left sitting on a
// prompt sends nothing at all, so the keepalive has to come from us.
const PING_MS = 25_000
const MAX_PAYLOAD = 1 << 20

// Called for every http server the app listens on. Both of them matter: the
// loopback one behind cloudflared, and the tailnet one the phone actually uses
// when it is on the tailnet.
export function attachTerminalWs(server: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD })
  server.on('upgrade', (req, socket, head) => {
    void onUpgrade(wss, req, socket as Duplex, head)
  })
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

async function onUpgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  let url: URL
  try {
    url = new URL(req.url ?? '', 'http://localhost')
  } catch {
    return refuse(socket, 400, 'Bad Request')
  }
  // Nothing else on this server upgrades, so an unknown path is a caller
  // mistake worth answering rather than a socket left hanging for a handler
  // that does not exist.
  if (url.pathname !== WS_PATH) return refuse(socket, 404, 'Not Found')

  // The CORS layer never sees an upgrade, and a browser lets any page open a
  // websocket to any host. Native clients send no Origin and are unaffected.
  const origin = req.headers.origin
  if (!isAllowedHost(req) || (origin && !isAllowedOrigin(origin, req))) return refuse(socket, 403, 'Forbidden')

  if (!(await authorizeStrongUpgrade(req))) return refuse(socket, 401, 'Unauthorized')

  const name = url.searchParams.get('s') ?? ''
  if (!SESSION_NAME_RE.test(name)) return refuse(socket, 400, 'Bad Request')

  await ensureServer()
  if (!(await hasSession(name))) return refuse(socket, 404, 'Not Found')

  const cols = clampInt(url.searchParams.get('cols'), 20, 400, 80)
  const rows = clampInt(url.searchParams.get('rows'), 8, 200, 24)

  wss.handleUpgrade(req, socket, head, (ws) => bridge(ws, name, cols, rows))
}

function clampInt(v: string | null, lo: number, hi: number, dflt: number): number {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, n))
}

type ClientMsg =
  | { t: 'i'; d: string }
  | { t: 'r'; cols: number; rows: number }
  // Swipe-to-scroll. The client sends a line delta, never a key: what moves
  // the view is a tmux copy-mode command (scrollPane) or, for a fullscreen
  // Claude, wheel reports this side types for it (wheelInput).
  | { t: 's'; lines: number }
  | { t: 'se' }
  // "are you still there". A phone that comes back from the background cannot
  // tell a working socket from one the network dropped while it slept: the
  // readyState is OPEN either way, and a half-open socket looks exactly like a
  // session with nothing to say. This is the client asking for proof, and the
  // 'hb' below is the proof.
  | { t: 'p' }

function bridge(ws: WebSocket, name: string, cols: number, rows: number): void {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v
  // The pty's TERM is what tmux negotiates against; what runs INSIDE the pane
  // gets tmux's own default-terminal (see the conf), not this.
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'

  let pty: ReturnType<typeof ptyModule.spawn>
  try {
    pty = ptyModule.spawn(TMUX_BIN, attachArgs(name), {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: homedir(),
      env,
    })
  } catch (err) {
    console.error('[terminal] attach failed', err)
    try { ws.send(JSON.stringify({ t: 'err', d: 'could not attach' })) } catch { /* already gone */ }
    ws.close(1011, 'attach failed')
    return
  }

  // Output goes out as binary and control messages as text, so the client can
  // tell them apart by frame type instead of sniffing a prefix out of the
  // terminal stream (where any byte is legal payload).
  pty.onData((d) => {
    if (ws.readyState !== ws.OPEN) return
    ws.send(Buffer.from(d, 'utf8'), { binary: true })
  })

  pty.onExit(({ exitCode }) => {
    try { ws.send(JSON.stringify({ t: 'detached', code: exitCode })) } catch { /* already gone */ }
    ws.close(1000, 'detached')
  })

  // A websocket ping is invisible to a browser: the reply is handled by the
  // socket itself and no JavaScript ever sees it, so a page cannot use one to
  // decide whether its connection still works. This says the same thing in a
  // frame the page can read.
  const beat = () => {
    if (ws.readyState !== ws.OPEN) return
    try { ws.send(JSON.stringify({ t: 'hb' })) } catch { /* already gone */ }
  }

  // Copy-mode belongs to the PANE, not to this socket, so it outlives the
  // client that entered it. A phone that swiped, then dropped its connection,
  // came back to a pane still in copy-mode: frozen on old output, with every
  // keystroke read as a copy-mode command. Reloading the page did not help,
  // because the mode was never on this side. Every attach therefore starts live.
  void endScroll(name)

  // Scrolling puts the pane in copy-mode, where keys are copy-mode commands
  // rather than input, so a keystroke has to leave it first. That exit is an
  // async tmux call, so everything the client sends is serialized through one
  // chain: a keystroke must never overtake the cancel that makes it mean what
  // the user typed. One microtask per keystroke, at phone typing speed.
  //
  // A fullscreen Claude scrolls its own view instead, which a keystroke does
  // not bring back by itself, so leaving sends its jump-to-bottom. Which of
  // the two the last scroll moved is only known once it has run, and the
  // leave runs after it in the same chain, so it reads the answer then.
  let scrolled = false
  let scrolledApp = false
  let chain: Promise<unknown> = Promise.resolve()
  const run = (fn: () => unknown) => { chain = chain.then(fn).catch(() => {}) }
  const leaveCopy = () => {
    if (!scrolled) return
    scrolled = false
    run(async () => {
      if (scrolledApp) pty.write(APP_SCROLL_END)
      else await endScroll(name)
    })
  }

  // Where a wheel report lands, kept in step with the client's size.
  let size = { cols, rows }
  // One tmux call per second at most, not one per wheel notch.
  let wheelCheckedAt = 0
  let wheelApp = false
  const takesWheel = async () => {
    if (Date.now() - wheelCheckedAt > 1_000) {
      wheelApp = await paneTakesWheel(name)
      wheelCheckedAt = Date.now()
    }
    return wheelApp
  }

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return
    let msg: ClientMsg
    try { msg = JSON.parse(String(raw)) as ClientMsg } catch { return }
    if (msg.t === 'i' && typeof msg.d === 'string') {
      leaveCopy()
      const d = msg.d
      run(() => { pty.write(d) })
      return
    }
    if (msg.t === 's') {
      const lines = Number(msg.lines)
      if (!Number.isFinite(lines) || lines === 0) return
      scrolled = true
      run(async () => {
        scrolledApp = await takesWheel()
        if (scrolledApp) pty.write(wheelInput(lines, size.cols, size.rows))
        else await scrollPane(name, lines)
      })
      return
    }
    if (msg.t === 'se') {
      leaveCopy()
      return
    }
    if (msg.t === 'p') {
      beat()
      return
    }
    if (msg.t === 'r') {
      const c = clampInt(String(msg.cols), 20, 400, cols)
      const r = clampInt(String(msg.rows), 8, 200, rows)
      size = { cols: c, rows: r }
      try { pty.resize(c, r) } catch { /* pty already gone */ }
    }
  })

  const ping = setInterval(() => {
    if (ws.readyState !== ws.OPEN) return
    ws.ping()
    beat()
  }, PING_MS)

  ws.on('close', () => {
    clearInterval(ping)
    // Kills the attach client only. tmux treats a lost client as a detach, so
    // the session and everything running in it carry on.
    try { pty.kill() } catch { /* already exited */ }
  })

  ws.on('error', (err) => console.warn('[terminal] ws error', (err as Error).message))
}
