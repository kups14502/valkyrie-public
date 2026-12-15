import axios from 'axios'
import { getToken, clearToken, isTauri } from './auth'

const configuredApiUrl = import.meta.env.VITE_API_URL

// When the app is served from odin over the tailnet (tailscale IP, MagicDNS
// name, or *.ts.net via `tailscale serve`), the same host serves the API — use
// it same-origin so the backend can trust the request by its tailnet socket
// address. The baked-in VITE_API_URL (Cloudflare) is only for the public web
// deployment and the desktop app.
const isTailnetHost = (h: string) =>
  h === 'odin' || h.endsWith('.ts.net')
  || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)

export const onTailnet = typeof window !== 'undefined' && isTailnetHost(window.location.hostname)

const baseURL = configuredApiUrl && !onTailnet
  ? `${configuredApiUrl}/api`
  : '/api'

export const api = axios.create({
  baseURL,
  withCredentials: true,
})

// The desktop app loads its page from the bundle, so window.location.hostname is
// never a tailnet address and the check above always sends it to Cloudflare —
// which means a sign-in even while sitting on the tailnet. The backend decides
// trust from the socket peer address, so the fix is simply to talk to odin
// directly when odin is reachable: /auth/status then reports trusted and
// AuthGate opens on its own, with no token involved.
//
// Tauri only. A browser on the public site must not go probing private
// addresses: it is pointless there and trips Private Network Access warnings.
// VITE_TAILNET_URL (odin's `tailscale serve` HTTPS name, kept in the untracked
// frontend/.env.production.local because this repo is public) is tried too: it
// goes through tailscaled's own proxy and MagicDNS, which answers on networks
// where the raw :8420 listener is slow to come up.
const TAILNET_BASES = [
  'http://100.96.237.89:8420',
  ...(import.meta.env.VITE_TAILNET_URL ? [String(import.meta.env.VITE_TAILNET_URL).replace(/\/+$/, '')] : []),
  'http://odin:8420',
]
// Off the home LAN (a phone hotspot, a carrier network) the first packet to odin
// has to set up a Tailscale path, which often takes longer than a second. A
// probe that gave up at 1.2s left the app on Cloudflare for the whole run, and
// tailnet-only features (Raven) then said they were unavailable.
const PROBE_MS = 4000
const REPROBE_MS = 30_000

async function probe(base: string): Promise<string> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), PROBE_MS)
  try {
    const r = await fetch(`${base}/healthz`, { signal: ctl.signal, cache: 'no-store' })
    if (!r.ok) throw new Error(String(r.status))
    return base
  } finally {
    clearTimeout(timer)
  }
}

/** Every candidate at once; the first to answer wins. */
async function firstTailnetBase(): Promise<string | null> {
  try { return await Promise.any(TAILNET_BASES.map(probe)) } catch { return null }
}

let reprobeStarted = false
// While on Cloudflare, keep looking for odin over the tailnet (every 30s, and
// on focus or when the network comes back), and move to it once it answers.
// While on the tailnet, check it still answers and drop back to Cloudflare when
// it does not, so the dashboard keeps working when the tailnet goes away.
function startReprobe(): void {
  if (reprobeStarted || typeof window === 'undefined') return
  reprobeStarted = true
  let running = false
  const check = async () => {
    if (running) return
    running = true
    try {
      const base = await firstTailnetBase()
      const want = base ? `${base}/api` : baseURL
      if (api.defaults.baseURL !== want) {
        console.info('[api] base moves', { from: api.defaults.baseURL, to: want })
        api.defaults.baseURL = want
        window.dispatchEvent(new Event('valkyrie:api-base'))
      }
    } finally {
      running = false
    }
  }
  setInterval(() => void check(), REPROBE_MS)
  window.addEventListener('online', () => void check())
  window.addEventListener('focus', () => void check())
}

export async function resolveApiBase(): Promise<string> {
  if (onTailnet || !isTauri()) return baseURL
  startReprobe()
  const base = await firstTailnetBase()
  if (base) api.defaults.baseURL = `${base}/api`
  return api.defaults.baseURL ?? baseURL
}

// Attach the self-hosted app token (if present) to every request.
api.interceptors.request.use((config) => {
  const token = getToken()
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status as number | undefined
    const detail = error?.response?.data?.detail as string | undefined
    // A 401 means our token is missing/expired/invalid — drop it so the auth
    // gate re-prompts. The login/status/setup calls are exempt (they 401/409
    // legitimately during normal auth flows).
    const url = String(error?.config?.url || '')
    if (status === 401 && !url.includes('/auth/')) clearToken()
    return Promise.reject({
      ...error,
      isUnauthorized: status === 401,
      isBackendUnavailable: !status || status >= 500,
      detail,
    })
  },
)

export type AuthStatus = { configured: boolean; strict: boolean; trusted?: boolean }
export const fetchAuthStatus = async () => (await api.get<AuthStatus>('/auth/status')).data
export const setupAuth = async (password: string) =>
  (await api.post<{ ok: boolean; otpauthUri: string; secret: string }>('/auth/setup', { password })).data
export const loginAuth = async (password: string, totp: string) =>
  (await api.post<{ token: string; expiresAt: number }>('/auth/login', { password, totp })).data

export type SystemStatus = {
  cpu: { cores: number; loadAvg: [number, number, number]; usage: number }
  memory: { total: number; used: number; free: number; percent: number }
  disk: { total: number; used: number; percent: number }
  uptime: number
  hostname: string
}

export type SessionInfo = {
  id: string
  model: string
  pid: number
  startedAt: string
  cpu: number
  memory: number
  project: string | null
  cwd: string | null
  gitBranch: string | null
  lastActivity: number | null
}

export type UsageBucket = { tokens: number; costUSD: number; messages: number }
export type ProviderUsage = { today: UsageBucket; last7d: UsageBucket; last30d: UsageBucket }

export type ClaudeSession = {
  isActive: boolean
  startTime: string
  endTime: string
  totalTokens: number
  costUSD: number
  models: string[]
  projection: { totalTokens: number; totalCost: number; remainingMinutes: number } | null
  burnRate: { tokensPerMinute: number; costPerHour: number } | null
}

export type ClaudeQuota = {
  sessionPct: number
  weeklyPct: number
  sessionResetsAt: string | null
  weeklyResetsAt: string | null
  status?: string | null
}

export type ClaudeUsageClient = ProviderUsage & {
  id: string
  kind: 'claude'
  label: string
  // the sign-in address for this account, shown on the dashboard so it can be copied
  email?: string
  subscription: string
  byModel: Record<string, UsageBucket>
  session: ClaudeSession | null
  quota: ClaudeQuota | null
  // set when the account's stored sign-in is dead, so quota can't be read at all
  authError?: string | null
}
export type AIClientUsage = ClaudeUsageClient

// The ChatGPT subscription Codex signs in with: shown beside the Claude accounts, never one of
// them (it is not in aiClients, so the account switcher never rotates into it). Read on a Windows
// host from Codex's own sign-in and published over the host-stats bridge (backend
// src/lib/chatgptUsage.ts). state says why there are no numbers, or that they are old.
export type ChatGPTUsage = {
  id: 'chatgpt'
  kind: 'chatgpt'
  label: string
  plan: string | null
  email: string | null
  state: 'ok' | 'stale' | 'expired' | 'signed_out' | 'missing'
  note: string | null
  quota: { sessionPct: number | null; weeklyPct: number | null; sessionResetsAt: string | null; weeklyResetsAt: string | null; sessionNone?: boolean } | null
  limitReached: boolean
  readAt: string | null
  checkedAt: string | null
  host: string | null
}

export type AIUsage = {
  claude: ProviderUsage & {
    byModel: Record<string, UsageBucket>
    session: ClaudeSession | null
    quota: ClaudeQuota | null
  }
  aiClients?: AIClientUsage[]
  /** absent on a backend from before it was added */
  chatgpt?: ChatGPTUsage | null
  updatedAt: string
}

export type ProjectStatus = {
  name: string
  path: string
  status: 'active' | 'paused' | 'idle'
  lastTouched: string
  lastCommit: { subject: string; sha: string; relative: string } | null
  dirty: boolean
  dirtyCount: number
  commitsToday: number
}

// The v1 ~/trading bot's types (TradingStatus and friends) lived here and are
// gone as of 2026-08-04: the only reader was the dashboard's stale "Trading"
// card, and the /api/trading route it fed from stopped being written 2026-07-31.
// The backend route still exists but now has no frontend client.

// v2 trade bot (~/trade-bot): passthrough of the status.json its status.py
// generator writes, plus the backend's `stale` flag.
export type TradeBotArm = { last_run: string | null; ok: boolean; detail: string }

