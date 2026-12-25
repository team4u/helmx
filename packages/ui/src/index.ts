export { VirtualRows, type VirtualRowsHandle, type VirtualRowsProps } from './primitives/VirtualRows.js'
export { useWindowHeader } from './primitives/window-viewport.js'
export { WindowViewportProvider } from './primitives/WindowViewportProvider.js'
export { useReadingPosition, type ReadingPositionOptions } from './use-reading-position.js'
export { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect.js'
export { ModelDisplayContext, useModelDisplay } from './model-display.js'
export { UiScopeContext, useUiScopeId } from './ui-scope-context.js'
export { UiScope, type UiScopeProps } from './UiScope.js'
export {
  UI_STATE_STORAGE_PREFIX, DEFAULT_UI_STATE_MAX_BYTES, DEFAULT_UI_STATE_MAX_SCOPES, UiStateStore,
  type UiStateTier, type UiStateStorageLike, type UiStateAddress, type UiStateReadWriteOptions, type UiStateStoreOptions,
} from './ui-state-model.js'
export {
  UiStateStoreContext, UiStateScopeContext, useUiStateStore, useUiStateScope, usePersistedState,
  type UiStateScopeValue, type UsePersistedStateOptions,
} from './ui-state-context.js'
export { UiStateProvider, UiStateScope, type UiStateProviderProps, type UiStateScopeProps } from './UiStateProvider.js'
export {
  UiLocaleContext, useUiLocale, useUiTranslator, HELMX_LOCALES, DEFAULT_HELMX_LOCALE,
  isHelmxLocale, normalizeLocaleTag, parseLocalizedText, resolveLocalizedText, createLocaleTranslator,
  type UiLocaleStore, type HelmxLocale, type LocalizedText, type ExecutionText, type LocaleTranslator,
} from './ui-locale-context.js'
export { UiLocaleProvider, type UiLocaleProviderProps } from './UiLocaleProvider.js'
export {
  ScreenHostContext, useScreenHost, useScreenSidebarHosted, useScreenTabHost,
  ScreenTopbarTrailingContext, useScreenTopbarTrailing,
  ScreenTopbarNavigationContext, useScreenTopbarNavigation,
  type ScreenTopbarNavigationState,
  type ScreenHostState, type ScreenSidebarHostedState, type ScreenTabHostState,
  type ScreenTabMetaUpdate, type ScreenBeforeTabCloseHandler,
} from './screen-host.js'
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
export {
  TabSwitcherDialog,
  type TabSwitcherItem, type TabSwitcherModeTab, type TabSwitcherGroup, type TabSwitcherActionItem,
  type TabSwitcherSection, type TabSwitcherDialogProps, type TabSwitcherDialogLabels,
} from './primitives/TabSwitcherDialog.js'
export {
  openTab, pinTab, activateTab, reorderTab, closeTab, closeOtherTabs, closeTabsToRight,
  closeAllClosableTabs, pruneTabs, updateTabMeta, computeKeptAliveKeys,
  type TabStripItem, type TabStripState, type OpenTabOptions, type CloseTabsOptions,
  type PruneTabsOptions, type TabStripItemMetaPatch, type KeepAliveOptions,
} from './primitives/tab-strip-model.js'
export {
  Dialog, DialogPortal, DialogOverlay, DialogContent, DialogTitle, DialogDescription, DialogClose, DialogTrigger,
  type DialogProps, type DialogPortalProps, type DialogOverlayProps, type DialogContentProps,
  type DialogTitleProps, type DialogDescriptionProps, type DialogCloseProps, type DialogTriggerProps,
} from './primitives/Dialog.js'
export {
  subscribeOverlayStack, getOpenOverlayCount, useHasOpenOverlay, useTopOverlayContent, isImeComposingEvent, useDialogFocusReturn,
  OverlayLayerContext, FloatingLayerRegistryContext, useRegisterFloatingLayer,
  type OverlayLayer, type FloatingLayerRegistry,
  type ImeComposingEventLike, type DialogFocusReturnOptions, type DialogFocusReturnHandlers,
} from './primitives/primitive-helpers.js'
export {
  findTopOpenPopper, dispatchCloseWatcherEscape, useCloseWatcher, type CloseWatcherLike,
} from './primitives/close-watcher.js'
export { ModalDialog, type ModalDialogProps, type ModalDialogSize } from './primitives/ModalDialog.js'
export { MobileSheet, type MobileSheetProps } from './primitives/MobileSheet.js'
export { MobileActionSheet, type MobileActionSheetProps, type MobileActionSheetItem } from './primitives/MobileActionSheet.js'
export {
  DEFAULT_MODAL_DOCK_RATIO, MIN_MODAL_DOCK_RATIO, MAX_MODAL_DOCK_RATIO, MODAL_DOCK_RATIO_STEP,
  clampModalDockRatio, stepModalDockRatio, formatModalDockWidthCss, extractModalWindowTitleText,
  ModalWindowRegistry, ModalWindowManagerContext, useModalWindowRegistry, useModalWindowSnapshot, useHasDockedModalWindow,
  type ModalWindowMode, type ModalWindowRestoreMode, type ModalWindowMeta, type ModalWindowEntry,
  type ModalWindowSnapshot, type ModalWindowRegistryOptions,
} from './primitives/modal-window-model.js'
export {
  ModalWindowProvider, ModalDockStageSlot, ModalMinimizedBar,
  type ModalWindowProviderProps, type ModalDockStageSlotProps, type ModalMinimizedBarProps,
} from './primitives/ModalWindowHost.js'
export {
  Popover, PopoverRoot, PopoverTrigger, PopoverAnchor, PopoverPortal, PopoverClose, PopoverContent, PopoverHeader, PopoverItem,
  type PopoverPortalProps, type PopoverContentProps, type PopoverArrowProps, type PopoverHeaderProps, type PopoverItemProps,
} from './primitives/Popover.js'
export {
  CompletionPopoverShell,
  type CompletionPopoverAnchor, type CompletionPopoverMeasurable, type CompletionPopoverRectLike,
  type CompletionPopoverSearchConfig, type CompletionPopoverShellProps,
} from './primitives/CompletionPopoverShell.js'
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
export {
  isEditableContextMenuTarget, isKeyboardContextMenuEvent, shouldBypassContextMenu,
  resolveKeyboardContextMenuPoint, resolveContextMenuPoint, useContextMenuTrigger,
  type ContextMenuPoint, type ContextMenuGuardEventLike, type ResolveContextMenuPointOptions,
  type ContextMenuItemTriggerOptions, type ContextMenuTriggerState, type UseContextMenuTriggerOptions,
  type ContextMenuSurfaceTriggerProps, type PointDropdownMenuBindingProps, type UseContextMenuTriggerResult,
} from './primitives/context-menu-model.js'
export {
  AlertDialog, AlertDialogPortal, AlertDialogOverlay, AlertDialogContent, AlertDialogTitle,
  AlertDialogDescription, AlertDialogAction, AlertDialogCancel, AlertDialogTrigger, ConfirmDialog,
  type AlertDialogProps, type AlertDialogPortalProps, type AlertDialogOverlayProps, type AlertDialogContentProps,
  type AlertDialogTitleProps, type AlertDialogDescriptionProps, type AlertDialogActionProps,
  type AlertDialogCancelProps, type AlertDialogTriggerProps, type ConfirmDialogProps,
} from './primitives/AlertDialog.js'

export { KeepAliveBoundary, type KeepAliveBoundaryProps } from './primitives/KeepAliveBoundary.js'
export { useVisibleSubscription } from './use-visible-subscription.js'
export { useKeepAliveBoundary, useKeepAliveCleanup, type KeepAliveBoundaryHandle } from './primitives/keep-alive-context.js'
export { FloatingPortalContainerHost, type FloatingPortalContainerHostProps } from './primitives/FloatingPortalContainerHost.js'
export { ViewBoundary, EmptyState, LoadingState, type ViewBoundaryProps, type EmptyStateProps, type LoadingStateProps } from './primitives/FeedbackPrimitives.js'
export { StatusLight, type StatusLightProps, type StatusLightSize } from './primitives/StatusLight.js'
export {
  STATUS_LIGHT_PRIORITY, STATUS_LIGHT_TONES, normalizeStatusLightTone, isKnownStatusLightStatus,
  type StatusLightTone,
} from './primitives/status-light-model.js'
export { Button, IconButton, type ButtonProps, type ButtonSize, type ButtonVariant, type IconButtonProps } from './primitives/Button.js'
export { SplitButton, type SplitButtonProps, type SplitButtonSize, type SplitButtonVariant } from './primitives/SplitButton.js'
export {
  Badge, Kbd, MonoId, ModelBadge,
  type BadgeProps, type BadgeTone, type KbdProps, type KbdSize, type MonoIdProps, type ModelBadgeProps,
} from './primitives/InlineTags.js'
export {
  ToggleChip, ToggleChipGroup,
  type ToggleChipGroupGap, type ToggleChipGroupProps, type ToggleChipProps, type ToggleChipSize,
} from './primitives/ToggleChip.js'
export {
  Stack, MasterDetail, BatchBar,
  type StackAlign, type StackDirection, type StackGap, type StackJustify, type StackProps,
  type MasterDetailMobilePane, type MasterDetailProps, type BatchBarProps,
} from './primitives/LayoutPrimitives.js'
export { Input, Textarea, type InputProps, type InputSize, type TextareaProps } from './primitives/Input.js'
export {
  MarkdownEditor,
  type MarkdownEditorHandle, type MarkdownEditorKeyContext, type MarkdownEditorMode,
  type MarkdownEditorProps, type MarkdownEditorToolbarLayout, type MarkdownEditorVariant,
} from './primitives/MarkdownEditor.js'
export type { MarkdownEditorSlashCommand } from './primitives/markdown-editor/config.js'
export { MarkdownFrontmatterCard, type MarkdownFrontmatterCardProps } from './primitives/MarkdownFrontmatterCard.js'
export {
  extractMarkdownFrontmatter, composeMarkdownWithFrontmatter,
  type ComposeMarkdownWithFrontmatterOptions, type ExtractedMarkdownFrontmatter, type MarkdownFrontmatterField,
} from './primitives/markdown-frontmatter-model.js'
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
export {
  MarkdownEditorHostContext, useMarkdownEditorHost,
  type MarkdownEditorCodeBlockPreviewProps, type MarkdownEditorHostContextValue,
} from './primitives/markdown-editor/host-context.js'
export { MarkdownEditorHostProvider, type MarkdownEditorHostProviderProps } from './primitives/MarkdownEditorHostProvider.js'
export { Field, HelperText, ErrorText, type ErrorTextProps, type FieldLayout, type FieldProps, type HelperTextProps } from './primitives/Field.js'
export {
  Card, CardSurface, SelectCard, CardGrid,
  type CardGridGap, type CardGridMinWidth, type CardGridProps, type CardProps, type CardSurfaceProps, type CardTone, type CardVariant, type SelectCardProps,
} from './primitives/Card.js'
export {
  TriageCard, TriageCardGrid, TriageProjectPill,
  type TriageCardGridProps, type TriageCardProps, type TriageCardTone, type TriageProjectPillProps,
} from './primitives/TriageCard.js'
export { TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR, TRIAGE_CARD_ACTION_SELECTOR } from './primitives/triage-card-selectors.js'
export { List, ListRow, type ListDensity, type ListProps, type ListRowProps, type ListRowTone } from './primitives/List.js'
export {
  WorkingSetActionBar, WorkingSetControlRow, WorkingSetGroupTrigger, WorkingSetSection, WorkingSetList, WorkingSetRow,
  type WorkingSetActionBarProps, type WorkingSetControlRowProps, type WorkingSetGroupTriggerProps,
  type WorkingSetSectionProps, type WorkingSetListProps, type WorkingSetListVariant, type WorkingSetRowProps,
} from './primitives/WorkingSet.js'
export {
  WORKING_SET_SECTION_HEAD_SELECTOR, WORKING_SET_SECTION_TOGGLE_SELECTOR,
  WORKING_SET_ROW_SELECTOR, WORKING_SET_ROW_TRIGGER_SELECTOR, WORKING_SET_ROW_ACTION_SELECTOR,
} from './primitives/working-set-selectors.js'
export { SearchBox, type SearchBoxProps, type SearchBoxSize, type SearchBoxSurface, type SearchBoxVariant } from './primitives/SearchBox.js'
export {
  Screen, ScreenFrame, ScreenSection, ScreenToolbar, DataTable, KvGrid,
  type ScreenFrameProps, type ScreenLayout, type ScreenProps, type ScreenSectionProps,
  type ScreenToolbarProps, type DataTableProps, type KvGridProps,
} from './primitives.js'
export {
  PaneToolbar,
  type PaneToolbarProps, type PaneToolbarSurface, type PaneToolbarBorder, type PaneToolbarDensity,
} from './primitives/PaneToolbar.js'
export {
  SelectionAskBar,
  type SelectionAskAction, type SelectionAskBarProps, type SelectionAskBarPlacement, type SelectionAnchorRect,
} from './primitives/SelectionAskBar.js'
export {
  useSelectionAsk,
  type SelectionAskExtracted, type UseSelectionAskOptions, type UseSelectionAskContainerProps, type UseSelectionAskResult,
} from './primitives/use-selection-ask.js'
export { Callout, type CalloutProps } from './callout.js'
export { DockTray, DockTrayRow, type DockTrayProps, type DockTrayRowProps } from './primitives/DockTray.js'
export {
  ZoomPanStage,
  type ZoomPanAlign, type ZoomPanControlsLabels, type ZoomPanOffset, type ZoomPanSize, type ZoomPanStageProps,
} from './primitives/ZoomPanStage.js'
export { DiffView, type DiffViewProps } from './primitives/DiffView.js'
export {
  buildTextDiffHunks, computeWordDiffSegments, decorateDiffHunks,
  type BuildTextDiffHunksOptions, type DecoratedDiffHunk, type DecoratedDiffHunkRow,
  type DiffHunk, type DiffHunkRow, type DiffWordSegment, type TextDiffHunksResult,
} from './primitives/diff-view-model.js'

export { CopyButton, type CopyButtonProps, type CopyOption } from './copy-button.js'
export { copyToClipboard } from './clipboard.js'
export { HelmxIcon, type HelmxIconName, type HelmxIconProps } from './icons.js'
export {
  formatTime, formatCompactTimestamp, formatDurationMs, formatStopwatchMs, formatOffsetMs, formatBytes, resolveConversationTiming,
  type ConversationTimingInput, type ConversationTimingSnapshot,
} from './format.js'
export { normalizeProjectPathKey, formatProjectPathLabel } from './project-path.js'
export { formatShortcutDisplay } from '@helmx/protocol/browser'
export {
  isPinnedOpenClick, isSplitOpenClick, isSplitOpenKey, createNavigableItemHandlers,
  type ClickModifierEventLike, type SplitKeyEventLike, type PlatformModifierOptions,
  type NavigableItemHandlerOptions, type NavigableItemHandlers,
} from './primitives/navigation-gestures.js'
export {
  HORIZONTAL_SWIPE_EDGE_GUARD_PX, HORIZONTAL_SWIPE_LOCK_DISTANCE_PX, HORIZONTAL_SWIPE_DIRECTION_RATIO,
  HORIZONTAL_SWIPE_THRESHOLD_PX, HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS, HORIZONTAL_SWIPE_MAX_DURATION_MS,
  beginHorizontalSwipe, moveHorizontalSwipe, endHorizontalSwipe, resolveAdjacentSwipeValue,
  hasActiveHorizontalSwipeSelection, isHorizontalSwipeExcludedTarget,
  type HorizontalSwipeDirection, type HorizontalSwipePhase, type HorizontalSwipeSession,
  type BeginHorizontalSwipeInput, type MoveHorizontalSwipeInput, type EndHorizontalSwipeInput,
  type HorizontalSwipeComputedStyleLike, type HorizontalSwipeExcludedTargetOptions,
} from './primitives/horizontal-swipe-model.js'
export {
  useHorizontalSwipe, useTabSwipe,
  type HorizontalSwipeTarget, type UseHorizontalSwipeOptions, type UseTabSwipeOptions,
} from './primitives/use-horizontal-swipe.js'
export {
  useHorizontalOverflow,
  type HorizontalOverflowState, type UseHorizontalOverflowOptions,
} from './primitives/use-horizontal-overflow.js'
export {
  TimelineRow, TimelineRowAction,
  type TimelineRowProps, type TimelineRowDetail, type TimelineRowDisclosure, type TimelineRowNavigation, type TimelineRowActionProps,
} from './primitives/TimelineRow.js'
export { TimelineDetail, TimelineDetailRow, type TimelineDetailProps, type TimelineDetailRowProps } from './primitives/TimelineDetail.js'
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
