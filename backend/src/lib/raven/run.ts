import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  addEvent, addMessage, AgentError, BRENDON_TEXT_MAX, bump, claimEvents, endRun, failStaleRuns, getAgent, getKv, listAgents, listMessages,
  nowIso, openEvents, pendingProposals, runsSince, setKv, startRun, trackerCounts,
  type AgentEvent, type Message, type Ref,
} from '../agentsStore.js'
import { ClaudeCliError, nyNowLine, runClaude, type CliRun } from '../claudeCli.js'
import { etLabel, isPaused, mentionsIn, takeNotice, wake as wakeAgent } from '../agents.js'
import { onBriefWritten } from '../brief.js'
import { listInbox } from '../inboxStore.js'
import { listTasks, nyToday } from '../tasksStore.js'
import { workConf } from '../workConfig.js'
import { setRavenNoticeHandler, setRavenPoster, setRavenWaker, type NoticeOpts } from './hooks.js'
import { ensureRavenChannel } from './channel.js'
import { liveKey, liveTag, replaceLive, SOURCE_RE } from './notices.js'
import { threadAuthor } from './history.js'
import { messageProposalIds, proposalsOf } from './proposalRead.js'
import { ravenBrief } from './brief.js'
import { getRavenFile, humanSize, pruneRavenFiles, ravenFilesFor } from './files.js'
import {
  effortFor, effortRefused, errorText, fallbackFor, isEffortError, isUnknownModelError, markBadModel, modelFor, modelLabel, wantedModel,
} from './models.js'
import { chooseRoute, needsRouter, ravenSettings, type Route } from './settings.js'
import { chatgptLabel, chatgptPick, chooseEngine, codexErrorLine, isModelRefusal, markChatgptRefused, runCodex } from './engine.js'
import { ravenPush } from './push.js'
import { startNotifyWatcher } from './notify.js'
import {
  clock12, JOB_CAP, markReported, morningReport, NO_RESTART_ET, PROACTIVE_TARGETS, setWatchLabel, startRavenSchedule, watchLabel, type ScheduledWake,
} from './schedule.js'
import { needsSnapshot, ravenSnapshot, startRavenTools } from './tools/index.js'
import { noteRavenTurn, startVaultMemory, vaultContext, wakingText } from './vaultMemory.js'
import {
  RAVEN_CHANNEL, RAVEN_ID, RAVEN_NAME, type RavenEffort, type RavenEngine, type RavenMeta, type RavenNotice, type RavenSessionCopy, type RavenTier, type RavenToolCtx, type RavenToolGroup,
} from './types.js'

// Raven's run loop: Brendon's one assistant, a single thread (#raven) in
// Valkyrie Messages. Like a work agent (lib/agents.ts) Raven is not a process:
// a message wakes it, one headless Claude Code run on odin reads what woke it
// and acts through the tools on POST /api/raven-mcp (routes/ravenMcp.ts), and
// its final answer is posted as its reply.
//
// Raven has its own queue (never behind the agents): one run at a time, and
// whatever arrives during a run is handled by the next run together. Its
// state lives in agents.sqlite: kv keys (status, notebook), the events table
// (agentId 'raven'), the runs table, and the messages of channel 'raven'.

export type RavenStatus = 'idle' | 'routing' | 'working' | 'error'
export type RavenRunState = {
  status: RavenStatus; statusNote: string; tier: RavenTier | null; model: string | null; effort: RavenEffort | null; lastRunAt: string | null
}
/** What a feature gives Raven (featureTypes.ts `raven`), handed over by index.ts. */
export type RavenFeature = {
  id: string; tools?: RavenToolGroup; status?: () => string | Promise<string>
  /** what Raven's day check looks at for this feature (lib/raven/schedule.ts): the check's name, and its orders in the prompt */
  watch?: { label?: string; check: string }
}

const HOURLY_CAP = Number(process.env.RAVEN_HOURLY_CAP || 60)
const DAILY_CAP = Number(process.env.RAVEN_DAILY_CAP || 400)
// A run Brendon did not start (what a session wrote, an agent's answer) stops short of the caps, so the last runs of
// the hour and the day are always his. What waits meanwhile is read with the next run.
const BG_HOURLY_CAP = Number(process.env.RAVEN_BG_HOURLY_CAP || Math.max(1, HOURLY_CAP - 15))
const BG_DAILY_CAP = Number(process.env.RAVEN_BG_DAILY_CAP || Math.max(1, DAILY_CAP - 60))
const RUN_TIMEOUT_MS = Number(process.env.RAVEN_RUN_TIMEOUT_MS || 10 * 60_000)
const MCP_URL = process.env.RAVEN_MCP_URL || `http://127.0.0.1:${process.env.PORT || 3001}/api/raven-mcp`
/** The smoke test shrinks every wake delay; production runs at 1. */
const DELAY_SCALE = Number(process.env.RAVEN_DELAY_SCALE || 1)
const BRENDON_DELAY = 500
// a session's mid-turn lines wait a little so several sessions' batches make one run
const WAKE_DELAYS: Record<string, number> = { agent_reply: 5_000, session_reply: 2_000, session_progress: 30_000 }
const HISTORY = 40
const STALE_EVENT_MS = 6 * 3_600_000
/** The built-in tools a run gets beside the raven tools: research on the web, nothing that touches odin. */
export const RAVEN_BUILTIN = 'WebSearch,WebFetch'
const DISALLOWED = 'Bash,Edit,Write,Read,Glob,Grep,NotebookEdit,Task,TodoWrite'

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** The longest message Brendon can send Raven: a long paste (an email chain, a log, a document) fits. */
export const RAVEN_TEXT_MAX = BRENDON_TEXT_MAX
/**
 * His message in a tool result or the Stop hook (a follow-up taken in mid-run) stops here: the CLI keeps a tool
 * result to about 25,000 tokens. The rest is one thread_read away.
 */
const NEWS_TEXT_MAX = 20_000
/** Past this the prompt goes to the CLI on stdin: Linux refuses one command-line argument past 128 KB. */
const ARG_PROMPT_MAX = 100_000

// -------------------------------------------------------------- state ----

const STATE_KEY = 'raven:state'
const NOTEBOOK_KEY = 'raven:notebook'
const IDLE: RavenRunState = { status: 'idle', statusNote: '', tier: null, model: null, effort: null, lastRunAt: null }

export function ravenState(): RavenRunState {
  try {
    return { ...IDLE, ...(JSON.parse(getKv(STATE_KEY) ?? '{}') as Partial<RavenRunState>) }
  } catch {
    return { ...IDLE }
  }
}

function setState(patch: Partial<RavenRunState>): void {
  setKv(STATE_KEY, JSON.stringify({ ...ravenState(), ...patch }))
  bump()
}

export const ravenNotebook = (): string => getKv(NOTEBOOK_KEY) ?? ''
export function setRavenNotebook(text: string): void {
  setKv(NOTEBOOK_KEY, text.slice(0, 20_000))
  bump()
}

let started = false
let features: RavenFeature[] = []
export const ravenStarted = () => started
export const ravenFeatures = (): RavenFeature[] => features

export { ensureRavenChannel }

// ------------------------------------------------------------ posting ----

/** A message from Raven in the thread. push buzzes the phone (20 s throttle unless force). */
export function ravenMessage(text: string, opts: { refs?: Ref[]; meta?: RavenMeta; push?: boolean; force?: boolean; notify?: boolean; title?: string } = {}): Message {
  const msg = addMessage({ channelId: RAVEN_CHANNEL, author: RAVEN_ID, text, refs: opts.refs, meta: opts.meta, notify: opts.notify })
  if (opts.push) ravenPush(opts.title ?? opts.meta?.relay?.label ?? RAVEN_NAME, text, { force: opts.force })
  return msg
}

const SOURCES = ['app', 'quick', 'siri', 'hotkey', 'api'] as const
type Source = (typeof SOURCES)[number]
export const isSource = (v: unknown): v is Source => SOURCES.includes(v as Source)

