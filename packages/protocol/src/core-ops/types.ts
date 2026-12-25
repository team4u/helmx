/** Declarative Core Operation Contract driving Hub HTTP API + `core:*` Actions + Static Core CLI (server/CLI-only). */
import type { TSchema } from 'typebox'
import type { ConversationScope } from '../conversation.js'
import { FORWARD_ID_PATTERN } from '../core-input-rules.js'
import { CORE_HTTP_ROUTES, type CoreHttpRouteDescriptor, type CoreHttpRouteKey } from '../core-rpc-routes.js'
import type { ExecutionText } from '../locale.js'
import type { JsonSchema, PluginActionCliPositionalSpec, PluginActionVisibility } from '../plugin-contract-types.js'
import { REQUEST_SCHEMA_PATTERNS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES, type Schema } from '../schema-builder.js'

export type CoreOperationHttpMethod = CoreHttpRouteDescriptor['method']
export type CoreOperationBodyMode = NonNullable<CoreHttpRouteDescriptor['bodyMode']>
export type CoreOperationProcessAuth = 'allow' | 'forbid'
export type CoreOperationParamValidator = 'id' | 'nodeId' | 'forwardId' | 'positiveInt' | 'nonEmpty'

export interface ProcessTokenScope {
  readonly nodeId: string
  readonly conversationId?: number
  readonly principal?: string
  readonly allowActions?: readonly string[]
}

export interface ScopedProcessTokenHandle {
  readonly token: string
  readonly principal: string
  dispose(): void
}

export interface CoreOperationPositionalSpec extends PluginActionCliPositionalSpec {
  readonly label?: string
}

export interface CoreOperationHttpSpec extends CoreHttpRouteDescriptor {
  readonly status?: number
  readonly processAuth?: CoreOperationProcessAuth
  readonly pathValidators?: Readonly<Record<string, CoreOperationParamValidator>>
  readonly bodySchema?: JsonSchema
  readonly strictQuery?: boolean
  readonly responseHeaders?: Readonly<Record<string, string>>
  readonly redactResponse?: boolean
  readonly methodNotAllowed?: boolean
}

export interface CoreOperationCliSpec {
  readonly command: readonly string[]
  readonly description?: ExecutionText
  readonly positional?: readonly CoreOperationPositionalSpec[]
  readonly flagAliases?: Readonly<Record<string, string>>
  readonly jsonFileFields?: readonly string[]
  readonly timeoutMs?: number
  readonly http?: Pick<CoreHttpRouteDescriptor, 'bodyMode' | 'queryParams'>
  readonly waitForReply?: boolean
  readonly sharedCommand?: boolean
}

export interface CoreOperationDelegate {
  readonly pluginId: string
  readonly actionId: string
}

export interface CoreOperationActionSpec {
  readonly idempotent?: boolean
  readonly readOnly?: boolean
  readonly scope?: ConversationScope
  readonly visibility?: PluginActionVisibility
  readonly exposeToPrompt?: boolean
  readonly inputSchema?: JsonSchema
}

export interface CoreOperationSpec<TKey extends string = string, TDomain extends string = string, TId extends string = string> {
  readonly key: TKey
  readonly domain: TDomain
  readonly id: TId
  readonly description: ExecutionText
  readonly inputSchema: JsonSchema
  readonly outputSchema: JsonSchema
  readonly http: CoreOperationHttpSpec
  readonly cli: CoreOperationCliSpec
  readonly action: CoreOperationActionSpec | false
  readonly delegate?: CoreOperationDelegate
}

export type CoreOperationKey<TOps extends readonly CoreOperationSpec[]> = TOps[number]['key']
export type CoreActionOperations<TOps extends readonly CoreOperationSpec[]> = Extract<TOps[number], { readonly action: CoreOperationActionSpec }>
export type CoreDelegatedOperations<TOps extends readonly CoreOperationSpec[]> = Extract<CoreActionOperations<TOps>, { readonly delegate: CoreOperationDelegate }>
export type CoreHandlerOperations<TOps extends readonly CoreOperationSpec[]> = Exclude<CoreActionOperations<TOps>, { readonly delegate: CoreOperationDelegate }>
export type CoreHandlerOperationKey<TOps extends readonly CoreOperationSpec[]> = CoreHandlerOperations<TOps>['key']
export type CoreDelegatedOperationKey<TOps extends readonly CoreOperationSpec[]> = CoreDelegatedOperations<TOps>['key']
export type CoreActionOperationKey<TOps extends readonly CoreOperationSpec[]> = CoreActionOperations<TOps>['key']

export const CORE_EMPTY_INPUT_SCHEMA: Schema<Record<string, never>> = SCHEMA_PRIMITIVES.emptyObject
export const CORE_OK_OUTPUT_SCHEMA: Schema<{ ok: boolean }> = s.object({ ok: s.boolean() }, { additionalProperties: true })
export const CORE_OBJECT_OUTPUT_SCHEMA: Schema<Record<string, unknown>> = s.anyObject()
export const CORE_ARRAY_OUTPUT_SCHEMA: Schema<Record<string, unknown>[]> = s.array(s.anyObject())

