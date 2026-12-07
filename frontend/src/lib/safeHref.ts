// The one rule for which URLs this app will open, shared by the Markdown renderer (components/Markdown.tsx), the
// tabs that draw their own anchors, and the plain text a copy button makes (lib/mdPlain.ts). Most of what is
// rendered was written by a Claude session, so it is treated as hostile: a URL survives only as http, https,
// mailto or a same-origin path.

const SAME_ORIGIN_PATH = /^\/[A-Za-z0-9/_.?=&%#-]*$/

export function safeHref(url: string): string | null {
  const u = url.trim()
  if (u.startsWith('/')) {
    // '//host/x' matches the path pattern but is protocol-relative: the
    // browser resolves it to another origin.
    return !u.startsWith('//') && SAME_ORIGIN_PATH.test(u) ? u : null
  }
  try {
    const parsed = new URL(u)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:'
      ? parsed.href
      : null
  } catch {
    return null
  }
}