/**
 * A message from Brendon in the thread. It wakes Raven (half a second), and
 * any agent he names with @id as well.
 */
export function brendonToRaven(input: { text?: unknown; files?: unknown; source?: unknown }): Message {
  const body = typeof input.text === 'string' ? input.text.trim() : ''
  const ids = Array.isArray(input.files) ? input.files.filter((x): x is string => typeof x === 'string').slice(0, 10) : []
  const files = ravenFilesFor(ids)
  if (files.length !== ids.length) throw new AgentError(400, 'an attached file is missing; attach it again')
  if (!body && !files.length) throw new AgentError(400, 'empty message')
  if (body.length > RAVEN_TEXT_MAX) throw new AgentError(400, `keep a message under ${RAVEN_TEXT_MAX.toLocaleString('en-US')} characters`)
  const source: Source = isSource(input.source) ? input.source : 'app'
  ensureRavenChannel()
  const mentions = body ? mentionsIn(body).filter((m) => m !== 'brendon') : []
  const meta: RavenMeta = {}
  if (files.length) meta.files = files
  if (source !== 'app') meta.source = source
  const msg = addMessage({ channelId: RAVEN_CHANNEL, author: 'brendon', text: body, mentions, meta })
  // whole: the run's prompt shows all of it (a paste he wants read is the point of the message)
  addEvent(RAVEN_ID, 'message', {
    messageId: msg.id, from: 'brendon', text: body, source,
    files: files.map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size })),
  }, 0)
  wake(BRENDON_DELAY)
  for (const id of mentions) {
    const a = getAgent(id)
    if (!a?.enabled) continue
    addEvent(id, 'message', { channelId: RAVEN_CHANNEL, messageId: msg.id, from: 'brendon', text: clip(body, 4000) }, 0)
    wakeAgent(id, 6_000, 'message from Brendon')
  }
  return msg
}

// ------------------------------------------------------------ notices ----
// A line from outside a run: an odin process over POST /api/raven/notify,
// a feature through notifyRaven(). A repeat (same source and tag) within 30
// minutes of the last one posted is dropped. warn and alert push. A notice a
// feature agent takes (lib/agents.ts takeNotice) wakes that agent instead,
// and the agent tells Brendon itself; direct (that agent's own fallback)
// skips both steps. A notice with a live key (a count, an open incident)
// clears the older open one with that key (lib/raven/notices.ts).

const NOTICE_FOLD_MS = 30 * 60_000
const noticeSeen = new Map<string, number>()

