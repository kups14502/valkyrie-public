import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { bump, getAgent, listMessages, type AgentEvent, type Message } from '../agentsStore.js'
import { AREAS } from '../projectAreas.js'
import { MIXABLE_AREAS } from '../projectTypes.js'
import { CONF_DIR, workConf } from '../workConfig.js'
import { sessionAreaById } from './tools/sessions.js'
import { RAVEN_CHANNEL, RAVEN_ID, type RavenEffort, type RavenEngine, type RavenSettings } from './types.js'

// Raven's engine switch (Brendon, Raven thread #5078, 2026-12-15): his runs go to Claude (the default) or to ChatGPT,
// his pick in the Raven tab. ChatGPT runs Raven through the Codex CLI on odin with his ChatGPT Pro sign-in, with the
// same raven MCP server, the same brief, rules, writing rules, notebook and thread in the prompt, and its final answer
// is posted the same way.
//
// Work stays on Claude (his standing rule, 2026-12-15): with ChatGPT picked, a run still goes to Claude when anything
// that woke it comes from a work area (a work area's agent, a work session, a ticket, a proposal, work mail or
// inbox) or his words name a work client or area (thor's vault match, the one that loads a client's notes, or odin's
// copy of the vault's client list when thor does not answer). A ChatGPT run that fails before it acted goes to Claude
// with the reason logged.
//
// The sign-in: ~/.codex-accounts/chatgpt/auth.json, the copy of thor's Codex sign-in the ChatGPT usage card reads
// (lib/chatgptUsage.ts). odin must never refresh it (a refresh rotates the refresh token and revokes thor's). So a
// run never touches that file: it gets its own CODEX_HOME with a copy of the sign-in whose refresh token is a
// placeholder, so a refresh Codex might try fails instead of rotating his. A copy within an hour of expiry is not
// used at all: that run goes to Claude. Other features that run Codex do so on other hosts under their own
// homes; nothing here reaches them.

/** The Codex model Raven uses: the top model his ChatGPT Pro plan lists for Codex (`codex debug models`, 2026-12-15). */
export const CHATGPT_MODEL = process.env.RAVEN_CHATGPT_MODEL || 'gpt-6.3-astra'
const CODEX_BIN = process.env.RAVEN_CODEX_BIN || path.join(homedir(), '.local', 'share', 'raven-codex', 'node_modules', '.bin', 'codex')
const SIGNIN_HOME = process.env.CHATGPT_CODEX_HOME || path.join(homedir(), '.codex-accounts', 'chatgpt')
/** each run's own CODEX_HOME goes under here (Codex refuses a home under /tmp) */
const RUNS_DIR = process.env.RAVEN_CODEX_RUNS || path.join(homedir(), '.local', 'state', 'raven-codex', 'runs')
/** odin's private list of more words that mean work (business and product names: never in this public repo), a JSON array */
const WORK_WORDS_FILE = process.env.RAVEN_WORK_WORDS_FILE || path.join(CONF_DIR, 'raven-work-words.json')
const VAULT_CLIENTS = process.env.RAVEN_VAULT_CLIENTS || path.join(homedir(), 'vault', '10-Work', 'Clients')
const EXPIRY_MARGIN_MS = 60 * 60_000
const SESSION_AREA_WAIT_MS = 3_000
/** his follow-up ("yes, send it") within this long of thread lines that name work stays on Claude */
const FOLLOW_UP_MS = 30 * 60_000

