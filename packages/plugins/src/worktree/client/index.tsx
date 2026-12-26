import { usePluginQuery, usePluginTranslator } from '@helmx/plugin-client'
import type { ComposerEnvSlotProps } from '@helmx/protocol/browser'
import { Badge } from '@helmx/ui'
import type { WorktreeLocation } from '../actions.js'

export function WorktreeBadge({ conversationId, nodeId, cwd, offline }: ComposerEnvSlotProps) {
  const t = usePluginTranslator()
  const { data, ready } = usePluginQuery<WorktreeLocation>('resolve_worktree', {}, {
    revision: JSON.stringify([nodeId, cwd, offline]),
  })
  if (!ready || data?.conversationId !== conversationId || data.nodeId !== nodeId || data.cwd !== cwd) return null
  if (data.kind !== 'managed' && (offline || data.kind !== 'linked')) return null
  const title = data.kind === 'managed'
    ? t({ en: 'Registered Helmx worktree', 'zh-CN': 'Helmx 登记的受管工作树' })
    : t({ en: 'Linked Git worktree', 'zh-CN': 'Git 关联工作树' })
  return <Badge title={title}>{t({ en: 'worktree', 'zh-CN': '工作树' })}</Badge>
}
