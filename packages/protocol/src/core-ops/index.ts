/** Core Operation Contract barrel (server/CLI-only; never exported from `@helmx/protocol/browser`). */
import { ASK_CORE_OPERATIONS } from './asks.js'
import { AUTH_CORE_OPERATIONS } from './auth.js'
import { CONVERSATION_CORE_OPERATIONS } from './conversations.js'
import { CREDENTIAL_CORE_OPERATIONS, MODEL_CORE_OPERATIONS, PROVIDER_CORE_OPERATIONS } from './models.js'
import { NODE_CORE_OPERATIONS } from './nodes.js'
import { OMNIBOX_CORE_OPERATIONS } from './omnibox.js'
import { PLUGIN_CORE_OPERATIONS } from './plugins.js'
import { PREFERENCE_CORE_OPERATIONS } from './preferences.js'
import { PROFILE_CORE_OPERATIONS } from './profiles.js'
import { SKILL_CORE_OPERATIONS } from './skills.js'
import type { CoreHttpRouteKey } from '../core-rpc-routes.js'
import { TEMPLATE_CORE_OPERATIONS } from './templates.js'
import type { CoreOperationSpec } from './types.js'

export type {
  CoreActionOperationKey, CoreActionOperations, CoreDelegatedOperationKey, CoreDelegatedOperations,
  CoreHandlerOperationKey, CoreHandlerOperations, CoreOperationActionSpec, CoreOperationBodyMode,
  CoreOperationCliSpec, CoreOperationHttpMethod, CoreOperationHttpSpec, CoreOperationKey,
  CoreOperationParamValidator, CoreOperationPositionalSpec, CoreOperationProcessAuth, CoreOperationSpec,
  ProcessTokenScope, ScopedProcessTokenHandle,
} from './types.js'
export { CORE_NODE_ID_SCHEMA, CORE_SKILL_ID_SCHEMA, extendCoreObjectSchema } from './types.js'
export * from './asks.js'
export * from './auth.js'
export * from './conversations.js'
export * from './models.js'
export * from './nodes.js'
export * from './omnibox.js'
export * from './plugins.js'
export * from './preferences.js'
export * from './profiles.js'
export * from './skills.js'
export * from './templates.js'

export const CORE_OPERATIONS = [
  ...NODE_CORE_OPERATIONS,
  ...CONVERSATION_CORE_OPERATIONS,
  ...ASK_CORE_OPERATIONS,
  ...PROFILE_CORE_OPERATIONS,
  ...MODEL_CORE_OPERATIONS,
  ...PROVIDER_CORE_OPERATIONS,
  ...CREDENTIAL_CORE_OPERATIONS,
  ...AUTH_CORE_OPERATIONS,
  ...PLUGIN_CORE_OPERATIONS,
  ...SKILL_CORE_OPERATIONS,
  ...OMNIBOX_CORE_OPERATIONS,
  ...TEMPLATE_CORE_OPERATIONS,
  ...PREFERENCE_CORE_OPERATIONS,
] as const satisfies readonly CoreOperationSpec[]

export type AnyCoreOperation = (typeof CORE_OPERATIONS)[number]
export type AnyCoreOperationKey = AnyCoreOperation['key']

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
const _coreHttpRouteParityLock: AssertExact<AnyCoreOperationKey, CoreHttpRouteKey> = true
void _coreHttpRouteParityLock