export function postNotice(n: RavenNotice, opts: NoticeOpts = {}): { posted: boolean; message: Message | null; handedTo?: string } {
  const source = String(n?.source ?? '').trim().toLowerCase()
  if (!SOURCE_RE.test(source)) throw new AgentError(400, 'source must be a short key like backup')
  const level = n.level ?? 'info'
  if (!['info', 'warn', 'alert'].includes(level)) throw new AgentError(400, 'level must be info, warn or alert')
  const title = String(n.title ?? '').trim()
  if (!title) throw new AgentError(400, 'a notice needs a title')
  const body = typeof n.body === 'string' ? n.body.trim() : ''
  const url = typeof n.url === 'string' && (/^https:\/\//.test(n.url) || /^\/m\//.test(n.url)) ? n.url.slice(0, 2000) : null
  const tag = typeof n.tag === 'string' ? n.tag.trim().slice(0, 120) : ''
  const live = liveKey(n.live)
  if (tag && !opts.direct) {
    const key = `${source}\n${tag}`
    const at = noticeSeen.get(key)
    if (at !== undefined && Date.now() - at < NOTICE_FOLD_MS) return { posted: false, message: null }
    noticeSeen.set(key, Date.now())
    if (noticeSeen.size > 500) for (const [k, v] of noticeSeen) if (Date.now() - v > NOTICE_FOLD_MS) noticeSeen.delete(k)
  }
  const label = (typeof n.label === 'string' && n.label.trim()) ? n.label.trim().slice(0, 40) : source.charAt(0).toUpperCase() + source.slice(1)
  if (!opts.direct) {
    const agent = takeNotice({ source, level, title: title.slice(0, 300), body: body ? clip(body, 3000) : undefined, url: url ?? undefined, tag: tag || undefined, label, live: live || undefined })
    if (agent) return { posted: false, message: null, handedTo: agent }
  }
  const kind = source === 'valkyrie' || source === 'system' ? 'system' : 'feature'
  ensureRavenChannel()
  const loud = level !== 'info'
  const message = ravenMessage(clip(body ? `${title.slice(0, 300)}\n\n${body}` : title.slice(0, 300), 6000), {
    refs: url ? [{ type: 'link', url, label: 'Open' }] : [],
    meta: { relay: live ? { kind, from: source, label, live } : { kind, from: source, label } },
    notify: loud, push: loud, title: label,
  })
  if (live) replaceLive(source, live, message.id)
  return { posted: true, message }
}

// ------------------------------------------------- waiting on a reply ----
// POST /api/raven/say waits for the run that answers its message.

export type SayResult = { reply: string; done: boolean; error?: boolean }
const waiters = new Map<number, ((r: SayResult) => void)[]>()

export function waitForReply(messageId: number, ms: number): Promise<SayResult> {
  return new Promise((resolve) => {
    const done = (r: SayResult) => { clearTimeout(timer); resolve(r) }
    const timer = setTimeout(() => {
      const list = waiters.get(messageId)?.filter((f) => f !== done) ?? []
      if (list.length) waiters.set(messageId, list)
      else waiters.delete(messageId)
      resolve({ reply: '', done: false })
    }, ms)
    waiters.set(messageId, [...(waiters.get(messageId) ?? []), done])
  })
}

function settle(ids: number[], r: SayResult): void {
  for (const id of ids) {
    const list = waiters.get(id)
    waiters.delete(id)
    for (const f of list ?? []) f(r)
  }
}

// ------------------------------------------------------------- waking ----

type RavenRun = {
  runId: string; fromBrendon: boolean; acted: number; ctx: RavenToolCtx; ac: AbortController; stopped: boolean; hop: number
  /** the second try after a run Brendon started ended with no reply */
  mustAnswer?: boolean
  /** what the run answers: the events that woke it, then his messages taken in while it ran */
  events: AgentEvent[]
  /** the events the CLI process going now was shown: its prompt, a tool result, its Stop hook */
  seen: Set<number>
  /** that process's answers its Stop hook held back for a new message, each with the messages handed over then */
  said: { text: string; ids: number[] }[]
  /** the engine the last try ran on, and why it is Claude when he picked ChatGPT (work, or ChatGPT failed) */
  engine?: { engine: RavenEngine; why?: string }
}
const RUN_TOKENS = new Map<string, RavenRun>()
/** The run a raven-mcp request belongs to, by its token. */
export const ravenRunForToken = (token: string): { ctx: RavenToolCtx; fromBrendon: boolean } | null => RUN_TOKENS.get(token) ?? null

let timer: { at: number; t: NodeJS.Timeout } | null = null
let current: RavenRun | null = null
let pumping = false
/** A run is going or due (the smoke test waits on this). */
export const ravenBusy = (): boolean => pumping || timer !== null

/** Runs Raven after delayMs, unless a run is already due sooner. */
export function wakeRaven(delayMs: number): void {
  if (!started) return
  const ms = Math.max(0, delayMs * DELAY_SCALE)
  const at = Date.now() + ms
  if (timer && timer.at <= at) return
  if (timer) clearTimeout(timer.t)
  const t = setTimeout(() => { timer = null; void pump() }, ms)
  t.unref?.()
  timer = { at, t }
}
const wake = wakeRaven

/**
 * Queue an event for Raven's next run and wake it. Never a 'message': that kind is Brendon's own words
 * (brendonToRaven), the one thing that opens the tools that act (ctx.fromBrendon).
 */
export function queueRavenEvent(kind: string, payload: Record<string, unknown>, hop = 0): void {
  if (baseKind(kind) === 'message') throw new AgentError(400, 'a message event comes from Brendon only')
  addEvent(RAVEN_ID, kind, payload, hop)
  wake(WAKE_DELAYS[kind] ?? 2_000)
}

async function pump(): Promise<void> {
  // a run is going; it looks for more when it ends
  if (pumping) return
  pumping = true
  let again = false
  try {
    again = await runOnce()
  } catch (e) {
    console.error('[raven] run loop:', (e as Error).message)
  } finally {
    pumping = false
    if (again) wake(1_000)
  }
}

/** Brendon's Stop: kills the run going now, or drops what waits for one. */
export function stopRaven(): boolean {
  if (current) {
    current.stopped = true
    current.ac.abort()
    return true
  }
  const waiting = openEvents(RAVEN_ID)
  if (!waiting.length) return false
  if (timer) { clearTimeout(timer.t); timer = null }
  claimEvents(RAVEN_ID, `stopped-${randomUUID()}`, waiting.map((e) => e.id))
  const ids = brendonIds(waiting)
  ravenMessage('Stopped.', { meta: { error: 'stopped', ...(ids.length ? { replyTo: Math.max(...ids) } : {}) } })
  settle(ids, { reply: 'Stopped.', done: true })
  setState({ status: 'idle', statusNote: '', tier: null, model: null, effort: null })
  return true
}

// --------------------------------------------------------------- runs ----

const baseKind = (k: string) => k.replace(/^retry:/, '')
const isBrendonEvent = (e: AgentEvent) => baseKind(e.kind) === 'message' && e.payload.from === 'brendon'
/** What a watched session wrote (lib/raven/tools/watch.ts): Brendon has not seen it, only Raven reads it. */
const isSessionEvent = (e: AgentEvent) => baseKind(e.kind) === 'session_reply' || baseKind(e.kind) === 'session_progress'
const isTendEvent = (e: AgentEvent) => baseKind(e.kind) === 'session_tend'
/** Raven's own clock (lib/raven/schedule.ts): a night shift or a day check. */
const isScheduleEvent = (e: AgentEvent) => baseKind(e.kind) === 'schedule'
const brendonIds = (events: AgentEvent[]) => events.filter(isBrendonEvent).map((e) => Number(e.payload.messageId)).filter((n) => Number.isFinite(n) && n > 0)

const capNoteKey = 'raven:cap-note'

/** quiet: a background run held for his share of the cap; it says nothing in the thread. */
function capWait(background: boolean): { until: number; why: string; quiet?: boolean } | null {
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString()
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString()
  const day = runsSince(RAVEN_ID, dayAgo)
  const hour = runsSince(RAVEN_ID, hourAgo)
  if (day >= DAILY_CAP) return { until: Date.now() + 3_600_000, why: `the daily cap of ${DAILY_CAP} runs` }
  if (hour >= HOURLY_CAP) return { until: Date.now() + 15 * 60_000, why: `the hourly cap of ${HOURLY_CAP} runs` }
  if (background && day >= BG_DAILY_CAP) return { until: Date.now() + 3_600_000, why: 'the runs kept for his messages today', quiet: true }
  if (background && hour >= BG_HOURLY_CAP) return { until: Date.now() + 10 * 60_000, why: 'the runs kept for his messages this hour', quiet: true }
  return null
}

function triggerLine(events: AgentEvent[]): string {
  const counts = new Map<string, number>()
  for (const e of events) {
    const k = isBrendonEvent(e) ? 'your message' : baseKind(e.kind).replace(/_/g, ' ')
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return [...counts].map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(', ')
}

/** "it timed out", "every Claude account is out of usage", or the CLI's own short line. */
export function errorLine(e: unknown): string {
  const message = (e as Error)?.message ?? String(e)
  const detail = (e as { detail?: string })?.detail ?? ''
  const all = `${message}\n${detail}`
  if (/timed out/i.test(message)) return `it timed out after ${Math.round(RUN_TIMEOUT_MS / 60_000)} minutes`
  if (/usage limit|rate.?limit|out of (?:extra )?usage|limit reached/i.test(all)) return 'every Claude account is out of usage right now'
  if (/not installed/i.test(message)) return 'the claude CLI is not installed on this host'
  const src = detail || message
  const result = /"result"\s*:\s*"((?:[^"\\]|\\.){1,240})/.exec(src)?.[1]
  const first = src.split('\n').map((l) => l.trim()).find((l) => l && !/^Command failed:/.test(l)) ?? ''
  const line = (result ? result.replace(/\\n/g, ' ').replace(/\\"/g, '"') : first.replace(/^[^:]{1,60}:\s*(?=\S)/, '')).replace(/\s+/g, ' ').trim()
  return clip(line || 'the run failed', 240)
}

// exactly "(no reply)", maybe in backticks or bold; a bare "No reply." is an answer ("did she write back?")
const NO_REPLY_RE = /^[`*_]*\(\s*no reply\s*\)[`*_]*\.?$/i
const isSilent = (text: string) => !text.trim() || NO_REPLY_RE.test(text.trim())

/** The wake a schedule event in this run carries (the newest when two are open); null when none woke it. */
function scheduledOf(events: AgentEvent[]): ScheduledWake | null {
  const e = events.filter(isScheduleEvent).at(-1)
  if (!e) return null
  const p = e.payload
  const kind = p.kind === 'night' || p.kind === 'watch' ? p.kind : null
  if (!kind || typeof p.wake !== 'string') return null
  return { wake: p.wake, kind, at: str(p.at), day: str(p.day) }
}

/** One run over every open event. Returns true when more arrived meanwhile. */
async function runOnce(): Promise<boolean> {
  const events = openEvents(RAVEN_ID)
  if (!events.length) return false
  const cap = capWait(!events.some(isBrendonEvent))
  if (cap?.quiet) {
    setState({ status: 'idle', statusNote: `Holding updates until ${etLabel(new Date(cap.until).toISOString())}: ${cap.why}` })
    wake(cap.until - Date.now())
    return false
  }
  if (cap) {
    const last = Number(getKv(capNoteKey) ?? 0)
    if (Date.now() - last > 60 * 60_000) {
      setKv(capNoteKey, String(Date.now()))
      ravenMessage(`Resting: I hit ${cap.why}. I pick this up at ${etLabel(new Date(cap.until).toISOString())}.`, { meta: { error: 'cap' } })
    }
    setState({ status: 'idle', statusNote: `Resting: ${cap.why}` })
    wake(cap.until - Date.now())
    return false
  }

  const runId = randomUUID()
  claimEvents(RAVEN_ID, runId, events.map((e) => e.id))
  const fromBrendon = events.some(isBrendonEvent)
  startRun(runId, RAVEN_ID, triggerLine(events))
  const run: RavenRun = {
    runId, fromBrendon, acted: 0, ac: new AbortController(), stopped: false, hop: Math.max(0, ...events.map((e) => e.hop)),
    ctx: null as unknown as RavenToolCtx, events: [...events], seen: new Set(), said: [],
  }
  // his messages this run answers, those taken in while it ran included: read when it ends
  const answered = () => {
    const ids = brendonIds(run.events)
    return { ids, replyTo: ids.length ? Math.max(...ids) : undefined }
  }
  run.ctx = {
    runId,
    fromBrendon,
    ...(scheduledOf(events) ? { scheduled: scheduledOf(events)! } : {}),
    hop: run.hop,
    acted: () => { run.acted++ },
    post: (text, opts) => {
      run.acted++
      ravenMessage(text, { refs: opts?.refs, meta: opts?.meta })
    },
    wakeRaven: (kind, payload) => queueRavenEvent(kind, payload, run.hop + 1),
  }
  current = run
  const t0 = Date.now()
  // his pick as it stands when the run starts (the Raven tab's model and effort, kv raven:settings)
  const settings = ravenSettings()
  const bg = settings.rules.background
  let route: Route = { tier: bg.model, effort: bg.effort, why: 'relay', routed: false, rule: 'background' }
  let used: { model: string | null; effort: RavenEffort | null } = { model: null, effort: null }
  // what the watched sessions wrote, kept under whatever this run posts (collapsed in the app)
  const copies = sessionCopies(events)
  const withCopies = (meta: RavenMeta): RavenMeta => (copies.length ? { ...meta, sessions: copies } : meta)
  try {
    if (fromBrendon) {
      const asked = events.filter(isBrendonEvent)
      const text = asked.map((e) => String(e.payload.text ?? '')).join('\n\n')
      const nFiles = asked.reduce((n, e) => n + (Array.isArray(e.payload.files) ? e.payload.files.length : 0), 0)
      // Siri waits on the spoken answer: a run with a voice message in it follows the voice rule, with no router call
      const voice = asked.some((e) => e.payload.source === 'siri')
      if (needsRouter(settings, voice)) setState({ status: 'routing', statusNote: 'Choosing a model', tier: null, model: null, effort: null })
      route = await chooseRoute(settings, { fromBrendon, voice, text, files: nFiles, signal: run.ac.signal })
      if (run.ac.signal.aborted) throw new ClaudeCliError('stopped')
    }
    let result = await runModel(run, route, (u) => { used = u })
    // he wrote: he always gets an answer. A run that ends with none goes again once, on a stronger model.
    if (fromBrendon && isSilent(replyOf(run, result.text)) && !run.ac.signal.aborted) {
      console.warn(`[raven] ${modelLabel(used.model ?? '')} gave Brendon no reply; trying again`)
      run.mustAnswer = true
      // what the first try did stays done: the second only looks and answers
      if (run.acted > 0) run.ctx.fromBrendon = false
      if (route.tier === 'haiku') route = { ...route, tier: 'sonnet', effort: 'medium', why: `${route.why} (again: no reply)` }
      result = await runModel(run, route, (u) => { used = u })
    }
    let reply = replyOf(run, result.text)
    endRun(runId, { status: 'done', summary: reply, cred: result.cred, costUsd: result.costUsd, turns: result.turns, durationMs: Date.now() - t0 })
    if (fromBrendon && isSilent(reply)) reply = 'I have no answer for that. Ask me again in other words.'
    const { ids, replyTo } = answered()
    if (reply && !NO_REPLY_RE.test(reply)) {
      const meta: RavenMeta = { tier: route.tier, model: used.model ?? undefined, effort: used.effort ?? undefined, why: route.why, ...pickMeta(route, used.model), ...engineMeta(run) }
      if (replyTo) meta.replyTo = replyTo
      const msg = ravenMessage(reply, { meta: withCopies(meta), push: true, force: fromBrendon })
      // a message the Stop hook handed over waits (Siri) for the part written after it
      for (const id of ids) settle([id], { reply: answerFor(run, id, result.text) || msg.text, done: true })
    } else {
      settle(ids, { reply: '', done: true })
    }
  } catch (e) {
    const stopped = run.stopped || run.ac.signal.aborted
    const raw = errorText(e).trim()
    const { ids, replyTo } = answered()
    endRun(runId, { status: 'failed', error: stopped ? 'stopped' : raw.slice(0, 400), durationMs: Date.now() - t0 })
    if (stopped) {
      ravenMessage('Stopped.', { meta: withCopies({ error: 'stopped', ...(replyTo ? { replyTo } : {}) }) })
      settle(ids, { reply: 'Stopped.', done: true })
    } else {
      const line = `That failed: ${errorLine(e).replace(/[.\s]+$/, '')}.`
      const meta: RavenMeta = { error: clip(raw, 500), tier: route.tier, model: used.model ?? undefined, effort: used.effort ?? undefined, ...pickMeta(route, used.model), ...engineMeta(run) }
      if (replyTo) meta.replyTo = replyTo
      // a failed read of what a session wrote leaves it under the line, so nothing it said is lost
      ravenMessage(line, { meta: withCopies(meta), push: fromBrendon, force: true })
      settle(ids, { reply: line, done: true, error: true })
      console.error('[raven] run failed:', raw.slice(0, 400))
    }
  } finally {
    current = null
    setState({ status: 'idle', statusNote: '', tier: null, model: null, effort: null, lastRunAt: nowIso() })
    // his conversation goes into the vault once the thread is quiet (lib/raven/vaultMemory.ts)
    if (fromBrendon) {
      try { noteRavenTurn() } catch (e) { console.error('[raven] vault write-back:', (e as Error).message) }
    }
  }
  return openEvents(RAVEN_ID).length > 0
}

/** A reply's rule (what Automatic chose it by) and the model wanted when another ran in its place. */
function pickMeta(route: Route, model: string | null): Pick<RavenMeta, 'rule' | 'asked'> {
  const out: Pick<RavenMeta, 'rule' | 'asked'> = {}
  if (route.rule) out.rule = route.rule
  const wanted = wantedModel(route.tier)
  if (model && !model.startsWith('gpt-') && model !== wanted) out.asked = wanted
  return out
}

/** The engine a reply ran on, and why it is Claude when he picked ChatGPT. */
const engineMeta = (run: RavenRun): Pick<RavenMeta, 'engine' | 'engineWhy' | 'why' | 'rule'> => {
  if (!run.engine) return {}
  // a ChatGPT reply ran on his ChatGPT pick: no Claude rule chose it
  if (run.engine.engine === 'chatgpt') return { engine: 'chatgpt', why: 'your pick', rule: undefined }
  return { engine: run.engine.engine, ...(run.engine.why ? { engineWhy: clip(run.engine.why, 300) } : {}) }
}

/** The CLI run itself, with one retry on the fallback model and one on a refused effort. */
async function runModel(run: RavenRun, route: Route, onUse: (u: { model: string; effort: RavenEffort | null }) => void): Promise<CliRun> {
  const dir = await mkdtemp(path.join(tmpdir(), 'valkyrie-raven-'))
  const token = randomBytes(24).toString('hex')
  RUN_TOKENS.set(token, run)
  try {
    const work = path.join(dir, 'work')
    await mkdir(work)
    const mcpFile = path.join(dir, 'mcp.json')
    await writeFile(mcpFile, JSON.stringify({ mcpServers: { raven: { type: 'http', url: MCP_URL, headers: { 'X-Raven-Token': token } } } }), { mode: 0o600 })
    // what he wrote since the run started (while it chose a model, or before this second try) goes in the prompt
    takeNews(run)
    const inPrompt = run.events.map((e) => e.id)
    // each CLI process starts from this prompt alone: one that replaces a failed one is shown his later messages again
    const fresh = () => { run.seen = new Set(inPrompt); run.said = [] }
    let { system, prompt, work: vaultWork } = await buildPrompt(run.events, run.fromBrendon, run.mustAnswer)
    // his engine pick (the Raven tab): ChatGPT runs it through Codex, unless it is work; a ChatGPT run that fails goes on below on Claude
    const settings = ravenSettings()
    const pick = await chooseEngine(settings, run.events, vaultWork)
    run.engine = pick
    if (pick.why) console.log(`[raven] run ${run.runId.slice(0, 8)} on Claude: ${pick.why}`)
    if (pick.engine === 'chatgpt') {
      fresh()
      // his ChatGPT model and effort (the Raven tab, with ChatGPT picked), not the Claude pick or its rules
      const gpt = chatgptPick(settings.chatgpt)
      onUse({ model: gpt.model, effort: gpt.effort })
      setState({
        status: 'working', tier: route.tier, model: gpt.model, effort: gpt.effort,
        statusNote: `${run.fromBrendon ? 'Thinking' : 'Relaying'} · ChatGPT ${chatgptLabel(gpt.model)} · ${gpt.effort}`,
      })
      try {
        return await runCodex({ prompt, system, model: gpt.model, effort: gpt.effort, mcpUrl: MCP_URL, token, timeoutMs: RUN_TIMEOUT_MS, signal: run.ac.signal })
      } catch (e) {
        if (run.stopped || run.ac.signal.aborted) throw e
        const why = codexErrorLine(e).replace(/[.\s]+$/, '')
        // a model Codex refuses is shown as such in the picker, and his next runs take the default
        if (isModelRefusal(`${(e as Error).message}`)) markChatgptRefused(gpt.model, why)
        console.warn(`[raven] run ${run.runId.slice(0, 8)}: the ChatGPT run failed (${why}); running it on Claude`)
        run.engine = { engine: 'claude', why: `ChatGPT failed: ${why}` }
        if (run.acted > 0) {
          // what it did with the tools stays done: Claude only looks and answers
          run.ctx.fromBrendon = false
          run.mustAnswer = run.fromBrendon
          ;({ system, prompt } = await buildPrompt(run.events, run.fromBrendon, run.mustAnswer))
        }
      }
    }
    const viaStdin = Buffer.byteLength(prompt, 'utf8') > ARG_PROMPT_MAX
    const hooks = run.fromBrendon ? await writeStopHook(dir, token) : []
    let model = modelFor(route.tier)
    let effort = effortFor(route.effort)
    for (let attempt = 0; ; attempt++) {
      fresh()
      onUse({ model, effort })
      setState({
        status: 'working', tier: route.tier, model, effort,
        statusNote: `${run.fromBrendon ? 'Thinking' : 'Relaying'} · ${modelLabel(model)}${effort ? ` · ${effort}` : ''}`,
      })
      try {
        return await runClaude([
          '-p', ...(viaStdin ? [] : [prompt]),
          '--model', model,
          ...(effort ? ['--effort', effort] : []),
          '--append-system-prompt', system,
          '--output-format', 'json',
          '--strict-mcp-config', `--mcp-config=${mcpFile}`,
          '--permission-mode', 'bypassPermissions',
          // the raven tools are all it acts with, plus web search and fetch: --tools names every built-in
          // tool it gets (the deny list alone leaves Monitor, which runs shell commands, and the tools
          // that message or schedule other sessions)
          '--tools', RAVEN_BUILTIN,
          '--disallowed-tools', DISALLOWED,
          '--no-session-persistence',
          ...hooks,
        ], {
          cwd: work, scratch: dir, timeoutMs: RUN_TIMEOUT_MS, signal: run.ac.signal, input: viaStdin ? prompt : undefined,
          retryable: (why) => {
            const again = run.acted === 0 && !isUnknownModelError(why) && !isEffortError(why)
            if (again) fresh()
            return again
          },
        })
      } catch (e) {
        const msg = errorText(e)
        if (run.ac.signal.aborted || run.acted > 0 || attempt >= 2) throw e
        if (isUnknownModelError(msg)) {
          const next = fallbackFor(route.tier, model)
          if (next) {
            markBadModel(model, msg)
            model = next
            continue
          }
        }
        if (effort && isEffortError(msg)) {
          effort = effortRefused(msg, effort)
          continue
        }
        throw e
      }
    }
  } finally {
    RUN_TOKENS.delete(token)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// ------------------------------------------- what he writes during a run ----
// Brendon, 2026-11-23: a follow-up he sends while Raven works is answered by that run. A run he started takes his
// next messages in as they come: the next raven tool result carries them (routes/ravenMcp.ts), and so does the
// run's Stop hook when it is about to end, which keeps it going to answer them. Each is claimed for the run, so it
// gets no run of its own. One that comes after the run's last answer waits for the next run, as before. A run he
// did not start never takes one: its model and its tools were picked for a relay.

const STOP_URL = `${MCP_URL.replace(/\/+$/, '')}/stop`
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** His messages the CLI process going now was not shown yet. Those that came since the run started are claimed for it here. */
function takeNews(run: RavenRun): AgentEvent[] {
  if (!run.fromBrendon || run.stopped || run.ac.signal.aborted) return []
  const open = openEvents(RAVEN_ID).filter(isBrendonEvent)
  if (open.length) {
    claimEvents(RAVEN_ID, run.runId, open.map((e) => e.id))
    run.events.push(...open)
    console.log(`[raven] message${open.length === 1 ? '' : 's'} ${brendonIds(open).join(', ')} taken into the run going now`)
  }
  const news = run.events.filter((e) => isBrendonEvent(e) && !run.seen.has(e.id))
  for (const e of news) run.seen.add(e.id)
  return news
}

const newsLines = (news: AgentEvent[]) => news.map((e) => renderEvent(e, 0, NEWS_TEXT_MAX)).join('\n')

/** Under a raven tool's result: his messages since the run started, or ''. */
export function ravenNewsForToken(token: string): string {
  const run = RUN_TOKENS.get(token)
  const news = run ? takeNews(run) : []
  if (!news.length) return ''
  return `Brendon wrote again while you work:\n${newsLines(news)}\n`
    + 'Take it in now: your final answer is your one reply to all he asked in this run, this as well.'
}

/**
 * The run's Stop hook (POST /api/raven-mcp/stop): why it must keep going when he wrote since it was shown his
 * messages, or null to let it end. lastAnswer is the answer it was about to end with: it is kept, and the reply is
 * that answer with the next one under it.
 */
export function ravenStopForToken(token: string, lastAnswer: unknown): string | null {
  const run = RUN_TOKENS.get(token)
  const news = run ? takeNews(run) : []
  if (!run || !news.length) return null
  const text = typeof lastAnswer === 'string' ? lastAnswer.trim() : ''
  const kept = Boolean(text) && !isSilent(text)
  run.said.push({ text: kept ? text : '', ids: brendonIds(news) })
  return `Brendon wrote again before your answer was posted:\n${newsLines(news)}\n`
    + (kept
      ? 'Your answer above stands: it is posted as you wrote it, so never repeat it. Do what this new message asks with your tools, '
        + 'then give as your final answer only what it needs. That goes right under your answer above, in the same reply.'
      : 'Nothing is posted yet: only your next final answer is. Do what he asked with your tools, then make that answer your whole reply to him.')
}

/** The --settings flags of a run he started: a Stop hook that asks this process whether he wrote meanwhile. */
async function writeStopHook(dir: string, token: string): Promise<string[]> {
  const headers = path.join(dir, 'stop-headers')
  // the token in a file, never on a command line other users can read in ps
  await writeFile(headers, `X-Raven-Token: ${token}\nContent-Type: application/json\n`, { mode: 0o600 })
  // a hook that fails lets the run end as before: what he wrote then waits for the next run
  const command = `curl -sf --max-time 20 -H @${shq(headers)} --data-binary @- ${shq(STOP_URL)} || true`
  const file = path.join(dir, 'settings.json')
  await writeFile(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command, timeout: 30 }] }] } }), { mode: 0o600 })
  return ['--settings', file]
}

