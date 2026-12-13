/**
 * Declarative Core Operation Contract driving Hub HTTP API + `core:*` Actions + Static Core CLI
 * from one source of truth (server/CLI-only; never exported from `@helmx/protocol/browser`).
 */
import type { ConversationScope } from '../conversation.js'
import { FORWARD_ID_PATTERN } from '../core-input-rules.js'
import { CORE_HTTP_ROUTES, type CoreHttpRouteKey } from '../core-rpc-routes.js'
import type { ExecutionText } from '../locale.js'
import type {
  JsonSchema,
  PluginActionCliPositionalSpec,
  PluginActionVisibility,
} from '../plugin-contract-types.js'
import { REQUEST_SCHEMA_PATTERNS } from '../request-schemas.js'
import { s, SCHEMA_PRIMITIVES, type Schema } from '../schema-builder.js'

export type CoreOperationHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export type CoreOperationBodyMode = 'required' | 'optional' | 'none'

/**
 * Authorization policy for ephemeral `process` tokens (`authKind === 'process'`) on Core HTTP endpoints:
 * - `'allow'` (default): permitted for any valid process token (still subject to Plan Mode
 *   `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` and self-mutation guards when scoped to a conversation);
 * - `'forbid'`: unconditionally rejected with `403 forbidden`.
 */
export type CoreOperationProcessAuth = 'allow' | 'forbid'

/** Execution coordinate scope cryptographically bound to a managed child-process Bearer token. */
export interface ProcessTokenScope {
  readonly nodeId: string
  readonly conversationId?: number
  /**
   * Host-stamped unforgeable caller principal (e.g. `plugin:<pluginId>:<subjectId>`).
   * Present on scoped/restricted `hxr~` process tokens.
   */
  readonly principal?: string
  /**
   * Exact action whitelist (`<pluginId>.<actionId>`, no wildcards).
   * When present, restricts the token to whitelisted actions on `/api/actions` and `/api/mcp`;
   * when omitted, the token is a standard full-privilege `hxp~` managed process token.
   */
  readonly allowActions?: readonly string[]
}

/** Disposable handle returned by `ctx.host.issueScopedProcessToken` for an in-memory `hxr~` scoped process token. */
export interface ScopedProcessTokenHandle {
  readonly token: string
  readonly principal: string
  dispose(): void
}

/** Built-in boundary validator names enforced on URL `:param` segments before JSON Schema check. */
export type CoreOperationParamValidator = 'id' | 'nodeId' | 'forwardId' | 'positiveInt' | 'nonEmpty'

export interface CoreOperationPositionalSpec extends PluginActionCliPositionalSpec {
  /** Optional CLI help placeholder name without angle brackets (defaults to `field`, e.g. `nodeId` for `id`). */
  readonly label?: string
}

export interface CoreOperationHttpSpec {
  readonly method: CoreOperationHttpMethod
  /** Full Hub API path, e.g. `/api/nodes`, `/api/nodes/:id`, `/api/nodes/:id/upgrade/check`. */
  readonly path: string
  /** HTTP success status code (defaults to `200`). */
  readonly status?: number
  /** Process-token authorization policy (defaults to `'allow'`). */
  readonly processAuth?: CoreOperationProcessAuth
  /** Maps `:paramName` URL segments to property names on the validated input object. */
  readonly pathParams?: Readonly<Record<string, string>>
  /** Per-path-param boundary validators applied before schema validation. */
  readonly pathValidators?: Readonly<Record<string, CoreOperationParamValidator>>
  /**
   * Optional JSON Schema applied exclusively to the parsed HTTP body before merging path/query fields.
   * Useful when CLI/Action `inputSchema` includes query-only or extended fields (e.g. `wait`) that must
   * remain rejected if sent in the HTTP JSON body.
   */
  readonly bodySchema?: JsonSchema
  /**
   * Query parameter mapping onto the input object:
   * - `string[]`: URL query key and input property share the same name;
   * - `Record<string, string>`: maps URL query key to input property name (e.g. `{ parent: 'parentConversationId' }`).
   */
  readonly queryParams?: readonly string[] | Readonly<Record<string, string>>
  /** How HTTP request bodies are parsed (`'none'` skips body parsing; `'optional'` defaults empty body to `{}`). */
  readonly bodyMode?: CoreOperationBodyMode
  /** Optional CAS / control body fields forwarded even when `bodyMode === 'none'`. */
  readonly controlBodyFields?: readonly string[]
  /** Extra headers added to the success HTTP response (e.g. `{ 'cache-control': 'no-store' }`). */
  readonly responseHeaders?: Readonly<Record<string, string>>
  /** Set to `false` to skip outbound SecretStash redaction (e.g. one-time plaintext token issuance). Defaults to `true`. */
  readonly redactResponse?: boolean
  /**
   * When `true`, requests whose path matches this route with an unmatched HTTP method return
   * `405 method_not_allowed` instead of falling through to `404 not_found`.
   */
  readonly methodNotAllowed?: boolean
}

