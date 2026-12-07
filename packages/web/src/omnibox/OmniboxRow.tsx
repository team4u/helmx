import { Fragment, type MouseEvent } from 'react'
import { Badge, Button, HelmxIcon, IconButton, Kbd, StatusLight, formatShortcutDisplay } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { hasConversationStatusLight } from '../shell/background-activity-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { resolveSnippetHighlightSegments, resolveTitleHighlightSegments } from './matcher.js'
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
  optionId: string
  searchText: string
  navRowTitle: string
  background: ConversationBackgroundIndex
  t: WebMessageTranslator
  onExecute: (item: OmniboxItem, options?: { forceSplit?: boolean; secondary?: boolean }) => void
  onCloseTab?: (tabKey: string) => void
  onHover: (rowId: string, clientX: number, clientY: number, fromMove: boolean) => void
}

export function OmniboxRow({
  item,
  idx,
  isSelected,
  optionId,
  searchText,
  navRowTitle,
  background,
  t,
  onExecute,
  onCloseTab,
  onHover,
}: OmniboxRowProps) {
  const isNavigable =
    item.intent.type === 'navigate' ||
    item.intent.type === 'activate-tab' ||
    item.intent.type === 'reopen-closed-tab'
  const hasSubtitle = item.subtitle !== undefined && item.subtitle !== ''
  const hasBreadcrumb = item.breadcrumb !== undefined && item.breadcrumb.length > 0
  const isMessage = item.kind === 'message'
  const leadingIcon =
    item.icon ?? (item.conv !== undefined || isMessage ? 'message-square' : 'arrow-right')
  const convBackground = item.conv !== undefined ? background.get(item.conv.id) : undefined
  const hasConvStatusLight =
    item.conv !== undefined &&
    hasConversationStatusLight({ conv: item.conv, background: convBackground })
  const hasTabStatusLight = !hasConvStatusLight && item.workspaceTabStatusTone !== undefined
  const hasTabDirtyDot = !hasConvStatusLight && !hasTabStatusLight && item.workspaceTabDirty === true
  const canCloseTab =
    item.workspaceTabClosable === true &&
    item.workspaceTabKey !== undefined &&
    onCloseTab !== undefined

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

  const handlePrimaryClick = (e: MouseEvent<HTMLDivElement>) => {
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
      title={rowTitle}
      className={`nav-item omnibox-row${hasSubtitle ? ' palette-hit-row omnibox-row-multiline' : ''}${isSelected ? ' nav-item-active' : ''}`}
      onClick={handlePrimaryClick}
      onMouseEnter={(e) => onHover(item.id, e.clientX, e.clientY, false)}
      onMouseMove={(e) => onHover(item.id, e.clientX, e.clientY, true)}
    >
      <span className="nav-item-main">
        <HelmxIcon name={leadingIcon} size={14} />
        <span className="palette-hit-content">
          <span className="omnibox-row-title-line">
            <span
              className={`nav-item-label${item.workspaceTabPreview === true ? ' omnibox-tab-preview' : ''}`}
              title={item.title}
            >
              <HighlightedText segments={titleSegments} />
            </span>
            {hasBreadcrumb && (
              <span className="omnibox-breadcrumb">{item.breadcrumb!.join(' / ')}</span>
            )}
          </span>
          {hasSubtitle && (
            <span className={isMessage ? 'mono selectable palette-hit-snippet' : 'omnibox-subtitle'}>
              {isMessage ? <HighlightedText segments={snippetSegments} /> : item.subtitle}
            </span>
          )}
        </span>
      </span>

      {(item.statusBadge !== undefined ||
        item.metaText !== undefined ||
        hasConvStatusLight ||
        hasTabStatusLight ||
        hasTabDirtyDot ||
        item.shortcut !== undefined ||
        item.secondaryAction !== undefined ||
        canCloseTab) && (
        <span className="nav-item-meta omnibox-row-meta">
          {item.statusBadge !== undefined && (
            <Badge tone={item.statusBadge.tone ?? 'neutral'}>{item.statusBadge.label}</Badge>
          )}
          {item.metaText !== undefined && (
            <span className="mono tabular-nums">{item.metaText}</span>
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
        </span>
      )}
    </div>
  )
}
