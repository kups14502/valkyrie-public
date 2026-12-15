import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { cleanTitle } from './paneState.js'

const exec = promisify(execFile)

// Durable terminal sessions, so Claude Code on THOR can be driven from the phone.
//
// The session Brendon sees is Claude Code running on thor (his Windows
// workstation) in one of his own directories: personal and work. This
// box holds none of that work. What lives here is a tmux session whose pane is
// an SSH client into thor, and tmux is what makes the phone usable rather than
// a demo:
//
//   - The pty a browser talks to is NOT the session: it is a short-lived
//     `tmux attach` client. Locking the phone, closing the tab, or restarting
//     this API (every deploy does) drops the attach client and touches nothing
//     that is running. In-process ptys die with the process, and losing a
//     session mid-thought to a deploy is the exact failure this is meant to
//     avoid.
//   - Reattaching redraws from tmux's own buffer, so there is no scrollback to
//     capture, cap, or replay at the wrong offset.
//   - The SSH client sits inside the pane, so a phone that drops off wifi
//     detaches from tmux and the SSH session to thor stays up. Claude never
//     notices.
//
// The tmux server MUST be started by its own unit rather than by us: systemd
// kills a service's whole cgroup, so a server this process spawned would be
// killed by the next API restart even though tmux daemonises itself.
//
// Nothing a client sends ever becomes a path. A request carries a session NAME
// minted here, a launch-target KEY from thor's own list, or a session id, and
// the directory is resolved on thor by Remote-Session.ps1 out of thor's local
// launch-targets.json. This box never learns the path at all.
//
// The first cut of this ran Claude on odin in odin's own checkouts. That was
// the wrong machine: Brendon's work is on thor, and a "valkyrie" session on
// odin is not a session he ever opens by hand.
//
// Odin is back as a BACKUP host, never the default: when thor is asleep or
// unreachable, a pane can run Claude Code on this box instead (host 'odin'
// below). Same rule as thor: the client sends a target KEY, and the directory
// comes from a private file on this box that no request can write.

export const TMUX_BIN = process.env.VALKYRIE_TMUX_BIN || '/usr/bin/tmux'
const SOCKET = process.env.VALKYRIE_TMUX_SOCKET || 'valkyrie'
const CONF = process.env.VALKYRIE_TMUX_CONF
  || path.join(homedir(), '.config', 'valkyrie', 'tmux.conf')
const TERM_UNIT = 'valkyrie-term.service'
const SOCKET_PATH = path.join(
  process.env.TMUX_TMPDIR || '/tmp',
  `tmux-${typeof process.getuid === 'function' ? process.getuid() : 0}`,
  SOCKET,
)

// The far end. THOR_LAUNCHER_HOST is already thor's tailnet address in .env
// for the launcher proxy, so the SSH hop follows it unless told otherwise.
export const SSH_BIN = process.env.VALKYRIE_SSH_BIN || '/usr/bin/ssh'
const THOR_USER = process.env.THOR_SSH_USER || 'brendon'
const THOR_HOST = process.env.THOR_SSH_HOST || process.env.THOR_LAUNCHER_HOST || '100.118.7.57'
// Forward slashes on purpose: this string is parsed by PowerShell on thor (the
// sshd default shell there) and -File accepts either separator, while a
// backslash would have to survive two more quoting layers to get there.
const REMOTE_SCRIPT = process.env.THOR_REMOTE_SCRIPT || 'C:/Thor/tools/session-board/Remote-Session.ps1'

export const remoteLabel = (): string => `${THOR_USER}@${THOR_HOST}`

// The Desk's Recover all reopens every closed, not done session at once (21 on
// 2026-11-20, beside 7 open), so the cap sits well above a normal day's count.
export const MAX_SESSIONS = 32
// What counts toward MAX_SESSIONS: the panes whose program still runs. An
// ended pane (remain-on-exit kept it after its ssh dropped, as every thor pane
// does when thor restarts) runs nothing, and the Sessions page no longer lists
// one whose conversation has its own row, so it must not block a new pane.
export const runningPanes = (rows: ReadonlyArray<{ dead: boolean }>): number => rows.filter((s) => !s.dead).length
// Session names are minted here and are the only name a client may hand back,
// so they are deliberately boring. Anything else on this socket is neither
// listed nor attachable through the API.
export const SESSION_NAME_RE = /^vk-[0-9a-f]{10}$/

// No `continue`. Claude's --continue picks the newest conversation in the cwd,
// and on thor that is usually the Obsidian hook's summariser run (92% of
// transcripts there), not Brendon's. Resume is by id, from the session board.
export type TermMode = 'new' | 'resume' | 'shell'
export const MODES: TermMode[] = ['new', 'resume', 'shell']

// Same shape the launcher agent enforces for /launch-new, so a key that passes
// here is one thor will at least look up.
export const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// A new Claude's --model and --effort. They ride on thor's ssh line, which
// PowerShell parses there, so a model is a plain id or alias (no brackets, no
// spaces) and an effort one of the CLI's own levels.
export const CLAUDE_MODEL_RE = /^[a-z0-9][a-z0-9.-]{1,80}$/i
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudeEffort = typeof CLAUDE_EFFORTS[number]

/** The --model/--effort a new session starts with; throws a 400 for a value that may not reach the ssh line. */
export function launchFlags(o: Pick<CreateOpts, 'mode' | 'model' | 'effort'>): { model?: string; effort?: ClaudeEffort } {
  if (!o.model && !o.effort) return {}
  if (o.mode !== 'new') throw Object.assign(new Error('a model or an effort is set when a new session starts'), { status: 400 })
  if (o.model && !CLAUDE_MODEL_RE.test(o.model)) throw Object.assign(new Error('model must be a model id or alias'), { status: 400 })
  if (o.effort && !CLAUDE_EFFORTS.includes(o.effort)) throw Object.assign(new Error(`effort must be one of ${CLAUDE_EFFORTS.join(', ')}`), { status: 400 })
  return { ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}) }
}

