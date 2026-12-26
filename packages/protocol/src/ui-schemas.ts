/** Server-only plugin UI spec TypeBox schemas and validation patterns (never exported from `@helmx/protocol/browser`). */
import { Type, type Static, type TObject } from 'typebox'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { OMNIBOX_SURFACE_KINDS } from './search.js'
import { TB, type AssertExact } from './typebox-primitives.js'
import {
  COMPOSER_COMPLETER_DOC_KINDS,
  COMPOSER_COMPLETER_PURPOSES,
  COMPOSER_COMPLETER_TRIGGERS,
  SCREEN_ACTIVITY_MARK_READ_TONES,
  TOOL_VIEW_PLACEMENTS,
  WORKBENCH_PANEL_LAYOUTS,
  WORKBENCH_PANEL_PURPOSES,
  WORKBENCH_PANEL_WIDTHS,
  type CommandSpec,
  type ComposerCompleterSpec,
  type ComposerCompletionItem,
  type ComposerCompletionSource,
  type MarkdownCodeBlockSpec,
  type PluginSlotContributionSpec,
  type ScreenActivityMarkReadSpec,
  type ScreenActivitySpec,
  type ScreenSpec,
  type ScreenWorkspaceTabItemStatusSpec,
  type ScreenWorkspaceTabsSpec,
  type SettingsPanelSpec,
  type SidebarItemBadgeSpec,
  type SidebarItemSpec,
  type TimelineRendererSpec,
  type ToolViewSpec,
  type UiSurfaceName,
  type WorkbenchPanelBadgeSpec,
  type WorkbenchPanelSpec,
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
  slotOwnerPluginId: /^[A-Za-z0-9:_-]+$/,
  slotName: /^[A-Za-z0-9._-]+$/,
  screenParamKey: /^[A-Za-z0-9._-]+$/,
})

const SearchKeyword = TB.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1 })
const Keywords = TB.arr(SearchKeyword)
const CompleterDocName = TB.pattern(UI_SPEC_PATTERNS.completerDocName)
const CompleterItemsField = TB.pattern(UI_SPEC_PATTERNS.completerItemsField)
const ScreenParamKey = TB.pattern(UI_SPEC_PATTERNS.screenParamKey, { minLength: 1 })

const MarkReadSchema = TB.strictObj({
  actionId: TB.pattern(UI_SPEC_PATTERNS.commandActionId),
  itemIdParam: TB.opt(ScreenParamKey),
  tones: TB.opt(TB.arr(TB.en(SCREEN_ACTIVITY_MARK_READ_TONES), { minItems: 1 })),
})

const TabItemStatusSchema = TB.strictObj({
  doc: CompleterDocName,
  itemsField: TB.opt(CompleterItemsField),
  keyParam: TB.opt(ScreenParamKey),
  pruneMissing: TB.optBool,
  markRead: TB.opt(MarkReadSchema),
})

const WorkspaceTabsSchema = TB.strictObj({
  keyParams: TB.arr(ScreenParamKey, { minItems: 1 }),
  requiredKeyParams: TB.opt(TB.arr(ScreenParamKey, { minItems: 1 })),
  itemIcon: TB.opt(SearchKeyword),
  titleParam: TB.opt(ScreenParamKey),
  itemStatus: TB.opt(TabItemStatusSchema),
})

const ScreenParamsSchema = Type.Record(ScreenParamKey, TB.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1, maxLength: 256 }), {
  minProperties: 1, maxProperties: 16, additionalProperties: false,
})

const ActivitySchema = TB.strictObj({
  doc: CompleterDocName,
  itemsField: TB.opt(CompleterItemsField),
  itemParam: TB.opt(ScreenParamKey),
  defaultParams: TB.opt(ScreenParamsSchema),
  quietNotify: TB.optBool,
  markRead: TB.opt(MarkReadSchema),
})

const ActivityPreviewSchema = TB.strictObj({
  export: TB.pattern(/^[A-Za-z_$][A-Za-z0-9_$]*$/),
  screenParam: TB.pattern(/^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9._-]+$/),
  workbenchPanel: TB.opt(TB.pattern(UI_SPEC_PATTERNS.screenParamKey)),
})

