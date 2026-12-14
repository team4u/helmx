import { Fragment, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Input,
  Kbd,
  StatusLight,
  formatShortcutDisplay,
} from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isImeComposing } from '../lib/ime.js'
import { hasConversationStatusLight } from '../shell/background-activity-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { canPreviewOmniboxItem, canSplitOmniboxItem, resolveOmniboxItemDismissAction } from './item-helpers.js'
import {
  resolveSnippetHighlightSegments,
  resolveSubtitleHighlightSegments,
  resolveTitleHighlightSegments,
} from './matcher.js'
import type { HighlightSegment, OmniboxItem } from './types.js'

function HighlightedText({ segments }: { segments: ReadonlyArray<HighlightSegment> }) {
  return (
    <>
      {segments.map((segment, idx) =>
        segment.highlighted ? (
          <mark key={idx} className="palette-highlight">
            {segment.text}
          </mark>
        ) : (
          <Fragment key={idx}>{segment.text}</Fragment>
        ),
      )}
    </>
  )
}

export interface OmniboxRowProps {
  item: OmniboxItem
  idx: number
  isSelected: boolean
  isRenaming?: boolean
  optionId: string
  searchText: string
  navRowTitle: string
  background: ConversationBackgroundIndex
  t: WebMessageTranslator
  onExecute: (item: OmniboxItem, options?: { forceSplit?: boolean; secondary?: boolean }) => void
  onCloseTab?: (tabKey: string) => void
  onPreviewItem?: (item: OmniboxItem) => void
  onStartRename?: (item: OmniboxItem) => void
  onCommitRename?: (item: OmniboxItem, nextTitle: string) => Promise<boolean> | boolean
  onCancelRename?: () => void
  onToggleArchive?: (item: OmniboxItem) => void
  onCopyText?: (text: string) => void
  onDismissIndicator?: (item: OmniboxItem) => void
  onHover: (rowId: string, clientX: number, clientY: number, fromMove: boolean) => void
}

