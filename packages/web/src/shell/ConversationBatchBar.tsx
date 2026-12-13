/**
 * 会话批量操作栏：把 useBulkArchive 的结果接到共享 BatchActionBar，总览与侧栏
 * 同一套选择 / 全选 / 归档(恢复) / 确认删除契约；两处只给定 className、退出
 * 按钮标题与是否处于「已归档」视图（恢复文案）。
 */
import type { ReactNode } from 'react'
import { useMemo } from 'react'
import { Button } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { BatchActionBar } from '../ui/BatchActionBar.js'
import { DeleteImpactSummary } from './DeleteImpactSummary.js'
import type { UseBulkArchiveResult } from './use-bulk-archive.js'

/** 批量归档 / 恢复按钮：仅对可归档的已选项生效，归档进行中禁用并切换进行中文案。 */
export function BatchArchiveButton({
  batch,
  restore = false,
}: {
  batch: UseBulkArchiveResult
  restore?: boolean
}): ReactNode {
  const { t } = useWebLocale()
  const count = batch.effectiveArchivableSelectedIds.length
  return (
    <Button
      size="sm"
      pending={batch.archiving}
      disabled={count === 0 || batch.deleting}
      onClick={() => void batch.executeBatchArchive()}
    >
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
  /** 已归档视图：归档动作切换为恢复文案。 */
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
      busy={batch.archiving}
      exitTitle={exitTitle}
      onExit={batch.exitBatchMode}
      onToggleSelectAll={batch.toggleSelectAll}
      extraActions={<BatchArchiveButton batch={batch} restore={restore} />}
      confirmOpen={batch.confirmOpen}
      onConfirmOpenChange={batch.setConfirmOpen}
      onRequestDelete={batch.requestDeleteConfirm}
      onConfirmDelete={() => void batch.executeBatchDelete()}
      deleteConfirmChildren={
        batch.confirmOpen ? <DeleteImpactSummary mode="batch" targetIds={selectedIdList} /> : undefined
      }
    />
  )
}