const CompletionSourceSchema = TB.union([
  TB.strictObj({
    kind: TB.lit('action'),
    actionId: TB.pattern(UI_SPEC_PATTERNS.actionIdNoDot, { minLength: 1 }),
    actionPluginId: TB.optNonEmpty,
  }),
  TB.strictObj({ kind: TB.en(COMPOSER_COMPLETER_DOC_KINDS), name: CompleterDocName, itemsField: CompleterItemsField }),
])

export const COMPOSER_COMPLETION_ITEM_SCHEMA = TB.strictObj({
  id: TB.nonEmpty,
  label: TB.nonEmpty,
  insertText: TB.str,
  hint: TB.optStr,
  icon: TB.optStr,
  reference: TB.opt(CONVERSATION_DTO_SCHEMAS.contextReference),
})

const WorkbenchBadgeSchema = TB.strictObj({
  doc: TB.nonEmpty,
  countField: TB.optNonEmpty,
  toneField: TB.optNonEmpty,
  byConversationField: TB.optNonEmpty,
})

const GroupLabel = TB.union([TB.nonWhitespace, TB.strictObj({ en: TB.optNonWhitespace, 'zh-CN': TB.optNonWhitespace }, { minProperties: 1 })])
const ConversationGroupsSchema = TB.strictObj({
  doc: CompleterDocName, membershipDoc: TB.opt(CompleterDocName), label: GroupLabel, groupParam: ScreenParamKey,
  homeParams: TB.opt(ScreenParamsSchema),
  links: TB.opt(TB.arr(TB.strictObj({ label: GroupLabel, icon: SearchKeyword, params: ScreenParamsSchema }), { minItems: 1, maxItems: 8 })),
})

const SidebarBadgeSchema = TB.strictObj({
  doc: TB.nonEmpty,
  countField: TB.nonEmpty,
  toneField: TB.optNonEmpty,
  dotField: TB.optNonEmpty,
  summaryField: TB.optNonEmpty,
})

const TimelineMatchMetaSchema = TB.strictObj({ renderer: TB.nonEmpty })

/** TypeBox schemas for all validated plugin UI extension surfaces, keyed by `UI_SURFACES`. */
export const UI_SPEC_SCHEMAS = Object.freeze({
  'sidebar.item': TB.obj({ badge: TB.opt(SidebarBadgeSchema), conversationGroups: TB.opt(ConversationGroupsSchema) }),
  screen: TB.obj({ keywords: TB.opt(Keywords), workspaceTabs: TB.opt(WorkspaceTabsSchema), activity: TB.opt(ActivitySchema), activityPreview: TB.opt(ActivityPreviewSchema) }),
  'timeline.renderer': TB.obj({ matchMeta: TB.opt(TimelineMatchMetaSchema), coalesceAdjacent: TB.optBool }),
  'markdown.codeBlock': TB.obj({ languages: TB.arr(TB.pattern(UI_SPEC_PATTERNS.markdownLanguage), { minItems: 1 }) }),
  'tool.view': TB.obj({
    placement: TB.opt(TB.en(TOOL_VIEW_PLACEMENTS)),
    progressField: TB.opt(TB.pattern(/^(?!(?:__proto__|constructor|prototype)$)[A-Za-z_][A-Za-z0-9_-]{0,63}$/)),
    batch: TB.opt(TB.strictObj({ id: CompleterDocName, title: GroupLabel, icon: SearchKeyword })),
    replaceRow: TB.optBool, foldable: TB.optBool, toolNames: TB.arr(TB.nonEmpty, { minItems: 1 }),
    actionId: TB.opt(TB.pattern(UI_SPEC_PATTERNS.commandActionId)),
    detailClient: TB.opt(TB.strictObj({ module: TB.nonEmpty, export: TB.nonEmpty })),
  }),
  'composer.completer': TB.obj({
    trigger: TB.en(COMPOSER_COMPLETER_TRIGGERS),
    source: CompletionSourceSchema,
    purpose: TB.opt(TB.en(COMPOSER_COMPLETER_PURPOSES)),
  }),
  'workbench.panel': TB.obj({
    layout: TB.opt(TB.en(WORKBENCH_PANEL_LAYOUTS)),
    preferredWidth: TB.opt(TB.en(WORKBENCH_PANEL_WIDTHS)),
    purpose: TB.opt(TB.en(WORKBENCH_PANEL_PURPOSES)),
    badge: TB.opt(WorkbenchBadgeSchema),
    visibleFor: TB.opt(TB.strictObj({ doc: TB.nonEmpty, byConversationField: TB.nonEmpty })),
  }),
  commandPalette: TB.obj({
    slash: TB.opt(TB.pattern(UI_SPEC_PATTERNS.commandSlash)),
    acceptsArgs: TB.optBool,
    argField: TB.optNonEmpty,
    actionId: TB.opt(TB.pattern(UI_SPEC_PATTERNS.commandActionId)),
    actionPluginId: TB.optNonEmpty,
    shortcut: TB.opt(TB.pattern(UI_SPEC_PATTERNS.commandShortcut, { minLength: 1, maxLength: 32 })),
    target: TB.opt(TB.pattern(UI_SPEC_PATTERNS.commandTarget, { minLength: 1, maxLength: 512 })),
    keywords: TB.opt(Keywords),
    surfaces: TB.opt(TB.arr(TB.en(OMNIBOX_SURFACE_KINDS), { minItems: 1 })),
    screenIds: TB.opt(TB.arr(TB.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1, maxLength: 256 }), { minItems: 1 })),
    create: TB.opt(Type.Literal(true)),
    requiresClient: TB.opt(Type.Literal(true)),
  }),
  'settings.panel': TB.obj({ keywords: TB.opt(Keywords) }),
  'plugin.slot': TB.obj({ target: Type.String({ minLength: 1, maxLength: 512 }), trackingDoc: TB.opt(CompleterDocName) }),
} as const satisfies { readonly [S in UiSurfaceName]: TObject })

