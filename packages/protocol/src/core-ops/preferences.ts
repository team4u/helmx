/**
 * Declarative Core Operation specifications for the `preferences` domain.
 * Drives HTTP (`/api/preferences/ui`), `core:preferences.*` actions, and static
 * `helmx preferences ui` CLI commands.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import {
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  type CoreOperationSpec,
} from './types.js'

export const PREFERENCE_CORE_OPERATIONS = [
  {
    key: 'preferences.ui_get',
    domain: 'preferences',
    id: 'ui_get',
    description: 'Read server-persisted Web UI preferences (such as Activity Rail pinned sidebar views and order)',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['preferences.ui_get'],
      methodNotAllowed: true,
    },
    cli: {
      command: ['preferences', 'ui'],
      sharedCommand: true,
      description: 'Read or update server-persisted UI preferences (GET/PUT /api/preferences/ui)',
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'preferences.ui_update',
    domain: 'preferences',
    id: 'ui_update',
    description: 'Replace server-persisted Web UI preferences (Activity Rail pinned sidebar view overrides and order)',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.uiPreferencesPut),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['preferences.ui_update'],
      bodySchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.uiPreferencesPut),
      methodNotAllowed: true,
    },
    cli: {
      command: ['preferences', 'ui'],
      sharedCommand: true,
      description: 'Update server-persisted UI preferences (PUT /api/preferences/ui)',
    },
    action: {
      exposeToPrompt: false,
    },
  },
] as const satisfies readonly CoreOperationSpec[]

export type PreferenceCoreOperation = (typeof PREFERENCE_CORE_OPERATIONS)[number]
export type PreferenceCoreOperationKey = PreferenceCoreOperation['key']
