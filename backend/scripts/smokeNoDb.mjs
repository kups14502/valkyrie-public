// For smokes on a build host without the native sqlite build (mimir's CI copy): better-sqlite3 becomes an inert
// stand-in (and undici, which needs a newer node than mimir has), so modules that load the store at import can be imported and their pure functions tested.
//   node --import ./scripts/smokeNoDb.mjs scripts/<smoke>.mjs
import { register } from 'node:module'
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec === 'better-sqlite3' || spec === 'undici') return { url: 'data:text/javascript,' + encodeURIComponent(STUB), shortCircuit: true }
  return next(spec, ctx)
}
const STUB = "const any = () => new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : k === Symbol.iterator ? function* () {} : any(), apply: () => any(), construct: () => any() }); export default any(); export const Agent = any(); export const fetch = any();"
`))