export function OmniboxRow({
  item,
  idx,
  isSelected,
  isRenaming = false,
  optionId,
  searchText,
  navRowTitle,
  background,
  t,
  onExecute,
  onCloseTab,
  onPreviewItem,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleArchive,
  onCopyText,
  onDismissIndicator,
  onHover,
}: OmniboxRowProps) {
  const [renameDraft, setRenameDraft] = useState('')
  const [renameSubmitting, setRenameSubmitting] = useState(false)
  const renameInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!isRenaming) return
    setRenameDraft(item.conv?.title ?? item.title)
    setRenameSubmitting(false)
    const timer = setTimeout(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [isRenaming, item.conv?.title, item.title])

  const isNavigable =
    item.intent.type === 'navigate' ||
    item.intent.type === 'activate-tab' ||
    item.intent.type === 'reopen-closed-tab' ||
    item.intent.type === 'workspace-file'
  const hasSubtitle = item.subtitle !== undefined && item.subtitle !== ''
  const hasBreadcrumb = item.breadcrumb !== undefined && item.breadcrumb.length > 0
  const isMessage = item.kind === 'message'
  const leadingIcon =
    item.icon ?? (item.conv !== undefined || isMessage ? 'message-square' : 'arrow-right')
  const convBackground = item.conv !== undefined ? background.get(item.conv.id) : undefined
  const hasActivityStatusLight = item.activity !== undefined
  const hasConvStatusLight =
    !hasActivityStatusLight &&
    item.conv !== undefined &&
    hasConversationStatusLight({ conv: item.conv, background: convBackground })
  const hasTabStatusLight =
    !hasActivityStatusLight && !hasConvStatusLight && item.workspaceTabStatusTone !== undefined
  const hasTabDirtyDot =
    !hasActivityStatusLight && !hasConvStatusLight && !hasTabStatusLight && item.workspaceTabDirty === true
  const canCloseTab =
    item.workspaceTabClosable === true &&
    item.workspaceTabKey !== undefined &&
    onCloseTab !== undefined
  const canSplit = canSplitOmniboxItem(item)
  const canPreview = onPreviewItem !== undefined && canPreviewOmniboxItem(item)
  const canRename = item.conv !== undefined && onStartRename !== undefined
  const canArchive =
    item.conv !== undefined &&
    isConversationArchivable(item.conv) &&
    onToggleArchive !== undefined
  const archived = item.conv !== undefined && isConversationArchived(item.conv)
  const fileCopyPath = item.intent.type === 'workspace-file' ? item.intent.path : undefined
  const canCopyPath = fileCopyPath !== undefined && onCopyText !== undefined
  const dismissAction = onDismissIndicator !== undefined ? resolveOmniboxItemDismissAction(item) : null
  const hasQuickMenu =
    !isRenaming &&
    (canPreview || canSplit || dismissAction !== null || canRename || canArchive || canCopyPath)

  const rowTitle =
    isNavigable && item.secondaryAction !== undefined
      ? t('modals.omnibox.navRowTitleWithSecondary', {
          modEnter: formatModShortcut('Enter'),
          altEnter: formatShortcutDisplay('Alt+Enter'),
          secondary: item.secondaryAction.label,
        })
      : isNavigable
        ? navRowTitle
        : undefined

  const titleSegments = resolveTitleHighlightSegments(item.title, item.titleHighlights, searchText)
  const snippetSegments =
    isMessage && hasSubtitle
      ? resolveSnippetHighlightSegments(item.subtitle!, item.snippetHighlights, searchText)
      : []
  const subtitleSegments =
    !isMessage && hasSubtitle
      ? resolveSubtitleHighlightSegments(item.subtitle!, item.subtitleHighlights, searchText)
      : []
  const breadcrumbText = hasBreadcrumb ? item.breadcrumb!.join(' / ') : ''
  const breadcrumbSegments =
    hasBreadcrumb && searchText.trim() !== ''
      ? resolveSubtitleHighlightSegments(breadcrumbText, undefined, searchText)
      : null

  const handlePrimaryClick = (e: MouseEvent<HTMLDivElement>) => {
    if (isRenaming) return
    const forceSplit = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
    onExecute(item, { forceSplit })
  }

  const handleSecondaryClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    const forceSplit = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
    onExecute(item, { forceSplit, secondary: true })
  }

  const handleCloseTabClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    if (item.workspaceTabKey !== undefined) {
      onCloseTab?.(item.workspaceTabKey)
    }
  }

  const submitRename = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (renameSubmitting || onCommitRename === undefined) return
    const trimmed = renameDraft.trim()
    if (trimmed === '') {
      onCancelRename?.()
      return
    }
    setRenameSubmitting(true)
    try {
      await onCommitRename(item, trimmed)
    } finally {
      setRenameSubmitting(false)
    }
  }

  const handleRenameKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancelRename?.()
      return
    }
    if (
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight' ||
      e.key === 'Home' ||
      e.key === 'End' ||
      e.key === 'Tab' ||
      e.key === 'Enter'
    ) {
      e.stopPropagation()
    }
  }

  return (
    <div
      id={optionId}
      role="option"
      tabIndex={-1}
      aria-selected={isSelected}
      data-idx={idx}
      data-omnibox-id={item.id}
      data-omnibox-kind={item.kind}
      data-workspace-tab-key={item.workspaceTabKey}
      title={isRenaming ? undefined : rowTitle}
      className={`nav-item omnibox-row${hasSubtitle ? ' palette-hit-row omnibox-row-multiline' : ''}${isSelected ? ' nav-item-active' : ''}${isRenaming ? ' is-renaming' : ''}`}
      onClick={handlePrimaryClick}
      onMouseEnter={(e) => onHover(item.id, e.clientX, e.clientY, false)}
      onMouseMove={(e) => onHover(item.id, e.clientX, e.clientY, true)}
    >
      <span className="nav-item-main">
        <HelmxIcon name={leadingIcon} size={14} />
        {isRenaming ? (
          <form
            className="omnibox-rename-form"
            onSubmit={(e) => {
              void submitRename(e)
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <Input
              ref={renameInputRef}
              size="sm"
              className="omnibox-rename-input"
              aria-label={t('modals.omnibox.action.rename')}
              placeholder={t('modals.omnibox.action.renamePlaceholder')}
              value={renameDraft}
              disabled={renameSubmitting}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={handleRenameKeyDown}
            />
            <IconButton
              type="submit"
              icon="check"
              size="xs"
              variant="primary"
              disabled={renameSubmitting || renameDraft.trim() === ''}
              label={t('modals.omnibox.action.renameSave')}
              title={t('modals.omnibox.action.renameSave')}
            />
            <IconButton
              type="button"
              icon="x"
              size="xs"
              variant="ghost"
              disabled={renameSubmitting}
              label={t('modals.omnibox.action.renameCancel')}
              title={t('modals.omnibox.action.renameCancel')}
              onClick={() => onCancelRename?.()}
            />
          </form>
        ) : (
          <span className="palette-hit-content">
            <span className="omnibox-row-title-line">
              <span
                className={`nav-item-label${item.workspaceTabPreview === true ? ' omnibox-tab-preview' : ''}`}
                title={item.title}
              >
                <HighlightedText segments={titleSegments} />
              </span>
              {hasBreadcrumb && (
                <span className="omnibox-breadcrumb">
                  {breadcrumbSegments !== null ? (
                    <HighlightedText segments={breadcrumbSegments} />
                  ) : (
                    breadcrumbText
                  )}
                </span>
              )}
            </span>
            {hasSubtitle && (
              <span className={isMessage ? 'mono selectable palette-hit-snippet' : 'omnibox-subtitle'}>
                {isMessage ? (
                  <HighlightedText segments={snippetSegments} />
                ) : (
                  <HighlightedText segments={subtitleSegments} />
                )}
              </span>
            )}
          </span>
        )}
      </span>

      <span className="nav-item-meta omnibox-row-meta">
        {item.statusBadge !== undefined && (
          <Badge tone={item.statusBadge.tone ?? 'neutral'}>{item.statusBadge.label}</Badge>
        )}
        {item.metaText !== undefined && (
          <span className="mono tabular-nums">{item.metaText}</span>
        )}
        {item.shortcut !== undefined && <Kbd desktopOnly>{item.shortcut}</Kbd>}
        {item.secondaryAction !== undefined && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="omnibox-secondary-btn"
            icon={
              item.secondaryAction.icon !== undefined ? (
                <HelmxIcon name={item.secondaryAction.icon} size={12} />
              ) : undefined
            }
            title={`${item.secondaryAction.label} (${formatShortcutDisplay('Alt+Enter')})`}
            aria-label={item.secondaryAction.label}
            onClick={handleSecondaryClick}
          >
            {item.secondaryAction.label}
          </Button>
        )}
        {canCloseTab && (
          <IconButton
            icon="x"
            size="xs"
            variant="ghost"
            className="omnibox-close-tab-btn"
            data-omnibox-close-tab={item.workspaceTabKey}
            label={t('modals.omnibox.closeTabAria', { label: item.title })}
            title={`${t('shell.tabs.close')} (${formatShortcutDisplay('Alt+W')})`}
            onClick={handleCloseTabClick}
          />
        )}
        {hasQuickMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                icon="more"
                size="xs"
                variant="ghost"
                className="omnibox-row-more-btn"
                data-omnibox-row-more={item.id}
                label={t('modals.omnibox.action.moreActions', { label: item.title })}
                title={t('modals.omnibox.action.moreActions', { label: item.title })}
                onClick={(e) => e.stopPropagation()}
              />
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent
                className="pane-more-popover"
                align="end"
                sideOffset={4}
                onClick={(e) => e.stopPropagation()}
              >
                {canPreview && (
                  <DropdownMenuItem
                    icon="eye"
                    shortcut={formatShortcutDisplay('Alt+P')}
                    onSelect={() => onPreviewItem?.(item)}
                  >
                    {t('modals.omnibox.action.preview')}
                  </DropdownMenuItem>
                )}
                {canSplit && (
                  <DropdownMenuItem
                    icon="columns"
                    shortcut={formatModShortcut('Enter')}
                    onSelect={() => onExecute(item, { forceSplit: true })}
                  >
                    {t('modals.omnibox.action.openSplit')}
                  </DropdownMenuItem>
                )}
                {item.secondaryAction !== undefined && (
                  <DropdownMenuItem
                    icon={item.secondaryAction.icon ?? 'arrow-right'}
                    shortcut={formatShortcutDisplay('Alt+Enter')}
                    onSelect={() => onExecute(item, { secondary: true })}
                  >
                    {item.secondaryAction.label}
                  </DropdownMenuItem>
                )}
                {canCopyPath && (
                  <DropdownMenuItem
                    icon="copy"
                    onSelect={() => onCopyText?.(fileCopyPath)}
                  >
                    {t('modals.omnibox.action.copyPath')}
                  </DropdownMenuItem>
                )}
                {(canRename || canArchive || canCloseTab) && (
                  <DropdownMenuSeparator className="popover-separator" />
                )}
                {dismissAction !== null && (
                  <DropdownMenuItem
                    icon="check"
                    shortcut={formatShortcutDisplay('Alt+M')}
                    onSelect={() => onDismissIndicator?.(item)}
                  >
                    {t(dismissAction.labelKey)}
                  </DropdownMenuItem>
                )}
                {canRename && (
                  <DropdownMenuItem
                    icon="edit"
                    shortcut={formatShortcutDisplay('Alt+R')}
                    onSelect={() => onStartRename?.(item)}
                  >
                    {t('modals.omnibox.action.rename')}
                  </DropdownMenuItem>
                )}
                {canArchive && (
                  <DropdownMenuItem
                    icon={archived ? 'rotate-ccw' : 'archive'}
                    onSelect={() => onToggleArchive?.(item)}
                  >
                    {archived ? t('modals.omnibox.action.restore') : t('modals.omnibox.action.archive')}
                  </DropdownMenuItem>
                )}
                {canCloseTab && (
                  <DropdownMenuItem
                    icon="x"
                    shortcut={formatShortcutDisplay('Alt+W')}
                    onSelect={() => onCloseTab?.(item.workspaceTabKey!)}
                  >
                    {t('shell.tabs.close')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenu>
        )}
        <span className="omnibox-status-slot">
          {hasActivityStatusLight && item.activity !== undefined && (
            <StatusLight
              tone={item.activity.statusTone}
              size="sm"
              decorative
              title={item.activity.statusLabel}
            />
          )}
          {hasConvStatusLight && item.conv !== undefined && (
            <ConversationStatusLight conv={item.conv} background={convBackground} />
          )}
          {hasTabStatusLight && item.workspaceTabStatusTone !== undefined && (
            <StatusLight
              tone={item.workspaceTabStatusTone}
              size="sm"
              decorative
              title={item.workspaceTabStatusLabel}
            />
          )}
          {hasTabDirtyDot && (
            <span className="omnibox-tab-dirty-dot" aria-hidden="true" />
          )}
        </span>
      </span>
    </div>
  )
}
