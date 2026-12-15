/**
 * Clickable topbar title detail popover content for `builtin:terminal`.
 * Matches Helmx Conversation's `.pane-title-popover` kv-grid anatomy 1:1.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { Fragment, type ReactNode } from 'react'
import { IconButton, StatusLight } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { useCopyFeedback } from './live-docs.ts'
import {
  TERMINAL_COPY, formatTerminalFullTimestamp, resolveTerminalPopoverStatus, resolveTerminalStatusPresentation,
  type TerminalListItem, type TerminalPreset,
} from './types.ts'

export interface TerminalTitlePopoverProps {
  terminal: TerminalListItem
  presets: readonly TerminalPreset[]
  nodeNames: ReadonlyMap<string, string>
  onRequestRename?: () => void
}

interface PopoverRow {
  key: string
  label: string
  value: ReactNode
}

export function TerminalTitlePopover({ terminal, presets, nodeNames, onRequestRename }: TerminalTitlePopoverProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const { copiedKey, copy } = useCopyFeedback<'id' | 'cwd' | 'tmux'>(1500)

  const status = resolveTerminalStatusPresentation(terminal, locale)
  const statusDetail = resolveTerminalPopoverStatus(terminal, locale)
  const preset = presets.find((p) => p.id === terminal.presetId)
  const nodeLabel = nodeNames.get(terminal.nodeId) ?? (terminal.nodeId === 'local' ? t(TERMINAL_COPY.localNode) : terminal.nodeId)
  const nodeDisplay = nodeLabel !== terminal.nodeId ? `${nodeLabel} (${terminal.nodeId})` : nodeLabel
  const createdText = terminal.createdAt > 0 ? formatTerminalFullTimestamp(terminal.createdAt) : ''
  const lastActivityText = terminal.lastActivityAt && terminal.lastActivityAt > 0 ? formatTerminalFullTimestamp(terminal.lastActivityAt) : ''

  const copyRow = (field: 'id' | 'cwd' | 'tmux', display: string, copyVal: string, label: string): ReactNode => (
    <span className="kv-val mono term-title-popover-copy-row">
      <span className="term-title-popover-copy-val">{display}</span>
      {copyVal ? (
        <IconButton
          variant="ghost" size="xs" icon={copiedKey === field ? 'check' : 'copy'} label={label}
          data-testid={`terminal-title-popover-copy-${field}`} onClick={() => void copy(field, copyVal)}
        />
      ) : null}
    </span>
  )

  const textVal = (text: ReactNode, cls = ''): ReactNode => <span className={`kv-val${cls ? ` ${cls}` : ''}`}>{text}</span>

  const rows: Array<PopoverRow | null> = [
    {
      key: 'status',
      label: t(TERMINAL_COPY.metaStatus),
      value: (
        <span className={`kv-val term-title-popover-status${statusDetail.isWarn ? ' pane-title-meta-warn' : ''}`}>
          {status.tone !== null ? <StatusLight size="sm" tone={status.tone} decorative /> : null}
          <span>{statusDetail.text}</span>
        </span>
      ),
    },
    { key: 'id', label: t(TERMINAL_COPY.metaTerminalId), value: copyRow('id', terminal.id, terminal.id, t(TERMINAL_COPY.copyTerminalId)) },
    {
      key: 'node',
      label: t(TERMINAL_COPY.metaNode),
      value: textVal(
        <>{nodeDisplay}{!terminal.nodeOnline ? <span className="pane-title-meta-warn"> ({t(TERMINAL_COPY.offline)})</span> : null}</>,
        'mono',
      ),
    },
    { key: 'cwd', label: t(TERMINAL_COPY.metaCwd), value: copyRow('cwd', terminal.cwd || t(TERMINAL_COPY.metaCwdNotSet), terminal.cwd, t(TERMINAL_COPY.copyCwd)) },
    { key: 'preset', label: t(TERMINAL_COPY.metaPreset), value: textVal(preset?.name ?? terminal.presetId) },
    terminal.model ? { key: 'model', label: t(TERMINAL_COPY.metaModel), value: textVal(terminal.model, 'mono') } : null,
    terminal.foregroundCommand ? { key: 'fg', label: t(TERMINAL_COPY.metaForeground), value: textVal(terminal.foregroundCommand, 'mono') } : null,
    terminal.paneTitle?.trim() && terminal.paneTitle !== terminal.title ? { key: 'pane', label: t(TERMINAL_COPY.metaPaneTitle), value: textVal(terminal.paneTitle) } : null,
    typeof terminal.cols === 'number' && terminal.cols > 0 && typeof terminal.rows === 'number' && terminal.rows > 0
      ? { key: 'size', label: t(TERMINAL_COPY.metaSize), value: textVal(`${terminal.cols} × ${terminal.rows}`, 'mono tabular-nums') }
      : null,
    terminal.tmuxSessionName
      ? { key: 'tmux', label: t(TERMINAL_COPY.metaTmuxSession), value: copyRow('tmux', terminal.tmuxSessionName, terminal.tmuxSessionName, t(TERMINAL_COPY.copyTmuxSession)) }
      : null,
    terminal.attachedClients > 0 ? { key: 'clients', label: t(TERMINAL_COPY.metaClients), value: textVal(terminal.attachedClients, 'mono tabular-nums') } : null,
    terminal.conversationId !== undefined ? { key: 'conv', label: t(TERMINAL_COPY.metaConversation), value: textVal(`#${terminal.conversationId}`, 'mono') } : null,
    createdText ? { key: 'created', label: t(TERMINAL_COPY.metaCreatedAt), value: textVal(createdText, 'mono tabular-nums') } : null,
    lastActivityText ? { key: 'last', label: t(TERMINAL_COPY.metaLastActivity), value: textVal(lastActivityText, 'mono tabular-nums') } : null,
  ]

  return (
    <>
      <div className="pane-title-popover-heading term-title-popover-heading">
        <span className="term-title-popover-heading-text">{terminal.title}</span>
        {onRequestRename ? (
          <IconButton
            variant="ghost" size="xs" icon="edit-3" label={t(TERMINAL_COPY.rename)}
            data-testid="terminal-title-popover-rename" onClick={onRequestRename}
          />
        ) : null}
      </div>
      <div className="kv-grid pane-title-popover-meta">
        {rows.map((row) => row && <Fragment key={row.key}><span className="kv-key">{row.label}</span>{row.value}</Fragment>)}
      </div>
    </>
  )
}
