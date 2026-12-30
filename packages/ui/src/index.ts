export { isElementVisibleInDocument, hasVisibleOverlayElement, isVisibleForInteraction, hasBlockingOverlayAbove, type ElementVisibilityOptions } from './primitives/dom-visibility.js'
export { VirtualRows, type VirtualRowsHandle, type VirtualRowsProps } from './primitives/VirtualRows.js'
export { isCoarseTouchViewport, useWindowHeader } from './primitives/window-viewport.js'
export { WindowViewportProvider } from './primitives/WindowViewportProvider.js'
export { useReadingPosition, type ReadingPositionOptions } from './use-reading-position.js'
export { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect.js'
export { ModelDisplayContext, useModelDisplay } from './model-display.js'
export { UiScopeContext, useUiScopeId } from './ui-scope-context.js'
export { UiScope, type UiScopeProps } from './UiScope.js'
export * from './ui-state-model.js'
export * from './ui-state-context.js'
export { UiStateProvider, UiStateScope, type UiStateProviderProps, type UiStateScopeProps } from './UiStateProvider.js'
export * from './ui-locale-context.js'
export { UiLocaleProvider, type UiLocaleProviderProps } from './UiLocaleProvider.js'
export * from './screen-host.js'
export {
  FieldContext, useFieldContext, useFieldControlProps, mergeAriaDescribedBy,
  type FieldContextValue, type FieldControlOverrides, type FieldControlProps,
} from './primitives/field-context.js'

export { TreeSelect, type TreeSelectNode, type TreeSelectProps } from './primitives/TreeSelect.js'
export { Switch, Checkbox, type SwitchProps, type CheckboxProps } from './primitives/ToggleControls.js'
export {
  Select, MultiSelect,
  type SelectProps, type SelectOption, type SelectChangeEvent, type MultiSelectChangeEvent,
  type BaseSelectProps, type SingleSelectProps, type MultiSelectProps,
} from './primitives/Select.js'
export {
  Tabs, TabsList, TabsTrigger, TabsContent, TabCount, SegmentedControl,
  type TabsProps, type TabsListProps, type TabsTriggerProps, type TabsContentProps, type TabCountProps,
  type TabsVariant, type TabsSize, type SegmentedControlItem, type SegmentedControlProps,
} from './primitives/Tabs.js'
export { TabStrip, type TabStripProps, type TabStripVariant, type TabStripLabels, type TabStripOverflowGroup } from './primitives/TabStrip.js'
export { TabCountButton, type TabCountButtonProps } from './primitives/TabCountButton.js'
export * from './primitives/TabSwitcherDialog.js'
export {
  openTab, pinTab, activateTab, reorderTab, closeTab, closeOtherTabs, closeTabsToRight,
  closeAllClosableTabs, pruneTabs, updateTabMeta, computeKeptAliveKeys,
  type TabStripItem, type TabStripState, type OpenTabOptions, type CloseTabsOptions,
  type PruneTabsOptions, type TabStripItemMetaPatch, type KeepAliveOptions,
} from './primitives/tab-strip-model.js'
export * from './primitives/Dialog.js'
export {
  subscribeOverlayStack, getOpenOverlayCount, useHasOpenOverlay, useTopOverlayContent, isImeComposingEvent, useDialogFocusReturn,
  OverlayLayerContext, FloatingLayerRegistryContext, useRegisterFloatingLayer,
  type OverlayLayer, type FloatingLayerRegistry,
  type ImeComposingEventLike, type DialogFocusReturnOptions, type DialogFocusReturnHandlers,
} from './primitives/primitive-helpers.js'
export {
  findTopOpenPopper, dispatchCloseWatcherEscape, useCloseWatcher, type CloseWatcherLike,
} from './primitives/close-watcher.js'
export { ModalDialog, MobilePreviewProvider, MobilePreviewBar, type ModalDialogProps, type ModalDialogSize } from './primitives/ModalDialog.js'
export { MobileSheet, type MobileSheetProps } from './primitives/MobileSheet.js'
export { MobileActionSheet, type MobileActionSheetProps, type MobileActionSheetItem } from './primitives/MobileActionSheet.js'
export {
  Popover, PopoverRoot, PopoverTrigger, PopoverAnchor, PopoverPortal, PopoverClose, PopoverContent, PopoverHeader, PopoverItem,
  type PopoverPortalProps, type PopoverContentProps, type PopoverArrowProps, type PopoverHeaderProps, type PopoverItemProps,
} from './primitives/Popover.js'
export * from './primitives/CompletionPopoverShell.js'
export {
  scrollListItemIntoView,
  useArrowItemNavigation,
  useListHoverGuard,
  useListKeyboardNav,
  type ArrowItemNavigationOrientation, type ListHoverGuard, type ListHoverPointerEvent,
  type UseArrowItemNavigationOptions, type UseArrowItemNavigationResult,
  type UseListKeyboardNavKeyEvent, type UseListKeyboardNavOptions, type UseListKeyboardNavResult,
} from './primitives/roving-nav.js'
export {
  Tooltip, TooltipProvider, TooltipRoot, TooltipTrigger, TooltipContent,
  type TooltipProps, type TooltipProviderProps, type TooltipContentProps,
} from './primitives/Tooltip.js'
export {
  DropdownMenu, DropdownMenuRoot, DropdownMenuTrigger, DropdownMenuPortal, DropdownMenuContent,
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuLabel, DropdownMenuGroup,
  type DropdownMenuPortalProps, type DropdownMenuContentProps, type DropdownMenuItemProps,
  type DropdownMenuSeparatorProps, type DropdownMenuLabelProps,
} from './primitives/DropdownMenu.js'
export { PointDropdownMenu, type PointDropdownMenuProps } from './primitives/PointDropdownMenu.js'
export * from './primitives/context-menu-model.js'
export * from './primitives/AlertDialog.js'

export { HtmlSandbox, revokeHtmlScripts, type HtmlSandboxProps } from './primitives/HtmlSandbox.js'
export { KeepAliveBoundary, type KeepAliveBoundaryProps } from './primitives/KeepAliveBoundary.js'
export { useVisibleSubscription } from './use-visible-subscription.js'
export { useKeepAliveBoundary, useKeepAliveCleanup, type KeepAliveBoundaryHandle } from './primitives/keep-alive-context.js'
export { FloatingPortalContainerContext } from './primitives/floating-portal-container.js'
export { FloatingPortalContainerHost, type FloatingPortalContainerHostProps } from './primitives/FloatingPortalContainerHost.js'
export { ViewBoundary, EmptyState, LoadingState, type ViewBoundaryProps, type EmptyStateProps, type LoadingStateProps } from './primitives/FeedbackPrimitives.js'
export { StatusLight, type StatusLightProps, type StatusLightSize } from './primitives/StatusLight.js'
export {
  STATUS_LIGHT_PRIORITY, STATUS_LIGHT_TONES, normalizeStatusLightTone, isKnownStatusLightStatus,
  type StatusLightTone,
} from './primitives/status-light-model.js'
export { Button, IconButton, PickerTrigger, type PickerTriggerProps, type ButtonProps, type ButtonSize, type ButtonVariant, type IconButtonProps } from './primitives/Button.js'
export { EditorActions, type EditorActionsProps } from './primitives/EditorActions.js'
export { SplitButton, type SplitButtonProps, type SplitButtonSize, type SplitButtonVariant } from './primitives/SplitButton.js'
export * from './primitives/InlineTags.js'
export * from './primitives/ToggleChip.js'
export * from './primitives/LayoutPrimitives.js'
export { Input, Textarea, type InputProps, type InputSize, type TextareaProps } from './primitives/Input.js'
export * from './primitives/MarkdownEditor.js'
export type { MarkdownEditorSlashCommand } from './primitives/markdown-editor/config.js'
export { MarkdownFrontmatterCard, type MarkdownFrontmatterCardProps } from './primitives/MarkdownFrontmatterCard.js'
export * from './primitives/markdown-frontmatter-model.js'
export { TemplateSlotBuilderPopover, type TemplateSlotBuilderPopoverProps } from './primitives/TemplateSlotInserter.js'
export {
  createMarkdownEditorLoader, preloadMarkdownEditorRuntime,
  type CodeBlockLabels, type CodeBlockPreviewSlot, type CodeHighlightSpan, type CodeLanguagePickerRequest,
  type GitHubAlertKind, type GitHubAlertLabels, type HljsTokenKind, type MarkdownControlAttributes, type MarkdownEditorActiveState,
  type MarkdownEditorCursorContext, type MarkdownEditorFocusPoint, type MarkdownEditorFocusPointOptions,
  type MarkdownEditorImporter, type MarkdownEditorLinkContext, type MarkdownEditorLoader,
  type MarkdownEditorResolvedImage, type MarkdownEditorRuntime, type MarkdownEditorTableState,
  type MarkdownFindMatchState, type MarkdownFindQuery, type MarkdownHardBreakStyle,
  type MarkdownSerializationOptions, type MarkdownSetLinkOptions, type MarkdownTableAlignment,
  type MarkdownWysiwygEditorInstance, type MarkdownWysiwygEditorOptions,
} from './primitives/markdown-editor/loader.js'
export * from './primitives/markdown-editor/host-context.js'
export { MarkdownEditorHostProvider, type MarkdownEditorHostProviderProps } from './primitives/MarkdownEditorHostProvider.js'
export { Field, HelperText, ErrorText, type ErrorTextProps, type FieldLayout, type FieldProps, type HelperTextProps } from './primitives/Field.js'
export * from './primitives/Card.js'
export * from './primitives/TriageCard.js'
export { TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR, TRIAGE_CARD_ACTION_SELECTOR } from './primitives/triage-card-selectors.js'
export { List, ListRow, type ListDensity, type ListProps, type ListRowProps, type ListRowTone } from './primitives/List.js'
export * from './primitives/WorkingSet.js'
export * from './primitives/working-set-selectors.js'
export { SearchBox, type SearchBoxProps, type SearchBoxSize, type SearchBoxSurface, type SearchBoxVariant } from './primitives/SearchBox.js'
export * from './primitives.js'
export * from './primitives/PaneToolbar.js'
export * from './primitives/SelectionAskBar.js'
export * from './primitives/text-ranges.js'
export {
  useSelectionAsk,
  type SelectionAskExtracted, type UseSelectionAskOptions, type UseSelectionAskContainerProps, type UseSelectionAskResult,
} from './primitives/use-selection-ask.js'
export { Callout, type CalloutProps } from './callout.js'
export { DockTray, DockTrayRow, type DockTrayProps, type DockTrayRowProps } from './primitives/DockTray.js'
export * from './primitives/ZoomPanStage.js'
export { DiffView, type DiffViewProps } from './primitives/DiffView.js'
export * from './primitives/diff-view-model.js'

export { CopyButton, type CopyButtonProps, type CopyOption } from './copy-button.js'
export { copyToClipboard } from './clipboard.js'
export { HelmxIcon, type HelmxIconName, type HelmxIconProps } from './icons.js'
export * from './format.js'
export { normalizeProjectPathKey, formatProjectPathLabel } from './project-path.js'
export { formatShortcutDisplay } from '@helmx/protocol/browser'
export * from './primitives/navigation-gestures.js'
export * from './primitives/horizontal-swipe-model.js'
export * from './primitives/use-horizontal-swipe.js'
export * from './primitives/use-horizontal-overflow.js'
export * from './primitives/TimelineRow.js'
export { TimelineDetail, TimelineDetailGroup, TimelineDetailRow, type OpenTimelineDetail, type TimelineDetailProps, type TimelineDetailRowProps } from './primitives/TimelineDetail.js'
export { ToolDetailSection, ToolDetailText, type ToolDetailSectionProps } from './primitives/ToolDetailContent.js'
export { DISCLOSURE_SCROLLING_ATTR } from './primitives/use-disclosure-reveal.js'
export { ExecutionCard, type ExecutionCardProps, type ExecutionCardTone } from './primitives/ExecutionCard.js'
export { OutlineTreeRow, type OutlineTreeRowProps } from './primitives/OutlineTreeRow.js'
export { findOutlineReadingIndex, getOutlineHeadingParents, getOutlineReadingLine, listenForOutlineScrollInput, useOutlineTree, type OutlineTreeItem } from './primitives/outline-tree.js'
export {
  resolveHighlightLanguage, getLoadedExtendedHighlightJs, loadExtendedHighlightJs, splitHighlightedHtmlLines,
} from './primitives/highlight-shared.js'
export {
  GITHUB_ALERT_KINDS, GITHUB_ALERT_ICONS, isGitHubAlertKind, GITHUB_ALERT_MARKER_RE, GITHUB_ALERT_HEADER_RE,
  matchMarkdownFenceOpen, isMarkdownFenceClose, type FenceMarkerState,
} from './primitives/markdown-syntax.js'

export { useNavigationDismiss } from './primitives/tab-group-model.js'
export { VirtualGrid, type VirtualGridProps, type VirtualGridRow, type VirtualGridSection } from './primitives/VirtualGrid.js'
