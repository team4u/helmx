/**
 * Public entry of `@helmx/ui` — standalone Quiet Surface Design System package.
 *
 * Two consumers share the same module instance (never a second React bundle):
 * 1. the host (`@helmx/web`) and `@helmx/plugin-client`: import primitives,
 *    tokens, and stylesheets directly, and `@helmx/web` mounts
 *    `globalThis.__helmx_shared_ui = HelmxUi` inside `HelmxStoreProvider`;
 * 2. plugin build artifacts: source code uses `import { ... } from '@helmx/ui'`;
 *    `@helmx/plugin-build` virtualizes that specifier into
 *    `globalThis.__helmx_shared_ui`.
 *
 * ZERO dependency on plugin runtime contexts (`PluginClientContext`,
 * `PluginClientHostContext`, store, or routing). Plugin-facing runtime symbols
 * are locked bi-directionally against `UI_SHARED_EXPORTS` in `@helmx/protocol`.
 */

// ---- Host-only SSR-safe effect hook (not plugin-facing) ----
export { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect.js'

// ---- Scope, state persistence, locale & screen-host contexts ----
export { UiScopeContext, useUiScopeId } from './ui-scope-context.js'
export { UiScope } from './UiScope.js'
export type { UiScopeProps } from './UiScope.js'
export {
  UI_STATE_STORAGE_PREFIX,
  DEFAULT_UI_STATE_MAX_BYTES,
  DEFAULT_UI_STATE_MAX_SCOPES,
  UiStateStore,
} from './ui-state-model.js'
export type {
  UiStateTier,
  UiStateStorageLike,
  UiStateAddress,
  UiStateReadWriteOptions,
  UiStateStoreOptions,
} from './ui-state-model.js'
export {
  UiStateStoreContext,
  UiStateScopeContext,
  useUiStateStore,
  useUiStateScope,
  usePersistedState,
} from './ui-state-context.js'
export type {
  UiStateScopeValue,
  UsePersistedStateOptions,
} from './ui-state-context.js'
export { UiStateProvider, UiStateScope } from './UiStateProvider.js'
export type { UiStateProviderProps, UiStateScopeProps } from './UiStateProvider.js'
export {
  UiLocaleContext,
  useUiLocale,
  useUiTranslator,
  HELMX_LOCALES,
  DEFAULT_HELMX_LOCALE,
  isHelmxLocale,
  normalizeLocaleTag,
  parseLocalizedText,
  resolveLocalizedText,
  createLocaleTranslator,
} from './ui-locale-context.js'
export type {
  UiLocaleStore,
  HelmxLocale,
  LocalizedText,
  ExecutionText,
  LocaleTranslator,
} from './ui-locale-context.js'
export { UiLocaleProvider } from './UiLocaleProvider.js'
export type { UiLocaleProviderProps } from './UiLocaleProvider.js'
export {
  ScreenHostContext,
  useScreenHost,
  useScreenSidebarHosted,
  useScreenTabHost,
  ScreenTopbarTrailingContext,
  useScreenTopbarTrailing,
} from './screen-host.js'
export type {
  ScreenHostState,
  ScreenSidebarHostedState,
  ScreenTabHostState,
  ScreenTabMetaUpdate,
  ScreenBeforeTabCloseHandler,
} from './screen-host.js'
export {
  FieldContext,
  useFieldContext,
  useFieldControlProps,
  mergeAriaDescribedBy,
} from './primitives/field-context.js'
export type {
  FieldContextValue,
  FieldControlOverrides,
  FieldControlProps,
} from './primitives/field-context.js'

// ---- Accessibility & overlay primitives (Radix wrappers) ----
export { Switch, Checkbox } from './primitives/ToggleControls.js'
export type { SwitchProps, CheckboxProps } from './primitives/ToggleControls.js'
export { Select, MultiSelect } from './primitives/Select.js'
export type {
  SelectProps,
  SelectOption,
  SelectChangeEvent,
  MultiSelectChangeEvent,
  BaseSelectProps,
  SingleSelectProps,
  MultiSelectProps,
} from './primitives/Select.js'
export { Tabs, TabsList, TabsTrigger, TabsContent, TabCount, SegmentedControl } from './primitives/Tabs.js'
export type {
  TabsProps,
  TabsListProps,
  TabsTriggerProps,
  TabsContentProps,
  TabCountProps,
  TabsVariant,
  TabsSize,
  SegmentedControlItem,
  SegmentedControlProps,
} from './primitives/Tabs.js'
export { TabStrip } from './primitives/TabStrip.js'
export type {
  TabStripProps,
  TabStripVariant,
  TabStripLabels,
  TabStripOverflowGroup,
} from './primitives/TabStrip.js'
export { TabCountButton } from './primitives/TabCountButton.js'
export type { TabCountButtonProps } from './primitives/TabCountButton.js'
export { TabSwitcherDialog } from './primitives/TabSwitcherDialog.js'
export type {
  TabSwitcherItem,
  TabSwitcherModeTab,
  TabSwitcherGroup,
  TabSwitcherActionItem,
  TabSwitcherSection,
  TabSwitcherDialogProps,
  TabSwitcherDialogLabels,
} from './primitives/TabSwitcherDialog.js'
export {
  openTab,
  pinTab,
  activateTab,
  reorderTab,
  closeTab,
  closeOtherTabs,
  closeTabsToRight,
  closeAllClosableTabs,
  pruneTabs,
  updateTabMeta,
  computeKeptAliveKeys,
} from './primitives/tab-strip-model.js'
export type {
  TabStripItem,
  TabStripState,
  OpenTabOptions,
  CloseTabsOptions,
  PruneTabsOptions,
  TabStripItemMetaPatch,
  KeepAliveOptions,
} from './primitives/tab-strip-model.js'
export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
  DialogTrigger,
} from './primitives/Dialog.js'
export type {
  DialogProps,
  DialogPortalProps,
  DialogOverlayProps,
  DialogContentProps,
  DialogTitleProps,
  DialogDescriptionProps,
  DialogCloseProps,
  DialogTriggerProps,
} from './primitives/Dialog.js'
export {
  subscribeOverlayStack,
  getOpenOverlayCount,
  useHasOpenOverlay,
  isImeComposingEvent,
  useDialogFocusReturn,
} from './primitives/primitive-helpers.js'
export type {
  ImeComposingEventLike,
  DialogFocusReturnOptions,
  DialogFocusReturnHandlers,
} from './primitives/primitive-helpers.js'
export { ModalDialog } from './primitives/ModalDialog.js'
export type { ModalDialogProps, ModalDialogSize } from './primitives/ModalDialog.js'
export {
  DEFAULT_MODAL_DOCK_RATIO,
  MIN_MODAL_DOCK_RATIO,
  MAX_MODAL_DOCK_RATIO,
  MODAL_DOCK_RATIO_STEP,
  clampModalDockRatio,
  stepModalDockRatio,
  formatModalDockWidthCss,
  extractModalWindowTitleText,
  ModalWindowRegistry,
  ModalWindowManagerContext,
  useModalWindowRegistry,
  useModalWindowSnapshot,
  useHasDockedModalWindow,
} from './primitives/modal-window-model.js'
export type {
  ModalWindowMode,
  ModalWindowRestoreMode,
  ModalWindowMeta,
  ModalWindowEntry,
  ModalWindowSnapshot,
  ModalWindowRegistryOptions,
} from './primitives/modal-window-model.js'
export {
  ModalWindowProvider,
  ModalDockStageSlot,
  ModalMinimizedBar,
} from './primitives/ModalWindowHost.js'
export type {
  ModalWindowProviderProps,
  ModalDockStageSlotProps,
  ModalMinimizedBarProps,
} from './primitives/ModalWindowHost.js'
export {
  Popover,
  PopoverRoot,
  PopoverTrigger,
  PopoverAnchor,
  PopoverPortal,
  PopoverClose,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
} from './primitives/Popover.js'
export type {
  PopoverPortalProps,
  PopoverContentProps,
  PopoverArrowProps,
  PopoverHeaderProps,
  PopoverItemProps,
} from './primitives/Popover.js'
export { CompletionPopoverShell } from './primitives/CompletionPopoverShell.js'
export type {
  CompletionPopoverAnchor,
  CompletionPopoverMeasurable,
  CompletionPopoverRectLike,
  CompletionPopoverShellProps,
} from './primitives/CompletionPopoverShell.js'
export { useListKeyboardNav } from './primitives/use-list-keyboard-nav.js'
export type {
  UseListKeyboardNavKeyEvent,
  UseListKeyboardNavOptions,
  UseListKeyboardNavResult,
} from './primitives/use-list-keyboard-nav.js'
export { useArrowItemNavigation } from './primitives/use-arrow-item-navigation.js'
export type {
  ArrowItemNavigationOrientation,
  UseArrowItemNavigationOptions,
  UseArrowItemNavigationResult,
} from './primitives/use-arrow-item-navigation.js'
export {
  Tooltip,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
  TooltipContent,
} from './primitives/Tooltip.js'
export type {
  TooltipProps,
  TooltipProviderProps,
  TooltipContentProps,
} from './primitives/Tooltip.js'
export {
  DropdownMenu,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  DropdownMenuPortal,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  DropdownMenuGroup,
} from './primitives/DropdownMenu.js'
export type {
  DropdownMenuPortalProps,
  DropdownMenuContentProps,
  DropdownMenuItemProps,
  DropdownMenuSeparatorProps,
  DropdownMenuLabelProps,
} from './primitives/DropdownMenu.js'
export { PointDropdownMenu } from './primitives/PointDropdownMenu.js'
export type { PointDropdownMenuProps } from './primitives/PointDropdownMenu.js'
export {
  isEditableContextMenuTarget,
  isKeyboardContextMenuEvent,
  shouldBypassContextMenu,
  resolveKeyboardContextMenuPoint,
  resolveContextMenuPoint,
  useContextMenuTrigger,
} from './primitives/context-menu-model.js'
export type {
  ContextMenuPoint,
  ContextMenuGuardEventLike,
  ResolveContextMenuPointOptions,
  ContextMenuItemTriggerOptions,
  ContextMenuTriggerState,
  UseContextMenuTriggerOptions,
  ContextMenuSurfaceTriggerProps,
  PointDropdownMenuBindingProps,
  UseContextMenuTriggerResult,
} from './primitives/context-menu-model.js'
export {
  AlertDialog,
  AlertDialogPortal,
  AlertDialogOverlay,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogTrigger,
  ConfirmDialog,
} from './primitives/AlertDialog.js'
export type {
  AlertDialogProps,
  AlertDialogPortalProps,
  AlertDialogOverlayProps,
  AlertDialogContentProps,
  AlertDialogTitleProps,
  AlertDialogDescriptionProps,
  AlertDialogActionProps,
  AlertDialogCancelProps,
  AlertDialogTriggerProps,
  ConfirmDialogProps,
} from './primitives/AlertDialog.js'

