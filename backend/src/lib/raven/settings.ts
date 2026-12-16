import { AgentError, bump, getKv, setKv } from '../agentsStore.js'
import { CHATGPT_MODEL, chatgptLabel, chatgptModels, chatgptPick, chatgptReady, type ChatgptModel } from './engine.js'
import { isModelKey, modelKeys, ravenModels, routeMessage, type RavenModelInfo } from './models.js'
import type { RavenEffort, RavenEngine, RavenPickEffort, RavenRule, RavenRuleKey, RavenSettings, RavenTier } from './types.js'

// Brendon's model and effort pick for Raven, set in the Raven tab on any
// device. It lives in agents.sqlite (kv `raven:settings`), so the phone, the
// iPad and the desktop show the same pick, and every run on odin reads it when
// it starts. Each of the two is a fixed choice or Automatic; Automatic follows
// his rules: what a simple message gets, a complex one, one that came by voice
// (Siri), and a run he did not start (a relay, an agent's answer, a follow-up).

const KEY = 'raven:settings'

export const PICK_EFFORTS: RavenPickEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const RULE_KEYS: RavenRuleKey[] = ['simple', 'complex', 'voice', 'background']

export const ENGINES: RavenEngine[] = ['claude', 'chatgpt']

export const DEFAULT_RAVEN_SETTINGS: RavenSettings = {
  // Claude stays the default; ChatGPT is his pick in the Raven tab (2026-12-15), and work runs on Claude either way
  engine: 'claude',
  // his ChatGPT pick: the top model at Codex's own default effort for it
  chatgpt: { model: CHATGPT_MODEL, effort: 'medium' },
  model: 'auto',
  effort: 'auto',
  rules: {
    // Sonnet, not Haiku: a quick action still runs tools, and Haiku left him with "(no reply)" on 2026-11-19
    simple: { model: 'sonnet', effort: 'low' },
    complex: { model: 'opus', effort: 'high' },
    // Siri waits 55 s for the spoken answer: no router call, the fast pair
    voice: { model: 'sonnet', effort: 'low' },
    background: { model: 'sonnet', effort: 'low' },
  },
}

const isTier = (v: unknown): v is RavenTier => isModelKey(v)
const isEngine = (v: unknown): v is RavenEngine => ENGINES.includes(v as RavenEngine)
const isPickEffort = (v: unknown): v is RavenPickEffort => PICK_EFFORTS.includes(v as RavenPickEffort)
const clone = (s: RavenSettings): RavenSettings => ({ ...s, chatgpt: { ...s.chatgpt }, rules: Object.fromEntries(RULE_KEYS.map((k) => [k, { ...s.rules[k] }])) as RavenSettings['rules'] })

/** The pick now: what was saved, every bad or missing part replaced by the default. */
export function ravenSettings(): RavenSettings {
  const out = clone(DEFAULT_RAVEN_SETTINGS)
  let saved: Partial<{ engine: unknown; chatgpt: { model?: unknown; effort?: unknown }; model: unknown; effort: unknown; rules: Record<string, Partial<Record<keyof RavenRule, unknown>>> }> = {}
  try {
    saved = JSON.parse(getKv(KEY) ?? '{}') ?? {}
  } catch { /* the defaults */ }
  if (isEngine(saved.engine)) out.engine = saved.engine
  // a ChatGPT model Codex no longer lists, or an effort it does not take, reads as the default
  const gpt = saved.chatgpt && typeof saved.chatgpt === 'object' ? saved.chatgpt : {}
  out.chatgpt = chatgptPick({ model: typeof gpt.model === 'string' ? gpt.model : undefined, effort: isPickEffort(gpt.effort) ? gpt.effort : undefined })
  if (saved.model === 'auto' || isTier(saved.model)) out.model = saved.model
  if (saved.effort === 'auto' || isPickEffort(saved.effort)) out.effort = saved.effort
  for (const k of RULE_KEYS) {
    const r = saved.rules?.[k]
    if (isTier(r?.model)) out.rules[k].model = r.model
    if (isPickEffort(r?.effort)) out.rules[k].effort = r.effort
  }
  return out
}

/**
 * Change part of the pick: `engine` (claude or chatgpt), `model`, `effort`, any rule's model or effort, or `reset: true` for the rules' defaults
 * (the pick itself stays). A value it does not know is refused with a 400 and nothing changes.
 */