/** "GPT-6.3-Astra" for gpt-6.3-astra. */
export function chatgptLabel(id: string): string {
  return id.split('-').map((p, i) => (i === 0 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join('-')
}

// ------------------------------------------------------------ models ----
//
// The ChatGPT models the Raven tab offers (Brendon, 2026-12-15: "when i switched to chatgpt the model options didnt
// change"): Codex's own catalog for his sign-in (`codex debug models`), the models it lists (not the hidden ones),
// each with the reasoning levels it takes that a Raven run can use (low to max: "ultra" hands work to subagents and
// "persistent" works for hours, and a Raven run has neither). Read from Codex once a day into a cache file; until the
// first read, and when Codex cannot be asked, the list below, each model proven with a real run on 2026-12-15.

/** Raven's efforts, the only ones a ChatGPT pick may take. */
const RUN_EFFORTS: RavenEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export type ChatgptModel = { id: string; label: string; efforts: RavenEffort[]; defaultEffort: RavenEffort; unavailable?: string }

const ALL: RavenEffort[] = RUN_EFFORTS
/** Codex 0.178.0's listed models for his ChatGPT Pro sign-in, each run for real on 2026-12-15 (all answered). */
export const PROVEN_CHATGPT_MODELS: ChatgptModel[] = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ALL, defaultEffort: 'medium' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ALL, defaultEffort: 'low' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ALL, defaultEffort: 'low' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ALL, defaultEffort: 'low' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ALL, defaultEffort: 'low' },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ALL, defaultEffort: 'medium' },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ALL, defaultEffort: 'medium' },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ALL, defaultEffort: 'medium' },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ALL, defaultEffort: 'medium' },
]
const CATALOG_FILE = process.env.RAVEN_CODEX_CATALOG || path.join(path.dirname(RUNS_DIR), 'models.json')
const CATALOG_MAX_AGE_MS = 24 * 60 * 60_000
let catalog: { at: number; models: ChatgptModel[] } | null = null
let catalogReading: Promise<void> | null = null
/** models a run refused as unknown or not allowed, with why (cleared when Codex's catalog is read again) */
const refused = new Map<string, string>()

/** The listed models of a `codex debug models` answer, as the picker shows them; null when it is not one. */
export function parseCatalog(raw: string): ChatgptModel[] | null {
  try {
    const d = JSON.parse(raw) as { models?: { slug?: unknown; display_name?: unknown; visibility?: unknown; default_reasoning_level?: unknown; supported_reasoning_levels?: { effort?: unknown }[] }[] }
    if (!Array.isArray(d.models)) return null
    const out: ChatgptModel[] = []
    for (const m of d.models) {
      if (typeof m.slug !== 'string' || !/^[\w.-]{1,60}$/.test(m.slug) || m.visibility !== 'list') continue
      const levels = (m.supported_reasoning_levels ?? []).map((l) => l?.effort)
      const efforts = RUN_EFFORTS.filter((e) => levels.includes(e))
      if (!efforts.length) continue
      const def = RUN_EFFORTS.includes(m.default_reasoning_level as RavenEffort) && efforts.includes(m.default_reasoning_level as RavenEffort)
        ? m.default_reasoning_level as RavenEffort : efforts.includes('medium') ? 'medium' : efforts[0]
      out.push({ id: m.slug, label: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim().slice(0, 40) : chatgptLabel(m.slug), efforts, defaultEffort: def })
    }
    return out.length ? out : null
  } catch {
    return null
  }
}

