/**
 * Public SDK entry of `@helmx/plugin-client` (shared runtime, host-port hooks,
 * inter-plugin slots, scope anchor, and host-coupled widgets).
 * Single source of truth for plugin-facing runtime symbols: `PLUGIN_CLIENT_SHARED_EXPORTS`.
 */

export * from './shared-exports.js'

// ---- Host port ----
export * from './host-port.js'
export type {
  ComposerToolbarSlotProps, ContextReference, DraftScope, HostModelEntry, HostModelsSlice, HostNodesSlice, HostProfilesSlice, OpenAgentStandbyOptions,
} from '@helmx/protocol/browser'

// ---- Plugin context & screen params ----
export {
  PluginClientContext, assertValidPluginRoutePath, createPluginClientContext, resolveWorkbenchPanelTabId, usePluginContext,
} from './plugin-context.js'
export { useConversationComparison, useConversationLink, useWorkbenchNavigation } from './workbench-navigation.js'
export { ScreenParamsContext, useScreenParams } from './screen-params.js'
export type { ScreenParamsScope } from '@helmx/protocol/browser'

// ---- i18n ----
export * from './i18n.js'

// ---- Hooks: docs, conversations, plugins, catalogs, tool activity, composer, actions, drawer ----
export * from './docs.js'
export * from './group-membership.js'
export * from './conversation-hooks.js'
export * from './conversation-attention.js'
export { TimelineToolCallsContext, createTimelineToolCallsStore, useTimelineToolCalls } from './timeline-tool-calls.js'
export type { TimelineToolCallsInput, TimelineToolCallsStore, TimelineToolCallsStoreController } from './timeline-tool-calls.js'
export type { TimelineToolCallStatus, TimelineToolCallSummary } from '@helmx/protocol/browser'
export { ComposerCommandContext, createComposerCommandRegistry, useComposerCommand } from './composer-commands.js'
export type {
  ComposerCommandHandler, ComposerCommandInvokeMeta, ComposerCommandInvokeResult,
  ComposerCommandInvokeSource, ComposerCommandRegistry,
} from './composer-commands.js'
export { usePluginQuery, type PluginQuery } from './ui/use-plugin-query.js'
export { PluginQueryState } from './ui/PluginQueryState.js'
export { usePluginAction } from './ui/use-plugin-action.js'
export type { RunPluginActionOptions, UsePluginActionOptions, UsePluginActionResult } from './ui/use-plugin-action.js'
export { PaneShortcutContext, matchesPaneShortcut, resolveElementShortcutScope, usePanelShortcut } from './ui/pane-shortcut.js'
export type { HelmxPanel, HelmxShortcutEventDetail } from './ui/pane-shortcut.js'
export { usePluginCommand } from './ui/use-plugin-command.js'
export type { UsePluginCommandOptions } from './ui/use-plugin-command.js'
export { useScreenDialog } from './ui/use-screen-dialog.js'
export type { ScreenDialogMode, UseScreenDialogOptions, UseScreenDialogResult } from './ui/use-screen-dialog.js'

// ---- Host-coupled widgets ----
export { ModelPickerControl } from './ui/ModelPicker.js'
export type {
  ModelPickerControlProps, ModelPickerInitialMode, ModelPickerNextTurnMode,
  ModelPickerPresetScopeMode, ModelPickerSize, ModelPickerVariant,
} from './ui/ModelPicker.js'
export {
  formatModelShortName, initialModelActiveIndex, resolveModelPickerCopy, modelCatalogRefreshNotice, stepActiveIndex,
} from './ui/model-picker-model.js'
export type { ModelPickerControlCopy } from './ui/model-picker-model.js'