export type TradeBotDoc = {
  generated_at: string
  market: { is_open: boolean; reason: string }
  up: boolean
  up_detail: string
  // The paper arm was retired 2026-08-04, so status.py no longer emits
  // arms.paper, portfolio.paper_*, or experiment.paper_trips.
  arms: {
    live_scan: TradeBotArm
    guard: TradeBotArm
    v1_legacy?: { scheduled: boolean; note: string }
  }
  // Every judge call the bot makes is priced into logs/cost_v2.jsonl, so this
  // is recorded spend end to end: nothing here is modelled from token counts.
  spend: { total_usd: number; today_usd: number; calls_total: number; calls_today: number; since: string | null }
  portfolio: {
    live_equity: number | null
    live_cash: number | null
    // "sample" = a real broker read; "day_open" = the 09:40 fallback, which is
    // NOT a live figure and must be labelled as stale wherever it is shown.
    live_equity_source?: string | null
    live_equity_age_min?: number | null
  }
  history?: {
    window_days: number
    points: { ts: string; total: number }[]
    first_total: number | null
    last_total: number | null
    // change_usd/pct are deposit-adjusted TRADING P&L. net_flows_usd is
    // transfers in/out and is never performance.
    change_usd: number | null
    change_pct: number | null
    net_flows_usd: number | null
    flows_detected: number | null
  }
  // live_trips: distinct closing sell orders since preregistered, counted by
  // status.py from logs/broker_snapshot.json. null = not knowable yet (no
  // snapshot or no pre-registration), which is not the same as zero.
  experiment: { target_trips: number; live_trips: number | null; preregistered: string | null; rules_ok: boolean | null }
}

export type TradeBotStatus = TradeBotDoc & { stale: boolean }

// One name the run's market screen put in front of the judge, straight out of the
// bot's `screen shortlist:` line. rvol null = the bot logged `rvol=?`, i.e. it had
// no volume average for the name — not a relative volume of zero.
export type TradeBotShortlistPick = {
  symbol: string
  change_pct: number | null
  rvol: number | null
}

// One decision the judge made, from scan_v2.log.
// gate: null = nothing proposed, "executed" = orders placed, otherwise why not.
export type TradeBotDecision = {
  ts: string
  arm: 'live'
  regime: string | null
  confidence: number | null
  trade_needed: boolean | null
  trades_proposed: number | null
  summary: string | null
  gate: string | null
  cost_usd: number | null
  /** The candidates this verdict was formed over. Empty/absent when the run
   *  logged no screen; never backfilled from the watchlist. */
  shortlist?: TradeBotShortlistPick[]
}

export type TradeBotPosition = {
  symbol: string
  quantity: number | null
  shares_available_for_sells: number | null
  average_buy_price: number | null
}

export type TradeBotFill = {
  ts: string
  symbol: string
  side: string
  quantity: number | null
  price: number | null
  state: string | null
  placed_agent: string | null
  order_id: string | null
}

// broker_snapshot.json, exported read-only by equity_sampler.py. `realized` is
// computed by the same FIFO/L2 engine stats.py uses, so the two cannot disagree.
export type TradeBotSnapshot = {
  generated_at: string | null
  positions: TradeBotPosition[]
  fills: TradeBotFill[]
  realized: { pnl_usd: number | null; round_trips: number | null }
}

export type TradeBotCaps = {
  min_confidence_to_trade: number | null
  max_position_pct: number | null
  max_single_trade_pct: number | null
  max_trades_per_day: number | null
  daily_loss_limit_pct: number | null
  stop_loss_pct: number | null
  gain_trim_pct: number | null
  gain_trim_partial_pct: number | null
  model: string | null
  watchlist: string[]
  screener: {
    enabled: boolean
    shortlist_size: number | null
    min_abs_change_pct: number | null
    min_market_cap: number | null
    min_relative_volume: number | null
  } | null
  /**
   * Conviction tiers, highest threshold first, so the last entry is the floor
   * below which nothing trades. Empty for a config predating tiers, where
   * min_confidence_to_trade is the single gate. When populated,
   * min_confidence_to_trade is only the bar for FULL size.
   */
  tiers: {
    tier: string
    min_confidence: number
    max_single_trade_pct: number | null
  }[]
}

export type TradeBotPage = {
  generated_at: string
  status: TradeBotDoc
  stale: boolean
  broker: TradeBotSnapshot | null
  broker_error: string | null
  decisions: TradeBotDecision[]
  /** Log verdicts with no recorded judge call behind them (selftest fixtures),
   *  withheld from `decisions`. Reported so the feed is never silently filtered. */
  decisions_unverified?: number
  /** Verified scans older than the ones in `decisions`, cut by the feed's cap.
   *  Reported for the same reason: `decisions.length` is not the full history. */
  decisions_truncated?: number
  config: TradeBotCaps
}

export type LightState = {
  entity_id: string
  name: string
  on: boolean
  unavailable: boolean
  brightness: number | null
  rgb_color: [number, number, number] | null
  color_temp_kelvin: number | null
  color_mode: string | null
  supported_color_modes: string[]
  min_kelvin: number | null
  max_kelvin: number | null
}

export type LightUpdate = {
  entity_id: string | string[]
  state: 'on' | 'off'
  brightness?: number
  rgb_color?: [number, number, number]
  color_temp_kelvin?: number
}

export type ServiceContainer = {
  id: string
  name: string
  image: string
  state: string
  status: string
  ports: string[]
  project: string | null
  composeFile?: string | null
}

export type ServiceUnit = {
  name: string
  load: string
  active: string
  sub: string
  description: string
  scope?: 'user' | 'system'
}

export type ServiceTimer = {
  name: string
  service: string
  next: string
  left: string
  last: string
  passed: string
}

export type ListeningPort = {
  protocol: string
  local: string
  port: number | null
  process: string | null
  pid: number | null
  exposure: 'public' | 'tailscale' | 'local' | 'docker' | 'lan' | 'unknown'
}

export type ComposeFile = {
  path: string
  project: string
}

export type LauncherEntry = {
  id: string
  name: string
  url: string
  category: 'media' | 'home' | 'tools' | 'self' | 'ai' | 'trading' | 'storage'
  owner?: string
  health: 'alive' | 'down' | 'unknown'
  latencyMs: number | null
}

export type ServicesStatus = {
  containers: ServiceContainer[]
  services: ServiceUnit[]
  systemServices?: ServiceUnit[]
  timers?: ServiceTimer[]
  ports?: ListeningPort[]
  composeFiles?: ComposeFile[]
}

export type Activity = {
  id: string
  type: 'commit' | 'trade' | 'backup'
  timestamp: number
  title: string
  subtitle: string | null
  tone: 'ok' | 'watch' | 'alert' | 'dim'
}

export type SystemHistory = {
  samples: { t: number; cpu: number; mem: number; disk: number }[]
  intervalMs: number
  capacity: number
}

export type VaultStatus = {
  container: {
    running: boolean
    healthy: boolean | null
    status: string | null
    startedAt: string | null
  }
  items: {
    total: number
    logins: number
    notes: number
    cards: number
    identities: number
    sshKeys: number
    trash: number
    folders: number
    attachments: number
    sends: number
    users: number
  } | null
  backups: {
    lastAt: string | null
    lastSize: number | null
    count: number
    totalSize: number
    stale: boolean
  }
  updatedAt: string
}

export const fetchSystem = async () => {
  const r = await api.get<SystemStatus | { error?: string; detail?: string }>('/system')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data) throw new Error((r.data as { detail?: string }).detail || 'Invalid system response')
  return r.data as SystemStatus
}

export const fetchSessions = async () => {
  const r = await api.get<SessionInfo[] | { error?: string; detail?: string }>('/sessions')
  if (!Array.isArray(r.data)) throw new Error((r.data as { detail?: string }).detail || 'Invalid sessions response')
  return r.data as SessionInfo[]
}

// ---------- hosts (multi-machine health) ----------
// Mirrors GET /api/hosts: odin measured locally, thor/mimir read from the
// stats each publishes into bifrost. A host with no fresh file comes back
// online:false so the panel can show it as offline rather than erroring.
export type HostMetric = { percent: number; used: number; total: number }
/**
 * A car (backend routes/vehicles.ts, from Home Assistant's Tesla Fleet sensors,
 * read only). state: awake, asleep (its numbers are from when it fell asleep),
 * offline (Home Assistant cannot reach it) or unknown (no status sensor).
 */