// Where a pane's program runs. 'thor' is the pane's ssh into thor, as it has
// always been. 'odin' runs the program on this box itself.
export type TermHost = 'thor' | 'odin'
export const TERM_HOSTS: TermHost[] = ['thor', 'odin']

// ----------------------------------------------------------------- odin ----

// The odin launch targets: [{ "key": "...", "label": "...", "dir": "..." }].
// Private to this box and never committed, like thor's launch-targets.json.
// Without the file there is one target, the home directory.
const ODIN_TARGETS_PATH = process.env.VALKYRIE_ODIN_TARGETS
  || path.join(homedir(), '.config', 'valkyrie', 'odin-targets.json')
// The native installer's link, by absolute path: the tmux server's PATH comes
// from the systemd user manager, which need not include ~/.local/bin. Not
// resolved through the link, so `claude update` applies to the next pane.
export const ODIN_CLAUDE = process.env.VALKYRIE_ODIN_CLAUDE
  || path.join(homedir(), '.local', 'bin', 'claude')

export type OdinTarget = { key: string; label: string; dir: string }
export type OdinTargetList = {
  targets: OdinTarget[]
  // 'invalid' is a file that does not parse to a list: the default target
  // stands in, so the backup host still opens, and the page says why.
  source: 'config' | 'default' | 'invalid'
}

const ODIN_LABEL_MAX = 40
let odinParsed: { mtimeMs: number; list: OdinTarget[] | null } | null = null

const expandHome = (p: string): string =>
  p === '~' ? homedir() : p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

// null when the file does not parse to a list. Bad entries are dropped one by
// one, each said out loud, so one typo does not take the rest down.
function parseOdinTargets(raw: string): OdinTarget[] | null {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    console.warn(`[terminal] ${ODIN_TARGETS_PATH} is not JSON:`, (err as Error).message)
    return null
  }
  const items = Array.isArray(data) ? data : (data as { targets?: unknown } | null)?.targets
  if (!Array.isArray(items)) {
    console.warn(`[terminal] ${ODIN_TARGETS_PATH} is not a list of targets`)
    return null
  }
  const seen = new Set<string>()
  const out: OdinTarget[] = []
  for (const item of items) {
    const r = (item ?? {}) as Record<string, unknown>
    const key = typeof r.key === 'string' ? r.key : ''
    const dir = typeof r.dir === 'string' ? expandHome(r.dir.trim()) : ''
    // eslint-disable-next-line no-control-regex
    const label = (typeof r.label === 'string' ? r.label : key).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!TARGET_RE.test(key) || seen.has(key)) {
      console.warn(`[terminal] odin target skipped: bad or repeated key ${JSON.stringify(key)}`)
      continue
    }
    if (!dir || !path.isAbsolute(dir)) {
      console.warn(`[terminal] odin target ${key} skipped: dir must be an absolute path`)
      continue
    }
    seen.add(key)
    out.push({ key, label: (label || key).slice(0, ODIN_LABEL_MAX), dir: path.normalize(dir) })
  }
  return out
}

// Read on every call (one stat, and a parse only when the file changed), so an
// edit to the file applies to the next open without a restart. A directory that
// has gone missing drops out of the list rather than failing at open.
export function odinTargets(): OdinTargetList {
  const fallback = (): OdinTarget[] => [{ key: 'home', label: 'Odin home', dir: homedir() }]
  let mtimeMs: number
  try {
    mtimeMs = statSync(ODIN_TARGETS_PATH).mtimeMs
  } catch {
    return { targets: fallback(), source: 'default' }
  }
  if (!odinParsed || odinParsed.mtimeMs !== mtimeMs) {
    let raw = ''
    try {
      raw = readFileSync(ODIN_TARGETS_PATH, 'utf8')
    } catch (err) {
      console.warn(`[terminal] could not read ${ODIN_TARGETS_PATH}:`, (err as Error).message)
    }
    odinParsed = { mtimeMs, list: raw ? parseOdinTargets(raw) : null }
  }
  if (!odinParsed.list) return { targets: fallback(), source: 'invalid' }
  return { targets: odinParsed.list.filter((t) => isDir(t.dir)), source: 'config' }
}

export function findOdinTarget(key: string): OdinTarget | null {
  if (!TARGET_RE.test(key)) return null
  return odinTargets().targets.find((t) => t.key === key) ?? null
}