export interface CoreOperationCliSpec {
  /** Static CLI command tokens after `helmx`, e.g. `['nodes', 'list']`. */
  readonly command: readonly string[]
  /** Optional CLI-specific help description (defaults to `spec.description`). */
  readonly description?: ExecutionText
  /** Ordered positional argument definitions mapped to fields on the input object. */
  readonly positional?: readonly CoreOperationPositionalSpec[]
  /** Map from input schema property name to CLI flag name (without leading `--`). */
  readonly flagAliases?: Readonly<Record<string, string>>
  /** Schema property names that also accept `--<kebab-field>-file <path|->` JSON file/stdin input. */
  readonly jsonFileFields?: readonly string[]
  /** Request timeout override in milliseconds (`0` disables timeout, e.g. `nodes.upgrade`). */
  readonly timeoutMs?: number
  /**
   * True when multiple operations share one composite CLI command (e.g. `nodes.upgrade` +
   * `nodes.upgrade_check` both map to `helmx nodes upgrade`). Auto-generation skips shared entries
   * so the composite `customHandler` owns the single CLI entry.
   */
  readonly sharedCommand?: boolean
}

/**
 * Implementation delegation for an operation whose policy belongs to a plugin (`ctx.action`) while its public
 * contract stays kernel-declared: the `core:<domain>.<id>` action identity, schemas, auth and CLI metadata are
 * unchanged, only the execution is delegated to `pluginId.actionId` (the sole implementation; plugins cannot
 * own `core:` themselves). The action catalog gates delegated entries on the delegate plugin's lifecycle, so a
 * disabled plugin removes them from every catalog and rejects invocation with `409 plugin_disabled` — never a
 * fallback, a duplicate implementation or a ghost.
 */
export interface CoreOperationDelegate {
  readonly pluginId: string
  readonly actionId: string
}

export interface CoreOperationActionSpec {
  /** Whether the action is idempotent/read-only (default `false`). */
  readonly idempotent?: boolean
  /** Optional conversation execution scope restriction. */
  readonly scope?: ConversationScope
  /** Visibility tier in `ActionRegistry` (defaults to `'public'`). */
  readonly visibility?: PluginActionVisibility
  /** Override prompt catalog visibility (core actions default to `false`). */
  readonly exposeToPrompt?: boolean
  /** Optional extended input schema for `core:*` Action invocation when it diverges from HTTP `inputSchema` (e.g. CAS `expectedStateSeq` / `ownedBy`). */
  readonly inputSchema?: JsonSchema
}

export interface CoreOperationSpec<
  TKey extends string = string,
  TDomain extends string = string,
  TId extends string = string,
> {
  readonly key: TKey
  readonly domain: TDomain
  readonly id: TId
  readonly description: ExecutionText
  readonly inputSchema: JsonSchema
  readonly outputSchema: JsonSchema
  readonly http: CoreOperationHttpSpec
  readonly cli: CoreOperationCliSpec
  readonly action: CoreOperationActionSpec | false
  /** When set, execution is delegated to the owning plugin's action (see `CoreOperationDelegate`); the `core:*` identity is kept. */
  readonly delegate?: CoreOperationDelegate
}

export type CoreOperationKey<TOps extends readonly CoreOperationSpec[]> = TOps[number]['key']

/** Actionable operations (declared `action` metadata). Delegated ones register their `core:*` identity without a kernel handler. */
export type CoreActionOperations<TOps extends readonly CoreOperationSpec[]> = Extract<
  TOps[number],
  { readonly action: CoreOperationActionSpec }
>

/** Delegated actionable operations: registered for discovery/identity but executed by the delegate plugin action. */
export type CoreDelegatedOperations<TOps extends readonly CoreOperationSpec[]> = Extract<
  CoreActionOperations<TOps>,
  { readonly delegate: CoreOperationDelegate }
>

/** Handler-backed operations: actionable and not delegated (these need a kernel handler). */
export type CoreHandlerOperations<TOps extends readonly CoreOperationSpec[]> = Exclude<
  CoreActionOperations<TOps>,
  { readonly delegate: CoreOperationDelegate }
