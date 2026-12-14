/**
 * Single source of truth for server-side plugin UI spec TypeBox schemas and validation patterns.
 *
 * Every schema here is bi-directionally compile-time locked against the TypeScript interfaces in
 * `./ui.ts` (`Static<typeof Schema>` === contract slice) and keyed by the `UI_SURFACES` surface
 * name so kernel's `ui-spec-validators.ts` dispatch and schema lookup share one identity —
 * eliminating dual definitions between protocol and kernel.
 *
 * Exported ONLY from `@helmx/protocol` (never from `@helmx/protocol/browser`) so browser bundles
 * do not pull in server-side TypeBox schema builders or registration validators.
 */
import { Type, type Static, type TObject } from 'typebox'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { OMNIBOX_SURFACE_KINDS } from './search.js'
import { TB, type AssertExact } from './typebox-primitives.js'
import {
  COMPOSER_COMPLETER_DOC_KINDS,
  COMPOSER_COMPLETER_PURPOSES,
  COMPOSER_COMPLETER_TRIGGERS,
  SCREEN_ACTIVITY_MARK_READ_TONES,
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
const Keywords = Type.Array(SearchKeyword)
const CompleterDocName = TB.pattern(UI_SPEC_PATTERNS.completerDocName)
const CompleterItemsField = TB.pattern(UI_SPEC_PATTERNS.completerItemsField)
const ScreenParamKey = TB.pattern(UI_SPEC_PATTERNS.screenParamKey, { minLength: 1 })

const ScreenActivityMarkReadSchema = TB.strictObj({
  actionId: TB.pattern(UI_SPEC_PATTERNS.commandActionId),
  itemIdParam: Type.Optional(ScreenParamKey),
  allParam: Type.Optional(ScreenParamKey),
  tones: Type.Optional(Type.Array(Type.Enum(SCREEN_ACTIVITY_MARK_READ_TONES), { minItems: 1 })),
})

const ScreenWorkspaceTabItemStatusSchema = TB.strictObj({
  doc: CompleterDocName,
  itemsField: Type.Optional(CompleterItemsField),
  keyParam: Type.Optional(ScreenParamKey),
  pruneMissing: Type.Optional(Type.Boolean()),
  markRead: Type.Optional(ScreenActivityMarkReadSchema),
})

const ScreenWorkspaceTabsSchema = TB.strictObj({
  keyParams: Type.Array(ScreenParamKey, { minItems: 1 }),
  requiredKeyParams: Type.Optional(Type.Array(ScreenParamKey, { minItems: 1 })),
  itemIcon: Type.Optional(SearchKeyword),
  titleParam: Type.Optional(ScreenParamKey),
  itemStatus: Type.Optional(ScreenWorkspaceTabItemStatusSchema),
})

const ScreenActivitySchema = TB.strictObj({
  doc: CompleterDocName,
  itemsField: Type.Optional(CompleterItemsField),
  itemParam: Type.Optional(ScreenParamKey),
  defaultParams: Type.Optional(
    Type.Record(ScreenParamKey, TB.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1, maxLength: 256 }), {
      minProperties: 1,
      maxProperties: 16,
      additionalProperties: false,
    }),
  ),
  quietNotify: Type.Optional(Type.Boolean()),
  markRead: Type.Optional(ScreenActivityMarkReadSchema),
})

const CommandPaletteSpecSchema = Type.Object({
  slash: Type.Optional(TB.pattern(UI_SPEC_PATTERNS.commandSlash)),
  acceptsArgs: Type.Optional(Type.Boolean()),
  argField: Type.Optional(TB.nonEmpty),
  actionId: Type.Optional(TB.pattern(UI_SPEC_PATTERNS.commandActionId)),
  actionPluginId: Type.Optional(TB.nonEmpty),
  shortcut: Type.Optional(TB.pattern(UI_SPEC_PATTERNS.commandShortcut, { minLength: 1, maxLength: 32 })),
  target: Type.Optional(TB.pattern(UI_SPEC_PATTERNS.commandTarget, { minLength: 1, maxLength: 512 })),
  keywords: Type.Optional(Keywords),
  surfaces: Type.Optional(Type.Array(Type.Enum(OMNIBOX_SURFACE_KINDS), { minItems: 1 })),
  screenIds: Type.Optional(
    Type.Array(TB.pattern(UI_SPEC_PATTERNS.searchKeyword, { minLength: 1, maxLength: 256 }), { minItems: 1 }),
  ),
})

