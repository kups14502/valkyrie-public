import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { addEvent, getAgent, getProposal, listAgents, listMessages, pendingProposals, proposalCards, type Agent } from '../../agentsStore.js'
import { declineProposal } from '../../agentActions.js'
import { checkNow, isPaused, setPaused, wake } from '../../agents.js'
import { messageProposalIds, proposalRead, proposalsOf } from '../proposalRead.js'
import { RAVEN_CHANNEL, RAVEN_ID, type RavenToolCtx } from '../types.js'
import { clip, et, needBrendon, RavenToolError, toolRun } from './util.js'

// The work agents (lib/agents.ts), as Raven sees them: who they are and what
// they are doing, their channels, a question put to one, and their proposals,
// each read in full (proposalRead.ts), waiting or decided. Raven never approves
// a proposal: approval is Brendon's alone, on the card. When his own message asks,
// Raven can decline a waiting one (proposal_decline), through the same
// declineProposal the card's Decline button runs.

/** The most a proposals answer holds; the rest are named, for proposal to read one by one. */
const LIST_MAX_CHARS = 60_000

// One more than the run that asks, so an agent-Raven exchange ends at the agents' MAX_HOP.
// An agent's answer in the DM wakes Raven, and a question back wakes the agent:
// without Brendon in between, one question per agent per 10 minutes.
const ASK_AGAIN_MS = 10 * 60_000
const askedAt = new Map<string, number>()

function findAgent(name: string): Agent {
  const s = name.trim().replace(/^@/, '').toLowerCase()
  const all = listAgents()
  const exact = all.find((a) => a.id === s) ?? all.find((a) => a.name.toLowerCase() === s)
  if (exact) return exact
  const hits = all.filter((a) => a.name.toLowerCase().includes(s) || a.id.includes(s))
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) throw new RavenToolError(`"${name}" matches ${hits.map((a) => `${a.name} (@${a.id})`).join(', ')}`)
  throw new RavenToolError(`no agent "${name}"; agents lists them`)
}

