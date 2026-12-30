/** Typed extension fields. Only their types enter browser and offline SDK contracts. */
import { s, type Infer, type Schema } from './schema-builder.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import type { LocalizedText } from './locale.js'
import { OMNIBOX_SURFACE_KINDS } from './search.js'
import { field, openObject, patternMap } from './wire.js'
import {
  COMPOSER_COMPLETER_DOC_KINDS,
  COMPOSER_COMPLETER_PURPOSES,
  COMPOSER_COMPLETER_TRIGGERS,
  SCREEN_ACTIVITY_MARK_READ_TONES,
  TOOL_VIEW_PLACEMENTS,
  WORKBENCH_PANEL_LAYOUTS,
  WORKBENCH_PANEL_PURPOSES,
  WORKBENCH_PANEL_WIDTHS,
  type UiSurfaceName,
} from './ui.js'

/** Single source of truth of UI spec field format regex patterns. */
export const UI_SPEC_PATTERNS = Object.freeze({
  actionIdNoDot: /^[^.]+$/,
  commandActionId: /^[A-Za-z0-9_-]+$/,
  commandSlash: /^[a-z0-9][a-z0-9:_-]{0,63}$/,
  commandShortcut: /^\S(?:[^\r\n\t]{0,30}\S)?$/,
  commandTarget: /^\S(?:[^\r\n\t\x00-\x1f\x7f]{0,510}\S)?$/,
  searchKeyword: /^\S(?:[^\r\n\t\x00-\x1f\x7f]*\S)?$/,
  markdownLanguage: /^[a-z0-9][a-z0-9-]{0,31}$/,
  completerDocName: /^[A-Za-z0-9._-]+$/,
  completerItemsField: /^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,127}$/,
  screenParamKey: /^[A-Za-z0-9._-]+$/,
})

const SearchKeyword = field.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1 })
const Keywords = s.array(SearchKeyword)
const CompleterDocName = field.pattern(UI_SPEC_PATTERNS.completerDocName)
const CompleterItemsField = field.pattern(UI_SPEC_PATTERNS.completerItemsField)
const ScreenParamKey = field.pattern(UI_SPEC_PATTERNS.screenParamKey, { minLength: 1 })

const MarkReadSchema = s.object({
  actionId: field.pattern(UI_SPEC_PATTERNS.commandActionId),
  itemIdParam: s.optional(ScreenParamKey),
  tones: s.optional(s.array(field.choice(SCREEN_ACTIVITY_MARK_READ_TONES), { minItems: 1 })),
})

const TabItemStatusSchema = s.object({
  doc: CompleterDocName,
  itemsField: s.optional(CompleterItemsField),
  keyParam: s.optional(ScreenParamKey),
  pruneMissing: field.optBool,
  markRead: s.optional(MarkReadSchema),
})

const ScreenParamsSchema = patternMap(UI_SPEC_PATTERNS.screenParamKey.source, field.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1, maxLength: 256 }), {
  minProperties: 1, maxProperties: 16, additionalProperties: false,
})

const WorkspaceTabsSchema = s.object({
  keyParams: s.array(ScreenParamKey, { minItems: 1 }),
  requiredKeyParams: s.optional(s.array(ScreenParamKey, { minItems: 1 })),
  defaultKeyParams: s.optional(ScreenParamsSchema),
  itemIcon: s.optional(SearchKeyword),
  titleParam: s.optional(ScreenParamKey),
  itemStatus: s.optional(TabItemStatusSchema),
})

const ActivitySchema = s.object({
  doc: CompleterDocName,
  itemsField: s.optional(CompleterItemsField),
  itemParam: s.optional(ScreenParamKey),
  defaultParams: s.optional(ScreenParamsSchema),
  quietNotify: field.optBool,
  markRead: s.optional(MarkReadSchema),
})

const CompletionSourceSchema = s.union([
  s.object({
    kind: s.literal('action'),
    actionId: field.pattern(UI_SPEC_PATTERNS.actionIdNoDot, { minLength: 1 }),
    actionPluginId: field.optNonEmpty,
  }),
  s.object({ kind: field.choice(COMPOSER_COMPLETER_DOC_KINDS), name: CompleterDocName, itemsField: CompleterItemsField }),
])

export const COMPOSER_COMPLETION_ITEM_SCHEMA = s.object({
  id: field.nonEmpty,
  label: field.nonEmpty,
  insertText: field.str,
  hint: field.optStr,
  icon: field.optStr,
  reference: s.optional(CONVERSATION_DTO_SCHEMAS.contextReference),
})

const WorkbenchBadgeSchema = s.object({
  doc: field.nonEmpty,
  countField: field.optNonEmpty,
  toneField: field.optNonEmpty,
  byConversationField: field.optNonEmpty,
})

const LocalizedLabel: Schema<LocalizedText> = s.union([field.nonWhitespace, s.object({ en: field.optNonWhitespace, 'zh-CN': field.optNonWhitespace }, { minProperties: 1 })])
const ConversationGroupsSchema = s.object({
  doc: CompleterDocName,
  /** A row of this public durable sessionDoc denotes membership. Delete it on detach. */
  membershipDoc: s.optional(CompleterDocName),
  /** Read the group ID from this field in the membership session document. */
  membershipField: s.optional(CompleterDocName),
  label: LocalizedLabel, groupParam: ScreenParamKey,
  homeParams: s.optional(ScreenParamsSchema),
  links: s.optional(s.array(s.object({ label: LocalizedLabel, icon: SearchKeyword, params: s.optional(ScreenParamsSchema), activeOnly: s.optional(s.boolean()) }), { minItems: 1, maxItems: 8 })),
}, { not: { required: ['membershipField'], not: { required: ['membershipDoc'] } } })