export function odinClaudeReady(): boolean {
  try {
    accessSync(ODIN_CLAUDE, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// The pane's program on odin goes through this fixed script, and every
// variable part (the directory, the program and its arguments) arrives as a
// positional argument, never inside the script text. It sets what
// Remote-Session.ps1 sets on thor (fullscreen forced, mouse clicks off, the
// wheel on), puts ~/.local/bin on PATH for Claude's own tools, and treats a
// quit (0, or 130 for Ctrl-C) as a clean finish so the pane closes. Any other
// exit resets the terminal modes a dead TUI leaves on, prints one line, and
// exits non-zero, so remain-on-exit=failed keeps that line on screen.
const ODIN_WRAP = [
  'cd -- "$1" || { printf "\\n  odin: cannot open %s\\n" "$1"; exit 2; }',
  'shift',
  'export CLAUDE_CODE_NO_FLICKER=1 CLAUDE_CODE_DISABLE_MOUSE_CLICKS=1',
  'unset CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN CLAUDE_CODE_DISABLE_MOUSE',
  'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH"; export PATH ;; esac',
  // The account switcher's live store (lib/accountSwitch.ts). Only the
  // credential moves: memory, hooks and transcripts stay in ~/.claude. Until
  // the switcher has written the store, panes keep ~/.claude's own sign-in.
  '[ -s "$HOME/.config/claude-switch/live/.credentials.json" ] && { CLAUDE_SECURESTORAGE_CONFIG_DIR="$HOME/.config/claude-switch/live"; export CLAUDE_SECURESTORAGE_CONFIG_DIR; }',
  'printf "odin  %s\\n" "$PWD"',
  '"$@"',
  's=$?',
  'case $s in 0|130) exit 0 ;; esac',
  'printf "\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?25h\\033[?1049l"',
  'printf "\\n  odin: %s exited with %s\\n" "${1##*/}" "$s"',
  'exit "$s"',
].join('\n')

const SH_BIN = '/bin/sh'

function loginShell(): string {
  try {
    const s = userInfo().shell
    if (s && path.isAbsolute(s) && existsSync(s)) return s
  } catch { /* no passwd entry */ }
  return '/bin/bash'
}

// The pane on odin: its directory and argv. Same validation as remoteCommand,
// narrower scope: a new Claude or a shell in an odin target. Projects, agent
// runs and the desk stay on thor, where their files and MCP wiring live, and a
// resume would need the transcript's own folder, which only thor tracks.
export function odinCommand(o: Pick<CreateOpts, 'mode' | 'target' | 'resumeId' | 'newId' | 'projectId' | 'runId' | 'desk' | 'model' | 'effort'>): { dir: string; argv: string[] } {
  if (o.mode === 'resume' || o.resumeId) throw Object.assign(new Error('odin opens new sessions and shells, not resumes'), { status: 400 })
  if (o.projectId || o.runId || o.desk) throw Object.assign(new Error('projects, agent runs and new-project sessions start on thor'), { status: 400 })
  if (!o.target || !TARGET_RE.test(o.target)) throw Object.assign(new Error('target must be an odin target key'), { status: 400 })
  const t = findOdinTarget(o.target)
  if (!t) throw Object.assign(new Error(`no odin target named '${o.target}'`), { status: 400 })
  const flags = launchFlags(o)
  let program: string[]
  if (o.mode === 'shell') {
    program = [loginShell(), '-l']
  } else {
    if (!odinClaudeReady()) throw Object.assign(new Error(`claude is not installed at ${ODIN_CLAUDE}`), { status: 503 })
    // Auto mode whatever the folder's settings say: the work folder is a synced
    // SharePoint library, whose shared settings.json asks for bypassPermissions
    // (thor's mode). Odin does not take that, so the pane opened in manual
    // mode and a Raven prompt stopped at the first permission ask.
    program = [ODIN_CLAUDE, '--permission-mode', 'auto']
    if (o.newId && UUID_RE.test(o.newId)) program.push('--session-id', o.newId)
    if (flags.model) program.push('--model', flags.model)
    if (flags.effort) program.push('--effort', flags.effort)
  }
  return { dir: t.dir, argv: [SH_BIN, '-c', ODIN_WRAP, 'valkyrie-odin', t.dir, ...program] }
}

function baseArgs(): string[] {
  const a = ['-L', SOCKET]
  // -f on a missing file is a hard error, and the server reads it only at
  // start anyway, so this stays optional rather than assumed.
  if (existsSync(CONF)) a.push('-f', CONF)
  return a
}

async function tmux(args: string[], timeoutMs = 8_000): Promise<string> {
  const { stdout } = await exec(TMUX_BIN, [...baseArgs(), ...args], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}

// argv for the pty a websocket drives. `=` pins the target to an exact name:
// bare `-t foo` prefix-matches, which would let a truncated name attach to a
// neighbouring session.
export function attachArgs(name: string): string[] {
  return [...baseArgs(), 'attach-session', '-t', `=${name}`]
}

export function tmuxVersion(): Promise<string> {
  return exec(TMUX_BIN, ['-V'], { timeout: 4_000 })
    .then(({ stdout }) => stdout.trim())
    .catch(() => '')
}

export function sshPresent(): boolean {
  return existsSync(SSH_BIN)
}

export function serverUp(): boolean {
  return existsSync(SOCKET_PATH)
}

let warnedColdStart = false

export async function ensureServer(): Promise<void> {
  if (serverUp()) return
  try {
    await exec('systemctl', ['--user', 'start', TERM_UNIT], { timeout: 10_000 })
  } catch (err) {
    console.warn(`[terminal] could not start ${TERM_UNIT}:`, (err as Error).message)
  }
  for (let i = 0; i < 30 && !serverUp(); i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
  if (serverUp()) return
  // Last resort. Sessions on a server we started ourselves die with this
  // process, which is the one thing the unit exists to prevent — so say it out
  // loud instead of degrading quietly.
  if (!warnedColdStart) {
    console.warn(`[terminal] ${TERM_UNIT} never came up; starting tmux inline — sessions will NOT survive an API restart`)
    warnedColdStart = true
  }
  await tmux(['start-server'])
  await tmux(['set-option', '-g', 'exit-empty', 'off']).catch(() => {})
  await tmux(['set-option', '-g', 'remain-on-exit', 'failed']).catch(() => {})
}

// ------------------------------------------------------------- sessions ----

// Unit separator, written as an escape rather than the literal byte so no
// editor or copy-paste can quietly eat it. A label may contain anything
// printable, tabs and pipes included, so the delimiter has to be a byte a human
// never types.
const SEP = '\u001f'
const FORMAT = [
  '#{session_name}',
  '#{session_created}',
  '#{session_activity}',
  '#{session_attached}',
  '#{@vk_label}',
  '#{@vk_host}',
  '#{@vk_mode}',
  '#{@vk_target}',
  '#{@vk_sid}',
  '#{pane_dead}',
  '#{window_width}x#{window_height}',
  '#{pane_dead_status}',
  // Last on purpose: every index above keeps its meaning, and a session made
  // before projects existed simply reads back an empty field here.
  '#{@vk_project}',
  // When the pane last printed. session_activity above moves only on a key or
  // an attach (measured on tmux 3.8: a detached pane printing every second
  // left it where it was), window_activity on every byte of output.
  '#{window_activity}',
  // What a title equal to one of these means: nothing set it (tmux starts a
  // pane titled with the host name) or a shell did.
  '#{host}',
  '#{host_short}',
  '#{pane_current_command}',
  // The title Claude sets (allow-set-title is on), last of all: the program
  // inside the pane chose it, so whatever it holds stays in this field.
  '#{pane_title}',
].join(SEP)

export type TermSession = {
  name: string
  label: string
  mode: string
  host: string
  // The launch-target key for new/shell sessions, the session id for a resume.
  target: string
  // The conversation running in this pane, for new and resume alike. A new
  // session is TOLD its id (claude --session-id) rather than asked for one
  // afterwards, so the chip can carry the session's own title from the first
  // poll instead of the target key it was opened with. Empty for a shell, and
  // for any terminal opened before this existed.
  sessionId: string
  createdAt: number
  activityAt: number
  clients: number
  // remain-on-exit kept the pane after its command failed: the last screen is
  // still there to read, and nothing is running behind it.
  dead: boolean
  // The exit status of the pane's ssh, and the last lines it printed. The page
  // shows these over a dead pane, because what tmux leaves there is one raw
  // "Pane is dead (status 255, <date>)" line, cut off at a phone's width, in
  // the middle of an empty screen. 255 is ssh's own failure: no connection, or
  // a login thor refused. Anything else came from thor's side.
  deadStatus: number | null
  deadText: string
  size: string
  // The Valkyrie project this pane was opened for, '' for none.
  projectId: string
  // ms epoch when the pane last printed anything (tmux's window activity).
  // activityAt is the session's: a key Brendon typed or an attach.
  outputAt: number
  // The pane's title as Claude sets it (its name after /rename, or the topic
  // it picked), status glyph removed (paneState.ts cleanTitle). '' when
  // nothing but tmux or a shell set one.
  title: string
}

// The pane's last few printed lines, minus tmux's own dead-pane line. Only ever
// read for a dead pane, so the list poll pays for it only while one is on
// screen. Bare name: capture-pane takes a target-PANE.
async function deadText(name: string): Promise<string> {
  try {
    const out = await tmux(['capture-pane', '-p', '-J', '-t', name, '-S', '-60'], 5_000)
    return out
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l && !l.startsWith('Pane is dead'))
      .slice(-6)
      .join('\n')
      .slice(-600)
  } catch {
    return ''
  }
}

export async function listSessions(): Promise<TermSession[]> {
  if (!serverUp()) return []
  let out: string
  try {
    out = await tmux(['list-sessions', '-F', FORMAT])
  } catch {
    // No server, or a server with no sessions. Both are "nothing open", not
    // an error the page should show.
    return []
  }
  const rows: TermSession[] = out
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const f = line.split(SEP)
      const dead = f[9] === '1'
      const status = f[11] ? Number(f[11]) : NaN
      return {
        name: f[0] ?? '',
        label: f[4] || f[0] || '',
        host: f[5] || 'thor',
        mode: f[6] || 'shell',
        target: f[7] || '',
        sessionId: f[8] || '',
        createdAt: (Number(f[1]) || 0) * 1000,
        activityAt: (Number(f[2]) || 0) * 1000,
        clients: Number(f[3]) || 0,
        dead,
        deadStatus: dead && Number.isFinite(status) ? status : null,
        deadText: '',
        size: f[10] || '',
        projectId: f[12] || '',
        outputAt: (Number(f[13]) || 0) * 1000,
        title: cleanTitle(f.slice(17).join(SEP), [f[14] ?? '', f[15] ?? '', f[16] ?? '', f[0] ?? '']),
      }
    })
    .filter((s) => SESSION_NAME_RE.test(s.name))
  await Promise.all(rows.filter((s) => s.dead).map(async (s) => { s.deadText = await deadText(s.name) }))
  return rows.sort((a, b) => b.activityAt - a.activityAt)
}

// What the transcript view needs about one pane (terminal/transcriptFeed.ts):
// where its program runs, the conversation it was opened with, and the pid of
// the pane's own process, whose child is an odin pane's Claude. One tmux call,
// cheaper than listSessions, since the view asks about once a second.
export type PaneFacts = { host: TermHost; mode: string; sessionId: string; panePid: number; dead: boolean }

export async function paneFacts(name: string): Promise<PaneFacts | null> {
  if (!SESSION_NAME_RE.test(name) || !serverUp()) return null
  // '|', not SEP: none of these fields can hold one, and tmux 3.7 prints a
  // control character as '_' when the client's locale is not UTF-8 (measured
  // on odin from an ssh shell with no LANG; the API's unit sets en_US.UTF-8).
  const fmt = ['#{session_name}', '#{@vk_host}', '#{@vk_mode}', '#{@vk_sid}', '#{pane_pid}', '#{pane_dead}'].join('|')
  try {
    // Bare name: display-message takes a target-PANE, and answers an empty
    // line rather than an error for a name it cannot find. The name check
    // below throws out that and anything resolved to some other session.
    const f = (await tmux(['display-message', '-p', '-t', name, fmt], 5_000)).replace(/\n$/, '').split('|')
    if (f[0] !== name) return null
    return {
      host: f[1] === 'odin' ? 'odin' : 'thor',
      mode: f[2] || 'shell',
      sessionId: UUID_RE.test(f[3] ?? '') ? f[3] : '',
      panePid: Number(f[4]) || 0,
      dead: f[5] === '1',
    }
  } catch {
    return null
  }
}

export async function hasSession(name: string): Promise<boolean> {
  if (!SESSION_NAME_RE.test(name)) return false
  try {
    await tmux(['has-session', '-t', `=${name}`], 5_000)
    return true
  } catch {
    return false
  }
}

// Kills the tmux session, which ends the SSH client in its pane. sshd on thor
// then tears down that login's ConPTY and the process tree under it, so this
// is also how a Claude session started from the phone is stopped. The
// transcript on thor is untouched and the conversation resumes anywhere by id.
//
// true when this call ended it. A pane that is already gone is false: closing
// one that is dead or missing is done, and the page just clears it. A tmux that
// did not answer in time is asked once more before the pane counts as gone.
export async function killSession(name: string): Promise<boolean> {
  if (!SESSION_NAME_RE.test(name)) return false
  for (const ms of [5_000, 15_000]) {
    try {
      await tmux(['kill-session', '-t', `=${name}`], ms)
      return true
    } catch {
      if (!(await hasSession(name))) return false
    }
  }
  return false
}

// ------------------------------------------------------------ scrollback ----

// Scrolling has to be done by tmux, and only tmux.
//
// The history is in tmux's pane (history-limit 20000), not in the browser's
// terminal: tmux repaints just the visible pane, so xterm holds barely a
// screenful of its own and a swipe on the phone scrolled nothing at all.
//
// Nor can the swipe be forwarded as wheel events. tmux's `mouse on` would
// handle those, but only while nothing inside the pane has asked for the
// mouse, and Claude Code's TUI asks: tmux then passes the events straight
// through to it and the view never moves. Driving copy-mode from this side is
// what works whatever happens to be running in there.
//
// Positive lines scroll toward older output, which is the direction a finger
// dragging DOWN expects.
export async function scrollPane(name: string, lines: number): Promise<void> {
  if (!SESSION_NAME_RE.test(name)) return
  const n = Math.min(500, Math.abs(Math.trunc(lines)))
  if (!n) return
  // Entering copy-mode while already in it is a no-op, which is what makes a
  // stream of swipe deltas cheap. Bare name, not `=name`: these take a
  // target-PANE, where `=` is not exact-match syntax but a malformed spec.
  await tmux(['copy-mode', '-t', name], 5_000).catch(() => {})
  await tmux(
    ['send-keys', '-t', name, '-X', '-N', String(n), lines < 0 ? 'scroll-down' : 'scroll-up'],
    5_000,
  ).catch(() => {})
}

// Leave copy-mode, so the next keystroke reaches the application instead of
// being read as a copy-mode command. Errors when the pane is not in a mode,
// which is why this is fire-and-forget.
export async function endScroll(name: string): Promise<void> {
  if (!SESSION_NAME_RE.test(name)) return
  await tmux(['send-keys', '-t', name, '-X', 'cancel'], 5_000).catch(() => {})
}

// ------------------------------------------------------- account switch ----

// The account switcher (lib/accountSwitch.ts) reads a pane's screen to find a
// session that stopped on a usage limit, and types one line into that pane
// after it moved the host to another account. These are its only two hooks
// into a pane, both by the minted name.

// The visible screen, wrapped lines joined. null when the pane cannot be read.
// The session list's state check (paneState.ts) passes a shorter timeout.
export async function capturePane(name: string, timeoutMs = 5_000): Promise<string | null> {
  if (!SESSION_NAME_RE.test(name)) return null
  try {
    return await tmux(['capture-pane', '-p', '-J', '-t', name], timeoutMs)
  } catch {
    return null
  }
}

/**
 * The screen as capturePane reads it, without its dim text. Claude Code draws
 * the hint in an empty prompt (Try "fix typecheck errors") and its prompt
 * suggestions dim, so a check for text typed in the prompt must not read them.
 */
export async function capturePaneUndimmed(name: string, timeoutMs = 5_000): Promise<string | null> {
  if (!SESSION_NAME_RE.test(name)) return null
  try {
    return withoutDim(await tmux(['capture-pane', '-p', '-J', '-e', '-t', name], timeoutMs))
  } catch {
    return null
  }
}

/**
 * One read of the screen, two ways: as capturePane gives it, and as
 * capturePaneUndimmed does. A state check reads the second, so a prompt
 * suggestion (dim text in an empty prompt) is no text typed; Raven is shown
 * the first.
 */
export async function capturePaneRead(name: string, timeoutMs = 5_000): Promise<{ screen: string; undimmed: string } | null> {
  if (!SESSION_NAME_RE.test(name)) return null
  try {
    const raw = await tmux(['capture-pane', '-p', '-J', '-e', '-t', name], timeoutMs)
    return { screen: withoutEscapes(raw), undimmed: withoutDim(raw) }
  } catch {
    return null
  }
}

/** Text with its escape sequences removed: the same text capture-pane gives without -e. */
export function withoutEscapes(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;:?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, '')
}

/** Text with its escape sequences removed, and with what an SGR made dim (2, until 22 or a reset) dropped. Newlines stay. */
export function withoutDim(s: string): string {
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\[([0-9;:]*)m|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
  let out = ''
  let dim = false
  let at = 0
  const keep = (text: string) => { out += dim ? text.replace(/[^\n]/g, '') : text }
  for (const m of s.matchAll(re)) {
    keep(s.slice(at, m.index))
    at = (m.index ?? 0) + m[0].length
    if (m[1] === undefined) continue
    const codes = m[1] === '' ? ['0'] : m[1].split(/[;:]/)
    for (let i = 0; i < codes.length; i++) {
      const c = Number(codes[i] || 0)
      // an extended color's own numbers are not attributes
      if (c === 38 || c === 48 || c === 58) {
        i += codes[i + 1] === '5' ? 2 : codes[i + 1] === '2' ? 4 : 1
        continue
      }
      if (c === 0 || c === 22) dim = false
      else if (c === 2) dim = true
    }
  }
  keep(s.slice(at))
  return out
}

// True while the pane is in copy-mode (a swipe) or any other tmux mode. Keys
// sent then go to the mode instead of Claude, so such a pane is left alone.
export async function paneInMode(name: string): Promise<boolean> {
  if (!SESSION_NAME_RE.test(name)) return true
  try {
    const out = await tmux(['display-message', '-p', '-t', name, '#{pane_in_mode}'], 5_000)
    return out.trim() !== '0'
  } catch {
    return true
  }
}

// tmux reads an argument that ends in ';' as the end of a command and drops
// the ';'. A '\' before it keeps the ';' (and only the ';') in the text.
export const tmuxLiteral = (s: string): string => (s.endsWith(';') ? `${s.slice(0, -1)}\\;` : s)

// How typeLine sends a line. Claude Code reads its input 1024 bytes at a time
// and takes a read longer than 800 characters as a paste. A longer line came
// in as two reads, a pasted one and a typed one, and the typed one replaced
// the paste: only the end of the prompt reached Claude ("ed.", measured
// 2026-11-20 on 2.1.322: a 1509-character line kept its last 484, also with
// 5 s of wait after the prompt showed). So a line that fits in one typed read
// goes as keys, and a longer one as ONE bracketed paste, which Claude collects
// whole however it is read. A pane that has not asked for bracketed paste gets
// it in short pieces with a pause between, each read well under 800.
export const TYPE_MAX_BYTES = 800
export const PIECE_CHARS = 200
const PIECE_GAP_MS = 60

export type TypePlan = { how: 'keys' | 'paste' | 'pieces'; parts: string[] }

export function typePlan(text: string, bracketPaste: boolean): TypePlan {
  if (Buffer.byteLength(text, 'utf8') <= TYPE_MAX_BYTES) return { how: 'keys', parts: [text] }
  if (bracketPaste) return { how: 'paste', parts: [text] }
  const parts: string[] = []
  const chars = Array.from(text)
  for (let i = 0; i < chars.length; i += PIECE_CHARS) parts.push(chars.slice(i, i + PIECE_CHARS).join(''))
  return { how: 'pieces', parts }
}

async function bracketPasteOn(name: string): Promise<boolean> {
  try {
    return (await tmux(['display-message', '-p', '-t', name, '#{bracket_paste_flag}'], 5_000)).trim() === '1'
  } catch {
    return false
  }
}

// One line of text, then Enter as its own key a moment later, so the Enter
// is read as a key press rather than as the end of the typed burst.
export async function typeLine(name: string, text: string): Promise<void> {
  if (!SESSION_NAME_RE.test(name)) throw new Error('not a Valkyrie session name')
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\x00-\x1f\x7f]/g, ' ').trim()
  if (!clean) throw new Error('nothing to type')
  const plan = typePlan(clean, Buffer.byteLength(clean, 'utf8') > TYPE_MAX_BYTES && (await bracketPasteOn(name)))
  if (plan.how === 'paste') {
    // -p adds the paste markers, -d drops the buffer once pasted
    const buf = `vk-type-${randomBytes(5).toString('hex')}`
    await tmux(['set-buffer', '-b', buf, '--', tmuxLiteral(clean)], 5_000)
    try {
      await tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', name], 5_000)
    } catch (err) {
      await tmux(['delete-buffer', '-b', buf], 5_000).catch(() => {})
      throw err
    }
  } else {
    for (const [i, part] of plan.parts.entries()) {
      if (i) await new Promise((r) => setTimeout(r, PIECE_GAP_MS))
      await tmux(['send-keys', '-t', name, '-l', '--', tmuxLiteral(part)], 5_000)
    }
  }
  await new Promise((r) => setTimeout(r, 400))
  await tmux(['send-keys', '-t', name, 'Enter'], 5_000)
}

