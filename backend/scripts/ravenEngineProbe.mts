/**
 * REAL runs of Raven's engine switch (lib/raven/engine.ts) against a scratch data dir: one run on Claude, one on
 * ChatGPT (the Codex CLI with his ChatGPT sign-in), and one wake from a work-area agent with ChatGPT picked, which must
 * run on Claude. Each run is asked to make one read-only raven tool call (`now`) and answer a test line.
 *
 * Nothing reaches his real Raven thread, his phone or Needs you: the thread, the runs and Needs you live in the
 * scratch agents.sqlite, push has no keys, and every write path (thor, the request services, ssh, tmux) points at a
 * closed port or a scratch socket. Run it on odin from ~/valkyrie/backend:
 *
 *   VALKYRIE_DATA_DIR=$(mktemp -d) node --import tsx scripts/ravenEngineProbe.mts
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir, tmpdir } from 'node:os'
import express from 'express'

const dataDir = process.env.VALKYRIE_DATA_DIR
const live = path.join(homedir(), 'valkyrie', 'backend', 'data')
if (!dataDir || path.resolve(dataDir) === live || dataDir.includes('valkyrie/backend/data')) {
  console.error('ravenEngineProbe: set VALKYRIE_DATA_DIR to a scratch directory')
  process.exit(2)
}
fs.mkdirSync(dataDir, { recursive: true })
const conf = path.join(dataDir, 'conf')
fs.mkdirSync(conf, { recursive: true })
fs.writeFileSync(path.join(dataDir, 'areas.json'), JSON.stringify({ clientAreas: ['area1'] }))
fs.writeFileSync(path.join(conf, 'work-agents.json'), JSON.stringify({
  franchises: [{ key: 'area1', label: 'Area one', company: 'Probe IT', envFile: 'psa-probe.env', web: 'https://psa.example.com', brendonResource: 1, supportCc: '', ownDomains: [], agent: { id: 'area1-triage', name: 'Area one triage', role: 'Tickets', topic: '' }, brief: '' }],
  self: [], mailboxRoutes: {}, defaultFranchise: 'area1', teamsFranchise: null, skipDomains: [],
}))

const app = express(); app.use(express.json({ limit: '2mb' }))
const toolCalls: { at: number; name: string }[] = []
app.use('/api/raven-mcp', (req, _res, next) => {
  const b = req.body as { method?: string; params?: { name?: string } } | undefined
  if (b?.method === 'tools/call') toolCalls.push({ at: Date.now(), name: String(b.params?.name) })
  next()
})
const srv = app.listen(0); const port = (srv.address() as { port: number }).port
const DEAD = 'http://127.0.0.1:9'
Object.assign(process.env, {
  PORT: String(port),
  RAVEN_MCP_URL: `http://127.0.0.1:${port}/api/raven-mcp`,
  AGENTS_MCP_URL: `http://127.0.0.1:${port}/api/agent-mcp`,
  VALKYRIE_CONF_DIR: conf,
  PROJECT_AREAS_FILE: path.join(dataDir, 'areas.json'),
  LILKUPS_BIN: '/bin/true',
  LILKUPS_STORE: path.join(dataDir, 'reminders.json'),
  THOR_LAUNCHER_HOST: '127.0.0.1', THOR_LAUNCHER_PORT: '9', THOR_LAUNCHER_TOKEN: '',
  PROJECT_FILES_URL: DEAD, PROJECT_FILES_TOKEN: '',
  RADARR_URL: DEAD, RADARR_API_KEY: '', SONARR_URL: DEAD, SONARR_API_KEY: '', LIDARR_URL: DEAD, LIDARR_API_KEY: '',
  VALKYRIE_SSH_BIN: '/bin/false', THOR_SSH_HOST: '127.0.0.1',
  VALKYRIE_TMUX_SOCKET: `raven-engine-probe-${process.pid}`, TMUX_TMPDIR: tmpdir(),
  VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
})

const store = await import('../src/lib/agentsStore.ts')
const raven = await import('../src/lib/raven/run.ts')
const settings = await import('../src/lib/raven/settings.ts')
const hooks = await import('../src/lib/raven/hooks.ts')
const engine = await import('../src/lib/raven/engine.ts')
app.use('/api', (await import('../src/routes/raven.ts')).default)
app.use('/api', (await import('../src/routes/ravenMcp.ts')).default)

const logs: string[] = []
for (const k of ['log', 'warn'] as const) {
  const orig = console[k].bind(console)
  console[k] = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); orig(...a) }
}

store.upsertAgent({ id: 'area1-triage', name: 'Area one triage', role: 'Tickets for area one', kind: 'triage', area: 'area1', franchise: 'area1', projectId: null, channelId: 'area1-triage' } as never)
raven.startRaven([])
const ready = engine.chatgptReady()
console.log(`ChatGPT engine: model ${engine.CHATGPT_MODEL}, ready ${JSON.stringify(ready)}`)
console.log(`ChatGPT models offered: ${engine.chatgptModels().map((m) => `${m.id} [${m.efforts.join(' ')}]`).join(', ')}`)

const idle = async () => {
  const t0 = Date.now()
  while (Date.now() - t0 < 12 * 60_000) {
    if (!raven.ravenBusy() && raven.ravenState().status === 'idle' && !store.openEvents('raven').length && store.listRuns('raven', 1)[0]?.status !== 'running') return
    await new Promise((r) => setTimeout(r, 1000))
  }
}

type Out = { label: string; run: unknown; reply: string; meta: unknown; tools: string[]; engineLog: string[] }
const results: Out[] = []
async function one(label: string, pick: 'claude' | 'chatgpt', go: () => void, extra: Record<string, unknown> = {}): Promise<void> {
  settings.setRavenSettings({ engine: pick, model: 'auto', effort: 'auto', ...extra })
  const before = store.listMessages('raven', { limit: 200 }).at(-1)?.id ?? 0
  const t0 = Date.now()
  const l0 = logs.length
  go()
  await new Promise((r) => setTimeout(r, 2000))
  await idle()
  const run = store.listRuns('raven', 1)[0]
  const reply = store.listMessages('raven', { after: before }).filter((m) => m.author === 'raven').at(-1)
  const out: Out = {
    label,
    run: { status: run?.status, cred: run?.cred, secs: Math.round((run?.durationMs ?? 0) / 1000), error: run?.error },
    reply: reply?.text ?? '(nothing posted)',
    meta: reply ? { engine: reply.meta.engine, engineWhy: reply.meta.engineWhy, model: reply.meta.model, effort: reply.meta.effort, rule: reply.meta.rule } : null,
    tools: toolCalls.filter((c) => c.at >= t0).map((c) => c.name),
    engineLog: logs.slice(l0).filter((l) => /\[raven\] run .* on Claude|ChatGPT run failed/.test(l)),
  }
  results.push(out)
  console.log(`\n=== ${label} ===\n${JSON.stringify(out, null, 2)}`)
}

const ask = (tag: string) => `Engine probe (a test, nothing to do for me): call your \`now\` tool exactly once and no other tool, then reply in one line that starts with ${tag} and says how many agents the snapshot lists.`

if (!process.env.PROBE_ONLY_CHATGPT) await one('Claude engine, a test message', 'claude', () => raven.brendonToRaven({ text: ask('CLAUDE-PROBE'), source: 'app' }))
// his ChatGPT pick, not the default: the run must use exactly this model and effort
const GPT_PICK = { model: process.env.PROBE_GPT_MODEL || 'gpt-6.2-sol', effort: process.env.PROBE_GPT_EFFORT || 'high' }
await one('ChatGPT engine, a test message', 'chatgpt', () => raven.brendonToRaven({ text: ask('CHATGPT-PROBE'), source: 'app' }), { chatgpt: GPT_PICK })
if (!process.env.PROBE_ONLY_CHATGPT) await one('ChatGPT picked, a wake from the area one agent (work)', 'chatgpt', () => hooks.wakeRavenWith('agent_reply', {
  messageId: 1, from: 'area1-triage', name: 'Area one triage', hop: 1,
  text: 'Engine probe from the area one agent (a test): Raven, call your `now` tool exactly once, then reply one line starting with WORK-PROBE.',
}))

// leave the scratch pick on Claude like the real one
settings.setRavenSettings({ engine: 'claude' })
const ok = (r: Out, eng: string, tag: string) => (r.meta as { engine?: string } | null)?.engine === eng && r.reply.includes(tag) && r.tools.includes('now')
const verdict = {
  claude: ok(results[0], 'claude', 'CLAUDE-PROBE') && (results[0].run as { cred?: string }).cred !== 'chatgpt',
  chatgpt: ok(results[1], 'chatgpt', 'CHATGPT-PROBE') && (results[1].run as { cred?: string }).cred === 'chatgpt'
    && (results[1].meta as { model?: string; effort?: string }).model === GPT_PICK.model && (results[1].meta as { effort?: string }).effort === GPT_PICK.effort,
  // a relay may stay silent (its orders say so when nothing needs him): the run and its engine are the proof
  workOnClaude: (results[2].run as { cred?: string }).cred !== 'chatgpt' && results[2].engineLog.some((l) => /work stays on Claude: woken by @area1-triage/.test(l)),
}
console.log(`\nVERDICT ${JSON.stringify(verdict)}`)
console.log(`real thread untouched: probe wrote to ${dataDir}/agents.sqlite only`)
srv.close()
process.exit(Object.values(verdict).every(Boolean) ? 0 : 1)