/** Ask Codex for its catalog (a sign-in copy that cannot refresh, as a run has), into the cache file. */
async function readCatalog(): Promise<void> {
  if (!chatgptReady().ok) return
  const auth = readSignin()
  if (!auth) return
  const home = path.join(RUNS_DIR, `catalog-${randomUUID()}`)
  await mkdir(RUNS_DIR, { recursive: true, mode: 0o700 })
  await mkdir(home, { mode: 0o700 })
  try {
    const copy: Auth = { ...auth, OPENAI_API_KEY: null, tokens: { ...auth.tokens, refresh_token: 'odin-raven-no-refresh' }, last_refresh: new Date().toISOString() }
    await writeFile(path.join(home, 'auth.json'), JSON.stringify(copy), { mode: 0o600 })
    await writeFile(path.join(home, 'config.toml'), 'check_for_update_on_startup = false\n', { mode: 0o600 })
    const raw = await new Promise<string>((resolve) => {
      const child = spawn(CODEX_BIN, ['debug', 'models'], { cwd: home, env: codexEnv(home), stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
      child.stdout.on('data', (d: Buffer) => { if (out.length < 2_000_000) out += d.toString('utf8') })
      child.on('error', () => { clearTimeout(timer); resolve('') })
      child.on('close', (c) => { clearTimeout(timer); resolve(c === 0 ? out : '') })
    })
    const models = parseCatalog(raw)
    if (!models) { console.warn('[raven] codex debug models gave no listed models; keeping the list Raven has'); return }
    catalog = { at: Date.now(), models }
    refused.clear()
    await writeFile(CATALOG_FILE, JSON.stringify(catalog), { mode: 0o600 })
    // every open app re-reads Raven through the Messages long-poll
    bump()
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * The ChatGPT models the picker offers, the default first if Codex lists it, each with why a run refused it lately.
 * Never waits: a stale or missing list is read again from Codex in the background, and the change reaches the app.
 */
export function chatgptModels(): ChatgptModel[] {
  if (!catalog) {
    try {
      const c = JSON.parse(readFileSync(CATALOG_FILE, 'utf8')) as { at?: unknown; models?: unknown }
      const models = Array.isArray(c.models) ? (c.models as ChatgptModel[]).filter((m) => m && typeof m.id === 'string' && Array.isArray(m.efforts) && m.efforts.length) : []
      if (typeof c.at === 'number' && models.length) catalog = { at: c.at, models }
    } catch { /* not read yet */ }
  }
  if ((!catalog || Date.now() - catalog.at > CATALOG_MAX_AGE_MS) && !catalogReading && !process.env.RAVEN_CODEX_NO_CATALOG) {
    catalogReading = readCatalog().catch((e) => console.warn(`[raven] reading Codex's model list failed: ${(e as Error).message}`)).finally(() => { catalogReading = null })
  }
  const list = catalog?.models ?? PROVEN_CHATGPT_MODELS
  return list.map((m) => (refused.has(m.id) ? { ...m, unavailable: refused.get(m.id) } : m))
}

/** The ChatGPT model and effort a run gets from his pick: a model no longer offered (or refused) is the default, an effort it does not take is its own default. */
export function chatgptPick(pick: { model?: string; effort?: RavenEffort } | undefined): { model: string; effort: RavenEffort } {
  const list = chatgptModels()
  const usable = (id: string | undefined) => list.find((m) => m.id === id && !m.unavailable)
  const m = usable(pick?.model) ?? usable(CHATGPT_MODEL) ?? list.find((x) => !x.unavailable) ?? PROVEN_CHATGPT_MODELS[0]
  const effort = pick?.effort && m.efforts.includes(pick.effort) ? pick.effort : m.defaultEffort
  return { model: m.id, effort }
}

/** A run refused this model (unknown, or not on his plan): the picker shows why and runs fall back to the default. */
export function markChatgptRefused(model: string, why: string): void {
  if (model !== CHATGPT_MODEL) refused.set(model, why.slice(0, 120))
}

/** Whether a Codex failure says the model itself was refused (not a passing error). */
export const isModelRefusal = (m: string): boolean => /model.{0,80}(not supported|not found|does not exist|unknown|not available|no access)/i.test(m)

// ---------------------------------------------------------- work check ----

/** The areas that are work: every client area and 'work' (thor's board area before the split), never personal or server. */
export function workAreas(): Set<string> {
  return new Set(['work', ...AREAS.filter((a) => !MIXABLE_AREAS.includes(a)), ...workConf().franchises.map((f) => f.key)])
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

let clientCache: { at: number; names: string[] } | null = null

/** Client names from odin's copy of the vault (10-Work/Clients, one note each), with the short name in brackets. Held 10 minutes. */
export function vaultClientNames(dir = VAULT_CLIENTS): string[] {
  if (clientCache && Date.now() - clientCache.at < 10 * 60_000 && dir === VAULT_CLIENTS) return clientCache.names
  const names: string[] = []
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue
      const base = f.slice(0, -3)
      if (/\bMOC\b|^Prospects\b/i.test(base)) continue
      const short = /\(([^)]+)\)\s*$/.exec(base)?.[1]
      const long = base.replace(/\s*\([^)]*\)\s*$/, '').trim()
      for (const n of [long, short]) if (n && n.length >= 3) names.push(n)
    }
  } catch { /* no vault copy: the words below still catch the work areas */ }
  if (dir === VAULT_CLIENTS) clientCache = { at: Date.now(), names }
  return names
}

/** The private words file's entries (strings of 2 to 60 characters); none when it is missing or broken. */
function extraWorkWords(): string[] {
  try {
    const list = JSON.parse(readFileSync(WORK_WORDS_FILE, 'utf8')) as unknown
    return Array.isArray(list) ? list.filter((w): w is string => typeof w === 'string' && w.trim().length >= 2 && w.length <= 60).map((w) => w.trim()) : []
  } catch {
    return []
  }
}

/** The words that mark work in his message or a session's name: the businesses, their areas, tickets, proposals, clients. */
function workMatcher(): RegExp {
  const conf = workConf()
  const words = new Set<string>(['proposals?', 'tickets?', 'work mail', 'work inbox'])
  for (const w of extraWorkWords()) words.add(esc(w))
  for (const a of workAreas()) if (a !== 'work') words.add(esc(a))
  for (const f of conf.franchises) {
    for (const w of [f.label, f.company]) if (w && w.length >= 3) words.add(esc(w))
    for (const d of f.ownDomains ?? []) words.add(esc(d))
  }
  for (const n of vaultClientNames()) words.add(esc(n))
  const alt = [...words].sort((a, b) => b.length - a.length).join('|')
  // a name that ends in a symbol (EXP&Co) has no word edge after it
  return new RegExp(`(?<![\\w])(?:${alt})(?![\\w])`, 'i')
}

/** The work word or client a text names, or null. */
export function workNamed(text: string): string | null {
  if (!text.trim()) return null
  const m = workMatcher().exec(text)
  return m ? m[0] : null
}

const s = (v: unknown) => (typeof v === 'string' ? v : '')
const baseKind = (k: string) => k.replace(/^retry:/, '')

/**
 * Why this run is work, or null. An agent of a work area (or one tied to a business), a session the Desk files under
 * a work area, a session or tend check whose name or lines name work, and any text that names a work client or area.
 * vaultWork: thor's matches in a work area for the waking text.
 */
export async function workReason(events: AgentEvent[], vaultWork: string[] = []): Promise<string | null> {
  if (vaultWork.length) return `names a work client (${vaultWork[0]})`
  const areas = workAreas()
  for (const e of events) {
    const p = e.payload
    const kind = baseKind(e.kind)
    if (kind === 'agent_reply' || (kind === 'message' && p.from !== 'brendon')) {
      const a = getAgent(s(p.from))
      if (a && (areas.has(a.area) || a.franchise)) return `woken by @${a.id}, a ${a.area} agent`
    }
    if (kind === 'session_reply' || kind === 'session_progress' || kind === 'session_tend') {
      const id = s(p.sessionId) || s(p.session)
      const area = id ? await Promise.race([sessionAreaById(id).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), SESSION_AREA_WAIT_MS))]) : null
      if (area && areas.has(area)) return `a session in the ${area} area`
      const name = workNamed([s(p.label), s(p.title), s(p.where), s(p.note)].join('\n'))
      if (name) return `a session about ${name}`
    }
    const said = Array.isArray(p.said) ? (p.said as { text?: unknown }[]).map((x) => s(x?.text)).join('\n') : ''
    const name = workNamed([s(p.text), said, s(p.lastAnswer), s(p.lastPrompt)].join('\n'))
    if (name) return kind === 'message' && p.from === 'brendon' ? `his message names ${name}` : `${kind.replace(/_/g, ' ')} names ${name}`
  }
  return null
}