export { SchemaFieldControl } from './ui/SchemaFieldControl.js'
export type { SchemaFieldControlProps } from './ui/SchemaFieldControl.js'
export {
  buildEnumSelectOptions, buildNodeSelectOptions, buildProfileSelectOptions,
  cleanStringListValues, formatStringListDraft, mergeSchemaFieldCopy, resolveSchemaFieldCopy, splitStringListDraft,
} from './ui/schema-field-model.js'
export type {
  BuildCatalogSelectOptionsConfig, BuildEnumSelectOptionsConfig, SchemaFieldControlCopy,
  SchemaFieldControlCopyOverride, SchemaFieldDraftValue, SchemaFieldSelectOption, SchemaFieldSpec,
} from './ui/schema-field-model.js'

export { SchemaForm } from './ui/SchemaForm.js'
export type { SchemaFormProps } from './ui/SchemaForm.js'

export { TemplateSlotComposer } from './ui/TemplateSlotComposer.js'
export type { TemplateSlotComposerHandle, TemplateSlotComposerProps, TemplateSlotSubmitEvent } from './ui/TemplateSlotComposer.js'

export { DirectoryPickerModal } from './ui/DirectoryPickerModal.js'
export type { DirectoryPickerModalProps } from './ui/DirectoryPickerModal.js'
export { DirectoryInput } from './ui/DirectoryInput.js'
export type { DirectoryInputProps } from './ui/DirectoryInput.js'
export {
  ancestorPathsOf, filterDirectoryEntries, findMatchingFileEntry, formatDirectoryPickerCopy,
  isFileDirectoryEntry, isMissingDirectoryError, isNotDirectoryError, mergeDirectoryPickerCopy,
  resolveBrowseNodeTarget, resolveBrowseNodeTooltip, resolveDirectoryPickerCopy, splitPathBreadcrumbs,
} from './ui/directory-picker-model.js'
export type {
  BrowseNodeStatus, BrowseNodeTarget, DirectoryBreadcrumb, DirectoryPickerCopy,
  DirectoryPickerMode, ResolveBrowseNodeTargetOptions,
} from './ui/directory-picker-model.js'

export { MarkdownText } from './markdown.js'
export type { MarkdownTextProps } from './markdown.js'
export { CONVERSATION_SIGNAL_BUCKETS } from '@helmx/protocol/browser'
export { GroupActivity, GroupComposer } from './group-composer.js'
export { ExecutionTaskCard, WorktreeAction, type ExecutionWorktree } from './ui/ExecutionTaskCard.js'
export { ExecutionRows } from './ui/ExecutionRows.js'
export { ConversationActivityLine } from './conversation-activity-host.js'
export { ConversationPreview, type ConversationPreviewProps } from './conversation-preview.js'
export { MarkdownView, CodeBlockView } from './markdown-host.js'
export { ToolCallDetails } from './tool-details.js'
export type { ToolCallDetailsProps } from './tool-details.js'
export { parseArtifactUrl } from './artifact-url.js'

// ---- Inter-plugin sub-slots & scope anchor ----
export { PluginSlot } from './plugin-slot.js'
export type { PluginSlotProps } from './plugin-slot.js'
export { PluginScope } from './ui/PluginScope.js'
export type { PluginScopeProps } from './ui/PluginScope.js'
export { formatNavigationTargetHash, isConversationArchived, hasUnreadConversationResult, parseNavigationTarget } from '@helmx/protocol/browser'

export { captureMarkdownViewport, collectMarkdownBlocks, parseMarkdownViewport, restoreMarkdownViewport } from './markdown-viewport.js'
export type { MarkdownViewport, MarkdownViewportBlock } from './markdown-viewport.js'

export { nodeIssue, questionLabel, useEnvironmentCheck } from './conversation-context.js'
export { PresentedCard } from './PresentedCard.js'
export { CardLayoutPreview, type CardMeasurement } from './ui/CardLayoutPreview.js'
export { ResourceEditorDialog, type ResourceEditorDialogProps } from './ui/ResourceEditorDialog.js'
export { ResourceListRow, WorkspaceSelect } from './ui/ResourceFields.js'
