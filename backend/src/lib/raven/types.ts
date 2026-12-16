import type { DraftPart } from './draftBox.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Ref } from '../agentsStore.js'
import type { ScheduledWake } from './schedule.js'

// Raven: Brendon's one assistant, a single DM in Valkyrie Messages (channel
// 'raven' in agents.sqlite). Shared types, fixed before the parts were built
// so the run loop (lib/raven/run.ts), the tools (lib/raven/tools/*) and the
// features that add tools (featureTypes.ts `raven`) agree.

export const RAVEN_ID = 'raven'
export const RAVEN_CHANNEL = 'raven'
export const RAVEN_NAME = 'Raven'
/** Raven's second DM (lib/raven/notify.ts): only what needs Brendon's reply, attention or eyes, one item a message. */
export const FOR_YOU_CHANNEL = 'raven-foryou'
export const FOR_YOU_NAME = 'Raven: For you'

/** A model's key in Raven's catalog (lib/raven/models.ts: opus, sonnet, haiku, fable-5-2, fable, or one RAVEN_MODELS adds). */
export type RavenTier = string
export type RavenEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
/** The efforts Brendon picks from in the app. */
export type RavenPickEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Which automatic rule chose a run's model and effort: the router sorted his message as simple or complex, it came
 * by voice (Siri), or he did not write at all (a relay, an agent's answer, a follow-up).
 */
export type RavenRuleKey = 'simple' | 'complex' | 'voice' | 'background'
export type RavenRule = { model: RavenTier; effort: RavenPickEffort }

/** Brendon's pick in the Raven tab (kv `raven:settings`, so every device shares it): a model and an effort, each fixed or automatic. */
/** What Raven's runs run on (Brendon, 2026-12-15): Claude (the default) or ChatGPT through the Codex CLI. Work always runs on Claude. */
export type RavenEngine = 'claude' | 'chatgpt'

export type RavenSettings = {
  engine: RavenEngine
  /** his ChatGPT pick, kept apart from the Claude one so each engine shows what he left on it: a Codex model and an effort (no Automatic: the rules pick Claude models) */
  chatgpt: { model: string; effort: RavenPickEffort }
  model: RavenTier | 'auto'
  effort: RavenPickEffort | 'auto'
  /** what Automatic uses for each kind of run */
  rules: Record<RavenRuleKey, RavenRule>
}

/** A file Brendon attached (stored on odin under the data dir, raven-files/). */
export type RavenFile = { id: string; name: string; mime: string; size: number; createdAt: string }

/** One "For you" item (lib/raven/notify.ts), on its message in that DM. */
export type ForYouMeta = {
  /** its row in the notify log */
  notifyId: number
  title: string
  area: string
  areaLabel: string
  urgent?: boolean
  /** what a tap opens: an app path or an https link */
  open?: string | null
  /** raven (notify), needs (needs_add), auto (a proposal card or a feature ask), reminder (a task due) */
  source: string
  /** why a work item is here and not in his mail (the mail failed) */
  note?: string
  /** the text as Raven's words and draft cards (lib/raven/draftBox.ts), only when it holds a draft */
  parts?: DraftPart[]
}

/** What a message carries beyond its text (messages.meta, JSON). Every field optional. */
export type RavenMeta = {
  /** an item in the "For you" DM */
  forYou?: ForYouMeta
  /** Raven's reply: the tier, model id and effort the router chose, and its one-line reason */
  tier?: RavenTier
  model?: string
  effort?: RavenEffort
  why?: string
  /** the automatic rule that chose the model or the effort; absent when he fixed both */
  rule?: RavenRuleKey
  /** the model id that was wanted, when another ran in its place (unknown to the CLI, or it needs usage credits) */
  asked?: string
  /** which engine wrote the reply; absent on older messages (Claude) */
  engine?: RavenEngine
  /** ChatGPT was picked but this run went to Claude: why (a work area, or the ChatGPT run failed) */
  engineWhy?: string
  /** the message Brendon wrote that this answers */
  replyTo?: number
  /** files on a message (Brendon's attachments) */
  files?: RavenFile[]
  /** a relayed line: who it came from, as shown above it */
  relay?: {
    kind: 'agent' | 'session' | 'feature' | 'system'
    /** agent id, tmux pane name, or source key ('backup') */
    from: string
    /** display name ("Work triage", "Personal", "Backup") */
    label: string
    /** the original message id in its own channel, for an agent relay */
    sourceMessageId?: number
    /** more proposals folded into this relay (the same agent, the same ticket, minutes apart), oldest first */
    proposalIds?: number[]
    /** a pane's conversation id, for a session relay */
    sessionId?: string
    /** a session relay's conversation title from thor's board, added when the thread is read (never stored) */
    title?: string
    /** a feed's notice about a state that changes (a count, an open incident): its key, unique within the source (RavenNotice.live) */
    live?: string
    /** that state as it stands now, when it moved since the notice ("4 items waiting for your review") */
    now?: string
    /** the state is over (the queue is empty, the incident cleared) or a newer notice took its place: when, and a word on it */
    cleared?: { at: string; note?: string }
  }
  /**
   * What the watched sessions wrote that Raven read in the run this message closes, kept under it for history (the
   * app shows it collapsed). Claude's lines only, newest kept when long; the session itself has all of it.
   */
  sessions?: RavenSessionCopy[]
  /** where the message came in from when Brendon did not type it in the app */
  source?: 'app' | 'quick' | 'siri' | 'hotkey' | 'api'
  /** a run that failed or was stopped */
  error?: string
}

/** One line a watched session wrote, as the watcher hands it to Raven (lib/raven/tools/watch.ts). */
export type RavenSaid = { id: string; at: number; from: 'claude' | 'prompt'; text: string }

/** A watched session's lines under Raven's message: pane name (or conversation id), its labels, and what Claude wrote. */
export type RavenSessionCopy = {
  from: string
  label: string
  title?: string
  sessionId?: string
  lines: { at: string; text: string }[]
  /** lines left out of this copy (older ones, past the size kept here) */
  more?: number
}

/** Everything a Raven tool needs about the run that called it. */
export type RavenToolCtx = {
  runId: string
  /** true when a message Brendon wrote woke this run (not a relay, an agent reply or a schedule) */
  fromBrendon: boolean
  /**
   * Set when Raven's own schedule woke this run (lib/raven/schedule.ts): a night shift or a day check. It opens one
   * gate only, session_start of a job in valkyrie or personal on thor, up to the wake's cap. Every other gate stays.
   */
  scheduled?: ScheduledWake
  /**
   * How deep this run sits in a chain of hand-offs: 0 for Brendon's message, the event's hop for a relay. A tool that
   * wakes a work agent (agent_ask) gives that event hop + 1, so a Raven and agent exchange ends at the agents' MAX_HOP.
   */
  hop?: number
  /** count one action: a run that acted is never retried under another credential */
  acted: () => void
  /** a progress line in the DM from Raven, while the run continues */
  post: (text: string, opts?: { refs?: Ref[]; meta?: RavenMeta }) => void
  /** queue an event for Raven's next run (a watched session answered and Raven asked to follow up) */
  wakeRaven: (kind: string, payload: Record<string, unknown>) => void
}

/** One group of Raven tools (lib/raven/tools/*.ts, or a feature's `raven.tools`). */
export type RavenToolGroup = (server: McpServer, ctx: RavenToolCtx) => void

/** A line handed to Raven from outside a run (a feature, an odin process, Valkyrie itself): POST /api/raven/notify or notifyRaven(). */
export type RavenNotice = {
  /** short source key: 'backup', a feature id, 'valkyrie' */
  source: string
  level: 'info' | 'warn' | 'alert'
  title: string
  body?: string
  url?: string
  /** folds repeats: a notice with the same source and tag within 30 minutes replaces nothing and posts nothing */
  tag?: string
  /** display name for the source ("Backup"); defaults to the source key, capitalized */
  label?: string
  /**
   * The notice reports a state that changes (a count waiting, an open incident): a key for that state, stable within
   * the source ('review'). A newer notice with the same key replaces it, and POST /api/raven/notify/clear (clearNotice)
   * updates or closes it, so the sidebar never shows a count that is no longer true.
   */
  live?: string
}

/**
 * What a row on Needs you (lib/raven/needs.ts) waits on: a client waiting on a reply, a yes or no, an approval (a "send
 * it", a grant), something to look at, or a time a client confirmed.
 */
export type RavenNeedKind = 'reply' | 'decision' | 'approve' | 'look' | 'appointment'
export const RAVEN_NEED_KINDS: readonly RavenNeedKind[] = ['reply', 'decision', 'approve', 'look', 'appointment']

/** A row a feature puts on Needs you (featureTypes.ts `raven.needs`), read live each time the list is read: never stored. */
export type RavenNeedSource = {
  /** stable within the feature while the thing waits ('ask:p12', 'review') */
  key: string
  /** one short plain line */
  title: string
  detail?: string
  /** an area key: a work area's, 'personal', or the feature's own (its agent's area) */
  area: string
  kind: RavenNeedKind
  /** when it began to wait (ISO) */
  at?: string | null
  /** New York wall time: 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm' */
  due?: string | null
  /** where a tap goes: an app path (/m/...) or an https link */
  open?: string | null
  /** a count row ("4 listings to review"): checked off, it stays away until the count grows past this */
  count?: number
}

/** POST /api/raven/notify/clear: the state a live notice reported moved (now) or is over (no now). */
export type RavenNoticeClear = {
  source: string
  live: string
  /** the state as it stands now, one line; absent or empty = the state is over and the notice is cleared */
  now?: string
  /** a word for a cleared notice ("All reviewed") */
  note?: string
  /** a notice from before live keys counts as this one when its first line ends with this text */
  legacy?: string
}
