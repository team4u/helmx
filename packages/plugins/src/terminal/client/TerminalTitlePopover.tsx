/**
 * Clickable topbar title detail popover content for `builtin:terminal`.
 * Matches Helmx Conversation's `.pane-title-popover` kv-grid anatomy 1:1.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import { StatusLight } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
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
}

export function TerminalTitlePopover({
  terminal,
  presets,
  nodeNames,
}: TerminalTitlePopoverProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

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
      <div className="pane-title-popover-heading">{terminal.title}</div>
      <div className="kv-grid pane-title-popover-meta">
        <span className="kv-key">{t(TERMINAL_COPY.metaStatus)}</span>
        <span
          className={`kv-val term-title-popover-status${statusDetail.isWarn ? ' pane-title-meta-warn' : ''}`}
        >
          {status.tone !== null ? <StatusLight size="sm" tone={status.tone} decorative /> : null}
          <span>{statusDetail.text}</span>
        </span>

        <span className="kv-key">{t(TERMINAL_COPY.metaTerminalId)}</span>
        <span className="kv-val mono">{terminal.id}</span>

        <span className="kv-key">{t(TERMINAL_COPY.metaNode)}</span>
        <span className="kv-val mono">
          {nodeDisplay}
          {!terminal.nodeOnline ? (
            <span className="pane-title-meta-warn"> ({t(TERMINAL_COPY.offline)})</span>
          ) : null}
        </span>

        <span className="kv-key">{t(TERMINAL_COPY.metaCwd)}</span>
        <span className="kv-val mono">{terminal.cwd || t(TERMINAL_COPY.metaCwdNotSet)}</span>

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
            <span className="kv-val mono">{terminal.tmuxSessionName}</span>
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
