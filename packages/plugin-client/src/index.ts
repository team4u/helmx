/**
 * Public SDK entry of `@helmx/plugin-client` (shared runtime, host-port hooks,
 * inter-plugin slots, scope anchor, and host-coupled widgets).
 * Single source of truth for plugin-facing runtime symbols: `PLUGIN_CLIENT_SHARED_EXPORTS`.
 */

// ---- Host port ----
export { PluginClientHostContext, usePluginClientHost } from './host-port.js'
export type {
  GroupActivityProps, GroupAttentionItem, GroupComposerPurpose, PluginClientActionPort, PluginClientAuthPort, PluginClientClockPort, PluginClientConversationPort,
  PluginClientDocsPort, PluginClientHostPort, PluginClientLoadErrorPort, PluginClientModelsPort,
  PluginClientNavigationPort, PluginClientNodesPort, PluginClientPluginsPort, PluginClientPrefsPort,
  PluginClientProfilesPort, PluginClientRenderPort, PluginSessionDocKey, PluginSessionDocState, PluginSlotPortItem, WorkbenchNavigation,
} from './host-port.js'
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
export {
  usePluginLocale, usePluginTranslator, HELMX_LOCALES, DEFAULT_HELMX_LOCALE,
  isHelmxLocale, normalizeLocaleTag, parseLocalizedText, resolveLocalizedText, createLocaleTranslator,
} from './i18n.js'
export type { HelmxLocale, LocalizedText, ExecutionText, LocaleTranslator } from './i18n.js'

// ---- Hooks: docs, conversations, plugins, catalogs, tool activity, composer, actions, drawer ----
export {
  usePluginDoc, usePluginDocState, usePluginDocValue, usePluginDocValueState,
  usePluginSessionDoc, usePluginSessionDocDiagnostics, usePluginSessionDocState, usePluginSessionDocValue,
} from './docs.js'
export type { PluginDocLoadStatus, PluginDocState, PluginSessionDocOptions } from './docs.js'
export {
  useConversation, useConversations, useHostModels, useHostNodes, useHostProfiles,
  usePluginConfig, usePlugins, useSharedNowMs,
} from './conversation-hooks.js'
export type { ConversationHookOptions, ConversationHookResult } from './conversation-hooks.js'
export { ToolActivityContext, useToolActivity } from './tool-activity.js'
export type { ToolActivityRegistry } from './tool-activity.js'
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
  formatModelShortName, initialModelActiveIndex, resolveDefaultChainThinkingLevel,
  resolveEffectiveThinkingLevel, resolveModelPickerCopy, modelCatalogRefreshNotice, stepActiveIndex,
} from './ui/model-picker-model.js'
export type { DefaultThinkingLevelChain, ModelPickerControlCopy } from './ui/model-picker-model.js'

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
export {
  DEFAULT_SCHEMA_FORM_COPY, SCHEMA_FORM_ENUM_UNSET_VALUE, ZH_CN_SCHEMA_FORM_COPY,
  allowsUnsetChoice, buildSchemaFormInitialState, buildSchemaFormInitialValues, extractSchemaFormFields,
  hydrateSchemaFormValuesFromJson, mergeSchemaFormCopy, resolveSchemaFieldPlaceholder, resolveSchemaFormCopy,
  serializeSchemaFormValuesToJson, toSchemaFieldSpec, validateAndBuildSchemaFormPayload,
} from './ui/schema-form-model.js'
export type {
  ExtractedSchemaForm, HydrateSchemaFormErrorReason, HydrateSchemaFormResult, SchemaFormCopy,
  ExtractSchemaFormOptions, SchemaFormDraftValue, SchemaFormValues, SchemaFormEnumOption, SchemaFormFieldKind, SchemaFormFieldSpec, ValidateSchemaFormOptions, ValidateSchemaFormResult,
} from './ui/schema-form-model.js'

export { TemplateSlotComposer } from './ui/TemplateSlotComposer.js'
export type { TemplateSlotComposerHandle, TemplateSlotComposerProps, TemplateSlotSubmitEvent } from './ui/TemplateSlotComposer.js'
export {
  DEFAULT_TEMPLATE_SLOT_COMPOSER_COPY, TEMPLATE_SLOT_FORMATS, ZH_CN_TEMPLATE_SLOT_COMPOSER_COPY,
  buildTemplateSlotSchemaSpec, createInitialTemplateValues, createTemplateSession, findFirstMissingRequiredSlot,
  findTemplateSlotOccurrences, formatTemplateSlotMissingCopy, formatTemplateSlotToken, hasTemplateSlots,
  isTemplateSlotSubmitEnterEvent, isTemplateUntouched, mergeTemplateSlotComposerCopy, parsePromptTemplate,
  renderPromptTemplate, renderTemplateText, resolveTemplateSlotComposerCopy, updateTemplateSessionValue,
} from './ui/template-slot-composer-model.js'
export type {
  ParsedPromptTemplate, TemplateSegment, TemplateSessionState, TemplateSlotComposerCopy,
  TemplateSlotComposerCopyOverride, TemplateSlotFormat, TemplateSlotKind, TemplateSlotOccurrence,
  TemplateSlotSegment, TemplateSlotSpec, TemplateSlotTokenInput, TemplateTextSegment,
} from './ui/template-slot-composer-model.js'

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
export { GroupActivity, GroupComposer } from './group-composer.js'
export { ConversationActivityLine } from './conversation-activity-host.js'
export type { ConversationActivityLineProps } from './host-port.js'
export { MarkdownView, CodeBlockView } from './markdown-host.js'
export type { CodeBlockViewProps, MarkdownViewProps } from './markdown-host.js'
export { ToolCallDetails } from './tool-details.js'
export type { ToolCallDetailsProps } from './tool-details.js'
export { parseArtifactUrl } from './artifact-url.js'

// ---- Inter-plugin sub-slots & scope anchor ----
export { PluginSlot } from './plugin-slot.js'
export type { PluginSlotProps } from './plugin-slot.js'
export { PluginScope } from './ui/PluginScope.js'
export type { PluginScopeProps } from './ui/PluginScope.js'
export { formatNavigationTargetHash, isConversationArchived, parseNavigationTarget } from '@helmx/protocol/browser'
export { readMarkdownDocumentHeadings, slugifyMarkdownHeading } from './markdown-document.js'
export type { MarkdownDocumentHeading } from './markdown-document.js'

export { isSchemaTimezoneValue, readSchemaValuePath, schemaFormErrorsFrom, schemaValuePath } from '@helmx/protocol/browser'

export { captureMarkdownViewport, collectMarkdownBlocks, parseMarkdownViewport, restoreMarkdownViewport } from './markdown-viewport.js'
export type { MarkdownViewport, MarkdownViewportBlock } from './markdown-viewport.js'

// ---- Shared pure decoders, text, and bounded LRU cache helpers ----
export {
  asRecord, formatErrorMessage, getBoundedCacheEntry, isNonNegInt, isPosInt, isRecord, pad2,
  putBoundedCacheEntry, readEnumValue, readNonEmptyString, readString, readTrimmedString,
  readTrimmedStrings, truncateText, utf8ByteLength,
} from './client-utils.js'

export { nodeIssue, questionLabel, useEnvironmentCheck } from './conversation-context.js'
export { PresentedCard } from './PresentedCard.js'
export { CardLayoutPreview, type CardMeasurement } from './ui/CardLayoutPreview.js'
