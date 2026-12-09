/**
 * Roster list of configured ACP agents (`AcpAgentList`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { ReactNode } from 'react'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  IconButton,
  List,
  ListRow,
  Stack,
  StatusLight,
  Switch,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  ACP_AGENT_PRESETS,
  type AcpAgentPresetId,
  type AcpAgentRow,
} from './models.ts'
import {
  ACP_ADD_AGENT,
  ACP_APPROVAL_ASK,
  ACP_APPROVAL_AUTO,
  ACP_DELETE,
  ACP_EMPTY_HINT,
  ACP_EMPTY_TITLE,
  ACP_FILTER_EMPTY,
  ACP_RESET_FILTERS,
  ACP_TITLE,
} from './copy.ts'

export interface AcpAgentListProps {
  rows: ReadonlyArray<AcpAgentRow>
  hasAgents: boolean
  editingId: string | undefined
  busy: boolean
  onSelect: (agentId: string) => void
  onToggleEnabled: (row: AcpAgentRow, nextEnabled: boolean) => void
  onRequestDelete: (row: AcpAgentRow) => void
  onCreate: (presetId?: AcpAgentPresetId) => void
  onResetFilters: () => void
}

export function AcpAgentList({
  rows,
  hasAgents,
  editingId,
  busy,
  onSelect,
  onToggleEnabled,
  onRequestDelete,
  onCreate,
  onResetFilters,
}: AcpAgentListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  if (!hasAgents) {
    const featuredPresets = ACP_AGENT_PRESETS.filter((p) => p.featured)
    return (
      <EmptyState
        prominent
        icon="cpu"
        title={t(ACP_EMPTY_TITLE)}
        hint={t(ACP_EMPTY_HINT)}
        hintSubtle
        action={
          <div className="acp-empty-actions">
            <Button variant="primary" size="sm" icon="plus" onClick={() => onCreate()}>
              {t(ACP_ADD_AGENT)}
            </Button>
            {featuredPresets.map((preset) => (
              <Button
                key={preset.presetId}
                variant="secondary"
                size="sm"
                onClick={() => onCreate(preset.presetId)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        }
      />
    )
  }

  if (rows.length === 0) {
    return (
      <EmptyState
        prominent
        icon="search"
        title={t(ACP_FILTER_EMPTY)}
        action={
          <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onResetFilters}>
            {t(ACP_RESET_FILTERS)}
          </Button>
        }
      />
    )
  }

  return (
    <List label={t(ACP_TITLE)}>
      {rows.map((row) => {
        const modelsText =
          locale === 'zh-CN'
            ? `${row.selectedModels.length} 个已开放模型`
            : `${row.selectedModels.length} models`
        const procText =
          locale === 'zh-CN'
            ? `在途 ${row.activeExecutions} / 空闲 ${row.warmIdleProcesses}`
            : `active ${row.activeExecutions} / idle ${row.warmIdleProcesses}`
        const statusLabel = !row.enabled
          ? (locale === 'zh-CN' ? '已停用' : 'Disabled')
          : row.activeExecutions > 0
            ? (locale === 'zh-CN' ? '执行中' : 'Active')
            : row.selectedModels.length === 0
              ? (locale === 'zh-CN' ? '未选模型' : 'No models')
              : (locale === 'zh-CN' ? '就绪' : 'Ready')

        return (
          <ListRow
            key={row.id}
            data-agent-id={row.id}
            className={row.enabled ? undefined : 'acp-row-disabled'}
            selected={editingId === row.id}
            title={row.name}
            meta={
              <span className="acp-meta-strip">
                <code className="mono">{`acp:${row.id}`}</code>
                <span className="acp-meta-strip">
                  <HelmxIcon name={row.defaultNodeId === 'local' ? 'laptop' : 'server'} size={11} />
                  <span className="mono">{row.defaultNodeId}</span>
                </span>
                {row.defaultCwd && (
                  <span className="acp-meta-strip">
                    <HelmxIcon name="folder" size={11} />
                    <span className="mono">{row.defaultCwd}</span>
                  </span>
                )}
                <span className="tabular-nums">{modelsText}</span>
                <Badge tone={row.approvalMode === 'ask' ? 'warn' : 'neutral'}>
                  {t(row.approvalMode === 'ask' ? ACP_APPROVAL_ASK : ACP_APPROVAL_AUTO)}
                </Badge>
              </span>
            }
            trailing={
              <Stack direction="horizontal" align="center" gap="sm">
                <span className="tabular-nums acp-meta-strip">{procText}</span>
                <Switch
                  checked={row.enabled}
                  disabled={busy}
                  aria-label={`Toggle ${row.name}`}
                  onChange={(checked) => onToggleEnabled(row, checked)}
                />
              </Stack>
            }
            status={<StatusLight tone={row.statusTone} label={statusLabel} />}
            actions={
              <IconButton
                className="acp-row-delete-btn"
                variant="ghost"
                size="xs"
                icon="trash-2"
                label={t(ACP_DELETE)}
                disabled={busy || row.activeExecutions > 0}
                onClick={() => onRequestDelete(row)}
              />
            }
            onSelect={() => onSelect(row.id)}
          />
        )
      })}
    </List>
  )
}