/**
 * His message follows a work talk: his "yes, send it" under a client draft names nothing itself. Only the exchange
 * before it counts, within the half hour: his previous message naming work, or Raven's answer to it that was itself
 * kept on Claude for work. Relays and Raven's other lines (a snapshot names the work agents) never count.
 */
export function workThread(events: AgentEvent[], now = Date.now()): string | null {
  if (!events.some((e) => baseKind(e.kind) === 'message' && e.payload.from === 'brendon')) return null
  const mine = new Set(events.map((e) => Number(e.payload.messageId)).filter((n) => n > 0))
  let recent: Message[] = []
  try { recent = listMessages(RAVEN_CHANNEL, { limit: 12 }) } catch { return null }
  for (const m of recent.slice().reverse()) {
    if (mine.has(m.id)) continue
    if (now - Date.parse(m.createdAt) > FOLLOW_UP_MS) break
    // one hop: a reply kept on Claude only because it followed work does not carry it further
    if (m.author === RAVEN_ID && m.meta.replyTo && /^work stays on Claude/.test(m.meta.engineWhy ?? '') && !/: it follows /.test(m.meta.engineWhy ?? '')) {
      return `it follows thread message ${m.id}, which was work`
    }
    if (m.author === 'brendon') {
      const name = workNamed(m.text)
      return name ? `it follows his message ${m.id}, which names ${name}` : null
    }
  }
  return null
}

