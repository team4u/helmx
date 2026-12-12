/**
 * Declarative Core Operation specifications for the `omnibox` domain.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { cloneProtocolJsonSchema, defineCoreOp, reqPos, type CoreOperationSpec } from './types.js'

const OMNIBOX_CONTEXT_FLAG_ALIASES = {
  conversationId: 'conversation',
  pluginId: 'plugin',
  screenId: 'screen',
  profileId: 'profile',
  entityId: 'entity',
  surfaceParams: 'surface-params',
} as const

export const OMNIBOX_CORE_OPERATIONS = [
  defineCoreOp('omnibox.search', {
    description:
      'Unified context-aware Omnibox async search combining conversation full-text hits and active helmx.search plugin providers',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.omniboxSearchQuery),
    http: { methodNotAllowed: true },
    cli: {
      command: ['omnibox', 'search'],
      positional: reqPos('q', 'query'),
      flagAliases: { ...OMNIBOX_CONTEXT_FLAG_ALIASES, contextOnly: 'context-only' },
    },
    action: false,
  }),
  defineCoreOp('omnibox.suggest', {
    description:
      'Context-aware Omnibox empty-state suggestions from surface-matched active helmx.search plugin providers',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.omniboxSuggestQuery),
    http: { methodNotAllowed: true },
    cli: { command: ['omnibox', 'suggest'], flagAliases: { ...OMNIBOX_CONTEXT_FLAG_ALIASES } },
    action: false,
  }),
] as const satisfies readonly CoreOperationSpec[]

export type OmniboxCoreOperation = (typeof OMNIBOX_CORE_OPERATIONS)[number]
export type OmniboxCoreOperationKey = OmniboxCoreOperation['key']