/**
 * Keys into a pane, one at a time: tmux key names (Enter, Escape, Up, BTab, C-u) as keys, a single letter or digit
 * as text. Raven answers a question, a permission prompt or a menu this way (lib/raven/tools/sessions.ts session_keys).
 */
export async function sendPaneKeys(name: string, keys: string[]): Promise<void> {
  if (!SESSION_NAME_RE.test(name)) throw new Error('not a Valkyrie session name')
  for (const k of keys) {
    if (/^[A-Za-z0-9]$/.test(k)) await tmux(['send-keys', '-t', name, '-l', '--', k], 5_000)
    else if (/^(?:[A-Z][A-Za-z]+|C-[a-z]|BTab|BSpace|DC|PPage|NPage)$/.test(k)) await tmux(['send-keys', '-t', name, k], 5_000)
    else throw new Error(`not a key: ${k}`)
    await new Promise((r) => setTimeout(r, 80))
  }
}

// Everything above is for Claude's inline renderer. A session started since
// 2026-10-12 runs fullscreen (Remote-Session.ps1 forces it): it draws on the
// alternate screen, so tmux keeps no history of it and copy-mode would scroll
// an empty buffer. It also asks for the mouse, and tmux's WheelUpPane binding
// hands a wheel event straight to a pane that did, so the scroll goes to
// Claude's own view instead. Anything else (an inline session from before, a
// plain shell) keeps copy-mode.
export async function paneTakesWheel(name: string): Promise<boolean> {
  if (!SESSION_NAME_RE.test(name)) return false
  try {
    const out = await tmux(['display-message', '-p', '-t', name, '#{alternate_on}#{mouse_any_flag}'], 5_000)
    return out.trim() === '11'
  } catch {
    return false
  }
}