const ScreenSpecSchema = Type.Object({
  keywords: Type.Optional(Keywords),
  workspaceTabs: Type.Optional(ScreenWorkspaceTabsSchema),
  activity: Type.Optional(ScreenActivitySchema),
})

const SettingsPanelSpecSchema = Type.Object({ keywords: Type.Optional(Keywords) })
const PluginSlotTargetSchema = Type.Object({ target: Type.String({ minLength: 1, maxLength: 512 }) })
const TimelineRendererMatchMetaSchema = TB.strictObj({ renderer: TB.nonEmpty })
const TimelineRendererSpecSchema = Type.Object({
  matchMeta: Type.Optional(TimelineRendererMatchMetaSchema),
  coalesceAdjacent: Type.Optional(Type.Boolean()),
})
const MarkdownCodeBlockSpecSchema = Type.Object({
  languages: Type.Array(TB.pattern(UI_SPEC_PATTERNS.markdownLanguage), { minItems: 1 }),
})
const ToolViewSpecSchema = Type.Object({
  replaceRow: Type.Optional(Type.Boolean()),
  foldable: Type.Optional(Type.Boolean()),
  toolNames: Type.Array(TB.nonEmpty, { minItems: 1 }),
})

const ComposerCompletionSourceSchema = Type.Union([
  TB.strictObj({
    kind: Type.Literal('action'),
    actionId: TB.pattern(UI_SPEC_PATTERNS.actionIdNoDot, { minLength: 1 }),
    actionPluginId: Type.Optional(TB.nonEmpty),
  }),
  TB.strictObj({
    kind: Type.Enum(COMPOSER_COMPLETER_DOC_KINDS),
    name: CompleterDocName,
    itemsField: CompleterItemsField,
  }),
])

const ComposerCompleterSpecSchema = Type.Object({
  trigger: Type.Enum(COMPOSER_COMPLETER_TRIGGERS),
  source: ComposerCompletionSourceSchema,
  purpose: Type.Optional(Type.Enum(COMPOSER_COMPLETER_PURPOSES)),
})

export const COMPOSER_COMPLETION_ITEM_SCHEMA = TB.strictObj({
  id: TB.nonEmpty,
  label: TB.nonEmpty,
  insertText: Type.String(),
  hint: Type.Optional(Type.String()),
  icon: Type.Optional(Type.String()),
  reference: Type.Optional(CONVERSATION_DTO_SCHEMAS.contextReference),
})

const WorkbenchPanelBadgeSchema = TB.strictObj({
  doc: TB.nonEmpty,
  countField: Type.Optional(TB.nonEmpty),
  toneField: Type.Optional(TB.nonEmpty),
  byConversationField: Type.Optional(TB.nonEmpty),
})

const WorkbenchPanelSpecSchema = Type.Object({
  layout: Type.Optional(Type.Enum(WORKBENCH_PANEL_LAYOUTS)),
  preferredWidth: Type.Optional(Type.Enum(WORKBENCH_PANEL_WIDTHS)),
  purpose: Type.Optional(Type.Enum(WORKBENCH_PANEL_PURPOSES)),
  badge: Type.Optional(WorkbenchPanelBadgeSchema),
})

const SidebarItemBadgeSchema = TB.strictObj({
  doc: TB.nonEmpty,
  countField: TB.nonEmpty,
  toneField: Type.Optional(TB.nonEmpty),
  dotField: Type.Optional(TB.nonEmpty),
  summaryField: Type.Optional(TB.nonEmpty),
})

const SidebarItemSpecSchema = Type.Object({ badge: Type.Optional(SidebarItemBadgeSchema) })