/** Answers that are not silent, in order; one that repeats the answer before it in full replaces it. */
function joinAnswers(parts: string[]): string {
  const out: string[] = []
  for (const raw of parts) {
    const t = raw.trim()
    if (!t || isSilent(t)) continue
    const prev = out.at(-1)
    if (prev !== undefined && t.startsWith(prev)) out[out.length - 1] = t
    else out.push(t)
  }
  return out.join('\n\n')
}

/** The reply: the answers the Stop hook held back, then the final one. */
const replyOf = (run: RavenRun, final: string): string => joinAnswers([...run.said.map((s) => s.text), final])

/** What a waiter on message id gets: one the Stop hook handed over, the part written after it; any other, '' (the whole reply). */
function answerFor(run: RavenRun, id: number, final: string): string {
  const k = run.said.findIndex((s) => s.ids.includes(id))
  return k < 0 ? '' : joinAnswers([...run.said.slice(k + 1).map((s) => s.text), final])
}

// ------------------------------------------------------------ prompts ----

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v))

// ---- what a watched session wrote ----
// Every line Claude wrote reaches the prompt whole. Only when one run holds more than this (Raven held at a cap
// for a long while) are the oldest lines left out, with a note, so one run's prompt stays a size a model reads well
// (a prompt past ARG_PROMPT_MAX goes to the CLI on stdin).
const SESSION_TEXT_MAX = 48_000
/** the copy kept under Raven's message, per session: the newest lines, enough to look back at */
const COPY_MAX = 6_000

