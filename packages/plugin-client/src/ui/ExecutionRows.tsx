import { Button, ScreenSection, Stack, StatusLight, TimelineRow } from '@helmx/ui'
import { useConversationPreview } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'

interface Execution {
  id: string
  revision?: number
  kind: string
  title: string
  status: 'idle' | 'running'
  target?: string
  childConversationIds?: readonly number[]
}

/** Keep execution navigation distinct from temporary previews of its children. */
export function ExecutionRows({ executions, revision, jump, close }: {
  revision?: number
  executions: readonly Execution[]; jump: (target: string) => void; close: () => void
}) {
  const preview = useConversationPreview()
  const zh = usePluginLocale() === 'zh-CN'
  return <ScreenSection title={zh ? '执行详情' : 'Executions'} rule>
    {executions.map(({ id, kind, title, status, target, childConversationIds, revision: version }) => {
      const earlier = version !== undefined && revision !== undefined && version < revision
      const label = status === 'running' ? zh ? '运行中' : 'Running' : zh ? '空闲' : 'Idle'
      return <Stack key={`${kind}/${id}`} gap="xs">
        <TimelineRow title={earlier ? `${kind} · ${zh ? `旧版 · 第 ${version} 版` : `Earlier rev ${version}`}` : kind} summary={title || id} secondary={<span className="mono">{id}</span>}
          navigation={target ? { label: zh ? `打开 ${title || id}` : `Open ${title || id}`, onClick: () => jump(target) } : undefined}
          status={label} statusLight={<StatusLight status={status} label={label} />} />
        {!!childConversationIds?.length && <Stack direction="horizontal" wrap gap="xs">
          {[...new Set(childConversationIds)].map(child => <Button key={child} size="xs" variant="inline" icon="message-square"
            aria-label={zh ? `预览会话 #${child}` : `Preview conversation #${child}`} onClick={() => { close(); preview(child) }}>#{child}</Button>)}
        </Stack>}
      </Stack>
    })}
  </ScreenSection>
}
