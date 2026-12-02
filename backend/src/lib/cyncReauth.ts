// Signs Home Assistant's Cync integration in again on its own, the way
// C:\Thor\scripts\Cync-Reauth.ps1 does by hand: the stored password, then
// the code Cync emails, read from the mailbox (scripts/cyncCode.py).
//
// WHY. HA's Cync token refresh fails every few weeks ("Unable to refresh user
// token": 2026-09-21, 10-26, 10-30, 11-30). HA keeps only tokens, so every
// time all five bulbs went unavailable until Brendon typed his password and
// the emailed code. On 2026-11-30 he asked for it to happen without him.
//
// How HA's flow goes (homeassistant/components/cync/config_flow.py):
// - an entry whose token is dead starts a "reauth" flow; HA's REST API has no
//   list of flows, so they are read over the websocket
//   (config_entries/flow/progress)
// - a flow keeps the first password it was given, so this deletes any open
//   one and reloads the entry, which opens a fresh one. An entry that loads
//   fine opens none: then the bulbs are down for another reason (power, Wi-Fi)
//   and this answers null
// - step reauth_confirm takes email and password; when Cync wants a code the
//   answer is the form two_factor, which takes two_factor_code; done is an
//   abort with reason reauth_successful
//
// The secret: ~/.config/valkyrie/cync-auth.json (dir 700, file 600), {"email", "password"}.
// Never logged, never in git. lib/lightWatch.ts decides when to call this.

export type CyncSecret = { email: string; password: string }
export type CyncFlow = { flow_id: string; handler?: string; context?: { source?: string } }
export type HAReply = { status: number; text: string }
export type CyncReauthDeps = {
  ha(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<HAReply>
  flows(): Promise<CyncFlow[]>
  secret(): CyncSecret | null
  /** the code Cync mailed after this instant (unix seconds), or null when none came */
  mailCode(since: number): Promise<string | null>
  now(): number
  pause(ms: number): Promise<void>
}
/** ok: signed in again. A failure says why. null: Cync did not need a sign-in (its entry loaded fine). */
export type CyncReauthResult = { ok: true } | { ok: false; reason: string } | null

const json = (r: HAReply): any => {
  try { return JSON.parse(r.text) } catch { return null }
}
const reauthFlow = (flows: CyncFlow[]) => flows.find((f) => f.handler === 'cync' && f.context?.source === 'reauth')

export async function cyncReauth(d: CyncReauthDeps): Promise<CyncReauthResult> {
  const secret = d.secret()
  if (!secret?.email || !secret.password) return { ok: false, reason: 'no Cync password is stored (~/.config/valkyrie/cync-auth.json on odin)' }
  const er = await d.ha('GET', '/api/config/config_entries/entry?domain=cync')
  const entry = er.status === 200 ? (json(er) as { entry_id?: string }[] | null)?.[0] : undefined
  if (!entry?.entry_id) return { ok: false, reason: er.status === 200 ? 'Home Assistant has no Cync entry' : `Home Assistant answered ${er.status} for its entries` }

  const open = reauthFlow(await d.flows())
  if (open) await d.ha('DELETE', `/api/config/config_entries/flow/${open.flow_id}`)
  const rl = await d.ha('POST', `/api/config/config_entries/entry/${entry.entry_id}/reload`)
  if (rl.status !== 200) return { ok: false, reason: `reloading the Cync entry failed (${rl.status})` }
  let flow: CyncFlow | undefined
  for (let i = 0; i < 30 && !flow; i++) {
    await d.pause(500)
    flow = reauthFlow(await d.flows())
  }
  if (!flow) return null

  const since = Math.floor(d.now() / 1000)
  let r = json(await d.ha('POST', `/api/config/config_entries/flow/${flow.flow_id}`, { email: secret.email, password: secret.password }))
  if (r?.type === 'form' && r.step_id === 'two_factor') {
    const code = await d.mailCode(since)
    if (!code) return { ok: false, reason: 'Cync asked for the emailed code and none reached the mailbox in 4 minutes' }
    r = json(await d.ha('POST', `/api/config/config_entries/flow/${flow.flow_id}`, { two_factor_code: code }))
  }
  if (r?.type === 'abort' && r.reason === 'reauth_successful') return { ok: true }
  const errors = r?.errors && Object.keys(r.errors).length ? ` (${Object.values(r.errors).join(', ')})` : ''
  return { ok: false, reason: `Cync did not take the sign-in: ${r?.type ?? 'no answer'}${r?.step_id ? ` at ${r.step_id}` : ''}${r?.reason ? `, ${r.reason}` : ''}${errors}` }
}
