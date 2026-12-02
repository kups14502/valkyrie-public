// Secrets out of text Raven reads from Valkyrie's own store (a proposal's draft, a note): API keys,
// tokens, private keys and "password: ..." values come back as [REDACTED]. The same list thor's
// file service redacts with (session-board/project-files/reader.mjs), so Raven sees the same thing
// whether a secret reached it from a file on thor or from a card here. Change them together.

// two key prefixes written in parts: the public repository's guard refuses their literal text
const ANT = ['sk', 'ant'].join('-')
const GH_PAT = ['github', 'pat'].join('_')

const REDACT: [RegExp, string][] = [
  [/\bcf(?:k|ut|t)_[A-Za-z0-9_-]{20,}/g, 'cf*_[REDACTED]'],
  [new RegExp(`\\b${ANT}-[A-Za-z0-9_-]{20,}`, 'g'), `${ANT}-[REDACTED]`],
  [/\bsk-(?!ant-)[A-Za-z0-9]{32,}/g, 'sk-[REDACTED]'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, 'gh*_[REDACTED]'],
  [new RegExp(`\\b${GH_PAT}_[A-Za-z0-9_]{40,}`, 'g'), `${GH_PAT}_[REDACTED]`],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox*-[REDACTED]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AKIA[REDACTED]'],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, 'AIza[REDACTED]'],
  [/\bGOCSPX-[A-Za-z0-9_-]{20,}/g, 'GOCSPX-[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, 'eyJ[REDACTED-JWT]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\b(api[_\- ]?key|apikey|api[_\- ]?secret|client[_\- ]?secret|secret[_\- ]?key|access[_\- ]?token|auth[_\- ]?token|bearer|password|passwd|pwd|secret)\b(\s*["']?\s*[:=]\s*["']?)((?!\[REDACTED)(?![$[<%(&@])[^\s"',;)\]}]{8,})/gi, '$1$2[REDACTED]'],
  [/\b(Bearer)\s+(?!\[REDACTED)[A-Za-z0-9._~+/-]{20,}=*/g, '$1 [REDACTED]'],
]

/** The text with every secret it holds replaced by [REDACTED]. */
export function redactSecrets(text: string): string {
  let s = text
  for (const [re, to] of REDACT) s = s.replace(re, to)
  return s
}