export type VehicleStat = {
  model: string | null
  state: 'awake' | 'asleep' | 'offline' | 'unknown'
  /** ms, when the car went into that state */
  since: number | null
  rangeMi: number | null
  chargeLimit: number | null
  charging: 'starting' | 'charging' | 'stopped' | 'complete' | 'disconnected' | 'no_power' | null
  chargerKw: number | null
  chargeRateMph: number | null
  /** ms, when it reaches the limit (only while charging) */
  fullAt: number | null
  cable: boolean | null
  locked: boolean | null
  /** at the Home Assistant home zone, else away (never the place) */
  home: boolean | null
  insideF: number | null
  outsideF: number | null
  climateOn: boolean | null
}
export type HostStat = {
  host: string
  label: string
  os: 'linux' | 'windows' | 'ios' | 'vehicle'
  online: boolean
  stale: boolean
  ts: number | null
  // The phone and tablet only: when tailscale or a Shortcut report last heard from it (ms).
  seen?: number | null
  uptime: number | null
  cpu: { usage: number; cores: number; loadAvg?: [number, number, number] } | null
  memory: HostMetric | null
  // The system disk. `disks` lists every disk (a drive letter on Windows, a
  // mount point on Linux), the system disk first, where the host reports them.
  disk: HostMetric | null
  disks?: (HostMetric & { name: string })[]
  // Only hosts with a battery (the Frame). While the host is offline this is
  // the last reading, taken at ts.
  battery?: { percent: number; status: 'charging' | 'discharging' | 'full' | 'not charging' | 'unknown' } | null
  // Only the cars (os 'vehicle').
  vehicle?: VehicleStat
  error?: string
  // The last hour, a point a minute, oldest first. odin keeps it in memory, so
  // it starts over when the backend restarts.
  history?: { t: number; cpu: number | null; mem: number | null; disk: number | null }[]
}
export const fetchHosts = async () => {
  const r = await api.get<{ hosts: HostStat[] } | { error?: string; detail?: string }>('/hosts')
  const hosts = (r.data as { hosts?: unknown }).hosts
  if (!Array.isArray(hosts)) throw new Error((r.data as { detail?: string }).detail || 'Invalid hosts response')
  return hosts as HostStat[]
}

// ---------- workspaces (the Claude session board) ----------
// Mirrors GET /api/workspaces in backend/src/routes/workspaces.ts: thor's
// collector snapshot merged with odin's own live processes. Every field is
// re-validated here because the payload starts life as a file written by
// another machine, and one bad record must not take the page down.

export type WorkspaceState = 'running' | 'asking' | 'idle' | 'closed'
// personal, server, work, or one more area the host's config defines.
export type WorkspaceArea = string
export type WorkspaceHealth = 'healthy' | 'stale' | 'unhealthy' | 'suspicious'

export type WorkspaceSession = {
  host: string
  sessionId: string | null
  pid: number | null
  name: string | null
  title: string | null
  cwd: string
  // The backend may send null; the leaf folder of cwd is the fallback so the
  // page always has something to label a redacted session with.
  project: string
  area: WorkspaceArea
  state: WorkspaceState
  lastActivityUtc: string | null
  startedAtUtc: string | null
  transcriptBytes: number | null
  messageCount: number | null
  resumeCommand: string | null
  redacted: boolean
}

export type WorkspaceHost = {
  host: string
  health: WorkspaceHealth
  // Age of that host's snapshot, in seconds. Shown whenever health is not good.
  ageSeconds: number | null
  generatedAt: string | null
  producerOk: boolean
  sessionCount: number
  claudeVersion: string | null
  lastBootUtc: string | null
  servedFromCache: boolean
  droppedRecords: number
  // Older sessions the API's payload cap left behind. Not a fault: thor keeps
  // thousands of closed sessions and the route serves the newest slice.
  truncatedRecords: number
  error: string | null
}

export type Workspaces = {
  generatedAt: string | null
  hosts: WorkspaceHost[]
  sessions: WorkspaceSession[]
}

// Either the board, or the fact that the route is not deployed on this backend.
export type WorkspacesResult =
  | { installed: true; data: Workspaces }
  | { installed: false; status: number; detail: string | null }

const WS_STATES: WorkspaceState[] = ['running', 'asking', 'idle', 'closed']
const WS_AREA_RE = /^[a-z][a-z0-9-]{0,23}$/
const WS_HEALTHS: WorkspaceHealth[] = ['healthy', 'stale', 'unhealthy', 'suspicious']

const wsStr = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v : null)
const wsNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const leafFolder = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p

function parseWorkspaceSession(raw: unknown, index: number): WorkspaceSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const cwd = wsStr(r.cwd)
  if (!cwd) return null
  const redacted = r.redacted === true
  return {
    host: wsStr(r.host) ?? `unknown-${index}`,
    sessionId: wsStr(r.sessionId),
    pid: wsNum(r.pid),
    // A redacted session never gets a title or a name rendered, whatever the
    // producer sent: that is client data and it stops here.
    name: redacted ? null : wsStr(r.name),
    title: redacted ? null : wsStr(r.title),
    cwd,
    project: wsStr(r.project) ?? leafFolder(cwd),
    area: typeof r.area === 'string' && WS_AREA_RE.test(r.area) ? r.area : 'personal',
    state: WS_STATES.includes(r.state as WorkspaceState) ? (r.state as WorkspaceState) : 'idle',
    lastActivityUtc: wsStr(r.lastActivityUtc),
    startedAtUtc: wsStr(r.startedAtUtc),
    transcriptBytes: wsNum(r.transcriptBytes),
    messageCount: wsNum(r.messageCount),
    resumeCommand: wsStr(r.resumeCommand),
    redacted,
  }
}

function parseWorkspaceHost(raw: unknown): WorkspaceHost | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const host = wsStr(r.host)
  if (!host) return null
  const known = WS_HEALTHS.includes(r.health as WorkspaceHealth)
  return {
    host,
    // An unrecognized health value is itself a fault, so it reads as unhealthy
    // rather than being quietly drawn as good.
    health: known ? (r.health as WorkspaceHealth) : 'unhealthy',
    ageSeconds: wsNum(r.ageSeconds),
    generatedAt: wsStr(r.generatedAt),
    producerOk: r.producerOk !== false,
    sessionCount: wsNum(r.sessionCount) ?? 0,
    claudeVersion: wsStr(r.claudeVersion),
    lastBootUtc: wsStr(r.lastBootUtc),
    servedFromCache: r.servedFromCache === true,
    droppedRecords: wsNum(r.droppedRecords) ?? 0,
    truncatedRecords: wsNum(r.truncatedRecords) ?? 0,
    error: wsStr(r.error) ?? (known ? null : `unknown health value: ${String(r.health)}`),
  }
}

const missingRouteStatus = (e: unknown): number | null => {
  const status = (e as { response?: { status?: number } } | null)?.response?.status
  // Anything that is not a real launch outcome means the launcher is not usable:
  // 404/501 (never installed), 502 (thor asleep or not answering), 500 (the
  // route exists but is broken). Treating only 404/501 as "missing" left a bare
  // red error on screen for every other cause, which told the user nothing.
  if (typeof status !== 'number') return null
  if (status === 404 || status === 501) return status
  if (status >= 500) return status
  return null
}