type SaidLine = { at: number; from: 'claude' | 'prompt'; text: string }

function saidOf(e: AgentEvent): SaidLine[] {
  const said = e.payload.said
  if (!Array.isArray(said)) return []
  return said.filter((s): s is SaidLine => Boolean(s) && typeof s.text === 'string')
    .map((s) => ({ at: Number(s.at) || Date.parse(e.createdAt), from: s.from === 'prompt' ? 'prompt' : 'claude', text: s.text }))
}

/** Per session event, how many of its oldest lines are left out of the prompt (0: none). The newest lines go in first. */
function sessionCuts(events: AgentEvent[]): Map<number, number> {
  const cuts = new Map<number, number>()
  let left = SESSION_TEXT_MAX
  for (let k = events.length - 1; k >= 0; k--) {
    const e = events[k]
    if (!isSessionEvent(e)) continue
    const said = saidOf(e)
    let i = said.length
    while (i > 0 && said[i - 1].text.length <= left) left -= said[--i].text.length
    if (i > 0) left = 0
    cuts.set(e.id, i)
  }
  return cuts
}

const sessionWho = (p: Record<string, unknown>) => [str(p.label), str(p.pane) && `pane ${str(p.pane)}`].filter(Boolean).join(', ') || 'a watched session'
const atLabel = (ms: number) => etLabel(new Date(ms).toISOString())
// a line's own line breaks, indented under it so the next line's time stands out
const indented = (text: string) => text.replace(/\r/g, '').replace(/\n/g, '\n    ')

