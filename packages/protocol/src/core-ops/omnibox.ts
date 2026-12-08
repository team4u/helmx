/**
 * Declarative Core Operation specifications for the `omnibox` domain.
 * Drives HTTP (`GET /api/omnibox/search`, `GET /api/omnibox/suggest`) and static
 * `helmx omnibox search` / `helmx omnibox suggest` CLI commands.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import {
  CORE_OBJECT_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  type CoreOperationSpec,
} from './types.js'

const OMNIBOX_CONTEXT_FLAG_ALIASES = {
  conversationId: 'conversation',
  pluginId: 'plugin',
  screenId: 'screen',
  profileId: 'profile',
  entityId: 'entity',
  surfaceParams: 'surface-params',
} as const

export const OMNIBOX_CORE_OPERATIONS = [
  {
    key: 'omnibox.search',
    domain: 'omnibox',
    id: 'search',
    description:
      'Unified context-aware Omnibox async search combining conversation full-text hits and active helmx.search plugin providers',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.omniboxSearchQuery),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['omnibox.search'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['omnibox', 'search'],
      positional: [{ field: 'q', required: true, label: 'query' }],
      flagAliases: {
        ...OMNIBOX_CONTEXT_FLAG_ALIASES,
        contextOnly: 'context-only',
      },
    },
    action: false,
  },
  {
    key: 'omnibox.suggest',
    domain: 'omnibox',
    id: 'suggest',
    description:
      'Context-aware Omnibox empty-state suggestions from surface-matched active helmx.search plugin providers',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.omniboxSuggestQuery),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['omnibox.suggest'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['omnibox', 'suggest'],
      flagAliases: {
        ...OMNIBOX_CONTEXT_FLAG_ALIASES,
      },
    },
    action: false,
  },
] as const satisfies readonly CoreOperationSpec[]

export type OmniboxCoreOperation = (typeof OMNIBOX_CORE_OPERATIONS)[number]
export type OmniboxCoreOperationKey = OmniboxCoreOperation['key']