const apiDetail = (e: unknown): string | null =>
  wsStr((e as { detail?: unknown } | null)?.detail)
  ?? wsStr((e as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error)

// One row per real session, newest first. Replaces the thread grouping, which
// had to guess which session a folder meant.
export type SessionActivity = 'working' | 'asking' | 'idle' | 'closed'

export type WorkSession = {
  sessionId: string
  title: string
  titleFromClaude: boolean
  project: string
  // work, server, personal or a host-defined area, routed from the cwd by the host out of
  // the same table the Obsidian capture uses, so the two never disagree. odin's
  // private area table can split one of them further (backend lib/projectAreas.ts).
  area: string
  // Which Windows Terminal window this session reopens into, resolved on its
  // host from launch-groups.json. NOT the area: two areas can share one
  // window. It travels in the payload
  // because the desktop app opens its own windows, so it cannot ask the host
  // where a tab belongs.
  launchGroup: string | null
  // The machine this session lives on. Its transcript is local to that machine,
  // so resume, stop and done all have to go back to the same one.
  host: string
  cwd: string | null
  lastActivityUtc: string | null
  bytes: number
  live: boolean
  onDesk: boolean
  activity: SessionActivity
  done: boolean
  resumeCommand: string | null
  // Raven started this conversation (its session tools record the id at creation, backend
  // lib/sessionOrigin.ts); false for his own and on an older API.
  raven: boolean
}

export type SessionsResult =
  | { installed: true; sessions: WorkSession[]; hookRunsSkipped: number }
  | { installed: false; status: number; detail: string | null }

const ACTIVITIES: SessionActivity[] = ['working', 'asking', 'idle', 'closed']

const parseSession = (raw: unknown): WorkSession | null => {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = wsStr(r.sessionId)
  if (!id) return null
  const act = wsStr(r.activity)
  return {
    sessionId: id,
    title: wsStr(r.title) ?? id.slice(0, 8),
    titleFromClaude: r.titleFromClaude === true,
    project: wsStr(r.project) ?? '',
    area: wsStr(r.area) ?? '',
    launchGroup: wsStr(r.launchGroup),
    host: wsStr(r.host) ?? 'thor',
    cwd: wsStr(r.cwd),
    lastActivityUtc: wsStr(r.lastActivityUtc),
    bytes: wsNum(r.bytes) ?? 0,
    live: r.live === true,
    onDesk: r.onDesk === true,
    activity: (ACTIVITIES as string[]).includes(act ?? '') ? (act as SessionActivity) : 'closed',
    done: wsStr(r.disposition) === 'done',
    resumeCommand: wsStr(r.resumeCommand),
    raven: r.startedBy === 'raven',
  }
}

// `phone` is thor's own flag in launch-targets.json: the targets the phone
// terminal offers (personal and work). The desktop dropdown lists all.
// `group` is the Windows Terminal window a session started in this target
// joins. It matters off thor: the desktop app opens that window on ITS OWN
// screen, so the grouping rule has to travel with the target.
// `project` marks a target Add-LaunchTarget made for one Valkyrie project.
export type LaunchTarget = { key: string; label: string; exists: boolean; phone: boolean; project: boolean; group: string | null }

export const fetchLaunchTargets = async (host = 'thor'): Promise<LaunchTarget[]> => {
  try {
    const d = (await api.get<{ targets?: unknown }>(`/hosts/${encodeURIComponent(host)}/launch-targets`)).data
    if (!Array.isArray(d.targets)) return []
    return d.targets
      .map((raw) => {
        const r = (raw ?? {}) as Record<string, unknown>
        const key = wsStr(r.key)
        return key
          ? { key, label: wsStr(r.label) ?? key, exists: r.exists !== false, phone: r.phone === true, project: r.project === true, group: wsStr(r.group) }
          : null
      })
      .filter((x): x is LaunchTarget => x !== null)
  } catch {
    // A backend without the route is not an error worth a banner: the button
    // simply does not appear.
    return []
  }
}

export const startSessionOnHost = async (host: string, target: string) =>
  (await api.post<{ ok: boolean; detail?: string }>(`/hosts/${encodeURIComponent(host)}/launch-new`, { target })).data

// Which machines can start a session, and what each one can do. A host with no
// agent is reported rather than hidden: "mimir needs its agent installed" is
// the answer the new-session menu is being asked for.
export type SessionHost = {
  host: string
  configured: boolean
  reachable: boolean
  canLaunch: boolean
  canPage: boolean
  detail: string | null
}

export const fetchSessionHosts = async (): Promise<SessionHost[]> => {
  try {
    const d = (await api.get<{ hosts?: unknown }>('/session-hosts')).data
    if (!Array.isArray(d.hosts)) return []
    return d.hosts
      .map((raw) => {
        const r = (raw ?? {}) as Record<string, unknown>
        const host = wsStr(r.host)
        return host
          ? {
              host,
              configured: r.configured === true,
              reachable: r.reachable === true,
              canLaunch: r.canLaunch === true,
              canPage: r.canPage === true,
              detail: wsStr(r.detail),
            }
          : null
      })
      .filter((x): x is SessionHost => x !== null)
  } catch {
    // An older backend has no such route. Fall back to what was always true.
    return [{ host: 'thor', configured: true, reachable: true, canLaunch: true, canPage: true, detail: null }]
  }
}

// ------------------------------------------------------------ terminals ----
// The in-page terminal (pages/Terminal.tsx, at /sessions/terminal). Each entry
// is a tmux session on odin whose pane is an SSH client running Claude Code (or
// a shell) on thor. Mirrors backend/src/routes/terminal.ts.

export type TermMode = 'new' | 'resume' | 'shell'

export type TermSession = {
  name: string
  label: string
  mode: TermMode
  host: string
  // The launch-target key for new/shell, the conversation id for resume.
  target: string
  // The conversation running in the pane, for new as well as resume: a new
  // terminal is given its session id up front. Empty for a shell, and for any
  // terminal opened before the backend did this.
  sessionId: string
  createdAt: number
  activityAt: number
  clients: number
  // The command failed and tmux kept the pane so its last screen can be read.
  dead: boolean
  // For a dead pane: ssh's exit status (255 is ssh's own failure) and the last
  // lines it printed. Null and empty on a live one, and on an older API.
  deadStatus: number | null
  deadText: string
  size: string
  // The project the pane was opened for, from tmux's @vk_project option. Empty
  // for a pane opened outside a project, and for any API older than projects.
  projectId: string
  // What Claude in the pane is doing (the words AI > Sessions uses): working,
  // asking (done, with a question or a Next: line for him, or a prompt blocking
  // on him), idle, shell (no Claude) or dead. Undefined on an API older than the
  // Desk; read a missing state as idle.
  state?: PaneState
  // Claude's own name for the session (the pane title it sets, its status glyph
  // removed): the name /rename gives it. Empty when the pane has none.
  title?: string
  // ms epoch when `state` last changed, as the API saw it.
  stateSince?: number
  // ms epoch when the pane last printed (tmux's window activity). activityAt
  // is the session's own, which moves on a key or an attach, never on output.
  // Undefined on an API older than the Desk.
  outputAt?: number
  // While asking: the question or the Next: line itself, one line. Empty otherwise.
  ask?: string
  // Who opened the conversation in this pane: Raven (session_start, session_send starting a main
  // terminal, or session_recover reopening one of his in this pane) or Brendon. Recorded by Raven's
  // tools (backend lib/sessionOrigin.ts paneOrigins), never guessed; 'brendon' on an older API.
  startedBy: 'raven' | 'brendon'
}

export type PaneState = 'working' | 'asking' | 'idle' | 'shell' | 'dead'
const PANE_STATES: PaneState[] = ['working', 'asking', 'idle', 'shell', 'dead']

export type TermStatus = {
  ok: boolean
  tmux: string | null
  ssh: boolean
  remote: string
  serverUp: boolean
  maxSessions: number
}

// target is optional because a project brings its own: the backend resolves a
// new or shell session opened with `project` to that project's launch target.
// automationRev is the rev of the brief the run sheet showed; the backend
// answers 409 "changed since" when the stored brief is newer.
// host 'odin' runs the program on odin itself (the backup when thor is down),
// with target a key from odin's own list (GET /terminal/odin-targets); absent
// is thor. Odin takes new and shell only, with no project, agent or desk.
export type TermOpen =
  | { mode: 'new' | 'shell'; host?: 'thor' | 'odin'; target?: string; project?: string; automation?: string; automationRev?: number; desk?: boolean; prompt?: string; label?: string; cols?: number; rows?: number }
  | { mode: 'resume'; sessionId: string; project?: string; label?: string; cols?: number; rows?: number }

// conversationId is the id minted for a new session, and runId the automation
// run it carries. Both are null on an older API and wherever they do not apply.
export type TermOpenResult = { name: string; session: TermSession | null; conversationId: string | null; runId: string | null }

const TERM_MODES: TermMode[] = ['new', 'resume', 'shell']

const parseTermSession = (raw: unknown): TermSession | null => {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const name = wsStr(r.name)
  if (!name) return null
  const mode = wsStr(r.mode)
  const state = wsStr(r.state)
  return {
    name,
    label: wsStr(r.label) ?? name,
    mode: (TERM_MODES as string[]).includes(mode ?? '') ? (mode as TermMode) : 'shell',
    host: wsStr(r.host) ?? 'thor',
    target: wsStr(r.target) ?? '',
    sessionId: wsStr(r.sessionId) ?? '',
    createdAt: wsNum(r.createdAt) ?? 0,
    activityAt: wsNum(r.activityAt) ?? 0,
    clients: wsNum(r.clients) ?? 0,
    dead: r.dead === true,
    deadStatus: wsNum(r.deadStatus) ?? null,
    deadText: wsStr(r.deadText) ?? '',
    size: wsStr(r.size) ?? '',
    projectId: wsStr(r.projectId) ?? '',
    state: (PANE_STATES as string[]).includes(state ?? '') ? (state as PaneState) : undefined,
    title: wsStr(r.title) ?? '',
    stateSince: wsNum(r.stateSince) ?? undefined,
    outputAt: wsNum(r.outputAt) ?? undefined,
    ask: wsStr(r.ask) ?? '',
    startedBy: r.startedBy === 'raven' ? 'raven' : 'brendon',
  }
}

export const fetchTermSessions = async (): Promise<TermSession[]> => {
  const d = (await api.get<unknown>('/terminal/sessions')).data
  if (!Array.isArray(d)) throw new Error('Invalid terminal sessions response')
  return d.map(parseTermSession).filter((s): s is TermSession => s !== null)
}

// What a terminal is called on screen. The board's title for the conversation
// in the pane wins, because that is the only name that follows what the session
// turned out to be about. The label stored on the tmux session is fixed at
// creation: a terminal opened on the personal target read "personal" for its
// whole life, and only closing and reopening it ever picked up a real title.
export const termLabel = (s: TermSession, titles: Map<string, string>): string => {
  const id = s.sessionId || (s.mode === 'resume' ? s.target : '')
  const live = id ? titles.get(id) : undefined
  return live || s.label || s.name
}

export const fetchTermStatus = async () => (await api.get<TermStatus>('/terminal/status')).data

export const openTermSession = async (body: TermOpen): Promise<TermOpenResult> => {
  const d = (await api.post<Record<string, unknown> | null>('/terminal/sessions', body)).data ?? {}
  return {
    name: wsStr(d.name) ?? '',
    session: parseTermSession(d.session),
    conversationId: wsStr(d.conversationId),
    runId: wsStr(d.runId),
  }
}

export const killTermSession = async (name: string) =>
  (await api.post<{ killed: boolean }>(`/terminal/sessions/${encodeURIComponent(name)}/kill`)).data

// The conversation in a pane, read from the transcript Claude Code writes for
// it and parsed on the server (backend/src/routes/terminal.ts): the session
// page's Chat view draws it (v2/kit/chat). The first read has no cursor and
// answers the newest entries; each later read passes the cursor back and gets
// only what was appended since. reset is the server saying drop what you have
// for these entries: the pane's transcript is another file now (/clear, a new
// session id), or the conversation was rewound (Esc Esc, /rewind) and what
// the page holds is off the live branch. The server only ever sends the live
// branch. A first page can open with a todo entry: the task list as it stood
// where the page starts. usage on an assistant entry is how full the context
// was: input tokens against the model's window.
export type TranscriptKind = 'user' | 'assistant' | 'thinking' | 'tool' | 'result' | 'todo' | 'system'
export type TranscriptTodo = { content: string; status: string }
export type TranscriptUsage = { tokens: number; window: number }
export type TranscriptEntry = {
  id: string
  at: number
  kind: TranscriptKind
  text?: string
  tool?: { name: string; input: unknown; id: string }
  result?: { toolId: string; text: string; isError: boolean; truncated: boolean }
  todos?: TranscriptTodo[]
  model?: string
  usage?: TranscriptUsage
}
export type TranscriptPage = {
  sessionId: string | null
  file: string | null
  cursor: string
  entries: TranscriptEntry[]
  more: boolean
  reset: boolean
}

const TRANSCRIPT_KINDS: TranscriptKind[] = ['user', 'assistant', 'thinking', 'tool', 'result', 'todo', 'system']

const parseTranscriptEntry = (raw: unknown): TranscriptEntry | null => {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = wsStr(r.id)
  const kind = r.kind as TranscriptKind
  if (!id || !TRANSCRIPT_KINDS.includes(kind)) return null
  const e: TranscriptEntry = { id, at: wsNum(r.at) ?? 0, kind }
  if (typeof r.text === 'string') e.text = r.text
  const model = wsStr(r.model)
  if (model) e.model = model
  const t = r.tool as Record<string, unknown> | null | undefined
  if (t && typeof t === 'object' && typeof t.name === 'string') {
    e.tool = { name: t.name, input: t.input ?? null, id: typeof t.id === 'string' ? t.id : '' }
  }
  const res = r.result as Record<string, unknown> | null | undefined
  if (res && typeof res === 'object') {
    e.result = {
      toolId: typeof res.toolId === 'string' ? res.toolId : '',
      text: typeof res.text === 'string' ? res.text : '',
      isError: res.isError === true,
      truncated: res.truncated === true,
    }
  }
  if (Array.isArray(r.todos)) {
    e.todos = r.todos
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => ({ content: typeof x.content === 'string' ? x.content : '', status: typeof x.status === 'string' ? x.status : 'pending' }))
  }
  const u = r.usage as Record<string, unknown> | null | undefined
  if (u && typeof u === 'object') {
    const tokens = wsNum(u.tokens)
    const window = wsNum(u.window)
    if (tokens !== null && window !== null && tokens >= 0 && window > 0) e.usage = { tokens, window }
  }
  return e
}