/**
 * Single source of truth of TypeBox schemas for all validated plugin UI extension surfaces,
 * keyed by the wire surface name of `UI_SURFACES` (the `satisfies` lock makes the table
 * exhaustive: a new surface cannot ship without a schema here).
 * Kernel compiles these directly via `typebox/compile` instead of re-declaring schemas by hand.
 */
export const UI_SPEC_SCHEMAS = Object.freeze({
  'sidebar.item': SidebarItemSpecSchema,
  screen: ScreenSpecSchema,
  'timeline.renderer': TimelineRendererSpecSchema,
  'markdown.codeBlock': MarkdownCodeBlockSpecSchema,
  'tool.view': ToolViewSpecSchema,
  'composer.completer': ComposerCompleterSpecSchema,
  'workbench.panel': WorkbenchPanelSpecSchema,
  commandPalette: CommandPaletteSpecSchema,
  'settings.panel': SettingsPanelSpecSchema,
  'plugin.slot': PluginSlotTargetSchema,
} as const satisfies { readonly [S in UiSurfaceName]: TObject })

const _uiSchemaParityLocks: [
  AssertExact<
    Static<typeof CommandPaletteSpecSchema>,
    Pick<CommandSpec, 'slash' | 'acceptsArgs' | 'argField' | 'actionId' | 'actionPluginId' | 'shortcut' | 'target' | 'keywords' | 'surfaces' | 'screenIds'>
  >,
  AssertExact<Static<typeof ScreenActivityMarkReadSchema>, ScreenActivityMarkReadSpec>,
  AssertExact<Static<typeof ScreenWorkspaceTabItemStatusSchema>, ScreenWorkspaceTabItemStatusSpec>,
  AssertExact<Static<typeof ScreenWorkspaceTabsSchema>, ScreenWorkspaceTabsSpec>,
  AssertExact<Static<typeof ScreenActivitySchema>, ScreenActivitySpec>,
  AssertExact<Static<typeof ScreenSpecSchema>, Pick<ScreenSpec, 'keywords' | 'workspaceTabs' | 'activity'>>,
  AssertExact<Static<typeof SettingsPanelSpecSchema>, Pick<SettingsPanelSpec, 'keywords'>>,
  AssertExact<Static<typeof PluginSlotTargetSchema>, Pick<PluginSlotContributionSpec, 'target'>>,
  AssertExact<Static<typeof TimelineRendererMatchMetaSchema>, NonNullable<TimelineRendererSpec['matchMeta']>>,
  AssertExact<Static<typeof TimelineRendererSpecSchema>, Pick<TimelineRendererSpec, 'matchMeta' | 'coalesceAdjacent'>>,
  AssertExact<Static<typeof MarkdownCodeBlockSpecSchema>, Pick<MarkdownCodeBlockSpec, 'languages'>>,
  AssertExact<Static<typeof ToolViewSpecSchema>, Pick<ToolViewSpec, 'replaceRow' | 'foldable' | 'toolNames'>>,
  AssertExact<Static<typeof ComposerCompletionSourceSchema>, ComposerCompletionSource>,
  AssertExact<Static<typeof ComposerCompleterSpecSchema>, Pick<ComposerCompleterSpec, 'trigger' | 'source' | 'purpose'>>,
  AssertExact<Static<typeof COMPOSER_COMPLETION_ITEM_SCHEMA>, ComposerCompletionItem>,
  AssertExact<Static<typeof WorkbenchPanelBadgeSchema>, WorkbenchPanelBadgeSpec>,
  AssertExact<Static<typeof WorkbenchPanelSpecSchema>, Pick<WorkbenchPanelSpec, 'layout' | 'preferredWidth' | 'purpose' | 'badge'>>,
  AssertExact<Static<typeof SidebarItemBadgeSchema>, SidebarItemBadgeSpec>,
  AssertExact<Static<typeof SidebarItemSpecSchema>, Pick<SidebarItemSpec, 'badge'>>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]
void _uiSchemaParityLocks