function renderSession(e: AgentEvent, cut: number, retry: string): string {
  const p = e.payload
  const kind = baseKind(e.kind)
  const follow = str(p.followUp) ? `\n  Your follow-up instruction for this answer: ${str(p.followUp)}` : ''
  // a job Raven started (lib/raven/tools/watch.ts): this run decides whether it is finished
  // one of his it reopened (session_recover): closing never marks it done, that is session_done's once its own work is finished
  const job = p.job === true && p.reopened === true
    ? `\n  You reopened this session of Brendon's with session_recover${str(p.title) ? ` for "${clip(str(p.title), 80)}"` : ''}. Once what he asked of it is answered, `
      + `session_stop ${str(p.pane)} in this run: that closes it and leaves it on his closed list, not done. Only if this turn says the session's own work is finished, `
      + 'session_done it as well. If it waits on something long (a release, a build), session_keep it. Otherwise it is closed on its own 15 minutes after this turn, still not done.'
    : p.job === true
    ? `\n  You started this session for a job${str(p.title) ? ` ("${clip(str(p.title), 80)}")` : ''}. If this turn reports the job done, or it failed with nothing left to try, `
      + `session_stop ${str(p.pane)} now, in this run: that ends it and marks it done. If it is still on the job and waits on something long `
      + `(a release, a build), session_keep it. Otherwise it is closed and marked done on its own 15 minutes after this turn.`
    : ''
  // queued before every line went to Raven: the answer alone
  if (!Array.isArray(p.said)) return `- The session ${sessionWho(p)} answered: ${clip(str(p.text), 3000)}${follow}${job}${retry}`
  const said = saidOf(e)
  const jobName = str(p.title) ? ` (job: ${str(p.title)})` : ''
  const state = p.ended ? 'Its pane has ended.' : kind === 'session_progress' ? 'It is still working.' : 'Its turn is over.'
  const out = [`- The session ${sessionWho(p)}${jobName} wrote, in full, oldest first. ${state}${retry}`]
  if (cut > 0) out.push(`  (${cut} older line${cut === 1 ? '' : 's'} left out here for length: session_read shows the latest ones)`)
  for (const s of said.slice(cut)) out.push(`  [${atLabel(s.at)}] ${s.from === 'prompt' ? 'Prompt typed into it' : 'Claude'}: ${indented(s.text.trim())}`)
  if (!said.length) out.push('  (nothing new written)')
  if (p.asking) out.push('  Its screen shows no prompt box: a question, a permission prompt or a menu is open there, waiting on Brendon.')
  if (p.background) out.push('  It still waits on background work (a shell, a monitor or an agent), so more can come from it.')
  return out.join('\n') + follow + job
}

/** The copies kept under Raven's message: Claude's lines per session, newest kept up to COPY_MAX each. */
function sessionCopies(events: AgentEvent[]): RavenSessionCopy[] {
  const by = new Map<string, RavenSessionCopy>()
  for (const e of events) {
    if (!isSessionEvent(e)) continue
    const p = e.payload
    const from = str(p.pane) || str(p.sessionId)
    const key = from || str(p.label)
    let c = by.get(key)
    if (!c) {
      c = { from, label: str(p.label) || 'Session', lines: [] }
      if (str(p.title)) c.title = str(p.title)
      if (str(p.sessionId)) c.sessionId = str(p.sessionId)
      by.set(key, c)
    }
    const lines = Array.isArray(p.said)
      ? saidOf(e).filter((x) => x.from === 'claude').map((x) => ({ at: new Date(x.at).toISOString(), text: x.text.trim() }))
      : str(p.text) ? [{ at: e.createdAt, text: str(p.text).trim() }] : []
    c.lines.push(...lines.filter((l) => l.text))
  }
  const out: RavenSessionCopy[] = []
  for (const c of by.values()) {
    if (!c.lines.length) continue
    let left = COPY_MAX
    let i = c.lines.length
    while (i > 0 && c.lines[i - 1].text.length <= left) left -= c.lines[--i].text.length
    if (i === c.lines.length) {
      // the newest line alone is longer than the copy: its head, cut
      const last = c.lines[i - 1]
      if (i > 1) c.more = i - 1
      c.lines = [{ ...last, text: clip(last.text, COPY_MAX) }]
    } else {
      if (i > 0) c.more = i
      c.lines = c.lines.slice(i)
    }
    out.push(c)
  }
  return out
}

/** A periodic check of a session Raven tends (lib/raven/tools/tend.ts). */
function renderTend(p: Record<string, unknown>, retry: string): string {
  const who = `${str(p.label) || 'a session'} (${str(p.session)}${str(p.where) ? `, ${str(p.where)}` : ''})`
  if (str(p.error)) return `- Your ${str(p.every)}-minute check of ${who} could not read it: ${str(p.error)}${retry}`
  const out = [`- Your ${str(p.every)}-minute check of ${who}, at ${str(p.checkedAt)}${retry}. State: ${str(p.state)}`
    + `${str(p.limit) ? ` (${str(p.limit)} limit${p.armed ? ', armed to continue by itself at the reset' : ''})` : ''}`
    + `${p.background ? ', with background work still out (a shell, a monitor, an agent or a workflow)' : ''}.`]
  if (str(p.note)) out.push(`  What Brendon wants from it: ${str(p.note)}`)
  if (str(p.lastPrompt)) out.push(`  Last prompt typed into it: ${indented(str(p.lastPrompt))}`)
  if (str(p.lastAnswer)) out.push(`  Its last answer (${str(p.lastAnswerAt)}): ${indented(str(p.lastAnswer))}`)
  if (str(p.switcher)) out.push(`  Account switcher: ${str(p.switcher)}`)
  if (str(p.screen)) out.push(`  Its screen now:\n    ${indented(str(p.screen))}`)
  return out.join('\n')
}

/** His words, whole, or cut at max with the thread_read call that reads on. */
function brendonText(p: Record<string, unknown>, max: number): string {
  const text = str(p.text)
  if (!text) return '(no text, only files)'
  if (text.length <= max) return text
  const n = (v: number) => v.toLocaleString('en-US')
  return `${text.slice(0, max)}… [cut at ${n(max)} of ${n(text.length)} characters: thread_read id ${str(p.messageId)} start ${max} reads on]`
}