export const fetchTermTranscript = async (name: string, after?: string | null, signal?: AbortSignal): Promise<TranscriptPage> => {
  const d = (await api.get<unknown>(`/terminal/sessions/${encodeURIComponent(name)}/transcript`, {
    params: after ? { after } : undefined,
    signal,
  })).data
  if (!d || typeof d !== 'object') throw new Error('Invalid transcript response')
  const r = d as Record<string, unknown>
  return {
    sessionId: wsStr(r.sessionId),
    file: wsStr(r.file),
    cursor: typeof r.cursor === 'string' ? r.cursor : '',
    entries: Array.isArray(r.entries) ? r.entries.map(parseTranscriptEntry).filter((x): x is TranscriptEntry => x !== null) : [],
    more: r.more === true,
    reset: r.reset === true,
  }
}

// The only place the terminal page's back buttons may lead besides the board.
// ?back= is a URL anyone can hand the phone, so it is a project path or nothing.
export const PROJECT_BACK_RE = /^\/projects(\/[a-z0-9][a-z0-9-]{0,31})?$/

// Where the in-page terminal lives, optionally landing on one session.
export const termPath = (name?: string | null, back?: string | null): string => {
  if (!name) return '/sessions/terminal'
  const s = `/sessions/terminal?s=${encodeURIComponent(name)}`
  return back && PROJECT_BACK_RE.test(back) ? `${s}&back=${encodeURIComponent(back)}` : s
}

// ---------------------------------------------------------------- desk RGB ----
// thor's desk lighting, the two actions its desktop buttons already have.
// `state` is what the desk is doing: 'lit' is a live fact (the storm is
// streaming), 'dark' is inferred on thor from which button ran last, and
// 'unknown' means relight was the last press and nothing is streaming, so it
// failed. 'screen' means screen sync is running: the desk and the bulbs follow
// thor's main monitor (C:\Thor\ThorRGB\screen_sync.py).

export type ThorRgbMode = 'relight' | 'dark' | 'screen' | 'screen-off'
export type ThorRgbTask = { registered: boolean; lastRun: string | null; lastResult: number | null }
export type ThorRgbState = {
  installed: boolean
  state: 'lit' | 'dark' | 'screen' | 'unknown'
  openrgb: boolean
  storm: boolean
  screen: boolean
  tasks: Record<'relight' | 'dark', ThorRgbTask>
}

const parseRgbTask = (raw: unknown): ThorRgbTask => {
  const r = (raw ?? {}) as Record<string, unknown>
  return {
    registered: r.registered === true,
    lastRun: wsStr(r.lastRun),
    lastResult: wsNum(r.lastResult),
  }
}

const RGB_ABSENT: ThorRgbState = {
  installed: false,
  state: 'unknown',
  openrgb: false,
  storm: false,
  screen: false,
  tasks: { relight: { registered: false, lastRun: null, lastResult: null }, dark: { registered: false, lastRun: null, lastResult: null } },
}

export const fetchThorRgb = async (): Promise<ThorRgbState> => {
  let payload: unknown
  try {
    payload = (await api.get<unknown>('/hosts/thor/rgb')).data
  } catch (e) {
    // An old backend, or thor asleep. The panel says so calmly rather than
    // throwing a red banner across the Lights page.
    if (missingRouteStatus(e)) return RGB_ABSENT
    throw e
  }
  const p = (payload ?? {}) as Record<string, unknown>
  const state = wsStr(p.state)
  return {
    installed: true,
    state: state === 'lit' || state === 'dark' || state === 'screen' ? state : 'unknown',
    openrgb: p.openrgb === true,
    storm: p.storm === true,
    screen: p.screen === true,
    tasks: {
      relight: parseRgbTask((p.tasks as Record<string, unknown> | undefined)?.relight),
      dark: parseRgbTask((p.tasks as Record<string, unknown> | undefined)?.dark),
    },
  }
}

export const setThorRgb = async (mode: ThorRgbMode) =>
  (await api.post<{ ok: boolean; mode?: string; detail?: string }>('/hosts/thor/rgb', { mode })).data

// The bulbs' side of screen sync: which bulbs are following the screen.
export type ScreenSyncState = { active: boolean; bulbs: string[] }
export const fetchScreenSync = async (): Promise<ScreenSyncState> => {
  const p = ((await api.get<unknown>('/lights/screen')).data ?? {}) as Record<string, unknown>
  return { active: p.active === true, bulbs: Array.isArray(p.bulbs) ? p.bulbs.filter((b): b is string => typeof b === 'string') : [] }
}

// Every machine's sessions in one list: thor in full, the others only where
// they are still current (the backend's SESSION_MERGE_DAYS window). Falls back
// to thor alone against a backend that predates /session-board.
export const fetchSessionList = async (): Promise<SessionsResult> => {
  let payload: unknown
  try {
    payload = (await api.get<unknown>('/session-board')).data
  } catch (e) {
    const merged = missingRouteStatus(e)
    if (merged === 404) {
      try {
        payload = (await api.get<unknown>('/hosts/thor/sessions')).data
      } catch (inner) {
        const status = missingRouteStatus(inner)
        if (status) return { installed: false, status, detail: apiDetail(inner) }
        throw inner
      }
    } else if (merged) {
      return { installed: false, status: merged, detail: apiDetail(e) }
    } else {
      throw e
    }
  }
  const p = (payload ?? {}) as Record<string, unknown>
  if (!Array.isArray(p.sessions)) throw new Error(apiDetail(p) ?? 'Invalid sessions response')
  return {
    installed: true,
    sessions: p.sessions.map(parseSession).filter((x): x is WorkSession => x !== null),
    hookRunsSkipped: wsNum(p.hookRunsSkipped) ?? 0,
  }
}

