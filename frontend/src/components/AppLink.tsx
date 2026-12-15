import { type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api'
import { linkTarget } from '../lib/appRoutes'
import { PhotoLink } from '../v2/kit/photo'
import { useRavenFileUrl } from '../v2/kit/ravenStore'

// An address someone else wrote (a Claude session's note, Raven's line, a project's link), already let
// through by lib/safeHref, opened the way lib/appRoutes.ts linkTarget says: a page of the app as a router
// link, a Raven file or another /api/ address from odin's API, the web in a new window, and a same-origin
// path the app has no page for as plain text.
//
// Every same-origin path used to be a router link. On 2026-12-10 Raven's three shop photos
// (![Shop A: crewneck](/api/raven/files/<id>)) moved the app to /api/raven/files/<id>, a path the classic
// router has no page for: the classic header over a black page. In the desktop app /api/... is not even
// odin, it is the app's own bundled origin, so these open from the API's address.

/**
 * A file Raven keeps (/api/raven/files/<id>), with the media token a device off the tailnet needs. A picture
 * (Markdown's ![...](...)) opens in the app's viewer, as a Raven attachment does; Ctrl or a middle click, or
 * any other file, opens the file itself in a new window (the desktop app hands it to the system browser).
 */
function RavenFileLink({ id, image, className, none, children }: {
  id: string
  /** the picture's name (its alt text) when the link stands for a Markdown image */
  image?: string
  className?: string
  none?: string
  children: ReactNode
}) {
  const url = useRavenFileUrl()
  const href = url(id)
  // off the tailnet the token is still on its way: no address to open yet
  if (!href) return <span className={none}>{children}</span>
  if (image !== undefined) return <PhotoLink src={href} name={image} className={className} data-raven-file={id}>{children}</PhotoLink>
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className} data-raven-file={id}>
      {children}
    </a>
  )
}

/**
 * `safe`: an address safeHref returned. className: the link's look; none: the look of plain text, for a
 * path with no page. image: the alt text when the link stands for a Markdown image.
 */
export function AppLink({ safe, className, none, image, children }: {
  safe: string
  className?: string
  none?: string
  image?: string
  children: ReactNode
}) {
  const t = linkTarget(safe)
  switch (t.kind) {
    case 'route':
      return <Link to={t.to} className={className}>{children}</Link>
    case 'raven-file':
      return <RavenFileLink id={t.id} image={image} className={className} none={none}>{children}</RavenFileLink>
    case 'api': {
      const base = (api.defaults.baseURL ?? '/api').replace(/\/+$/, '')
      return <a href={`${base}${t.path.replace(/^\/api/i, '')}`} target="_blank" rel="noopener noreferrer" className={className}>{children}</a>
    }
    case 'none':
      return <span className={none} data-no-page={safe} title="Valkyrie has no page at this address">{children}</span>
    default:
      // a picture on the web (Markdown's ![...](https://...)) opens in the viewer too
      if (image !== undefined && /^https:\/\//i.test(t.href)) return <PhotoLink src={t.href} name={image} className={className}>{children}</PhotoLink>
      return <a href={t.href} target="_blank" rel="noopener noreferrer" className={className}>{children}</a>
  }
}
