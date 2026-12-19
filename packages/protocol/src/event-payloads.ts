/** Ordinary event envelopes and inferred DTO types. */
import type { AskAnswers, AskSpec } from './ask.js'
import type { Profile, PromptTemplate } from './assets.js'
import type { ConversationEntry, ConversationSummary } from './conversation.js'
import type { NodeInfo } from './env-rpc.js'
import type { LocalizedText } from './locale.js'
import type { JsonSchema, PluginSummary } from './plugin-dto.js'
import { s, SCHEMA_PRIMITIVES, type Infer, type Schema } from './schema-builder.js'
import type { PluginUiContribution } from './ui.js'
import type { UiPreferences } from './ui-preferences.js'

type EventSchema<T> = Schema<T> & { readonly properties: Record<string, unknown> }

// The event envelope accepts extra input fields. Only declared properties are published.
function openObject<P extends Record<string, Schema>>(properties: P, additional?: JsonSchema): EventSchema<Infer<ReturnType<typeof s.object<P>>>> {
  const { additionalProperties: _, ...schema } = s.object(properties)
  return (additional === undefined ? schema : { ...schema, additionalProperties: additional }) as EventSchema<Infer<ReturnType<typeof s.object<P>>>>
}

function enumSchema<const V extends readonly string[]>(values: V): Schema<V[number]> {
  // Keep enum-only diagnostics at the event boundary.
  return { enum: values } as unknown as Schema<V[number]>
}

// The host supplies fully typed DTOs. The wire validates only the boundary shape.
const eventDto = <T>(schema: JsonSchema): Schema<T> => schema as Schema<T>
const str = s.string()
const bool = s.boolean()
const nonEmpty = s.string({ minLength: 1 })

export function defineEventPayloads(nested: {
  entry: Schema<ConversationEntry>
  preferences: Schema<UiPreferences>
  localizedTitle: Schema<LocalizedText>
  localizedBody: Schema<LocalizedText>
}) {
  const schemas = {
    conversationDeleted: openObject({ conversationId: s.integer() }),
    conversationEntry: openObject({
      conversationId: s.integer(),
      entry: nested.entry,
    }),
    askResolved: openObject({
      askId: str,
      status: enumSchema(['answered', 'cancelled', 'superseded'] as const),
      answers: s.optional(eventDto<AskAnswers>(openObject({}, s.union([str, s.array(str)])))),
    }),
    pluginChanged: openObject({ plugin: eventDto<PluginSummary>(openObject({ id: str })), ui: s.array(eventDto<PluginUiContribution>(s.unknown())) }),
    pluginDocUpdated: openObject({ doc: openObject({ pluginId: str, name: str, value: s.unknown() }) }),
    nodeChanged: openObject({
      node: eventDto<NodeInfo>(openObject({
        id: nonEmpty,
        kind: enumSchema(['local', 'byom'] as const),
        online: bool,
        installMode: s.optional(enumSchema(['source', 'release'] as const)),
        autoUpgrade: s.optional(openObject({
          status: enumSchema(['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'] as const),
          targetVersion: nonEmpty,
          attempts: SCHEMA_PRIMITIVES.safeNonNegativeInt,
          updatedAt: s.number(),
          nextRetryAt: s.optional(s.number()),
          exhausted: s.optional(bool),
          reason: s.optional(str),
        })),
      })),
      removed: s.optional(bool),
    }),
    profileChanged: openObject({
      profile: eventDto<Profile>(openObject({
        id: nonEmpty,
        name: s.optional(str),
        model: s.optional(str),
        thinkingLevel: s.optional(str),
        nodeId: s.optional(str),
        cwd: s.optional(str),
        tags: s.optional(s.array(str)),
        skills: s.optional(s.array(str)),
        managedByPlugin: s.optional(str),
        restrictToCwd: s.optional(bool),
      })),
      removed: s.optional(bool),
    }),
    templatesChanged: openObject({
      template: eventDto<PromptTemplate>(openObject({ id: nonEmpty, label: nonEmpty, prompt: str, model: s.optional(str), thinkingLevel: s.optional(str) })),
      removed: s.optional(bool),
    }),
    uiPreferencesChanged: openObject({ preferences: nested.preferences }),
    notification: openObject({
      level: enumSchema(['info', 'warning', 'error'] as const),
      title: nested.localizedTitle,
      body: s.optional(nested.localizedBody),
      conversationId: s.optional(s.integer()),
      view: s.optional(nonEmpty),
      tag: s.optional(nonEmpty),
      browser: s.optional(bool),
      suppressWhenViewing: s.optional(bool),
    }),
  }

  const payloads = {
    'conversation.deleted': {
      schema: schemas.conversationDeleted,
      message: 'conversation.deleted requires numeric conversationId',
    },
    'conversation.entry': {
      schema: schemas.conversationEntry,
      message: 'conversation.entry requires { conversationId: integer, entry: { id: positive integer, kind: string, taskId?: positive integer } }',
    },
    'ask.resolved': {
      schema: schemas.askResolved,
      message: 'ask.resolved requires string askId and valid status',
    },
    'plugin.changed': {
      schema: schemas.pluginChanged,
      message: 'plugin.changed requires { plugin: PluginSummary; ui: PluginUiContribution[] } (ui is [] when disabled/uninstalled)',
    },
    'plugin.doc.updated': {
      schema: schemas.pluginDocUpdated,
      message: 'plugin.doc.updated requires { pluginId: string; name: string; value }-shaped doc',
    },
    'node.changed': {
      schema: schemas.nodeChanged,
      message: "node.changed requires { node: { id: string; kind: 'local' | 'byom'; online: boolean }; removed?: boolean }",
    },
    'profile.changed': {
      schema: schemas.profileChanged,
      message: 'profile.changed requires { profile: Profile (non-empty id); removed?: boolean }',
    },
    'templates.changed': {
      schema: schemas.templatesChanged,
      message: 'templates.changed requires { template: PromptTemplate (non-empty id/label); removed?: boolean }',
    },
    'ui_preferences.changed': {
      schema: schemas.uiPreferencesChanged,
      message: 'ui_preferences.changed requires { preferences: UiPreferences }',
    },
    notification: {
      schema: schemas.notification,
      message: "notification requires { level: 'info' | 'warning' | 'error'; title: non-empty LocalizedText; body?: LocalizedText; conversationId?: integer; view?: non-empty string; tag?: non-empty string; browser?: boolean; suppressWhenViewing?: boolean }",
    },
  } as const

  return { schemas, payloads }
}

type OrdinaryEvents = ReturnType<typeof defineEventPayloads>['payloads']

export type CoreEventPayloadMap = {
  [K in keyof OrdinaryEvents]: { type: K } & Infer<OrdinaryEvents[K]['schema']>
} & {
  'conversation.upsert': { type: 'conversation.upsert'; conversation: ConversationSummary }
  'ask.upsert': { type: 'ask.upsert'; ask: AskSpec }
}