type _UiLocks = [
  AssertExact<Static<typeof UI_SPEC_SCHEMAS.commandPalette>, Pick<CommandSpec, 'slash' | 'acceptsArgs' | 'argField' | 'actionId' | 'actionPluginId' | 'shortcut' | 'target' | 'keywords' | 'surfaces' | 'screenIds' | 'create' | 'requiresClient'>>,
  AssertExact<Static<typeof MarkReadSchema>, ScreenActivityMarkReadSpec>,
  AssertExact<Static<typeof TabItemStatusSchema>, ScreenWorkspaceTabItemStatusSpec>,
  AssertExact<Static<typeof WorkspaceTabsSchema>, ScreenWorkspaceTabsSpec>,
  AssertExact<Static<typeof ActivitySchema>, ScreenActivitySpec>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS.screen>, Pick<ScreenSpec, 'keywords' | 'workspaceTabs' | 'activity' | 'activityPreview'>>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['settings.panel']>, Pick<SettingsPanelSpec, 'keywords'>>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['plugin.slot']>, Pick<PluginSlotContributionSpec, 'target' | 'trackingDoc'>>,
  AssertExact<Static<typeof TimelineMatchMetaSchema>, NonNullable<TimelineRendererSpec['matchMeta']>>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['timeline.renderer']>, Pick<TimelineRendererSpec, 'matchMeta' | 'coalesceAdjacent'>>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['markdown.codeBlock']>, Pick<MarkdownCodeBlockSpec, 'languages'>>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['tool.view']>, Pick<ToolViewSpec, 'replaceRow' | 'foldable' | 'progressField' | 'batch' | 'placement' | 'toolNames' | 'actionId' | 'detailClient'>>,
  AssertExact<Static<typeof CompletionSourceSchema>, ComposerCompletionSource>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['composer.completer']>, Pick<ComposerCompleterSpec, 'trigger' | 'source' | 'purpose'>>,
  AssertExact<Static<typeof COMPOSER_COMPLETION_ITEM_SCHEMA>, ComposerCompletionItem>,
  AssertExact<Static<typeof WorkbenchBadgeSchema>, WorkbenchPanelBadgeSpec>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['workbench.panel']>, Pick<WorkbenchPanelSpec, 'layout' | 'preferredWidth' | 'purpose' | 'badge' | 'visibleFor'>>,
  AssertExact<Static<typeof SidebarBadgeSchema>, SidebarItemBadgeSpec>,
  AssertExact<Static<typeof UI_SPEC_SCHEMAS['sidebar.item']>, Pick<SidebarItemSpec, 'badge' | 'conversationGroups'>>,
]
const _assertUiLocks: _UiLocks = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]
void _assertUiLocks