/** The engine one run gets: his pick, except work (or a ChatGPT sign-in that cannot run) goes to Claude, with why. */
export async function chooseEngine(settings: RavenSettings, events: AgentEvent[], vaultWork: string[]): Promise<{ engine: RavenEngine; why?: string }> {
  if (settings.engine !== 'chatgpt') return { engine: 'claude' }
  const work = (await workReason(events, vaultWork)) ?? workThread(events)
  if (work) return { engine: 'claude', why: `work stays on Claude: ${work}` }
  const ready = chatgptReady()
  if (!ready.ok) return { engine: 'claude', why: `ChatGPT not ready: ${ready.why}` }
  return { engine: 'chatgpt' }
}

// ------------------------------------------------------------ sign-in ----

type Auth = { auth_mode?: string; OPENAI_API_KEY?: unknown; tokens?: { id_token?: string; access_token?: string; refresh_token?: string; account_id?: string }; last_refresh?: string }

function jwtExp(token: string | undefined): number | null {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof p.exp === 'number' ? p.exp * 1000 : null
  } catch {
    return null
  }
}

function readSignin(): Auth | null {
  try {
    return JSON.parse(readFileSync(path.join(SIGNIN_HOME, 'auth.json'), 'utf8')) as Auth
  } catch {
    return null
  }
}

/** Whether a ChatGPT run can go now: the Codex CLI is here and odin's copy of the sign-in has an hour left. */
export function chatgptReady(now = Date.now()): { ok: true } | { ok: false; why: string } {
  if (!existsSync(CODEX_BIN)) return { ok: false, why: 'the Codex CLI is not installed on odin' }
  const a = readSignin()
  if (!a?.tokens?.access_token) return { ok: false, why: 'no ChatGPT sign-in on odin' }
  const exp = jwtExp(a.tokens.access_token)
  if (exp !== null && exp - now < EXPIRY_MARGIN_MS) return { ok: false, why: 'odin\'s copy of the ChatGPT sign-in has expired (thor\'s Codex refreshes it)' }
  return { ok: true }
}

// ---------------------------------------------------------------- run ----

export class CodexError extends Error {
  detail: string
  constructor(message: string, detail = '') {
    super(message)
    this.detail = detail
  }
}