const SidebarBadgeSchema = s.object({
  doc: field.nonEmpty,
  countField: field.nonEmpty,
  toneField: field.optNonEmpty,
  dotField: field.optNonEmpty,
  summaryField: field.optNonEmpty,
})

const FieldName = field.pattern(/^(?!(?:__proto__|constructor|prototype)$)[A-Za-z_][A-Za-z0-9_-]{0,63}$/)
const MetadataField = s.optional(FieldName)
const ToolLineSource = s.object({
  source: s.enum(['input', 'meta']),
  titleBy: s.optional(s.array(s.object({
    field: FieldName, equals: s.union([field.nonWhitespace, field.bool]), title: LocalizedLabel,
  }), { minItems: 1, maxItems: 16 })),
  summary: MetadataField,
  model: MetadataField,
  thinkingLevel: MetadataField,
  outcome: MetadataField,
}, { minProperties: 2 })
const TimelineMatchMetaSchema = s.object({ renderer: field.nonEmpty })

/** JSON schemas for all validated plugin UI extension surfaces, keyed by `UI_SURFACES`. */
export const UI_SPEC_SCHEMAS = Object.freeze({
  'sidebar.item': openObject({ badge: s.optional(SidebarBadgeSchema), conversationGroups: s.optional(ConversationGroupsSchema) }),
  screen: openObject({ includeSourceConversationId: field.optBool, keywords: s.optional(Keywords), workspaceTabs: s.optional(WorkspaceTabsSchema), activity: s.optional(ActivitySchema) }),
  'timeline.renderer': openObject({ matchMeta: s.optional(TimelineMatchMetaSchema), coalesceAdjacent: field.optBool }),
  'markdown.codeBlock': openObject({ languages: s.array(field.pattern(UI_SPEC_PATTERNS.markdownLanguage), { minItems: 1 }) }),
  'tool.view': openObject({
    placement: s.optional(field.choice(TOOL_VIEW_PLACEMENTS)),
    line: s.optional(s.array(ToolLineSource, { minItems: 1, maxItems: 8 })),
    replaceRow: field.optBool,
    change: s.optional(s.enum(['create', 'edit'] as const)),
    toolNames: s.array(field.nonEmpty, { minItems: 1 }),
    actionId: s.optional(field.pattern(UI_SPEC_PATTERNS.commandActionId)),
    detailClient: s.optional(s.object({ module: field.nonEmpty, export: field.nonEmpty })),
  }),
  'composer.completer': openObject({
    trigger: field.choice(COMPOSER_COMPLETER_TRIGGERS),
    source: CompletionSourceSchema,
    purpose: s.optional(field.choice(COMPOSER_COMPLETER_PURPOSES)),
  }),
  'workbench.panel': openObject({
    layout: s.optional(field.choice(WORKBENCH_PANEL_LAYOUTS)),
    preferredWidth: s.optional(field.choice(WORKBENCH_PANEL_WIDTHS)),
    purpose: s.optional(field.choice(WORKBENCH_PANEL_PURPOSES)),
    badge: s.optional(WorkbenchBadgeSchema),
    visibleFor: s.optional(s.union([
      s.object({ doc: field.nonEmpty, byConversationField: field.nonEmpty }),
      s.object({ sessionDoc: field.nonEmpty, membershipField: field.nonEmpty }),
    ])),
  }),
  commandPalette: openObject({
    slash: s.optional(field.pattern(UI_SPEC_PATTERNS.commandSlash)),
    acceptsArgs: field.optBool,
    argField: field.optNonEmpty,
    actionId: s.optional(field.pattern(UI_SPEC_PATTERNS.commandActionId)),
    actionPluginId: field.optNonEmpty,
    shortcut: s.optional(field.pattern(UI_SPEC_PATTERNS.commandShortcut, { minLength: 1, maxLength: 32 })),
    target: s.optional(field.pattern(UI_SPEC_PATTERNS.commandTarget, { minLength: 1, maxLength: 512 })),
    keywords: s.optional(Keywords),
    surfaces: s.optional(s.array(field.choice(OMNIBOX_SURFACE_KINDS), { minItems: 1 })),
    screenIds: s.optional(s.array(field.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1, maxLength: 256 }), { minItems: 1 })),
    create: s.optional(s.literal(true)),
    requiresClient: s.optional(s.literal(true)),
    composerDraft: s.optional(s.literal(true)),
  }),
  'settings.panel': openObject({ keywords: s.optional(Keywords) }),
  'plugin.slot': openObject({ target: s.string({ minLength: 1, maxLength: 512 }) }),
} as const satisfies { readonly [S in UiSurfaceName]: Schema })

export type SurfaceFields<K extends UiSurfaceName> = Infer<(typeof UI_SPEC_SCHEMAS)[K]>
export type CompletionItem = Infer<typeof COMPOSER_COMPLETION_ITEM_SCHEMA>
