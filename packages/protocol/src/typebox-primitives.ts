/**
 * Internal server-only TypeBox schema primitives shared across `request-schemas.ts`,
 * `event-schemas.ts`, `ui-schemas.ts`, `conversation-schemas.ts`, and `action-schemas.ts`.
 * Never exported from `@helmx/protocol/browser`.
 */
import { Type, type TObject, type TObjectOptions, type TProperties, type TSchema } from 'typebox'
import { NODE_ID_PATTERN } from './agent-exec.js'
import { MAX_SIDEBAR_VIEW_PREF_ENTRIES, SIDEBAR_VIEW_SCREEN_KEY_PATTERN } from './ui-preferences.js'

export type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never

export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER

export const TB = {
  nonEmpty: Type.String({ minLength: 1 }),
  nonWhitespace: Type.String({ pattern: /\S/.source }),
  safePosInt: Type.Integer({ minimum: 1, maximum: MAX_SAFE_INT }),
  safeNonNegInt: Type.Integer({ minimum: 0, maximum: MAX_SAFE_INT }),
  sha256Hex: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  nodeId: Type.String({ pattern: NODE_ID_PATTERN }),
  pattern: (re: RegExp, opts?: { minLength?: number; maxLength?: number }) =>
    Type.String({ ...opts, pattern: re.source }),
  strictObj: <T extends TProperties>(props: T, opts?: TObjectOptions): TObject<T> =>
    Type.Object(props, { additionalProperties: false, ...opts }),
  dictOf: <V extends TSchema>(value: V, opts?: Omit<TObjectOptions, 'additionalProperties'>) =>
    Type.Object({}, { additionalProperties: value, ...opts }),
} as const

export const SIDEBAR_VIEWS_PREFERENCE_SCHEMA = TB.strictObj({
  pinnedOverrides: TB.dictOf(Type.Boolean(), {
    propertyNames: { pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN },
    maxProperties: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
  }),
  pinnedOrder: Type.Array(Type.String({ pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN }), {
    maxItems: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
    uniqueItems: true,
  }),
})
