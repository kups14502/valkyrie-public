// thor's local model: Qwen4-35B-A3B (open weights) on llama.cpp, on thor's GPU. odin asks thor's project-files
// service (GET /qwen/status, POST /qwen/ask), which passes the call to the qwen gate on thor's loopback.
//
// The gate loads the model only while thor's GPU is free: a game, SteamVR, a render on thor or low memory makes it
// busy, and it unloads the model at once when that happens (even mid-answer). So every caller gets "busy" as a
// normal answer and must fall back to Claude. Nothing here throws: a refusal comes back as { ok: false }.

const URL_BASE = () => process.env.PROJECT_FILES_URL || `http://${process.env.THOR_LAUNCHER_HOST || '100.118.7.57'}:8767`
const TOKEN = () => process.env.PROJECT_FILES_TOKEN || ''

export type QwenStatus = {
  ok: true
  free: boolean
  reasons: string[]
  state: 'off' | 'loading' | 'ready'
  loaded: boolean
  answering?: { purpose: string; forSec: number }
  waiting: number
  model: string
  quant: string
  runtime?: string
  idleUnloadMin: number
  unloadsInSec?: number
  lastUse?: number
  lastUnload?: { at: number; why: string }
  lastSpeed?: { at: number; tokPerSec?: number; prefillPerSec?: number; completionTokens?: number }
  gpuLoad?: number
  vramUsedGb?: number
  vramTotalGb?: number
  ramFreeGb?: number
  measured?: { decodeTokPerSec?: number; prefillTokPerSec?: number; loadSec?: number; context?: number }
}

export type QwenAnswer = {
  ok: true
  text: string
  reasoning?: string
  model: string
  quant: string
  finish?: string
  tokens: { prompt?: number; completion?: number }
  tokPerSec?: number
  prefillPerSec?: number
  ms: number
  loadMs?: number
}

/** busy: thor's GPU is in use (the reasons say by what); otherwise qwen could not be reached or failed. */
export type QwenRefusal = { ok: false; busy: boolean; why: string; reasons?: string[] }

export type QwenRequest = {
  prompt?: string
  system?: string
  messages?: { role: 'system' | 'user' | 'assistant'; content: string }[]
  /** thinking mode: slower, for reasoning; off is the default and right for drafting */
  think?: boolean
  maxTokens?: number
  /** true: the answer must be one JSON object; an object: a JSON schema it must follow */
  json?: boolean | Record<string, unknown>
  /** short label for thor's log, e.g. 'raven' */
  purpose?: string
  /** how long the gate may take, load included (default 300 s) */
  timeoutSec?: number
}

async function call(method: 'GET' | 'POST', route: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; j: Record<string, unknown> } | QwenRefusal> {
  if (!TOKEN()) return { ok: false, busy: false, why: "thor's service is not set up on odin (PROJECT_FILES_TOKEN)" }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  const stop = () => ac.abort()
  signal?.addEventListener('abort', stop)
  try {
    const r = await fetch(`${URL_BASE()}/qwen${route}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    })
    const text = await r.text()
    let j: Record<string, unknown> = {}
    try { j = text ? JSON.parse(text) as Record<string, unknown> : {} } catch { /* not json */ }
    return { status: r.status, j }
  } catch (e) {
    return { ok: false, busy: false, why: (e as Error).name === 'AbortError' ? 'thor took too long to answer' : 'thor is not answering (it can be off or asleep)' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

function refusal(status: number, j: Record<string, unknown>): QwenRefusal {
  const reasons = Array.isArray(j.reasons) ? j.reasons.map(String) : undefined
  const error = typeof j.error === 'string' ? j.error : ''
  if (status === 409 || j.busy === true) return { ok: false, busy: true, why: error || `thor's GPU is busy: ${(reasons ?? []).join('; ')}`, reasons }
  if (status === 404) return { ok: false, busy: false, why: "thor's service has no /qwen route (an older project-files)" }
  if (status === 401) return { ok: false, busy: false, why: "thor refused odin's token" }
  return { ok: false, busy: false, why: error || `thor answered ${status}` }
}

/** Free or busy and why, loaded or not. */
export async function qwenStatus(timeoutMs = 20_000): Promise<QwenStatus | QwenRefusal> {
  const r = await call('GET', '/status', undefined, timeoutMs)
  if ('ok' in r) return r
  if (r.status !== 200 || r.j.ok !== true) return refusal(r.status, r.j)
  return r.j as unknown as QwenStatus
}

/** One job for qwen. Busy, unreachable or failed comes back as { ok: false }: fall back to Claude then. */
export async function qwenAsk(req: QwenRequest, opts: { signal?: AbortSignal } = {}): Promise<QwenAnswer | QwenRefusal> {
  const timeoutSec = Math.min(Math.max(req.timeoutSec ?? 300, 10), 1800)
  const r = await call('POST', '/ask', { ...req, timeoutSec }, (timeoutSec + 30) * 1000, opts.signal)
  if ('ok' in r) return r
  if (r.status !== 200 || r.j.ok !== true) return refusal(r.status, r.j)
  return r.j as unknown as QwenAnswer
}

/** "64 tok/s, 412 tokens, loaded in 7.7 s" for a log line or a tool answer. */
export function qwenSpeed(a: QwenAnswer): string {
  return [
    a.tokPerSec ? `${Math.round(a.tokPerSec)} tok/s` : '',
    a.tokens.completion ? `${a.tokens.completion} tokens` : '',
    a.loadMs ? `loaded in ${(a.loadMs / 1000).toFixed(1)} s` : '',
  ].filter(Boolean).join(', ')
}