// One call carries the whole selection. The host rewrites its disposition file
// whole on every write, so a row-per-request fan-out loses marks: each request
// reads the same copy and the last one back is the only one that survives.
export const setSessionsDone = async (sessionIds: string[], done: boolean, host = 'thor') =>
  (await api.post<{ ok: boolean; count?: number; detail?: string }>(`/hosts/${encodeURIComponent(host)}/sessions/disposition`, {
    sessionIds, disposition: done ? 'done' : 'open',
  })).data

export const setSessionDone = async (sessionId: string, done: boolean, host = 'thor') =>
  setSessionsDone([sessionId], done, host)

export type ThreadDisposition = 'active' | 'parked' | 'done'

export type WorkThread = {
  threadId: string
  label: string
  path: string
  latestSessionId: string | null
  live: boolean
  liveCount: number
  activity: 'working' | 'asking' | 'idle' | 'closed'
  labelSource: 'user' | 'topic' | 'folder'
  userLabelled: boolean
  redacted: boolean
  sessions: number
  disposition: ThreadDisposition
  lastActivityUtc: string | null
}

export type ThreadsResult =
  | { installed: true; threads: WorkThread[] }
  | { installed: false; status: number; detail: string | null }

const DISPOSITIONS: ThreadDisposition[] = ['active', 'parked', 'done']

const parseThread = (raw: unknown): WorkThread | null => {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = wsStr(r.threadId)
  if (!id) return null
  const d = wsStr(r.disposition)
  const src = wsStr(r.labelSource)
  return {
    threadId: id,
    label: wsStr(r.label) ?? id,
    path: wsStr(r.path) ?? '',
    latestSessionId: wsStr(r.latestSessionId),
    live: r.live === true,
    liveCount: wsNum(r.liveCount) ?? 0,
    activity: (['working', 'asking', 'idle', 'closed'] as const).includes(wsStr(r.activity) as never)
      ? (wsStr(r.activity) as 'working' | 'asking' | 'idle' | 'closed')
      : 'closed',
    labelSource: src === 'user' || src === 'topic' ? src : 'folder',
    userLabelled: r.userLabelled === true,
    redacted: r.redacted === true,
    sessions: wsNum(r.sessions) ?? 0,
    // An unknown or missing disposition means active: threads exist before the
    // store has an opinion about them, and nothing needed backfilling.
    disposition: (DISPOSITIONS as string[]).includes(d ?? '') ? (d as ThreadDisposition) : 'active',
    lastActivityUtc: wsStr(r.lastActivityUtc),
  }
}

export const fetchThreads = async (): Promise<ThreadsResult> => {
  let payload: unknown
  try {
    payload = (await api.get<unknown>('/hosts/thor/threads')).data
  } catch (e) {
    const status = missingRouteStatus(e)
    if (status) return { installed: false, status, detail: apiDetail(e) }
    throw e
  }
  const p = (payload ?? {}) as Record<string, unknown>
  if (!Array.isArray(p.threads)) throw new Error(apiDetail(p) ?? 'Invalid threads response')
  return { installed: true, threads: p.threads.map(parseThread).filter((t): t is WorkThread => t !== null) }
}

// Open a session in a terminal on THIS machine, over SSH to the host that owns
// it. Only the desktop app can do this: a web page cannot start a process. The
// Rust side re-validates both arguments, so this is a convenience wrapper, not
// the security boundary.
// Which machine the app is running on, lowercased, or null in a browser. Lets
// "open" mean the same thing everywhere: put a terminal in front of me.
export const stopSessionOnHost = async (sessionId: string, host = 'thor') =>
  (await api.post<{ ok: boolean; detail?: string }>(`/hosts/${encodeURIComponent(host)}/stop`, { sessionId })).data

export const localHostname = async (): Promise<string | null> => {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return (await invoke<string>('local_hostname')) || null
  } catch { return null }
}

// `group` names the Windows Terminal window the tab joins, so recovering a
// desk on the laptop lands work and personal in their own windows the way it
// already does on thor. Left out, every tab opened detached and had to be
// dragged together by hand.
export const openSessionHere = async (
  sessionId: string,
  host = '100.118.7.57',
  group: string | null = null,
): Promise<void> => {
  if (!isTauri()) throw new Error('only the desktop app can open a local terminal')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_session_ssh', { sessionId, host, group })
}

// Start a NEW session in front of me, rather than on the machine that hosts it.
// "New session" always asked the host's own agent, which opens the window on
// THAT host: pressing it at mimir put a tab on thor's screen and left mimir
// with a row in the list and nothing to type into. Resume had a local path
// from the start; this is the same hop for a target key instead of an id.
export const openNewSessionHere = async (
  target: string,
  host = '100.118.7.57',
  group: string | null = null,
): Promise<void> => {
  if (!isTauri()) throw new Error('only the desktop app can open a local terminal')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('open_new_ssh', { target, host, group })
}

export const setThreadDisposition = async (threadId: string, disposition: ThreadDisposition) =>
  (await api.post<{ ok: boolean; detail?: string }>('/hosts/thor/threads/disposition', { threadId, disposition })).data

export const setThreadLabel = async (threadId: string, label: string) =>
  (await api.post<{ ok: boolean; detail?: string }>('/hosts/thor/threads/label', { threadId, label })).data

export const fetchWorkspaces = async (): Promise<WorkspacesResult> => {
  let payload: unknown
  try {
    payload = (await api.get<unknown>('/workspaces')).data
  } catch (e) {
    const status = missingRouteStatus(e)
    if (status) return { installed: false, status, detail: apiDetail(e) }
    throw e
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid workspaces response')
  const p = payload as Record<string, unknown>
  if (!Array.isArray(p.hosts) || !Array.isArray(p.sessions)) {
    throw new Error(apiDetail(p) ?? 'Invalid workspaces response: hosts or sessions missing')
  }
  return {
    installed: true,
    data: {
      generatedAt: wsStr(p.generatedAt),
      hosts: p.hosts.map(parseWorkspaceHost).filter((h): h is WorkspaceHost => h !== null),
      sessions: p.sessions
        .map((s, i) => parseWorkspaceSession(s, i))
        .filter((s): s is WorkspaceSession => s !== null),
    },
  }
}

// Launching a session on thor is not implemented on the backend yet, so a
// 404/501 is reported as its own state: the page says "launcher not installed"
// instead of showing a red failure the user can do nothing about.
export type LaunchResult =
  | { ok: true; detail: string | null }
  | { ok: false; notInstalled: true; status: number; detail: string | null }

export const launchSessionOnHost = async (sessionId: string | null, cwd: string, host = 'thor'): Promise<LaunchResult> => {
  try {
    const r = await api.post<{ ok?: boolean; error?: string; detail?: string }>(`/hosts/${encodeURIComponent(host)}/launch`, { sessionId, cwd })
    if (r.data && r.data.ok === false) throw new Error(r.data.detail || r.data.error || 'launch failed')
    return { ok: true, detail: wsStr(r.data?.detail) }
  } catch (e) {
    const status = missingRouteStatus(e)
    if (status) return { ok: false, notInstalled: true, status, detail: apiDetail(e) }
    throw new Error(apiDetail(e) ?? (e as Error).message ?? 'launch failed', { cause: e })
  }
}

export const fetchAIUsage = async () => {
  const r = await api.get<AIUsage | { error?: string; detail?: string }>('/ai-usage')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data) throw new Error((r.data as { detail?: string }).detail || 'Invalid AI usage response')
  return r.data as AIUsage
}

export const fetchTradeBotStatus = async () => {
  const r = await api.get<TradeBotStatus | { error?: string; detail?: string }>('/tradebot/status')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data) throw new Error((r.data as { detail?: string }).detail || 'Invalid trade bot response')
  return r.data as TradeBotStatus
}

export const fetchTradeBotPage = async () => {
  const r = await api.get<TradeBotPage | { error?: string; detail?: string }>('/tradebot/page')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data || !('status' in r.data)) {
    throw new Error((r.data as { detail?: string }).detail || 'Invalid trade bot page response')
  }
  return r.data as TradeBotPage
}

export const fetchLights = async () => {
  const r = await api.get<LightState[] | { error?: string; detail?: string }>('/lights')
  if (!Array.isArray(r.data)) throw new Error((r.data as { detail?: string }).detail || 'Invalid lights response')
  return r.data as LightState[]
}

export const setLight = async (update: LightUpdate) => {
  const r = await api.post<{ ok: boolean; error?: string; detail?: string }>('/lights/turn', update)
  if (!r.data.ok) throw new Error(r.data.detail || r.data.error || 'Failed to update light')
  return r.data
}

/**
 * Follow the sun, as GET /lights/schedule gives it (the backend's lib/lightSchedule.ts and lightFollow.ts): the one
 * saved setting Raven's light_schedule also reads and writes, what the sun puts the lights at now, and each light.
 */