/** textMax: where his words stop (a tool result or the Stop hook); the prompt shows them whole. */
function renderEvent(e: AgentEvent, cut = 0, textMax = Infinity): string {
  const p = e.payload
  const kind = baseKind(e.kind)
  const retry = e.kind.startsWith('retry:') ? ' (a retry: Valkyrie restarted during the first try)' : ''
  if (isBrendonEvent(e)) {
    const files = Array.isArray(p.files) ? p.files as { id: string; name: string; mime: string; size: number }[] : []
    const via = str(p.source) && str(p.source) !== 'app' ? `, sent ${p.source === 'siri' ? 'by voice through Siri' : `from ${str(p.source)}`}` : ''
    const lines = [`- Brendon wrote (message ${str(p.messageId)}${via}): ${brendonText(p, textMax)}${retry}`]
    for (const f of files) lines.push(`  Attached: ${f.name} (id ${f.id}, ${f.mime}, ${humanSize(Number(f.size) || 0)}). Look at it with attachment.`)
    if (p.source === 'siri') lines.push('  Your reply is spoken aloud to him: one or two plain sentences, no lists, no links.')
    return lines.join('\n')
  }
  switch (kind) {
    case 'agent_reply':
      return `- @${str(p.from)} (${str(p.name) || str(p.from)}) wrote in this thread (message ${str(p.messageId)}): ${str(p.text)}${retry}`
    case 'session_reply':
    case 'session_progress':
      return renderSession(e, cut, retry)
    case 'session_tend':
      return renderTend(p, retry)
    case 'schedule':
      return `- Your ${p.kind === 'night' ? 'night shift' : watchLabel()} (${str(p.at) ? `${clock12(str(p.at))} ET` : 'scheduled'}, ${str(p.day)})${retry}: `
        + `you may start ${JOB_CAP[p.kind === 'night' ? 'night' : 'watch']} job(s) on your own this run.`
    case 'message':
      return `- A message from ${str(p.from) || 'someone'}: ${str(p.text)}${retry}`
    default:
      return `- ${kind}: ${clip(JSON.stringify(p), 800)}${retry}`
  }
}

/** A message's text for the thread in the prompt, cut at 700 characters with the way to read the rest. */
const cutText = (m: Message): string => (m.text.length > 700
  ? `${m.text.slice(0, 699)}… [cut at 700 of ${m.text.length} characters: thread_read id ${m.id} reads all of it]`
  : m.text)

function renderThread(): string {
  const msgs = listMessages(RAVEN_CHANNEL, { limit: HISTORY })
  if (!msgs.length) return '(nothing yet)'
  const props = proposalsOf(msgs)
  return msgs.map((m) => {
    const files = m.meta.files?.length ? ` [files: ${m.meta.files.map((f) => `${f.name} (id ${f.id})`).join(', ')}]` : ''
    const ids = messageProposalIds(m)
    const prop = ids.length
      ? ` [${ids.map((id) => `proposal #${id}${props.get(id) ? `, ${props.get(id)!.status}` : ''}`).join('; ')}: proposal id N reads it in full]`
      : ''
    const err = m.meta.error ? ' [failed]' : ''
    return `[${m.id} · ${etLabel(m.createdAt)}] ${threadAuthor(m)}: ${cutText(m)}${files}${prop}${err}${liveTag(m, etLabel)}`
  }).join('\n')
}

export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(fallback) })
  })
}

/** The live snapshot in a run's prompt (and the `now` tool): sessions, agents, tasks, inbox, tickets, Needs you, features. */
export async function ravenLiveSnapshot(): Promise<string> {
  const out: string[] = []
  const part = (what: string, fn: () => void) => {
    try { fn() } catch (e) { out.push(`${what}: not available (${(e as Error).message.slice(0, 80)})`) }
  }
  const sessions = await withTimeout(ravenSnapshot(), 5_000, '(the session list did not answer)')
  out.push('Main terminals and watched sessions:', sessions.trim() || '(none)')
  part('Agents', () => {
    const pending = pendingProposals()
    const agents = listAgents().filter((a) => a.enabled)
    out.push(`Agents${isPaused() ? ' (all paused by Brendon)' : ''}:`)
    if (!agents.length) out.push('(none)')
    for (const a of agents) {
      const n = pending.filter((p) => p.agentId === a.id).length
      out.push(`- @${a.id} ${a.name} (${a.area}): ${a.status}${a.statusNote ? ` (${clip(a.statusNote, 80)})` : ''}`
        + `${a.lastRunAt ? `, last run ${etLabel(a.lastRunAt)}` : ''}${n ? `, ${n} proposal${n === 1 ? '' : 's'} waiting on Brendon` : ''}`)
    }
  })
  part('Tasks', () => {
    const today = nyToday()
    const open = listTasks({ view: 'open', hideTailnet: false })
    const overdue = open.filter((t) => t.due && t.due.slice(0, 10) < today).length
    const due = open.filter((t) => t.due && t.due.slice(0, 10) === today).length
    out.push(`Tasks: ${open.length} open, ${overdue} overdue, ${due} due today.`)
  })
  part('Inbox', () => {
    const unread = listInbox({ view: 'open', limit: 500 }).filter((i) => !i.readAt && i.level !== 'info')
    const alerts = unread.filter((i) => i.level === 'alert').length
    out.push(`Inbox: ${unread.length} unread item${unread.length === 1 ? '' : 's'} that need him${alerts ? ` (${alerts} alert${alerts === 1 ? '' : 's'})` : ''}.`)
  })
  part('Tickets', () => {
    const fr = workConf().franchises
    if (!fr.length) return
    out.push('Tickets per work area:')
    for (const f of fr) {
      const c = trackerCounts(f.key)
      out.push(`- ${f.label}: ${c.open} open, ${c.needsBrendon} need him, ${c.mine} assigned to him.`)
    }
  })
  part('Needs you', () => { out.push(needsSnapshot()) })
  for (const f of features) {
    if (!f.status) continue
    const s = await withTimeout(Promise.resolve().then(() => f.status!()), 4_000, '')
    if (String(s).trim()) out.push(`${f.id}: ${String(s).trim().slice(0, 1500)}`)
  }
  return out.join('\n')
}

// What a session wrote reaches him only through Raven: the bar for telling him, and the rest is silence.
// Brendon, 2026-11-23 (Raven thread #950): Raven keeps his long sessions going overnight, and only real news reaches him.
const TEND_NOW = 'A check of a session you tend woke you: Brendon is asleep or away and counts on you to keep it going. Decide from its state. '
  + 'working: nothing. asking (a question, permission or removal prompt is open): session_screen it if the lines above do not show the choice, then '
  + 'answer with session_keys the way the job needs; never a choice that deletes his data or work, spends money, or turns off a safety check. '
  + 'limit: if the account switcher says a continue is safe, or the limit\'s reset time has passed, session_send it "continue" (once per check); '
  + 'otherwise nothing until the next check. idle: if its last answer leaves work it can do on its own (a plan with steps left, a queue that stopped, '
  + '"continuing" that never came), session_send it to carry on; if it says it is done, or waits on Brendon, leave it. idle or working with no change '
  + 'for an hour, or an action that did nothing: a popup on thor can hold it, so look (thor_windows, thor_screen) and clear it (thor_button, thor_press). '
  + 'ended: tell him in one line. Tell Brendon only what he must know when he is back (it failed for good, it needs his decision, it ended); '
  + 'otherwise your whole final answer is exactly (no reply).'

// Brendon, 2026-12-06 3:33 AM ET: Raven works on his own things without a prompt: Valkyrie, its features, his apps,
// never his employer's work; short reports and previews. The job rules go after each job's prompt (schedule.ts jobRules).
const JOBS_HOW = `How to start a job: backlog lists the items; pick open ones (never one marked started), the most valuable that one Claude session can `
  + `finish, test and ship in a few hours, the backlog's first sections first (Valkyrie visual improvements are what he most wants to see). `
  + `For each: session_start target ${PROACTIVE_TARGETS.join(' or ')} (valkyrie for anything in the Valkyrie repo, its features included; personal `
  + `for his other apps), with a short label and a prompt that names the item and what done looks like; the job rules (branch, tests, ship, undo, `
  + `screenshots, thor and mimir for heavy work, no money, nothing outward, never his employer's work) go after it for you. Then backlog_mark it `
  + `started with the pane. Never a second job on the same thing as one running (sessions lists them). Never anything for his work areas, his `
  + `clients, mail, tickets, money, lights, calendar or media: those gates stay closed in this run. `