// ---- Core form, feedback, card, list & layout primitives ----
export { KeepAliveBoundary } from './primitives/KeepAliveBoundary.js'
export type { KeepAliveBoundaryProps } from './primitives/KeepAliveBoundary.js'
export { useKeepAliveBoundary, useKeepAliveCleanup } from './primitives/keep-alive-context.js'
export type { KeepAliveBoundaryHandle } from './primitives/keep-alive-context.js'
export { ViewBoundary } from './primitives/FeedbackPrimitives.js'
export type { ViewBoundaryProps } from './primitives/FeedbackPrimitives.js'
export { StatusLight } from './primitives/StatusLight.js'
export type { StatusLightProps, StatusLightSize } from './primitives/StatusLight.js'
export {
  STATUS_LIGHT_PRIORITY,
  STATUS_LIGHT_TONES,
  normalizeStatusLightTone,
  isKnownStatusLightStatus,
} from './primitives/status-light-model.js'
export type { StatusLightTone } from './primitives/status-light-model.js'
export { Button, IconButton } from './primitives/Button.js'
export type { ButtonProps, ButtonSize, ButtonVariant, IconButtonProps } from './primitives/Button.js'
export { SplitButton } from './primitives/SplitButton.js'
export type { SplitButtonProps, SplitButtonSize, SplitButtonVariant } from './primitives/SplitButton.js'
export { Badge } from './primitives/InlineTags.js'
export type { BadgeProps, BadgeTone } from './primitives/InlineTags.js'
export { ToggleChip, ToggleChipGroup } from './primitives/ToggleChip.js'
export type {
  ToggleChipGroupGap,
  ToggleChipGroupProps,
  ToggleChipProps,
  ToggleChipSize,
} from './primitives/ToggleChip.js'
export { Kbd } from './primitives/InlineTags.js'
export type { KbdProps, KbdSize } from './primitives/InlineTags.js'
export { Stack } from './primitives/LayoutPrimitives.js'
export type { StackAlign, StackDirection, StackGap, StackJustify, StackProps } from './primitives/LayoutPrimitives.js'
export { Input, Textarea } from './primitives/Input.js'
export type { InputProps, InputSize, TextareaProps } from './primitives/Input.js'
export { MarkdownEditor } from './primitives/MarkdownEditor.js'
export type {
  MarkdownEditorHandle,
  MarkdownEditorKeyContext,
  MarkdownEditorMode,
  MarkdownEditorProps,
  MarkdownEditorVariant,
} from './primitives/MarkdownEditor.js'
export { MarkdownFrontmatterCard } from './primitives/MarkdownFrontmatterCard.js'
export type { MarkdownFrontmatterCardProps } from './primitives/MarkdownFrontmatterCard.js'
export {
  extractMarkdownFrontmatter,
  composeMarkdownWithFrontmatter,
} from './primitives/markdown-frontmatter-model.js'
export type {
  ComposeMarkdownWithFrontmatterOptions,
  ExtractedMarkdownFrontmatter,
  MarkdownFrontmatterField,
} from './primitives/markdown-frontmatter-model.js'
export { TemplateSlotBuilderPopover } from './primitives/TemplateSlotInserter.js'
export type { TemplateSlotBuilderPopoverProps } from './primitives/TemplateSlotInserter.js'
export {
  createMarkdownEditorLoader,
  preloadMarkdownEditorRuntime,
} from './primitives/markdown-editor/loader.js'
export {
  MarkdownEditorHostContext,
  useMarkdownEditorHost,
} from './primitives/markdown-editor/host-context.js'
export type {
  MarkdownEditorCodeBlockPreviewProps,
  MarkdownEditorHostContextValue,
} from './primitives/markdown-editor/host-context.js'
export { MarkdownEditorHostProvider } from './primitives/MarkdownEditorHostProvider.js'
export type { MarkdownEditorHostProviderProps } from './primitives/MarkdownEditorHostProvider.js'
export type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  CodeHighlightSpan,
  CodeLanguagePickerRequest,
  GitHubAlertKind,
  HljsTokenKind,
  MarkdownControlAttributes,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownEditorFocusPoint,
  MarkdownEditorFocusPointOptions,
  MarkdownEditorImporter,
  MarkdownEditorLinkContext,
  MarkdownEditorLoader,
  MarkdownEditorResolvedImage,
  MarkdownEditorRuntime,
  MarkdownEditorTableState,
  MarkdownFindMatchState,
  MarkdownFindQuery,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownSetLinkOptions,
  MarkdownTableAlignment,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
} from './primitives/markdown-editor/loader.js'
export { Field, HelperText, ErrorText } from './primitives/Field.js'
export type { ErrorTextProps, FieldLayout, FieldProps, HelperTextProps } from './primitives/Field.js'
export { Card, SelectCard, CardGrid } from './primitives/Card.js'
export type {
  CardGridGap,
  CardGridMinWidth,
  CardGridProps,
  CardProps,
  CardTone,
  CardVariant,
  SelectCardProps,
} from './primitives/Card.js'
export { TriageCard, TriageCardGrid, TriageProjectPill } from './primitives/TriageCard.js'
export type {
  TriageCardGridProps,
  TriageCardProps,
  TriageCardTone,
  TriageProjectPillProps,
} from './primitives/TriageCard.js'
export {
  TRIAGE_CARD_SELECTOR,
  TRIAGE_CARD_TRIGGER_SELECTOR,
  TRIAGE_CARD_ACTION_SELECTOR,
} from './primitives/triage-card-selectors.js'
export { List, ListRow } from './primitives/List.js'
export type { ListDensity, ListProps, ListRowProps, ListRowTone } from './primitives/List.js'
export {
  WorkingSetActionBar,
  WorkingSetControlRow,
  WorkingSetGroupTrigger,
  WorkingSetSection,
  WorkingSetList,
  WorkingSetRow,
} from './primitives/WorkingSet.js'
export type {
  WorkingSetActionBarProps,
  WorkingSetControlRowProps,
  WorkingSetGroupTriggerProps,
  WorkingSetSectionProps,
  WorkingSetListProps,
  WorkingSetListVariant,
  WorkingSetRowProps,
} from './primitives/WorkingSet.js'
export {
  WORKING_SET_SECTION_HEAD_SELECTOR,
  WORKING_SET_SECTION_TOGGLE_SELECTOR,
  WORKING_SET_ROW_SELECTOR,
  WORKING_SET_ROW_TRIGGER_SELECTOR,
  WORKING_SET_ROW_ACTION_SELECTOR,
} from './primitives/working-set-selectors.js'
export { MonoId } from './primitives/InlineTags.js'
export type { MonoIdProps } from './primitives/InlineTags.js'
export { SearchBox } from './primitives/SearchBox.js'
export type { SearchBoxProps, SearchBoxSize, SearchBoxSurface, SearchBoxVariant } from './primitives/SearchBox.js'
export { EmptyState, LoadingState } from './primitives/FeedbackPrimitives.js'
export type { EmptyStateProps, LoadingStateProps } from './primitives/FeedbackPrimitives.js'
// ScreenFrame: host-only pane skeleton shared by <Screen topbar> and the web ScreenHost
// (never part of plugin-facing UI_SHARED_EXPORTS, same as ScreenHostContext).
export { Screen, ScreenFrame, ScreenSection, ScreenToolbar, DataTable, KvGrid } from './primitives.js'
export type {
  ScreenFrameProps,
  ScreenLayout,
  ScreenProps,
  ScreenSectionProps,
  ScreenToolbarProps,
  DataTableProps,
  KvGridProps,
} from './primitives.js'
export { PaneToolbar } from './primitives/PaneToolbar.js'
export type {
  PaneToolbarProps,
  PaneToolbarSurface,
  PaneToolbarBorder,
  PaneToolbarDensity,
} from './primitives/PaneToolbar.js'
export { SelectionAskBar } from './primitives/SelectionAskBar.js'
export type {
  SelectionAskBarProps,
  SelectionAskBarPlacement,
  SelectionAnchorRect,
} from './primitives/SelectionAskBar.js'
export { useSelectionAsk } from './primitives/use-selection-ask.js'
export type {
  SelectionAskExtracted,
  UseSelectionAskOptions,
  UseSelectionAskContainerProps,
  UseSelectionAskResult,
} from './primitives/use-selection-ask.js'
export { MasterDetail, BatchBar } from './primitives/LayoutPrimitives.js'
export type { MasterDetailMobilePane, MasterDetailProps, BatchBarProps } from './primitives/LayoutPrimitives.js'
export { Callout } from './callout.js'
export type { CalloutProps } from './callout.js'
export { DetailDrawer } from './primitives/DetailDrawer.js'
export type { DetailDrawerProps } from './primitives/DetailDrawer.js'
export { DockTray, DockTrayRow } from './primitives/DockTray.js'
export type { DockTrayProps, DockTrayRowProps } from './primitives/DockTray.js'
export { ZoomPanStage } from './primitives/ZoomPanStage.js'
export type {
  ZoomPanAlign,
  ZoomPanControlsLabels,
  ZoomPanOffset,
  ZoomPanSize,
  ZoomPanStageProps,
} from './primitives/ZoomPanStage.js'
export { DiffView } from './primitives/DiffView.js'
export type { DiffViewProps } from './primitives/DiffView.js'
export {
  buildTextDiffHunks,
  computeWordDiffSegments,
  decorateDiffHunks,
} from './primitives/diff-view-model.js'
export type {
  BuildTextDiffHunksOptions,
  DecoratedDiffHunk,
  DecoratedDiffHunkRow,
  DiffHunk,
  DiffHunkRow,
  DiffWordSegment,
  TextDiffHunksResult,
} from './primitives/diff-view-model.js'