export function setRavenSettings(input: unknown): RavenSettings {
  const b = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const next = ravenSettings()
  if (b.reset === true) next.rules = clone(DEFAULT_RAVEN_SETTINGS).rules
  if (b.engine !== undefined) {
    if (!isEngine(b.engine)) throw new AgentError(400, `engine must be one of ${ENGINES.join(', ')}`)
    next.engine = b.engine
  }
  if (b.chatgpt !== undefined) {
    // his ChatGPT model or effort: only what Codex lists for his sign-in, and an effort that model takes
    const g = (b.chatgpt && typeof b.chatgpt === 'object' ? b.chatgpt : {}) as Record<string, unknown>
    const list = chatgptModels()
    const model = g.model === undefined ? next.chatgpt.model : g.model
    const m = list.find((x) => x.id === model)
    if (!m) throw new AgentError(400, `the ChatGPT model must be one of ${list.map((x) => x.id).join(', ')}`)
    if (m.unavailable) throw new AgentError(400, `${m.label} cannot run now: ${m.unavailable}`)
    if (g.effort !== undefined && !(isPickEffort(g.effort) && m.efforts.includes(g.effort))) throw new AgentError(400, `${m.label} takes the effort ${m.efforts.join(', ')}`)
    // a new model keeps his effort when it takes it, else its own default
    const effort = isPickEffort(g.effort) ? g.effort : m.efforts.includes(next.chatgpt.effort) ? next.chatgpt.effort : m.defaultEffort
    next.chatgpt = { model: m.id, effort }
  }
  if (b.model !== undefined) {
    if (b.model !== 'auto' && !isTier(b.model)) throw new AgentError(400, `model must be auto or one of ${modelKeys().join(', ')}`)
    next.model = b.model
  }
  if (b.effort !== undefined) {
    if (b.effort !== 'auto' && !isPickEffort(b.effort)) throw new AgentError(400, `effort must be auto or one of ${PICK_EFFORTS.join(', ')}`)
    next.effort = b.effort
  }
  if (b.rules !== undefined) {
    if (!b.rules || typeof b.rules !== 'object') throw new AgentError(400, 'rules must be an object')
    for (const [k, v] of Object.entries(b.rules as Record<string, unknown>)) {
      if (!RULE_KEYS.includes(k as RavenRuleKey)) throw new AgentError(400, `no rule called ${k.slice(0, 40)}`)
      const r = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
      if (r.model !== undefined && !isTier(r.model)) throw new AgentError(400, `the ${k} rule's model must be one of ${modelKeys().join(', ')}`)
      if (r.effort !== undefined && !isPickEffort(r.effort)) throw new AgentError(400, `the ${k} rule's effort must be one of ${PICK_EFFORTS.join(', ')}`)
      if (isTier(r.model)) next.rules[k as RavenRuleKey].model = r.model
      if (isPickEffort(r.effort)) next.rules[k as RavenRuleKey].effort = r.effort
    }
  }
  setKv(KEY, JSON.stringify(next))
  // every open app re-reads Raven through the Messages long-poll
  bump()
  return next
}

/** The ChatGPT engine: its default model, why it cannot run now, and the models (each with its efforts) the picker offers. */
export type ChatgptInfo = { model: string; label: string; unavailable?: string; models: ChatgptModel[] }

/** What the app's picker shows: the pick, the models (each with why it is refused right now), and the ChatGPT engine's model. */
export function ravenPickView(): { settings: RavenSettings; models: RavenModelInfo[]; chatgpt: ChatgptInfo } {
  const ready = chatgptReady()
  return {
    settings: ravenSettings(), models: ravenModels(),
    chatgpt: { model: CHATGPT_MODEL, label: chatgptLabel(CHATGPT_MODEL), ...(ready.ok ? {} : { unavailable: ready.why }), models: chatgptModels() },
  }
}

/** The model, effort and reason one run gets. `rule` is the automatic rule that chose any of it. */
export type Route = { tier: RavenTier; effort: RavenEffort; why: string; routed: boolean; rule?: RavenRuleKey }

/** The router has a call to make: he wrote (not by voice) and the model or the effort is automatic. */
export const needsRouter = (s: RavenSettings, voice: boolean): boolean => !voice && (s.model === 'auto' || s.effort === 'auto')

/**
 * The route for one run. A run he did not start follows the background rule. His message with both fixed runs on
 * them; otherwise the voice rule (Siri) or the rule the router sorted it into fills what is automatic.
 */
export async function chooseRoute(s: RavenSettings, input: { fromBrendon: boolean; voice: boolean; text: string; files: number; signal?: AbortSignal }): Promise<Route> {
  if (!input.fromBrendon) {
    const r = s.rules.background
    return { tier: r.model, effort: r.effort, why: 'relay', routed: false, rule: 'background' }
  }
  const model = s.model === 'auto' ? null : s.model
  const effort = s.effort === 'auto' ? null : s.effort
  if (model && effort) return { tier: model, effort, why: 'your pick', routed: false }
  let rule: RavenRuleKey = 'voice'
  let why = 'a voice message'
  let routed = false
  if (!input.voice) {
    const sorted = await routeMessage(input.text, { files: input.files, signal: input.signal })
    rule = sorted.kind
    why = sorted.why
    routed = sorted.routed
  }
  const r = s.rules[rule]
  return { tier: model ?? r.model, effort: effort ?? r.effort, why, routed, rule }
}
