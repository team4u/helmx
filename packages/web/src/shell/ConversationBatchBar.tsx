import { useMemo, type ReactNode } from 'react'
import { Button } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { BatchActionBar } from '../ui/BatchActionBar.js'
import { DeleteImpactSummary } from './DeleteImpactSummary.js'
import type { UseBulkArchiveResult } from './use-bulk-archive.js'

export function BatchArchiveButton({ batch, restore = false }: { batch: UseBulkArchiveResult; restore?: boolean }): ReactNode {
  const { t } = useWebLocale()
  const count = batch.effectiveArchivableSelectedIds.length
  return (
    <Button size="sm" pending={batch.archiving} disabled={count === 0 || batch.deleting} onClick={() => void batch.executeBatchArchive()}>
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
  exitTitle,
  restore = false,
}: {
  batch: UseBulkArchiveResult
  className?: string
  exitTitle?: string
  restore?: boolean
}): ReactNode {
  const selectedIdList = useMemo(() => Array.from(batch.selectedIds), [batch.selectedIds])
  return (
    <BatchActionBar
      className={className}
      selectedCount={batch.selectedIds.size}
      selectableCount={batch.selectableIds.length}
      isAllSelected={batch.isAllSelected}
      deleting={batch.deleting}
      deleteDisabled={batch.deleteDisabled}
      busy={batch.archiving}
      exitTitle={exitTitle}
      onExit={batch.exitBatchMode}
      onToggleSelectAll={batch.toggleSelectAll}
      extraActions={<BatchArchiveButton batch={batch} restore={restore} />}
      confirmOpen={batch.confirmOpen}
      onConfirmOpenChange={batch.setConfirmOpen}
      onRequestDelete={batch.requestDeleteConfirm}
      onConfirmDelete={() => void batch.executeBatchDelete()}
      deleteConfirmChildren={batch.confirmOpen ? <DeleteImpactSummary mode="batch" targetIds={selectedIdList} /> : undefined}
    />
  )
}