// SGR wheel reports for the attach client to type, aimed at the middle of its
// screen. tmux reads them as that client's mouse and forwards them to the pane.
// 64 is wheel up (older output), which is positive lines here as in scrollPane.
export function wheelInput(lines: number, cols: number, rows: number): string {
  const n = Math.min(200, Math.abs(Math.trunc(lines)))
  const x = Math.max(1, Math.floor(cols / 2))
  const y = Math.max(1, Math.floor(rows / 2))
  return `\x1b[<${lines > 0 ? 64 : 65};${x};${y}M`.repeat(n)
}

// Ctrl+End, Claude's "jump to bottom". Measured on 2.1.280: it moves neither
// the prompt's cursor nor the highlight in an open menu.
export const APP_SCROLL_END = '\x1b[1;5F'

// --------------------------------------------------------------- create ----

const clamp = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, n))
}

export type CreateOpts = {
  mode: TermMode
  // Where the program runs; thor when absent, as every caller before odin.
  host?: TermHost
  // A launch-target key (new, shell) — validated against TARGET_RE by the route.
  // On odin it is a key from odin-targets.json instead of thor's list.
  target?: string
  // A conversation id (resume) — validated against UUID_RE by the route.
  resumeId?: string
  // The id a NEW session is told to use — minted by the route, never sent by a
  // client. Same shape, so the same regex guards it.
  newId?: string
  label: string
  cols?: number
  rows?: number
  // A project key and a run id minted by the route, both regex-checked again
  // in remoteCommand before they reach the ssh line.
  projectId?: string
  runId?: string
  // A session started from the Projects list to set up a new project. It gets
  // the unbound MCP endpoint instead of a project's, and its brief by -Run.
  desk?: boolean
  // claude --model and --effort for a new session (launchFlags checks both).
  // Raven's session_start passes them; nothing else does yet.
  model?: string
  effort?: ClaudeEffort
}

