import type { Router } from 'express'
import type { MailFilter } from './lib/mailStore.js'
import type { RavenNeedSource, RavenToolGroup } from './lib/raven/types.js'
import type { FeatureAgentDef } from './lib/featureAgents.js'

// What a feature adds to the API. Features are listed in features.ts and
// mounted by index.ts, the only file that reads that list, so no shared route
// or middleware ever imports a feature.
export type BackendFeature = {
  id: string
  /** mounted on /api ahead of requireAuth: these routes check their own callers */
  openRouter?: Router
  /** mounted on /api behind requireAuth, after every shared route */
  router?: Router
  /** GET routes (path under /api) a media-scoped query token may open, as the Plex poster proxy does */
  mediaTokenPaths?: string[]
  /** routes (full /api path) that take a JSON body up to 12 MB instead of 1 MB */
  largeBodyPaths?: string[]
  /** git repos on this host that Projects and the activity feed read, placed after `after` when it is listed */
  repos?: { path: string; after?: string }[]
  /** true for mail that stays in Mail but never becomes an inbox item (lib/mailStore.ts) */
  mailFilters?: MailFilter[]
  /** runs once the API is listening (timers, pollers) */
  start?: () => void
  /**
   * what the feature adds to Raven, Brendon's assistant (lib/raven): MCP tools, a plain-words status line for its prompt,
   * and the rows it puts on Needs you (lib/raven/needs.ts), read live from its own data each time the list is read
   */
  raven?: {
    tools?: RavenToolGroup
    status?: () => string | Promise<string>
    needs?: () => RavenNeedSource[]
    /** what Raven's day check (lib/raven/schedule.ts, 9 AM, 1 PM, 6 PM ET) looks at here: its name for the check, and plain orders for the run */
    watch?: { label?: string; check: string }
    /**
     * scopes of the feature's own area in his vault (lib/raven/vaultMemory.ts setVaultScopes): a correction or decision
     * Raven's write-back or vault_rule gives one of these goes to that area's rules note and decisions, not Raven's.
     * means: when the scope fits, in the words the write-back's model reads ("about ..., its ... or its agents")
     */
    vaultScopes?: { key: string; means: string }[]
  }
  /** work agents the feature adds (lib/featureAgents.ts): brief, tools and approvable actions; Raven can ask them */
  agents?: FeatureAgentDef[]
}