/** A failed ChatGPT run in a few words, for the log and the reply's note (never the Claude wording of run.ts errorLine). */
export function codexErrorLine(e: unknown): string {
  const m = `${(e as Error)?.message ?? String(e)}`.replace(/\s+/g, ' ').trim()
  if (/usage limit|rate.?limit|limit reached|quota/i.test(m)) return 'its usage limit is reached'
  if (/401|403|unauthori[sz]ed|sign.?in|log.?in|token/i.test(m)) return `its sign-in was refused (${m.slice(0, 160)})`
  return m.replace(/^codex failed:\s*/, '').slice(0, 240) || 'the run failed'
}

/** A TOML basic string: JSON's escapes are TOML's. */
const toml = (v: string) => JSON.stringify(v)

/** The config of one run: the model, effort, the raven MCP server, web search, and none of Codex's own tools that act on odin. */
export function codexConfig(o: { model: string; effort: RavenEffort | null; system: string; mcpUrl: string; token: string }): string {
  return [
    `model = ${toml(o.model)}`,
    ...(o.effort ? [`model_reasoning_effort = ${toml(o.effort)}`] : []),
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    'web_search = "live"',
    'check_for_update_on_startup = false',
    `developer_instructions = ${toml(o.system)}`,
    '',
    // Raven acts only through its own tools: no shell, no files, no browser or computer, no subagents, no plugins
    '[features]',
    ...['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'image_generation',
      'hooks', 'goals', 'memories', 'tool_suggest', 'sleep_tool', 'multi_agent_v2'].map((f) => `${f} = false`),
    '',
    '[agents]',
    'enabled = false',
    '',
    '[mcp_servers.raven]',
    `url = ${toml(o.mcpUrl)}`,
    `http_headers = { "X-Raven-Token" = ${toml(o.token)} }`,
    // Raven's tools run without a prompt, as on Claude (bypassPermissions): their own gates (his message only) still hold
    'default_tools_approval_mode = "approve"',
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 600',
    '',
  ].join('\n')
}

export type CodexRun = { text: string; cred: string; costUsd: null; turns: number | null; durationMs: number; model: string }

/** The child's environment: only what Codex needs, never this process's keys. */
function codexEnv(home: string): NodeJS.ProcessEnv {
  const keep = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'USER', 'LOGNAME', 'SHELL']
  const env: NodeJS.ProcessEnv = { HOME: homedir(), CODEX_HOME: home, NO_COLOR: '1' }
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]
  return env
}

/** What Codex said went wrong, from its JSONL events and stderr. */
export function codexFailure(jsonl: string, stderr: string): string {
  const out: string[] = []
  for (const line of jsonl.split('\n')) {
    let ev: { type?: string; message?: string; error?: { message?: string }; item?: { type?: string; message?: string; severity?: string } }
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'turn.failed') out.push(ev.error?.message ?? 'the turn failed')
    else if (ev.type === 'error') out.push(ev.message ?? 'error')
    else if (ev.item?.type === 'error' && ev.item.severity !== 'warning') out.push(ev.item.message ?? 'error')
  }
  if (!out.length && stderr.trim()) out.push(stderr.trim().split('\n').slice(-3).join(' '))
  return out.join('; ').replace(/\s+/g, ' ').slice(0, 600)
}

/**
 * One Raven run on Codex: its own CODEX_HOME (a copy of the sign-in that cannot refresh, the config above), the prompt
 * on stdin, the final answer read from --output-last-message. Throws CodexError on any failure.
 */