async function setOpt(name: string, option: string, value: string): Promise<void> {
  try {
    await tmux(['set-option', '-t', name, option, value], 5_000)
  } catch (err) {
    // Not fatal — the session runs fine without a label — but it is a bug
    // rather than a condition, so it gets said out loud.
    console.warn(`[terminal] could not set ${option} on ${name}:`, (err as Error).message)
  }
}

// A desk session creates its project after it started, so the pane learns its
// project then. Same option createSession sets for a project launch.
export async function tagProject(name: string, projectId: string): Promise<void> {
  if (!SESSION_NAME_RE.test(name) || !TARGET_RE.test(projectId)) return
  await setOpt(name, '@vk_project', projectId)
}

// The command sshd runs on thor. The whole string is one PowerShell command
// line (PowerShell is thor's sshd default shell), and every variable part of
// it has already been matched against a regex that admits only [a-z0-9-] or a
// uuid, so there is nothing here for a shell on either side to interpret.
//
// Project arguments go after everything else, so a launch without a project is
// the same string, byte for byte, that thor has always been sent. A thor
// script that predates -Project would fail parameter binding on it, which is
// why thor is updated first.
export function remoteCommand(o: Pick<CreateOpts, 'mode' | 'target' | 'resumeId' | 'newId' | 'projectId' | 'runId' | 'desk' | 'model' | 'effort'>): string {
  const parts = ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', REMOTE_SCRIPT, '-Mode', o.mode]
  if (o.mode === 'resume') {
    if (!o.resumeId || !UUID_RE.test(o.resumeId)) throw Object.assign(new Error('resume needs a session id'), { status: 400 })
    parts.push('-SessionId', o.resumeId)
  } else {
    if (!o.target || !TARGET_RE.test(o.target)) throw Object.assign(new Error('target must be a launch-target key'), { status: 400 })
    parts.push('-Target', o.target)
    // `claude --session-id` on the far end. A shell has no conversation, and a
    // thor that still runs the older script ignores the argument rather than
    // failing: the parameter has always existed there for resume.
    if (o.mode === 'new' && o.newId && UUID_RE.test(o.newId)) parts.push('-SessionId', o.newId)
  }
  if (o.projectId) {
    if (!TARGET_RE.test(o.projectId)) throw Object.assign(new Error('project must be a project id'), { status: 400 })
    // Thor names the session's MCP config after the conversation id, and the
    // project link is keyed on it, so a project session never starts without one.
    if (o.mode === 'new' && !(o.newId && UUID_RE.test(o.newId))) {
      throw Object.assign(new Error('a project session needs a minted id'), { status: 400 })
    }
    parts.push('-Project', o.projectId)
  }
  if (o.desk) {
    if (o.projectId || o.mode !== 'new' || !(o.newId && UUID_RE.test(o.newId))) {
      throw Object.assign(new Error('a desk session is a new session with a minted id and no project'), { status: 400 })
    }
    parts.push('-Desk')
  }
  if (o.runId) {
    if (!(o.projectId || o.desk) || o.mode !== 'new' || !UUID_RE.test(o.runId)) {
      throw Object.assign(new Error('a run needs a project or the desk, mode new and a run id'), { status: 400 })
    }
    parts.push('-Run', o.runId)
  }
  // After everything else, like -Project: a launch without them is the line
  // thor has always been sent. A thor script older than -Model and -Effort
  // takes them as unknown arguments, names them and opens the session anyway.
  const flags = launchFlags(o)
  if (flags.model) parts.push('-Model', flags.model)
  if (flags.effort) parts.push('-Effort', flags.effort)
  return parts.join(' ')
}