export type FollowLightState = {
  entity: string
  name: string
  follow: 'following' | 'paused' | 'sunrise' | 'screen sync' | 'off' | 'unavailable' | 'waiting' | 'idle'
  /** a paused light: since when (ISO) and why ('set by hand', 'changed outside Valkyrie') */
  pausedAt?: string
  why?: string
}
export type FollowSunState = {
  on: boolean
  running: boolean
  now: { mode: 'day'; kelvin: number } | { mode: 'night'; percent: number; rgb: [number, number, number]; bedtime: string } | null
  sun: { up: boolean; sunrise: string; sunset: string } | null
  lights: FollowLightState[]
}
type ScheduleBody = { follow?: FollowSunState; ok?: boolean; warning?: string; error?: string; detail?: string }
const followOf = (data: ScheduleBody | undefined, what: string): FollowSunState => {
  if (!data?.follow || typeof data.follow.on !== 'boolean') throw new Error(data?.error || data?.detail || `Invalid ${what} response`)
  return data.follow
}

export const fetchFollowSun = async () => followOf((await api.get<ScheduleBody>('/lights/schedule')).data, 'light schedule')

/** Follow the sun on or off: the same follow.on light_schedule's followSun sets. */
export const setFollowSun = async (on: boolean) =>
  followOf((await api.post<ScheduleBody>('/lights/schedule', { follow: { on } }, { timeout: 90_000 })).data, 'light schedule')

/** Lights paused from following (set by hand) follow the sun again now. */
export const resumeFollowSun = async (entityIds: string[]) =>
  followOf((await api.post<ScheduleBody>('/lights/follow/resume', { entity_id: entityIds })).data, 'resume')

export const fetchLauncher = async () => {
  const r = await api.get<LauncherEntry[] | { error?: string; detail?: string }>('/launcher')
  if (!Array.isArray(r.data)) throw new Error((r.data as { detail?: string }).detail || 'Invalid launcher response')
  return r.data as LauncherEntry[]
}

export const fetchServices = async () => {
  const r = await api.get<ServicesStatus | { error?: string; detail?: string }>('/services')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data) throw new Error((r.data as { detail?: string }).detail || 'Invalid services response')
  return r.data as ServicesStatus
}

export const restartService = async (kind: 'container' | 'service', name: string) => {
  const r = await api.post<{ ok?: boolean; error?: string; detail?: string }>('/services/restart', { kind, name })
  if (!r.data.ok) throw new Error(r.data.detail || r.data.error || 'restart failed')
  return r.data
}

export const fetchActivity = async () => {
  const r = await api.get<Activity[] | { error?: string; detail?: string }>('/activity')
  if (!Array.isArray(r.data)) throw new Error((r.data as { detail?: string }).detail || 'Invalid activity response')
  return r.data as Activity[]
}

export const fetchSystemHistory = async () => {
  const r = await api.get<SystemHistory | { error?: string; detail?: string }>('/system/history')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data) throw new Error((r.data as { detail?: string }).detail || 'Invalid history response')
  return r.data as SystemHistory
}

export const fetchVault = async () => {
  const r = await api.get<VaultStatus | { error?: string; detail?: string }>('/vault')
  if (!r.data || typeof r.data !== 'object' || 'error' in r.data) throw new Error((r.data as { detail?: string }).detail || 'Invalid vault response')
  return r.data as VaultStatus
}

export const fetchProjects = async () => {
  const r = await api.get<ProjectStatus[] | { error?: string; detail?: string }>('/projects')
  if (!Array.isArray(r.data)) throw new Error((r.data as { detail?: string }).detail || 'Invalid projects response')
  return r.data as ProjectStatus[]
}

// ---------- Plex ----------

// Movies and TV are on odin's Plex ("main"); music is on LogicServer ("music"),
// a second server the backend reaches over the tailnet.
export type PlexServerName = 'main' | 'music'
export type PlexSection = { key: string; title: string; type: 'movie' | 'show' | 'artist'; count: number; server: PlexServerName }

export type PlexItem = {
  ratingKey: string
  type: string
  title: string
  year: number | null
  summary: string
  thumb: string | null
  art: string | null
  rating: number | null
  contentRating: string | null
  duration: number | null
  addedAt: number | null
  leafCount: number | null
  childCount: number | null
  // Path on watch.plex.tv, when Plex has a catalog match for this item.
  watchPath: string | null
}

export type PlexLibraryPage = { total: number; offset: number; items: PlexItem[] }

export type MediaSearchResult = {
  kind: 'movie' | 'show' | 'album'
  title: string
  // Album artist; null for movies and shows.
  artist: string | null
  year: number | null
  overview: string
  poster: string | null
  tmdbId: number | null
  tvdbId: number | null
  foreignAlbumId: string | null
  inLibrary: boolean
  downloaded: boolean
}

export type MediaRequestEntry = {
  at: string
  kind: 'movie' | 'show' | 'album' | 'message'
  title?: string
  artist?: string
  year?: number
  message?: string
  // Live, from the *arrs and Plex. An item with no tone had its lookup fail,
  // so its status is still the journal's.
  status?: string
  tone?: 'done' | 'active' | 'stuck' | 'waiting'
  progress?: number
  journalStatus?: string
}

export type MediaDownload = {
  kind: 'movie' | 'show' | 'album'
  title: string
  status: string
  progress: number
  timeleft: string | null
  // trackedDownloadState, and whether the *arr cannot import it by itself.
  state?: string
  stuck?: boolean
  message?: string
}

// Poster URLs need auth, but an <img> tag can't set an Authorization header —
// so a short-lived IMAGE-SCOPED token rides the URL instead (never the 30-day
// app token: URLs end up in proxy logs and browser caches). Tailnet clients
// don't need it at all (trusted by socket address).
let imgToken: { token: string; expiresAt: number } | null = null

// Bumped whenever an image URL built now would differ from one built before
// (a token arrived or renewed), so render-time URLs can be memo keys.
let imgRev = 0
const imgListeners = new Set<() => void>()
export const subscribeImgAuth = (l: () => void) => {
  imgListeners.add(l)
  return () => { imgListeners.delete(l) }
}
export const imgAuthRev = () => imgRev

export const fetchImgToken = async () => {
  const r = await api.get<{ token: string; expiresAt: number }>('/plex/img-token')
  // A new token changes every image URL, so the browser would fetch every
  // poster again: keep the one the URLs carry while it has hours left.
  if (!imgToken || imgToken.expiresAt < Date.now() + 3 * 3600_000) {
    imgToken = r.data
    imgRev++
    imgListeners.forEach((l) => l())
  }
  return r.data
}

// Image URLs are built on the API base in use NOW, never the one this module
// started with: the desktop app moves api.defaults.baseURL to odin's tailnet
// address in resolveApiBase, after import. A URL is therefore only good for
// the moment it is built: build it at render time and never persist it (cache
// the Plex path instead).
const imgBase = () => api.defaults.baseURL ?? baseURL

/** True when the API base in use trusts this client by its tailnet address, so image URLs need no token. */
export const imgTrusted = (): boolean => {
  const b = imgBase()
  return b.startsWith('/') ? onTailnet : TAILNET_BASES.some((t) => b.startsWith(`${t}/`))
}

export const plexImg = (path: string, w = 300, opts: { server?: PlexServerName; h?: number } = {}): string => {
  const params = new URLSearchParams({ path, w: String(w) })
  if (opts.h) params.set('h', String(opts.h))
  if (opts.server === 'music') params.set('server', 'music')
  if (!imgTrusted() && imgToken && imgToken.expiresAt > Date.now() + 60_000) params.set('token', imgToken.token)
  return `${imgBase()}/plex/img?${params.toString()}`
}

// Album art and artist photos: square, off the music server.
export const musicImg = (path: string, w = 300): string => plexImg(path, w, { server: 'music', h: w })

/** The Plex path inside an image URL an older build persisted (null when it is not one). */
export const plexImgPath = (url: unknown): string | null => {
  if (typeof url !== 'string' || !url.includes('/plex/img?')) return null
  try {
    return new URL(url, 'http://local').searchParams.get('path')
  } catch {
    return null
  }
}

export type PlexServer = { machineIdentifier: string; friendlyName: string; version: string }

export const fetchPlexServer = async () => (await api.get<PlexServer>('/plex/server')).data

// Deep links into Plex itself. Valkyrie can't AirPlay (a page can only cast a
// <video> it owns), so "watch on the TV" means handing off to a real Plex
// client, which offers AirPlay from its own player.
//
// app.plex.tv serves no apple-app-site-association (verified: 404), so an https
// link can never open the native iOS/iPadOS app — it only ever lands in Plex
// Web. The native app registers the plex:// scheme instead, so Apple touch
// devices get that and everything else gets the web app. Same split, and the
// same URL shapes, that Overseerr uses.
const metadataKey = (ratingKey: string) => `%2Flibrary%2Fmetadata%2F${ratingKey}`