>

export type CoreHandlerOperationKey<TOps extends readonly CoreOperationSpec[]> = CoreHandlerOperations<TOps>['key']

export type CoreDelegatedOperationKey<TOps extends readonly CoreOperationSpec[]> = CoreDelegatedOperations<TOps>['key']

export type CoreActionOperationKey<TOps extends readonly CoreOperationSpec[]> =
  CoreActionOperations<TOps>['key']

// ---------------------------------------------------------------------------
// Shared JSON Schema primitives for Core Operation declarations
// ---------------------------------------------------------------------------

export const CORE_EMPTY_INPUT_SCHEMA: Schema<Record<string, never>> = SCHEMA_PRIMITIVES.emptyObject

export const CORE_OK_OUTPUT_SCHEMA: Schema<{ ok: boolean }> = s.object(
  { ok: s.boolean() },
  { additionalProperties: true },
)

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

/** Deep-clone a TypeBox / protocol schema into a plain symbol-free JSON Schema object. */
export function cloneProtocolJsonSchema(schema: unknown): JsonSchema {
  return JSON.parse(JSON.stringify(schema)) as JsonSchema
}

/** Compose a strict object JSON Schema by extending a protocol schema with extra properties. */
export function extendCoreObjectSchema(
  base: unknown,
  extraProperties: Record<string, JsonSchema>,
  extraRequired: readonly string[] = [],
): JsonSchema {
  const cloned = cloneProtocolJsonSchema(base)
  const baseProps = (cloned.properties ?? {}) as Record<string, unknown>
  const baseRequired = Array.isArray(cloned.required) ? (cloned.required as string[]) : []
  const required = [...new Set([...extraRequired, ...baseRequired])]
  return {
    type: 'object',
    properties: { ...extraProperties, ...baseProps },
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
    ...(cloned.oneOf !== undefined ? { oneOf: cloned.oneOf } : {}),
    ...(cloned.anyOf !== undefined ? { anyOf: cloned.anyOf } : {}),
    ...(cloned.allOf !== undefined ? { allOf: cloned.allOf } : {}),
    ...(cloned.not !== undefined ? { not: cloned.not } : {}),
  }
}

type SplitRouteKey<K extends CoreHttpRouteKey> =
  K extends `${infer D}.${infer I}` ? { readonly domain: D; readonly id: I } : never

type CoreOpActionInput = CoreOperationActionSpec | false | undefined
type ResolvedAction<A extends CoreOpActionInput> = A extends false ? false : CoreOperationActionSpec
type ResolvedDelegate<D extends CoreOperationDelegate | undefined> =
  D extends CoreOperationDelegate ? { readonly delegate: D } : unknown

export interface DefineCoreOpInput<
  TAction extends CoreOpActionInput = undefined,
  TDelegate extends CoreOperationDelegate | undefined = undefined,
> {
  readonly description: ExecutionText
  readonly inputSchema?: JsonSchema
  readonly outputSchema?: JsonSchema
  /** Extra HTTP overrides merged on top of `CORE_HTTP_ROUTES[key]`. */
  readonly http?: Omit<CoreOperationHttpSpec, 'method' | 'path'>
  readonly cli: CoreOperationCliSpec
  /** Defaults to `{ exposeToPrompt: false }` unless `false` or custom fields are given. */
  readonly action?: TAction
  readonly delegate?: TDelegate
}

/**
 * Declarative builder for a single `CoreOperationSpec`:
 * derives `domain`/`id` from `key`, auto-spreads `CORE_HTTP_ROUTES[key]`, defaults
 * `inputSchema` -> `CORE_EMPTY_INPUT_SCHEMA`, `outputSchema` -> `CORE_OBJECT_OUTPUT_SCHEMA`,
 * and `action` -> `{ exposeToPrompt: false }`, while preserving exact literal types.
 */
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
  const dot = key.indexOf('.')
  const domain = key.slice(0, dot)
  const id = key.slice(dot + 1)
  const action = spec.action === false ? false : { exposeToPrompt: false, ...spec.action }
  return {
    key,
    domain,
    id,
    description: spec.description,
    inputSchema: spec.inputSchema ?? CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: spec.outputSchema ?? CORE_OBJECT_OUTPUT_SCHEMA,
    http: { ...CORE_HTTP_ROUTES[key], ...spec.http },
    cli: spec.cli,
    action,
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