// argv for the pane. `-t` forces the pty the TUI needs; tmux is already
// giving ssh one, so a plain -t suffices. BatchMode makes a missing key fail
// with "Permission denied" instead of sitting at a password prompt nobody can
// see, and remain-on-exit=failed keeps that line on screen.
//
// That last part only covers failures on THIS side of the connection. Once a
// pty is allocated, the Windows OpenSSH server runs the command under a ConPTY
// and reports exit 0 to the client however the command ended, so nothing thor
// does can make this ssh exit non-zero. Measured: the same failing command
// gives 1 with no pty and 0 with one. Remote failures therefore have to keep
// their own pane alive, which is what Remote-Session.ps1's Hold-Pane does.
//
// ConnectTimeout is the one that matters day to day: thor is a workstation and
// it sleeps. Without it a connection that never opens sits in TCP SYN retries
// for the kernel default (about two minutes), and ssh prints nothing at all
// while it waits, which on
// a phone is indistinguishable from Claude thinking. Ten seconds gets a
// readable "Connection timed out" and a dead pane instead.
//
// The keepalives are the other half: a phone that vanishes detaches from tmux
// and never touches this SSH connection, so an established connection only
// ever dies when the tailnet does, and this is how sshd finds out.
//
// LogLevel is INFO, not ERROR. OpenSSH prints "Connection reset by" and
// "Connection closed by" at INFO, so under ERROR a login thor refused left the
// pane completely blank before it died (2026-09-28: sshd there could not build
// a logon token, and the phone showed nothing but tmux's dead-pane line).
// WarnWeakCrypto=no drops the post-quantum banner that INFO would otherwise
// print on every connect, since thor's sshd offers no PQ key exchange.
export function sshArgs(remote: string): string[] {
  return [
    SSH_BIN,
    '-t',
    '-o', 'BatchMode=yes',
    '-o', 'LogLevel=INFO',
    '-o', 'WarnWeakCrypto=no',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    remoteLabel(),
    remote,
  ]
}

