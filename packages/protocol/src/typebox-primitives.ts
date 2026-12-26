/** Internal server-only TypeBox schema primitives (never exported from `@helmx/protocol/browser`). */
import { Type, type TObject, type TObjectOptions, type TProperties, type TSchema } from 'typebox'
import { NODE_ID_PATTERN } from './agent-exec.js'
import { MAX_SIDEBAR_VIEW_PREF_ENTRIES, SIDEBAR_VIEW_SCREEN_KEY_PATTERN } from './ui-preferences.js'

export type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER

const nonEmpty = Type.String({ minLength: 1 })
const nonWhitespace = Type.String({ pattern: /\S/.source })
const safePosInt = Type.Integer({ minimum: 1, maximum: MAX_SAFE_INT })
const safeNonNegInt = Type.Integer({ minimum: 0, maximum: MAX_SAFE_INT })
const str = Type.String()
const bool = Type.Boolean()
const num = Type.Number()
const unk = Type.Unknown()
const strictObj = <T extends TProperties>(props: T, opts?: TObjectOptions): TObject<T> =>
  Type.Object(props, { additionalProperties: false, ...opts })
const dictOf = <V extends TSchema>(value: V, opts?: Omit<TObjectOptions, 'additionalProperties'>) =>
  Type.Object({}, { additionalProperties: value, ...opts })

export const TB = {
  str,
  bool,
  num,
  unk,
  nonEmpty,
  nonWhitespace,
  safePosInt,
  safeNonNegInt,
  optStr: Type.Optional(str),
  optBool: Type.Optional(bool),
  optNonEmpty: Type.Optional(nonEmpty),
  optNonWhitespace: Type.Optional(nonWhitespace),
  optPosInt: Type.Optional(safePosInt),
  optNonNegInt: Type.Optional(safeNonNegInt),
  sha256Hex: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  nodeId: Type.String({ pattern: NODE_ID_PATTERN }),
  pattern: (re: RegExp, opts?: { minLength?: number; maxLength?: number }) => Type.String({ ...opts, pattern: re.source }),
  opt: Type.Optional,
  arr: Type.Array,
  obj: Type.Object,
  lit: Type.Literal,
  en: Type.Enum,
  union: Type.Union,
  strictObj,
  dictOf,
} as const

export const SIDEBAR_VIEWS_PREFERENCE_SCHEMA = strictObj({
  pinnedOverrides: dictOf(bool, {
    propertyNames: { pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN },
    maxProperties: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
  }),
  pinnedOrder: Type.Array(Type.String({ pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN }), {
    maxItems: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
    uniqueItems: true,
  }),
})

export const UI_PREFERENCES_SCHEMA = strictObj({
  assistantConversationId: TB.optPosInt,
  sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA,
})
