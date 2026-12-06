import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { qwenAsk, qwenSpeed, qwenStatus } from '../../qwen.js'
import type { RavenToolCtx } from '../types.js'
import { ago, et, RavenToolError, toolRun } from './util.js'

// thor's local model (lib/qwen.ts): its status, and a job handed to it. It runs only while thor's GPU is free,
// so a busy answer is normal and the tool says to fall back to Claude.

const WHEN = 'Use qwen for cheap bulk drafting and summaries; fall back to Claude when thor\'s GPU is busy.'

export function registerQwenTools(server: McpServer, _ctx: RavenToolCtx): void {
  server.registerTool('qwen_status', {
    description: "thor's local model, qwen (Qwen4-35B-A3B, open weights, on thor's GPU): free or busy and why, loaded or not, when it "
      + 'unloads, its last speed. It runs only while thor\'s GPU is free: a game, SteamVR, a render on thor or low memory makes it busy, and '
      + `it unloads itself at once when that happens. ${WHEN}`,
    inputSchema: {},
  }, () => toolRun(async () => {
    const s = await qwenStatus()
    if (!s.ok) throw new RavenToolError(`qwen's status could not be read: ${s.why}. Fall back to Claude.`)
    return {
      gpu: s.free ? 'free' : `busy: ${s.reasons.join('; ')}`,
      model: `${s.model} ${s.quant}`,
      state: s.state === 'ready' ? `loaded${s.unloadsInSec !== undefined ? `, unloads in ${ago(s.unloadsInSec * 1000)} if idle` : ''}` : s.state,
      answering: s.answering ? `${s.answering.purpose}, for ${ago(s.answering.forSec * 1000)}` : undefined,
      waiting: s.waiting || undefined,
      lastUse: s.lastUse ? et(s.lastUse) : undefined,
      lastUnload: s.lastUnload ? `${et(s.lastUnload.at)}: ${s.lastUnload.why}` : undefined,
      speed: s.lastSpeed?.tokPerSec ? `${Math.round(s.lastSpeed.tokPerSec)} tok/s (last answer)` : s.measured?.decodeTokPerSec ? `${Math.round(s.measured.decodeTokPerSec)} tok/s (measured)` : undefined,
      context: s.measured?.context ? `${Math.round(s.measured.context / 1024)}K tokens` : undefined,
      vram: s.vramUsedGb !== undefined ? `${s.vramUsedGb} of ${s.vramTotalGb} GB in use` : undefined,
    }
  }))

  server.registerTool('qwen_ask', {
    description: `Hand a job to qwen, thor's local model (Qwen4-35B-A3B, about 60 tokens/s, 32K context), and get its answer. ${WHEN} `
      + 'Good jobs: first drafts, rewrites, summaries of long text, lists of ideas, sorting or tagging items. It costs no Claude usage. '
      + 'It is an open 35B model: read its answer before you pass it on, and keep anything that needs judgment, tools or facts it cannot '
      + 'know for yourself. Busy (a game, a render on thor, low memory): the tool says so and why, and qwen did not run; do '
      + 'the job with Claude then. The first call after a few idle minutes loads the model (about 10 s). think: true for reasoning '
      + '(slower); json: true when the answer must be one JSON object.',
    inputSchema: {
      prompt: z.string().min(1).max(200_000),
      system: z.string().max(20_000).optional(),
      think: z.boolean().optional(),
      max_tokens: z.number().int().min(16).max(16_384).optional(),
      json: z.boolean().optional(),
    },
  }, (a) => toolRun(async () => {
    const r = await qwenAsk({ prompt: a.prompt, system: a.system, think: a.think, maxTokens: a.max_tokens ?? 2048, json: a.json, purpose: 'raven' })
    if (!r.ok) {
      throw new RavenToolError(`qwen did not run: ${r.why}. Fall back to Claude: do this job yourself.`)
    }
    const cut = r.finish === 'length' ? ' It stopped at max_tokens: the answer is cut off.' : ''
    return `${r.text}\n\n[qwen ${r.model} ${r.quant}: ${qwenSpeed(r)}.${cut}]`
  }))
}
