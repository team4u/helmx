/**
 * Shared backend contracts, constants, and JSON Schemas for `builtin:port-forward`.
 *
 * Notice: all JSON Schema `description` fields are kept in plain English (no Chinese)
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */

import { s, type Infer, type ScreenActivityItem, type SidebarBadgeTone } from '@helmx/protocol/browser'

export const PORT_FORWARD_PLUGIN_ID = 'builtin:port-forward' as const
export const PORT_FORWARD_SKILL_ID = 'port-forward' as const
export const PORT_FORWARD_SCREEN_ID = 'main' as const
export const PORT_FORWARD_RULES_DOC = 'rules' as const
export const PORT_FORWARD_RUNTIME_DOC = 'runtime' as const
export const PORT_FORWARD_ACTIVITY_DOC = 'activity' as const

export const MAX_PORT_FORWARD_RULES = 200

/**
 * Hub and development ports reserved by Helmx conventions (`AGENTS.md` §1) that
 * port-forward rules must never bind as `listenPort`.
 */
export const RESERVED_HUB_PORTS: ReadonlySet<number> = new Set([
  3000,
  3001,
  3002,
  3101,
  3102,
  3201,
  3202,
])

export interface PortForwardPluginConfig {
  allowPublicBind?: boolean
}

const LISTENER_STATE_SCHEMA = s.enum(['stopped', 'listening', 'error'] as const, {
  description: 'Live Hub listener state',
})

const PORT_FORWARD_RULE_SCHEMA = s.object({
  id: s.string({ description: 'Unique rule identifier' }),
  name: s.string({ description: 'Human-readable rule label' }),
  nodeId: s.string({ description: 'Target compute node ID (e.g. local or remote nodeId)' }),
  listenHost: s.string({ description: 'Hub listen IP/host address' }),
  listenPort: s.integer({ description: 'Hub TCP listen port (1-65535)' }),
  targetHost: s.string({ description: 'Target host resolved from the destination node perspective' }),
  targetPort: s.integer({ description: 'Target TCP port on the destination node (1-65535)' }),
  enabled: s.boolean({ description: 'Persisted desired enabled state' }),
  createdAt: s.number({ description: 'Creation timestamp in epoch milliseconds' }),
  updatedAt: s.number({ description: 'Last update timestamp in epoch milliseconds' }),
})

const PORT_FORWARD_RUNTIME_PROPS = {
  listenerState: LISTENER_STATE_SCHEMA,
  activeConnections: s.integer({ description: 'Number of currently open forwarded TCP connections' }),
  totalConnections: s.integer({ description: 'Cumulative accepted TCP connections since listener start' }),
  lastError: s.optional(s.string({ description: 'Most recent listen or tunnel error message if any' })),
  startedAt: s.optional(s.number({ description: 'Listener start timestamp in epoch milliseconds' })),
}

const PORT_FORWARD_RUNTIME_ENTRY_SCHEMA = s.object(PORT_FORWARD_RUNTIME_PROPS)

export const MAPPING_VIEW_SCHEMA = s.extend(PORT_FORWARD_RULE_SCHEMA, {
  ...PORT_FORWARD_RUNTIME_PROPS,
  nodeOnline: s.optional(s.boolean({ description: 'Current online status of the target node when known' })),
})

export type PortForwardListenerState = Infer<typeof LISTENER_STATE_SCHEMA>
export type PortForwardRule = Infer<typeof PORT_FORWARD_RULE_SCHEMA>
export type PortForwardRuntimeEntry = Infer<typeof PORT_FORWARD_RUNTIME_ENTRY_SCHEMA>
export type PortForwardViewItem = Infer<typeof MAPPING_VIEW_SCHEMA>

export interface PortForwardRulesDoc {
  items: PortForwardRule[]
}

export interface PortForwardRuntimeDoc {
  byId: Record<string, PortForwardRuntimeEntry>
}

export interface PortForwardActivityDoc {
  errorCount: number
  tone: Extract<SidebarBadgeTone, 'error' | 'neutral'>
  items: ScreenActivityItem[]
}

export const LIST_OUTPUT_SCHEMA = s.object({
  items: s.array(MAPPING_VIEW_SCHEMA, {
    description: 'Configured port-forward rules merged with live runtime status',
  }),
  allowPublicBind: s.boolean({
    description: 'Whether non-loopback listen addresses are permitted by plugin config',
  }),
})

export const MUTATION_OUTPUT_SCHEMA = s.object({
  item: MAPPING_VIEW_SCHEMA,
})

export const DELETE_OUTPUT_SCHEMA = s.object({
  deleted: s.string({ description: 'Deleted rule ID' }),
})

export const STOP_ALL_OUTPUT_SCHEMA = s.object({
  stopped: s.integer({ description: 'Number of rules transitioned to disabled and stopped' }),
})

export const PAUSE_RUNTIME_OUTPUT_SCHEMA = s.object({
  stoppedListeners: s.integer({ description: 'Number of active Hub listeners closed' }),
  closedConnections: s.integer({ description: 'Number of active forwarded connections closed' }),
})