const NIGHT_NOW = `Your night shift woke you: Brendon is asleep. Read your backlog and start up to ${JOB_CAP.night} jobs from it. ${JOBS_HOW}`
  + `Nothing worth a job tonight, or thor is not answering: start nothing. The jobs' answers wake you later: night_log each, then session_stop it. `
  + `His morning report goes out by itself, so your whole final answer is exactly (no reply) unless something needs him before morning.`

/** The day check's orders: what each feature asks Raven to look at (its raven.watch), then the job it may start. */
function watchNow(): string {
  const asks = features.filter((f) => f.watch?.check).map((f) => `${f.id}: ${f.watch!.check.trim()}`)
  return [
    `Your ${watchLabel()} woke you.`,
    asks.length ? `Check what the features ask: ${asks.join(' ')}` : 'Check the live snapshot: each feature\'s status line, its agents and its Needs you rows.',
    'Something stalled with no progress since your last look: agent_ask the agent that owns it to act. Tell Brendon only what changed for real '
      + '(money, a launch, a failure that needs him, a decision), in one to three lines; otherwise (no reply).',
    `You may also start ${JOB_CAP.watch} job from the backlog when one fits and none of yours runs. ${JOBS_HOW}`
      + `Never restart valkyrie-api from ${NO_RESTART_ET}.`,
  ].join(' ')
}

const SESSIONS_NOW = 'He has not seen what the watched sessions wrote: only you read it, and what you say is all he gets of it. '
  + 'Read every line. Tell him only what matters, in one to four plain lines in your own words: a job finished or shipped (say the version), '
  + 'failed or blocked, needs him (a question, a permission, an approval, a device update or an app reload), something risky '
  + '(odin\'s CPU or load, data loss, a stuck build) or a real change of plan. Routine progress, narration and steps that went fine get nothing. '
  + 'Never paste what a session wrote. A job you started that reports it is done: session_stop it in this run (that marks it done) and tell him the result in one line. '
  + 'One of his you reopened (session_recover) whose answer settles what he asked: session_stop it too (it stays not done) and tell him the answer.'

async function buildPrompt(events: AgentEvent[], fromBrendon: boolean, mustAnswer = false): Promise<{ system: string; prompt: string; work: string[] }> {
  // his writing rules and Raven's rules note, and the vault notes of what woke it names (lib/raven/vaultMemory.ts)
  const [snapshot, vault] = await Promise.all([ravenLiveSnapshot(), vaultContext(wakingText(events))])
  const system = [ravenBrief({ features: features.filter((f) => f.tools).map((f) => f.id) }), vault.system].filter(Boolean).join('\n\n')
  const cuts = sessionCuts(events)
  const sessions = events.some(isSessionEvent)
  const tends = events.some(isTendEvent)
  const wake = scheduledOf(events)
  const others = events.some((e) => !isBrendonEvent(e) && !isSessionEvent(e) && !isTendEvent(e) && !isScheduleEvent(e))
  const prompt = [
    `Now: ${nyNowLine()}.`,
    '## What woke you',
    events.map((e) => renderEvent(e, cuts.get(e.id) ?? 0)).join('\n'),
    ...(vault.prompt ? [vault.prompt] : []),
    '## Your notebook',
    ravenNotebook().trim() || '(empty. Start one with notebook_set once you learn something worth keeping.)',
    `## The thread, last ${HISTORY} messages, oldest first`,
    renderThread(),
    '## Live snapshot',
    snapshot,
    '## Now',
    fromBrendon
      ? 'Do what he asked with your tools, then give your reply to him as your final answer. He wrote to you: you always answer him, '
        + 'at least one line, never (no reply). A question about a job you handed on (how long, is it done) gets where it stands now: '
        + 'look at the agent or session first (working since when, what it last said, what it waits on).'
        + (mustAnswer ? ' Your first try this run ended with no reply at all, which left him waiting with nothing: answer him now. '
          + 'Whatever that try already did with your tools stays done: never repeat it, look and answer.' : '')
        + (sessions ? ' The watched sessions\' lines above he has not seen: add a line for each thing in them that matters to him '
          + '(finished, failed or blocked, needs him, risky, a change of plan), nothing for the rest.' : '')
      : [
        'Brendon did not write this time.',
        sessions ? SESSIONS_NOW : '',
        tends ? TEND_NOW : '',
        wake ? (wake.kind === 'night' ? NIGHT_NOW : watchNow()) : '',
        // an agent's post and a notice are already in the thread: repeating them is a second row and a second buzz
        others ? 'An agent\'s post or a notice that woke you is already in the thread where he reads it: never repeat it. '
          + 'Answer it only when it needs a decision or a fact from you that the post does not give him, in one or two lines.' : '',
        'Do a follow-up you were given. When nothing here needs him, your whole final answer is exactly (no reply).',
      ].filter(Boolean).join(' '),
  ].join('\n\n')
  return { system, prompt, work: vault.work }
}

// -------------------------------------------------------------- start ----

function postBrief(day: string, text: string): void {
  if (getKv('raven:brief-day') === day) return
  setKv('raven:brief-day', day)
  ensureRavenChannel()
  ravenMessage(text, { meta: { relay: { kind: 'system', from: 'brief', label: 'Morning brief' } }, push: true, title: 'Morning brief' })
}

/** 7:30 AM ET (lib/raven/schedule.ts): what the night's jobs shipped, one post with their screenshots; none shipped, no post. */
export function postMorningReport(now = Date.now()): Message | null {
  const r = morningReport(now, (id) => getRavenFile(id)?.file ?? null)
  markReported(now)
  if (!r) return null
  ensureRavenChannel()
  return ravenMessage(r.text, {
    meta: { ...(r.files.length ? { files: r.files } : {}), relay: { kind: 'system', from: 'nightshift', label: 'Night shift' } },
    push: true, title: 'Night shift',
  })
}

/** Starts Raven: the thread, the hooks other code posts and wakes through, the tools' watcher. Once. */
export function startRaven(feats: RavenFeature[] = []): void {
  if (started) return
  started = true
  features = feats
  ensureRavenChannel()
  // Raven: For you, and the pass a minute that tells him once about each proposal card and feature ask (lib/raven/notify.ts)
  startNotifyWatcher()
  const stale = failStaleRuns(RAVEN_ID)
  if (stale) console.warn(`[raven] closed ${stale} run(s) cut off by the restart`)
  setState({ status: 'idle', statusNote: '', tier: null, model: null, effort: null })
  // what waited for hours is not worth a run now
  const old = openEvents(RAVEN_ID).filter((e) => Date.now() - Date.parse(e.createdAt) > STALE_EVENT_MS)
  if (old.length) claimEvents(RAVEN_ID, 'expired', old.map((e) => e.id))

  setRavenNoticeHandler((n, o) => { postNotice(n, o) })
  setRavenPoster((text, opts) => { ensureRavenChannel(); ravenMessage(text, { refs: opts?.refs, meta: opts?.meta, push: opts?.push }) })
  setRavenWaker((kind, payload) => queueRavenEvent(kind, payload, Number(payload.hop) || 0))
  onBriefWritten(postBrief)
  setWatchLabel(features.find((f) => f.watch?.label)?.watch?.label)
  startRavenSchedule({ wake: (w) => queueRavenEvent('schedule', w), report: postMorningReport })
  try { startRavenTools() } catch (e) { console.error('[raven] tools:', (e as Error).message) }
  try { startVaultMemory({ busy: ravenBusy }) } catch (e) { console.error('[raven] vault memory:', (e as Error).message) }

  const prune = setInterval(() => {
    try { pruneRavenFiles() } catch (e) { console.error('[raven] prune:', (e as Error).message) }
  }, 6 * 3_600_000)
  prune.unref?.()
  setTimeout(() => { try { pruneRavenFiles() } catch { /* next time */ } }, 60_000).unref?.()
  if (openEvents(RAVEN_ID).length) wake(3_000)
  console.log(`[raven] started (${features.length} feature${features.length === 1 ? '' : 's'} with Raven parts)`)
}