export async function createSession(o: CreateOpts): Promise<string> {
  const host: TermHost = o.host ?? 'thor'
  if (!TERM_HOSTS.includes(host)) throw Object.assign(new Error(`host must be one of ${TERM_HOSTS.join(', ')}`), { status: 400 })
  if (host === 'thor' && !sshPresent()) throw Object.assign(new Error(`ssh is not installed at ${SSH_BIN}`), { status: 503 })

  // Validates before anything is spawned, and before the tmux server is
  // touched, so a bad request costs nothing.
  const pane = host === 'odin'
    ? odinCommand(o)
    : { dir: homedir(), argv: sshArgs(remoteCommand(o)) }

  await ensureServer()
  const open = runningPanes(await listSessions())
  if (open >= MAX_SESSIONS) {
    throw Object.assign(
      new Error(`${open} sessions already open (max ${MAX_SESSIONS}) — close one first`),
      { status: 409 },
    )
  }

  const name = `vk-${randomBytes(5).toString('hex')}`
  const cols = clamp(o.cols, 20, 400, 80)
  const rows = clamp(o.rows, 8, 200, 24)

  // -x/-y size the window now. Without them a detached session starts 80x24
  // and Claude Code paints its first frame to that, which on a phone means a
  // wrapped mess until the first resize lands. For thor, -c is this box's home
  // purely because tmux needs a cwd for the pane; nothing in it runs here. For
  // odin it is the target's directory, where the program does run.
  const args = [
    'new-session', '-d', '-s', name, '-c', pane.dir, '-x', String(cols), '-y', String(rows),
    '--', ...pane.argv,
  ]

  await tmux(args, 20_000)

  // Metadata rides on the session as tmux user options, so it dies with the
  // session. A sidecar file would outlive it and go stale.
  //
  // Bare name, no `=` prefix: set-option takes a target-PANE, so `-t =vk-...`
  // is not an exact-match session target there, it is a malformed pane spec,
  // and tmux answers "no such session". Prefix matching is harmless here
  // anyway since every name is the same length, so none can prefix another.
  // This failed silently behind a swallowed catch at first, and the only
  // symptom was a session strip full of raw ids.
  await Promise.all([
    setOpt(name, '@vk_label', o.label.slice(0, 60)),
    setOpt(name, '@vk_host', host),
    setOpt(name, '@vk_mode', o.mode),
    setOpt(name, '@vk_target', o.mode === 'resume' ? (o.resumeId ?? '') : (o.target ?? '')),
    setOpt(name, '@vk_sid', o.mode === 'resume' ? (o.resumeId ?? '') : (o.mode === 'new' ? (o.newId ?? '') : '')),
    setOpt(name, '@vk_project', o.projectId ?? ''),
  ])

  return name
}