export async function runCodex(o: {
  prompt: string; system: string; effort: RavenEffort | null; mcpUrl: string; token: string; timeoutMs: number; signal: AbortSignal; model?: string
}): Promise<CodexRun> {
  const model = o.model ?? CHATGPT_MODEL
  const ready = chatgptReady()
  if (!ready.ok) throw new CodexError(ready.why)
  const auth = readSignin()!
  const home = path.join(RUNS_DIR, randomUUID())
  const t0 = Date.now()
  await mkdir(RUNS_DIR, { recursive: true, mode: 0o700 })
  await mkdir(home, { mode: 0o700 })
  try {
    // the copy can never rotate his sign-in: its refresh token is a placeholder, and last_refresh is now so Codex does not try
    const copy: Auth = { ...auth, OPENAI_API_KEY: null, tokens: { ...auth.tokens, refresh_token: 'odin-raven-no-refresh' }, last_refresh: new Date().toISOString() }
    await writeFile(path.join(home, 'auth.json'), JSON.stringify(copy), { mode: 0o600 })
    await writeFile(path.join(home, 'config.toml'), codexConfig({ model, effort: o.effort, system: o.system, mcpUrl: o.mcpUrl, token: o.token }), { mode: 0o600 })
    const work = path.join(home, 'work')
    await mkdir(work)
    const last = path.join(home, 'last.txt')
    const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-rules', '-C', work, '-o', last, '-']
    const { code, stdout, stderr, killed } = await new Promise<{ code: number | null; stdout: string; stderr: string; killed: 'timeout' | 'stopped' | null }>((resolve, reject) => {
      const child = spawn(CODEX_BIN, args, { cwd: work, env: codexEnv(home), stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      let why: 'timeout' | 'stopped' | null = null
      const kill = (w: 'timeout' | 'stopped') => { why = w; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5_000).unref?.() }
      const timer = setTimeout(() => kill('timeout'), o.timeoutMs)
      const onAbort = () => kill('stopped')
      o.signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (d: Buffer) => { if (out.length < 4_000_000) out += d.toString('utf8') })
      child.stderr.on('data', (d: Buffer) => { if (err.length < 200_000) err += d.toString('utf8') })
      child.on('error', (e) => { clearTimeout(timer); o.signal.removeEventListener('abort', onAbort); reject(new CodexError(`codex did not start: ${e.message}`)) })
      child.on('close', (c) => { clearTimeout(timer); o.signal.removeEventListener('abort', onAbort); resolve({ code: c, stdout: out, stderr: err, killed: why }) })
      child.stdin.on('error', () => { /* it exited early: close tells why */ })
      child.stdin.end(o.prompt)
    })
    if (killed === 'stopped') throw new CodexError('stopped')
    if (killed === 'timeout') throw new CodexError(`timed out after ${Math.round(o.timeoutMs / 60_000)} minutes`)
    // RAVEN_CODEX_DEBUG (a folder): each run's events and stderr kept there, for a look at what Codex did
    if (process.env.RAVEN_CODEX_DEBUG) {
      await writeFile(path.join(process.env.RAVEN_CODEX_DEBUG, `${path.basename(home)}.jsonl`), `${stdout}\n--- stderr ---\n${stderr}`, { mode: 0o600 }).catch(() => {})
    }
    const failure = codexFailure(stdout, stderr)
    const text = await readFile(last, 'utf8').catch(() => '')
    if (code !== 0 || (!text.trim() && failure)) throw new CodexError(`codex failed: ${failure || `exit ${code}`}`, `${failure}\n${stderr.slice(-1500)}`)
    const turns = stdout.split('\n').filter((l) => l.includes('"item.completed"') && /"type":"(?:mcp_tool_call|tool_call|web_search)"/.test(l)).length
    return { text, cred: 'chatgpt', costUsd: null, turns, durationMs: Date.now() - t0, model }
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

/** For tests: forget the vault client list held in memory. */
export const resetEngineCaches = (): void => { clientCache = null; catalog = null; refused.clear() }
/** For the undo and tests: make sure the runs folder is private. */
export async function ensureRunsDir(): Promise<void> {
  await mkdir(RUNS_DIR, { recursive: true, mode: 0o700 })
  await chmod(RUNS_DIR, 0o700).catch(() => {})
}