export const CORE_ID_SCHEMA: Schema<string> = s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id })
export const CORE_SKILL_ID_SCHEMA: Schema<string> = s.string({ pattern: REQUEST_SCHEMA_PATTERNS.skillId })
export const CORE_NODE_ID_SCHEMA: Schema<string> = SCHEMA_PRIMITIVES.nodeIdString
export const CORE_FORWARD_ID_SCHEMA: Schema<string> = s.string({ pattern: FORWARD_ID_PATTERN })

export const CORE_ID_INPUT_SCHEMA = s.object({ id: CORE_ID_SCHEMA })
export const CORE_NODE_ID_INPUT_SCHEMA = s.object({ id: CORE_NODE_ID_SCHEMA })
export const CORE_FORWARD_ID_INPUT_SCHEMA = s.object({ id: CORE_FORWARD_ID_SCHEMA })
export const CORE_CONV_ID_INPUT_SCHEMA = s.object({ conversationId: SCHEMA_PRIMITIVES.safePositiveInt })

export function extendCoreObjectSchema(
  base: unknown,
  extraProperties: Record<string, JsonSchema>,
  extraRequired: readonly string[] = [],
): JsonSchema {
  const schema = base as JsonSchema
  const baseProps = (schema.properties ?? {}) as Record<string, unknown>
  const baseRequired = Array.isArray(schema.required) ? (schema.required as string[]) : []
  const required = [...new Set([...extraRequired, ...baseRequired])]
  return {
    type: 'object',
    properties: { ...extraProperties, ...baseProps },
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
    ...(schema.oneOf !== undefined ? { oneOf: schema.oneOf } : {}),
    ...(schema.anyOf !== undefined ? { anyOf: schema.anyOf } : {}),
    ...(schema.allOf !== undefined ? { allOf: schema.allOf } : {}),
    ...(schema.not !== undefined ? { not: schema.not } : {}),
  }
}

export const withIdSchema = (base: unknown, idSchema: JsonSchema = CORE_ID_SCHEMA, key = 'id'): JsonSchema =>
  extendCoreObjectSchema(base, { [key]: idSchema }, [key])

type SplitRouteKey<K extends CoreHttpRouteKey> = K extends `${infer D}.${infer I}` ? { readonly domain: D; readonly id: I } : never
type CoreOpActionInput = CoreOperationActionSpec | false | undefined
type ResolvedAction<A extends CoreOpActionInput> = A extends false ? false : CoreOperationActionSpec
type ResolvedDelegate<D extends CoreOperationDelegate | undefined> = D extends CoreOperationDelegate ? { readonly delegate: D } : unknown

export interface DefineCoreOpInput<
  TAction extends CoreOpActionInput = undefined,
  TDelegate extends CoreOperationDelegate | undefined = undefined,
> {
  readonly description: ExecutionText
  readonly inputSchema?: JsonSchema | TSchema
  readonly outputSchema?: JsonSchema | TSchema
  readonly http?: Omit<CoreOperationHttpSpec, 'method' | 'path' | 'bodySchema'> & { readonly bodySchema?: JsonSchema | TSchema }
  readonly cli?: Partial<CoreOperationCliSpec>
  readonly action?: TAction
  readonly delegate?: TDelegate
}

export function defineCoreOp<
  const K extends CoreHttpRouteKey,
  const TAction extends CoreOpActionInput = undefined,
  const TDelegate extends CoreOperationDelegate | undefined = undefined,
>(
  key: K,
  spec: DefineCoreOpInput<TAction, TDelegate>,
): CoreOperationSpec<K, SplitRouteKey<K>['domain'], SplitRouteKey<K>['id']> & {
  readonly action: ResolvedAction<TAction>
} & ResolvedDelegate<TDelegate> {
  const [domain, id] = key.split('.') as [string, string]
  return {
    key,
    domain,
    id,
    description: spec.description,
    inputSchema: spec.inputSchema ?? CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: spec.outputSchema ?? CORE_OBJECT_OUTPUT_SCHEMA,
    http: { ...CORE_HTTP_ROUTES[key], ...spec.http },
    cli: { ...spec.cli, command: spec.cli?.command ?? [domain, id.replaceAll('_', '-')] },
    action: spec.action === false ? false : { exposeToPrompt: false, ...spec.action },
    ...(spec.delegate !== undefined ? { delegate: spec.delegate } : {}),
  } as CoreOperationSpec<K, SplitRouteKey<K>['domain'], SplitRouteKey<K>['id']> & {
    readonly action: ResolvedAction<TAction>
  } & ResolvedDelegate<TDelegate>
}

export const reqPos = (field: string, label?: string): readonly CoreOperationPositionalSpec[] => [
  label !== undefined ? { field, required: true, label } : { field, required: true },
]
export const optPos = (field: string, label?: string): readonly CoreOperationPositionalSpec[] => [
  label !== undefined ? { field, required: false, label } : { field, required: false },
]
