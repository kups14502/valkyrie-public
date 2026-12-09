// One document on thor, opened from a tap: /m/open?path=<absolute thor path>
// shows it, and its buttons open it on thor's screen or download it here. thor's
// project-files service (reader.mjs resolveDoc) is the gate that counts: it
// resolves the real file, follows no junction out, and refuses the places
// secrets live with the same lists thor_files uses. This file is the same
// rules checked early on odin, on the path as written, so a bad link is
// refused before any call and Raven's link tool can say why at once.

const HOME = 'C:\\Users\\Brendon'

/** His own folders and C:\Thor: always allowed. */
const OWN_ROOTS: { label: string; path: string }[] = [
  { label: 'Documents', path: `${HOME}\\Documents` },
  { label: 'Desktop', path: `${HOME}\\Desktop` },
  { label: 'Downloads', path: `${HOME}\\Downloads` },
  { label: 'Thor', path: 'C:\\Thor' },
]

/**
 * His synced work libraries (OneDrive and SharePoint folders under his profile), from THOR_DOC_ROOTS in the
 * api host's .env, "Label=C:/Users/...;Label=..." (/ or \\): they name employers and clients, so
 * they stay out of the code. Read on every call, so a test can set its own.
 */
export function workRoots(): { label: string; path: string }[] {
  return (process.env.THOR_DOC_ROOTS || '').split(';').map((e) => e.trim()).filter(Boolean).flatMap((e) => {
    const i = e.indexOf('=')
    const label = e.slice(0, i).trim()
    // systemd's EnvironmentFile reads a backslash as an escape, so the .env writes these paths with /
    const p = e.slice(i + 1).trim().replace(/\//g, '\\').replace(/\\+$/, '')
    return i > 0 && /^[A-Za-z0-9-]{1,32}$/.test(label) && under(HOME, p) && p.toLowerCase() !== HOME.toLowerCase() ? [{ label, path: p }] : []
  })
}

/** Where a document may be: his own folders, C:\\Thor, and his synced work libraries (labels as thor names them). */
export const docRoots = (): { label: string; path: string }[] => [...OWN_ROOTS, ...workRoots()]

/** Documents, pictures, audio and video: what a tap may open. Nothing that runs (thor's DOC_TYPES). */
export const DOC_TYPES = new Set([
  'pdf', 'doc', 'docx', 'dotx', 'xls', 'xlsx', 'xltx', 'xlsb', 'ppt', 'pptx', 'potx', 'ppsx', 'csv', 'tsv', 'txt', 'md', 'rtf',
  'odt', 'ods', 'odp', 'msg', 'eml', 'vsdx', 'one', 'json', 'xml', 'log', 'epub',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'mp4', 'mov', 'm4v', 'mp3', 'm4a', 'wav',
])

// thor's deny lists (project-files reader.mjs), as written there
const DENY_DIR = /^(secrets?|appdata|quarantine|user data|profiles?|.*[-_.]profile|credentials?|tokens?|keys|certs?|ssl|gnupg|ssh)$/i
const DENY_TYPE = /(\.(env|pem|key|pfx|p12|p8|kdbx|kdb|ppk|jks|keystore|asc|gpg|age|ovpn|rdp|1pux|psafe3)$)|^(id_[a-z0-9]+(\.pub)?|known_hosts|authorized_keys|launch-targets\.json)$/i
const DENY_WORD = /token|credential|secret|passw|apikey|api[-_]key|cookie|oauth/i
const DENY_ABS = ['C:\\Thor\\secrets', ...['.ssh', '.gnupg', '.claude', '.config', '.aws', '.azure', '.kube', '.docker', 'AppData'].map((d) => `${HOME}\\${d}`)]
  .map((d) => d.toLowerCase())
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

export class DocPathError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

const typeOf = (name: string): string => {
  const b = name.toLowerCase()
  const i = b.lastIndexOf('.')
  return i <= 0 ? '' : b.slice(i + 1)
}

const under = (root: string, full: string): boolean => {
  const r = root.toLowerCase()
  const f = full.toLowerCase()
  return f === r || f.startsWith(`${r}\\`)
}

/**
 * The absolute thor path a link may carry, or a DocPathError: absolute (C:\...) or a root's label first
 * (Work\Clients\...), no . or .. parts, no stream or device names, inside one of docRoots(), outside the
 * places secrets live, and a document by its type.
 */
export function checkDocPath(given: unknown): string {
  const s = String(given ?? '').trim()
  if (!s) throw new DocPathError(400, 'name a file on thor')
  const roots = docRoots()
  if (s.length > 1024 || s.includes('\0') || /^[\\/]{2}/.test(s)) throw new DocPathError(400, 'bad path')
  const abs = /^[A-Za-z]:[\\/]/.test(s)
  const body = abs ? s.slice(2) : s
  if (body.includes(':')) throw new DocPathError(400, 'bad path: no stream names')
  const segs = body.split(/[\\/]+/).filter(Boolean)
  for (const seg of segs) {
    if (seg === '.' || seg === '..') throw new DocPathError(400, 'bad path: no . or .. parts')
    if (DEVICE.test(seg) || /[<>"|?*]/.test(seg) || /[. ]$/.test(seg)) throw new DocPathError(400, 'bad path')
  }
  let full: string
  if (abs) full = `${s.slice(0, 1).toUpperCase()}:\\${segs.join('\\')}`
  else {
    const root = roots.find((r) => r.label.toLowerCase() === (segs[0] ?? '').toLowerCase())
    if (!root) throw new DocPathError(400, `a path is absolute (C:\\...) or starts with one of ${roots.map((r) => r.label).join(', ')}`)
    full = [root.path, ...segs.slice(1)].join('\\')
  }
  const name = full.slice(full.lastIndexOf('\\') + 1)
  const t = typeOf(name)
  if (!DOC_TYPES.has(t)) throw new DocPathError(415, t ? `.${t} is not a document: only documents open from Valkyrie` : 'a file with no type is not opened from Valkyrie')
  const root = roots.find((r) => under(r.path, full))
  if (!root || full.toLowerCase() === root.path.toLowerCase()) {
    throw new DocPathError(403, `outside his folders and work libraries (${roots.map((r) => r.label).join(', ')})`)
  }
  const low = full.toLowerCase()
  if (DENY_ABS.some((d) => low === d || low.startsWith(`${d}\\`))) throw new DocPathError(403, 'not served: a place secrets live')
  const rel = full.slice(root.path.length + 1).split('\\')
  rel.forEach((seg, i) => {
    const last = i === rel.length - 1
    if (seg.startsWith('.')) throw new DocPathError(403, 'not served (hidden)')
    if (!last && DENY_DIR.test(seg)) throw new DocPathError(403, 'not served (secret folder)')
    if (last && (DENY_TYPE.test(seg) || DENY_WORD.test(seg))) throw new DocPathError(403, 'not served (credential file)')
  })
  return full
}

/**
 * The app path that opens one document. Every character but letters, digits and -._~ is %-encoded
 * (parentheses too), so the link fits a Needs you ref and an app-path ref as it is.
 */
export function docLink(full: string): string {
  const enc = encodeURIComponent(full).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `/m/open?path=${enc}`
}