// The link that actually opens a specific title in the Plex app on iOS/iPadOS.
//
// watch.plex.tv publishes an apple-app-site-association listing both Plex app
// IDs (including the rewritten tv.plex.rn.app) with /movie/* and /show/*
// components, so iOS hands these to the app. Verified against the live AASA.
// Two things this is NOT:
//   - app.plex.tv, which publishes no AASA at all (404) and can only ever land
//     in Plex Web, and whose item identity hides behind a # fragment that
//     universal-link matching never evaluates.
//   - plex://preplay/?metadataKey=…, which the rewritten app opens on its Home
//     screen while ignoring the item entirely (observed on a real iPad).
// It must be followed by a genuine link tap, not a scripted location assignment,
// or iOS treats it as a plain navigation and universal-link matching is skipped.
// So callers render a bare <a href> for this and do NOT route it through
// openInApp(). It costs one extra tap to start playback, since it lands on the
// title's details screen rather than a preplay screen.
export const plexWatchLink = (watchPath: string): string => `https://watch.plex.tv${watchPath}`

// The native app (iOS, Android, desktop) registers the plex:// scheme.
export const plexAppItemLink = (machineIdentifier: string, ratingKey: string): string =>
  `plex://preplay/?metadataKey=${metadataKey(ratingKey)}&server=${machineIdentifier}`

export const plexAppHomeLink = (): string => 'plex://'

// Plex Web. A bare #!/server/<id> is not a route, so "home" is the app root.
export const plexWebItemLink = (machineIdentifier: string, ratingKey: string): string =>
  `https://app.plex.tv/desktop#!/server/${machineIdentifier}/details?key=${metadataKey(ratingKey)}`

export const plexWebHomeLink = (): string => 'https://app.plex.tv/desktop'

// Always try the Plex app, and only fall back to the web player if nothing took
// over the page.
//
// Deciding by user agent (what this used to do) is wrong in both directions: a
// device we didn't recognize got the website even with Plex installed, and a
// phone without Plex got a dead tap. Firing the scheme and watching for the page
// to be backgrounded works everywhere, because the app taking focus is the
// signal, not a UA string.
// True when the click should be left to the browser: the desktop app (where
// navigating the top-level webview to an external URL would replace Valkyrie's
// own UI with a web page and strand the window), or a modified/middle click the
// user meant to open in a new tab.
export function shouldDeferAppClick(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; button: number }): boolean {
  return isTauri() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0
}

// Spotify: the app registers spotify://, and open.spotify.com is the web player.
export const spotifyAppLink = (): string => 'spotify://'
export const spotifyWebLink = (): string => 'https://open.spotify.com'

const FALLBACK_DELAY_MS = 1200

export function openInApp(appUrl: string, webUrl: string): void {
  let handedOff = false
  const mark = () => { handedOff = true }
  document.addEventListener('visibilitychange', mark, { once: true })
  window.addEventListener('pagehide', mark, { once: true })
  window.addEventListener('blur', mark, { once: true })

  const startedAt = Date.now()
  window.location.href = appUrl

  window.setTimeout(() => {
    document.removeEventListener('visibilitychange', mark)
    window.removeEventListener('pagehide', mark)
    window.removeEventListener('blur', mark)
    // A timer that fires much later than scheduled means the page was frozen
    // while another app had focus, so the hand-off DID work and this is running
    // on the way back. Navigating now would dump the user into a stray Plex Web
    // page (and from a home-screen app, an external URL spawns Safari, which is
    // the "browser open to plex when I came back" seen on the iPad).
    const firedLate = Date.now() - startedAt > FALLBACK_DELAY_MS + 600
    if (handedOff || firedLate || document.hidden) return
    window.location.href = webUrl
  }, FALLBACK_DELAY_MS)
}

export const fetchPlexSections = async () => (await api.get<PlexSection[]>('/plex/sections')).data
export const fetchPlexLibrary = async (section: string, offset: number, opts: { search?: string; sort?: string } = {}) => {
  const r = await api.get<PlexLibraryPage>('/plex/library', {
    params: { section, offset, limit: 60, search: opts.search || undefined, sort: opts.sort || undefined },
  })
  return r.data
}
export const fetchPlexRecent = async (limit = 24) =>
  (await api.get<{ items: PlexItem[] }>('/plex/recent', { params: { limit } })).data.items
export const searchMediaRequests = async (q: string) =>
  (await api.get<{ results: MediaSearchResult[] }>('/plex/request/search', { params: { q } })).data.results
export const addMediaRequest = async (r: MediaSearchResult) =>
  (await api.post<{ ok: boolean; detail: string }>('/plex/request/add', {
    kind: r.kind,
    tmdbId: r.tmdbId ?? undefined,
    tvdbId: r.tvdbId ?? undefined,
    foreignAlbumId: r.foreignAlbumId ?? undefined,
  })).data
export const sendMediaMessage = async (message: string) =>
  (await api.post<{ ok: boolean; detail: string }>('/plex/request/message', { message })).data
export const fetchMediaRequests = async () =>
  (await api.get<{ requests: MediaRequestEntry[] }>('/plex/requests')).data.requests
export const fetchMediaDownloads = async () =>
  (await api.get<{ downloads: MediaDownload[] }>('/plex/downloads')).data.downloads

// ---------- Music ----------
//
// Plex's hierarchy as the backend normalizes it: artist -> album -> track.
// Tracks carry a streamKey for /plex/music/stream, which the in-page player
// (lib/player.ts) direct-plays; nothing here hands off to the Plex app.

export type MusicArtist = {
  ratingKey: string
  title: string
  thumb: string | null
  art: string | null
  summary: string
  genres: string[]
  albumCount: number | null
  addedAt: number | null
  lastPlayedAt: number | null
}

export type MusicAlbum = {
  ratingKey: string
  title: string
  artist: string
  artistKey: string | null
  year: number | null
  thumb: string | null
  trackCount: number | null
  genres: string[]
  addedAt: number | null
  lastPlayedAt: number | null
}

export type MusicTrack = {
  ratingKey: string
  title: string
  index: number | null
  disc: number | null
  album: string
  albumKey: string | null
  artist: string
  artistKey: string | null
  // The per-track artist on compilations; null when it is the album artist.
  trackArtist: string | null
  year: number | null
  duration: number | null
  thumb: string | null
  // Null when Plex knows the track but has no file for it.
  streamKey: string | null
  container: string | null
  codec: string | null
  bitrate: number | null
}

export type MusicPage<T> = { total: number; offset: number; items: T[] }
export type MusicSearchResults = { artists: MusicArtist[]; albums: MusicAlbum[]; tracks: MusicTrack[] }
export type MusicRecent = { played: MusicArtist[]; added: MusicAlbum[] }

export const MUSIC_PAGE = 60

export const fetchMusicArtists = async (offset: number, opts: { search?: string; sort?: string } = {}) =>
  (await api.get<MusicPage<MusicArtist>>('/plex/music/artists', {
    params: { offset, limit: MUSIC_PAGE, search: opts.search || undefined, sort: opts.sort || undefined },
  })).data
export const fetchMusicArtist = async (key: string) =>
  (await api.get<MusicArtist>('/plex/music/artist', { params: { key } })).data
export const fetchMusicAlbums = async (offset: number, opts: { search?: string; sort?: string } = {}) =>
  (await api.get<MusicPage<MusicAlbum>>('/plex/music/albums', {
    params: { offset, limit: MUSIC_PAGE, search: opts.search || undefined, sort: opts.sort || undefined },
  })).data
export const fetchArtistAlbums = async (artistKey: string) =>
  (await api.get<MusicPage<MusicAlbum>>('/plex/music/albums', { params: { artist: artistKey } })).data.items
export const fetchAlbumTracks = async (albumKey: string) =>
  (await api.get<{ items: MusicTrack[] }>('/plex/music/tracks', { params: { album: albumKey } })).data.items
export const fetchArtistTracks = async (artistKey: string) =>
  (await api.get<{ items: MusicTrack[] }>('/plex/music/tracks', { params: { artist: artistKey } })).data.items
export const searchMusic = async (q: string) =>
  (await api.get<MusicSearchResults>('/plex/music/search', { params: { q } })).data
export const fetchMusicRecent = async () =>
  (await api.get<MusicRecent>('/plex/music/recent', { params: { count: 12 } })).data
export const scrobbleMusic = async (ratingKey: string) => {
  await api.post('/plex/music/scrobble', { ratingKey })
}

// The <audio> src. Like posters, an audio element can't send a header, so off
// the tailnet the same short-lived media token rides the URL. Built against the
// resolved API base so the desktop app on the tailnet streams from odin
// directly.
export const musicStreamUrl = (streamKey: string): string => {
  const params = new URLSearchParams({ key: streamKey })
  if (imgToken && imgToken.expiresAt > Date.now() + 60_000) params.set('token', imgToken.token)
  return `${api.defaults.baseURL ?? baseURL}/plex/music/stream?${params.toString()}`
}

/** The message an API rejection carries, if it carries one. */
export function apiErrorText(err: unknown, fallback: string): string {
  const detail = (err as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error
  return typeof detail === 'string' && detail ? detail : fallback
}
