/**
 * Node detail dialog section slot for `builtin:port-forward` (`NODE_DETAIL_SECTION_SLOT`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import { useMemo, type ReactNode } from 'react'
import './styles.css'
import type { NodeDetailSlotProps } from '@helmx/protocol/browser'
import { Badge, Button, Card, HelmxIcon, List, ListRow, StatusLight } from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { useMappingRows } from './useMappingRows.ts'
import { buildScreenTarget } from './models.ts'
import { PF_COPY as C, pfStatusLabel } from './copy.ts'

export function NodePortForwardsSection(props: NodeDetailSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const nodes = useMemo(() => [{ id: props.nodeId, online: props.isOnline }], [props.nodeId, props.isOnline])
  const { rows: nodeRows } = useMappingRows(nodes, props.nodeId)

  return (
    <Card
      variant="subtle"
      title={<span className="flex-row"><HelmxIcon name="network" size={13} /><span>{t(C.screenTitle)}</span></span>}
      actions={
        <div className="row-actions-group">
          <Button variant="secondary" size="xs" icon="plus" onClick={() => ctx.openScreen(buildScreenTarget({ node: props.nodeId, create: true }))}>
            {t(C.newMapping)}
          </Button>
          <Button size="xs" variant="ghost" icon="external-link" onClick={() => ctx.openScreen(buildScreenTarget({ node: props.nodeId }))}>
            {t(C.nodeSlotManage)}
          </Button>
        </div>
      }
    >
      {nodeRows.length === 0 ? (
        <span className="text-muted">{t(C.nodeSlotEmpty)}</span>
      ) : (
        <List density="compact" label={t(C.screenTitle)}>
          {nodeRows.map((row) => {
            const label = pfStatusLabel(row.statusKind, locale)
            return (
              <ListRow
                key={row.id}
                tone={row.statusKind === 'error' ? 'danger' : row.statusKind === 'waiting_node' ? 'warn' : 'default'}
                title={row.name}
                meta={<span className="mono">{row.listenAddr} → {row.targetAddr}</span>}
                trailing={<Badge tone="neutral" mono>{row.activeConnections > 0 ? String(row.activeConnections) : label}</Badge>}
                status={<StatusLight tone={row.displayTone} label={label} />}
                onSelect={() => ctx.openScreen(buildScreenTarget({ node: props.nodeId, edit: row.id }))}
              />
            )
          })}
        </List>
      )}
    </Card>
  )
}
