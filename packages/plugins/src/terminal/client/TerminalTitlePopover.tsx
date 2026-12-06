/**
 * Clickable topbar title detail popover content for `builtin:terminal`.
 * Matches Helmx Conversation's `.pane-title-popover` kv-grid anatomy 1:1.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { IconButton, StatusLight } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { copyTextPreservingFocus } from './clipboard-links.ts'
import {
  TERMINAL_COPY,
  formatTerminalFullTimestamp,
  resolveTerminalPopoverStatus,
  resolveTerminalStatusPresentation,
  type TerminalListItem,
  type TerminalPreset,
} from './types.ts'

export interface TerminalTitlePopoverProps {
  terminal: TerminalListItem
  presets: readonly TerminalPreset[]
  nodeNames: ReadonlyMap<string, string>
  onRequestRename?: () => void
}

export function TerminalTitlePopover({
  terminal,
  presets,
  nodeNames,
  onRequestRename,
}: TerminalTitlePopoverProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [copiedField, setCopiedField] = useState<'id' | 'cwd' | 'tmux' | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const handleCopyField = useCallback(
    (field: 'id' | 'cwd' | 'tmux', value: string): void => {
      if (!value) return
      void copyTextPreservingFocus(value).then((ok) => {
        if (!ok) return
        setCopiedField(field)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null
          setCopiedField(null)
        }, 1500)
      })
    },
    [],
  )

  const status = resolveTerminalStatusPresentation(terminal, locale)
  const statusDetail = resolveTerminalPopoverStatus(terminal, locale)
  const preset = presets.find((p) => p.id === terminal.presetId)

  const nodeLabel =
    nodeNames.get(terminal.nodeId) ??
    (terminal.nodeId === 'local' ? t(TERMINAL_COPY.localNode) : terminal.nodeId)
  const nodeDisplay =
    nodeLabel !== terminal.nodeId ? `${nodeLabel} (${terminal.nodeId})` : nodeLabel

  const showPaneTitle =
    terminal.paneTitle !== undefined &&
    terminal.paneTitle.trim() !== '' &&
    terminal.paneTitle !== terminal.title
  const showSize =
    typeof terminal.cols === 'number' &&
    terminal.cols > 0 &&
    typeof terminal.rows === 'number' &&
    terminal.rows > 0
  const createdText = terminal.createdAt > 0 ? formatTerminalFullTimestamp(terminal.createdAt) : ''
  const lastActivityText =
    terminal.lastActivityAt !== undefined && terminal.lastActivityAt > 0
      ? formatTerminalFullTimestamp(terminal.lastActivityAt)
      : ''

  return (
    <>
      <div className="pane-title-popover-heading term-title-popover-heading">
        <span className="term-title-popover-heading-text">{terminal.title}</span>
        {onRequestRename ? (
          <IconButton
            variant="ghost"
            size="xs"
            icon="edit-3"
            label={t(TERMINAL_COPY.rename)}
            data-testid="terminal-title-popover-rename"
            onClick={onRequestRename}
          />
        ) : null}
      </div>
      <div className="kv-grid pane-title-popover-meta">
        <span className="kv-key">{t(TERMINAL_COPY.metaStatus)}</span>
        <span
          className={`kv-val term-title-popover-status${statusDetail.isWarn ? ' pane-title-meta-warn' : ''}`}
        >
          {status.tone !== null ? <StatusLight size="sm" tone={status.tone} decorative /> : null}
          <span>{statusDetail.text}</span>
        </span>

        <span className="kv-key">{t(TERMINAL_COPY.metaTerminalId)}</span>
        <span className="kv-val mono term-title-popover-copy-row">
          <span className="term-title-popover-copy-val">{terminal.id}</span>
          <IconButton
            variant="ghost"
            size="xs"
            icon={copiedField === 'id' ? 'check' : 'copy'}
            label={t(TERMINAL_COPY.copyTerminalId)}
            data-testid="terminal-title-popover-copy-id"
            onClick={() => handleCopyField('id', terminal.id)}
          />
        </span>

        <span className="kv-key">{t(TERMINAL_COPY.metaNode)}</span>
        <span className="kv-val mono">
          {nodeDisplay}
          {!terminal.nodeOnline ? (
            <span className="pane-title-meta-warn"> ({t(TERMINAL_COPY.offline)})</span>
          ) : null}
        </span>

        <span className="kv-key">{t(TERMINAL_COPY.metaCwd)}</span>
        <span className="kv-val mono term-title-popover-copy-row">
          <span className="term-title-popover-copy-val">
            {terminal.cwd || t(TERMINAL_COPY.metaCwdNotSet)}
          </span>
          {terminal.cwd ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon={copiedField === 'cwd' ? 'check' : 'copy'}
              label={t(TERMINAL_COPY.copyCwd)}
              data-testid="terminal-title-popover-copy-cwd"
              onClick={() => handleCopyField('cwd', terminal.cwd)}
            />
          ) : null}
        </span>

        <span className="kv-key">{t(TERMINAL_COPY.metaPreset)}</span>
        <span className="kv-val">{preset?.name ?? terminal.presetId}</span>

        {terminal.model ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaModel)}</span>
            <span className="kv-val mono">{terminal.model}</span>
          </>
        ) : null}

        {terminal.foregroundCommand ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaForeground)}</span>
            <span className="kv-val mono">{terminal.foregroundCommand}</span>
          </>
        ) : null}

        {showPaneTitle ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaPaneTitle)}</span>
            <span className="kv-val">{terminal.paneTitle}</span>
          </>
        ) : null}

        {showSize ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaSize)}</span>
            <span className="kv-val mono tabular-nums">
              {terminal.cols} × {terminal.rows}
            </span>
          </>
        ) : null}

        {terminal.tmuxSessionName ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaTmuxSession)}</span>
            <span className="kv-val mono term-title-popover-copy-row">
              <span className="term-title-popover-copy-val">{terminal.tmuxSessionName}</span>
              <IconButton
                variant="ghost"
                size="xs"
                icon={copiedField === 'tmux' ? 'check' : 'copy'}
                label={t(TERMINAL_COPY.copyTmuxSession)}
                data-testid="terminal-title-popover-copy-tmux"
                onClick={() => handleCopyField('tmux', terminal.tmuxSessionName!)}
              />
            </span>
          </>
        ) : null}

        {terminal.attachedClients > 0 ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaClients)}</span>
            <span className="kv-val mono tabular-nums">{terminal.attachedClients}</span>
          </>
        ) : null}

        {terminal.conversationId !== undefined ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaConversation)}</span>
            <span className="kv-val mono">#{terminal.conversationId}</span>
          </>
        ) : null}

        {createdText !== '' ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaCreatedAt)}</span>
            <span className="kv-val mono tabular-nums">{createdText}</span>
          </>
        ) : null}

        {lastActivityText !== '' ? (
          <>
            <span className="kv-key">{t(TERMINAL_COPY.metaLastActivity)}</span>
            <span className="kv-val mono tabular-nums">{lastActivityText}</span>
          </>
        ) : null}
      </div>
    </>
  )
}
