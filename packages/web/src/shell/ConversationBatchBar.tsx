import { useMemo, type ReactNode } from 'react'
import { Button } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { BatchActionBar } from '../ui/BatchActionBar.js'
import { DeleteImpactSummary } from './DeleteImpactSummary.js'
import type { UseBulkArchiveResult } from './use-bulk-archive.js'

export function BatchArchiveButton({ batch, restore = false, busy }: { batch: UseBulkArchiveResult; restore?: boolean; busy?: boolean }): ReactNode {
  const { t } = useWebLocale()
  const count = batch.effectiveArchivableSelectedIds.length
  return (
    <Button size="sm" pending={batch.archiving} disabled={count === 0 || batch.deleting || busy} onClick={() => void batch.executeBatchArchive()}>
      {restore
        ? batch.archiving
          ? t('shell.archived.restoring')
          : t('shell.archived.restoreCount', { count })
        : batch.archiving
          ? t('shell.agents.archiving')
          : t('shell.agents.archiveCount', { count })}
    </Button>
  )
}

export function ConversationBatchBar({
  batch,
  className,
  busy,
  canSelectMore = false,
  knownDescendantCount,
  extraActions,
  restore = false,
}: {
  batch: UseBulkArchiveResult
  className?: string
  busy?: boolean
  canSelectMore?: boolean
  knownDescendantCount?: number
  extraActions?: ReactNode
  restore?: boolean
}): ReactNode {
  const selectedIdList = useMemo(() => Array.from(batch.selectedIds), [batch.selectedIds])
  return (
    <BatchActionBar
      className={className}
      selectedCount={batch.selectedIds.size}
      selectableCount={Math.max(batch.selectableIds.length, Number(canSelectMore))}
      isAllSelected={batch.isAllSelected}
      deleting={batch.deleting}
      deleteDisabled={batch.deleteDisabled}
      busy={busy || batch.archiving}
      onExit={batch.exitBatchMode}
      onToggleSelectAll={batch.toggleSelectAll}
      extraActions={<>{extraActions}<BatchArchiveButton batch={batch} restore={restore} busy={busy} /></>}
      confirmOpen={batch.confirmOpen}
      onConfirmOpenChange={batch.setConfirmOpen}
      onRequestDelete={batch.requestDeleteConfirm}
      onConfirmDelete={() => void batch.executeBatchDelete()}
      deleteConfirmChildren={batch.confirmOpen ? <DeleteImpactSummary mode="batch" targetIds={selectedIdList} knownDescendantCount={knownDescendantCount} /> : undefined}
    />
  )
}