// ---- Clipboard, icons & pure formatting ----
export { CopyButton } from './copy-button.js'
export type { CopyButtonProps, CopyOption } from './copy-button.js'
export { copyToClipboard } from './clipboard.js'
export { HelmxIcon } from './icons.js'
export type { HelmxIconName, HelmxIconProps } from './icons.js'
export {
  formatTime,
  formatCompactTimestamp,
  formatDurationMs,
  formatStopwatchMs,
  formatOffsetMs,
  formatBytes,
  resolveConversationTiming,
} from './format.js'
export type { ConversationTimingInput, ConversationTimingSnapshot } from './format.js'
export { normalizeProjectPathKey, formatProjectPathLabel } from './project-path.js'
export { formatShortcutDisplay } from '@helmx/protocol/browser'
export {
  isPinnedOpenClick,
  isSplitOpenClick,
  isSplitOpenKey,
  createNavigableItemHandlers,
} from './primitives/navigation-gestures.js'
export type {
  ClickModifierEventLike,
  SplitKeyEventLike,
  PlatformModifierOptions,
  NavigableItemHandlerOptions,
  NavigableItemHandlers,
} from './primitives/navigation-gestures.js'
export {
  HORIZONTAL_SWIPE_EDGE_GUARD_PX,
  HORIZONTAL_SWIPE_LOCK_DISTANCE_PX,
  HORIZONTAL_SWIPE_DIRECTION_RATIO,
  HORIZONTAL_SWIPE_THRESHOLD_PX,
  HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS,
  HORIZONTAL_SWIPE_MAX_DURATION_MS,
  beginHorizontalSwipe,
  moveHorizontalSwipe,
  endHorizontalSwipe,
  resolveAdjacentSwipeValue,
  hasActiveHorizontalSwipeSelection,
  isHorizontalSwipeExcludedTarget,
} from './primitives/horizontal-swipe-model.js'
export type {
  HorizontalSwipeDirection,
  HorizontalSwipePhase,
  HorizontalSwipeSession,
  BeginHorizontalSwipeInput,
  MoveHorizontalSwipeInput,
  EndHorizontalSwipeInput,
  HorizontalSwipeComputedStyleLike,
  HorizontalSwipeExcludedTargetOptions,
} from './primitives/horizontal-swipe-model.js'
export { useHorizontalSwipe, useTabSwipe } from './primitives/use-horizontal-swipe.js'
export type {
  HorizontalSwipeTarget,
  UseHorizontalSwipeOptions,
  UseTabSwipeOptions,
} from './primitives/use-horizontal-swipe.js'

export {
  TimelineRow,
  TimelineRowAction,
  type TimelineRowProps,
  type TimelineRowDisclosure,
  type TimelineRowNavigation,
  type TimelineRowActionProps,
} from './primitives/TimelineRow.js'
export { ModelBadge, type ModelBadgeProps } from './primitives/InlineTags.js'
export { ExecutionCard, type ExecutionCardProps, type ExecutionCardTone } from './primitives/ExecutionCard.js'
