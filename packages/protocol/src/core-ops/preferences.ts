/**
 * Declarative Core Operation specifications for the `preferences` domain.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { defineCoreOp, type CoreOperationSpec } from './types.js'

export const PREFERENCE_CORE_OPERATIONS = [
  defineCoreOp('preferences.ui_get', {
    description: 'Read server-persisted Web UI preferences (such as Activity Rail pinned sidebar views and order)',
    http: { methodNotAllowed: true },
    cli: {
      command: ['preferences', 'ui'],
      sharedCommand: true,
      description: 'Read or update server-persisted UI preferences (GET/PUT /api/preferences/ui)',
    },
    action: { idempotent: true },
  }),
  defineCoreOp('preferences.ui_update', {
    description: 'Replace UI preferences including sidebarViews and the optional My assistant navigation default assistantHomeConversationId (active human-owned top-level @assistant outside any group). Supply the last ui_get snapshot as expected to reject a stale edit.',
    inputSchema: REQUEST_SCHEMAS.uiPreferencesPut,
    http: { bodySchema: REQUEST_SCHEMAS.uiPreferencesPut, methodNotAllowed: true },
    cli: {
      command: ['preferences', 'ui'],
      sharedCommand: true,
      description: 'Update server-persisted UI preferences (PUT /api/preferences/ui)',
    },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type PreferenceCoreOperation = (typeof PREFERENCE_CORE_OPERATIONS)[number]
export type PreferenceCoreOperationKey = PreferenceCoreOperation['key']