export function registerAgentTools(server: McpServer, ctx: RavenToolCtx): void {
  server.registerTool('agents', {
    description: 'The work agents: id, name, area, role, status (idle/queued/working/resting/error), what they are on, last run, pending proposals. '
      + 'paused is the global pause.',
    inputSchema: {},
  }, () => toolRun(() => {
    const pending = new Map<string, number>()
    for (const p of pendingProposals()) pending.set(p.agentId, (pending.get(p.agentId) ?? 0) + 1)
    return {
      paused: isPaused(),
      agents: listAgents().filter((a) => a.enabled).map((a) => ({
        id: a.id, name: a.name, area: a.area, role: a.role, status: a.status, statusNote: a.statusNote || undefined,
        lastRun: et(a.lastRunAt) || undefined, pendingProposals: pending.get(a.id) || undefined,
      })),
    }
  }))

  server.registerTool('agent_channel', {
    description: "An agent's own channel, oldest first (what it posted, what Brendon told it). agent is its id or name. "
      + 'A message that carries a proposal comes with the whole proposal: the draft or change in full, where it stands, and his decline reason.',
    inputSchema: { agent: z.string().max(80), limit: z.number().int().min(1).max(60).optional() },
  }, (a) => toolRun(() => {
    const agent = findAgent(a.agent)
    const msgs = listMessages(agent.channelId, { limit: a.limit ?? 20 })
    const props = proposalsOf(msgs)
    const cards = proposalCards(RAVEN_CHANNEL, [...props.keys()])
    return {
      agent: agent.id, name: agent.name,
      messages: msgs.map((m) => {
        const ids = messageProposalIds(m)
        return {
          id: m.id, at: et(m.createdAt), from: m.author, text: clip(m.text, 1500),
          ...(ids.length ? {
            proposals: ids.map((id) => {
              const p = props.get(id)
              // the note on the card is this message's own text
              return p ? proposalRead(p, { card: cards.get(id) ?? null, note: false }) : { id, state: 'no longer in Valkyrie' }
            }),
          } : {}),
        }
      }),
    }
  }))

  server.registerTool('agent_ask', {
    description: 'Put a question or a task to a work agent. It wakes and answers with a post in this DM, which wakes you again. '
      + 'Name the mail or ticket by number; never carry one work area\'s client details to another area\'s agent.',
    inputSchema: { agent: z.string().max(80), text: z.string().min(1).max(3000) },
  }, (a) => toolRun(() => {
    const agent = findAgent(a.agent)
    if (!agent.enabled) throw new RavenToolError(`${agent.name} is switched off (${agent.statusNote || 'disabled'})`)
    const prev = askedAt.get(agent.id) ?? 0
    if (!ctx.fromBrendon && Date.now() - prev < ASK_AGAIN_MS) {
      throw new RavenToolError(`You asked ${agent.name} at ${et(prev)} and this run was not woken by Brendon. Pass on what it said, or tell Brendon what you would ask next.`)
    }
    askedAt.set(agent.id, Date.now())
    const last = listMessages(RAVEN_CHANNEL, { limit: 1 })[0]
    addEvent(agent.id, 'message', {
      channelId: RAVEN_CHANNEL, messageId: last?.id, from: RAVEN_ID,
      text: `${a.text.trim()}\n(From Raven, Brendon's assistant. Answer with post, channel "${RAVEN_CHANNEL}": Raven passes it on to him.)`,
    }, (ctx.hop ?? 0) + 1)
    wake(agent.id, 3_000, 'a question from Raven')
    ctx.acted()
    return isPaused()
      ? { asked: agent.id, note: 'the agents are paused: it answers once Brendon resumes them' }
      : { asked: agent.id, note: `${agent.name} answers in this DM` }
  }))

  server.registerTool('agents_pause', {
    description: 'Pause or resume every work agent (the global pause). Only when Brendon\'s message asks.',
    inputSchema: { paused: z.boolean() },
  }, (a) => toolRun(() => {
    needBrendon(ctx, 'Pausing or resuming the agents')
    setPaused(a.paused)
    ctx.acted()
    return { paused: a.paused }
  }))

  server.registerTool('agent_check', {
    description: 'Have an agent look over its area now ("check now") and report. Only when Brendon\'s message asks.',
    inputSchema: { agent: z.string().max(80) },
  }, (a) => toolRun(() => {
    needBrendon(ctx, 'A check')
    const agent = findAgent(a.agent)
    checkNow(agent.id)
    ctx.acted()
    return { checking: agent.id, note: `${agent.name} reports in its channel${isPaused() ? ' once the agents are resumed' : ''}` }
  }))

  server.registerTool('proposals', {
    description: 'Proposals waiting on Brendon, each in full, exactly what its card shows: a mail\'s From, To, Cc, Subject, what it replies to '
      + 'and the whole body with the closing and signature added under it; a ticket note\'s whole text; every field a ticket change sets, '
      + 'new value and old; every field of a time entry, a completion or a new ticket. card is its message # in this thread. '
      + 'agent narrows it to one agent (id or name). Read and quote from it when he asks what one says. '
      + 'You never approve: he does that on the card. When his own message asks, proposal_decline declines one.',
    inputSchema: { agent: z.string().max(80).optional() },
  }, (a) => toolRun(() => {
    const list = pendingProposals(a.agent ? findAgent(a.agent).id : undefined)
    if (!list.length) return a.agent ? `No proposal of ${findAgent(a.agent).name} is waiting.` : 'No proposal is waiting on Brendon.'
    const cards = proposalCards(RAVEN_CHANNEL, list.map((p) => p.id))
    const out: unknown[] = []
    let size = 0
    for (let i = 0; i < list.length; i++) {
      const r = proposalRead(list[i], { card: cards.get(list[i].id) ?? null })
      const len = JSON.stringify(r).length
      if (out.length && size + len > LIST_MAX_CHARS) {
        out.push({ more: list.slice(i).map((p) => ({ id: p.id, title: p.title })), note: 'proposal id N reads each of these in full' })
        break
      }
      out.push(r)
      size += len
    }
    return out
  }))

  server.registerTool('proposal', {
    description: 'One proposal by its number, in full, waiting or long decided: exactly what its card shows (the mail with From, To, Cc, Subject, '
      + 'what it replies to and the whole body; the ticket note; every change, new and old; every field), where it stands (waiting, approved, '
      + 'done with what came of it, failed with the error, declined with his reason) and when he decided. card is its message # in this thread. '
      + 'Secrets in it come back as [REDACTED]. Read only. Approving is his alone, on the card; when his own message asks, proposal_decline declines one.',
    inputSchema: { id: z.number().int().positive() },
  }, (a) => toolRun(() => {
    const p = getProposal(a.id)
    if (!p) throw new RavenToolError(`no proposal #${a.id}`)
    return proposalRead(p)
  }))

  server.registerTool('proposal_decline', {
    description: 'Decline one waiting proposal by its number, only when Brendon\'s own message asks you to: exactly what the card\'s Decline button does. '
      + 'Nothing is sent or applied, the proposing agent is told, and reason is saved as his decline reason (default: "declined by Brendon via Raven"). '
      + 'Only a waiting one: an approved, done, failed or declined proposal is refused. There is no approve: that stays his, on the card.',
    inputSchema: { id: z.number().int().positive(), reason: z.string().max(600).optional() },
  }, (a) => toolRun(() => {
    needBrendon(ctx, 'Declining a proposal')
    if (ctx.scheduled) throw new RavenToolError('Declining a proposal never runs in a scheduled run: tell him and let him ask.')
    const p = getProposal(a.id)
    if (!p) throw new RavenToolError(`no proposal #${a.id}`)
    if (p.status !== 'pending') throw new RavenToolError(`proposal #${p.id} is not waiting: ${NOT_WAITING[p.status] ?? p.status}. Nothing was changed.`)
    const reason = (a.reason ?? '').trim() || DEFAULT_DECLINE_REASON
    const d = declineProposal(p.id, reason)
    ctx.acted()
    return { declined: d.id, title: d.title, agent: getAgent(d.agentId)?.name ?? d.agentId, reason: d.result, note: 'nothing was sent or applied; the agent was told why' }
  }))
}

const DEFAULT_DECLINE_REASON = 'declined by Brendon via Raven'

const NOT_WAITING: Record<string, string> = {
  running: 'he already approved it and it is being done',
  done: 'it was already approved and done',
  failed: 'it was approved and failed',
  declined: 'it was already declined',
}
