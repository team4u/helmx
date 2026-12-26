import { useState } from 'react'
import { MarkdownView, PluginQueryState, usePluginContext, usePluginQuery } from '@helmx/plugin-client'
import { Button, HelmxIcon, IconButton, SelectCard, Stack, formatBytes } from '@helmx/ui'
import type { DiscussionTopic } from '../topics.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useText } from './model.ts'
import './choices.css'

type Choice = NonNullable<DiscussionTopic['conclusion']>['artifact']

export function ArtifactChoices({ conversationId, value, onChoose, disabled }: {
  conversationId: number; value: Choice; onChoose: (choice: Choice) => void; disabled: boolean
}) {
  const t = useText()
  const ctx = usePluginContext()
  const [offset, setOffset] = useState(0)
  const query = usePluginQuery<ConversationArtifactPage>('artifacts', { conversationIds: [conversationId], limit: 2, offset })
  if (!query.ready || !query.data) return <PluginQueryState query={query} />
  const { items, total } = query.data
  if (total === 0 && !offset && !value) return null
  return <Stack gap="xs" className="collab-choices">
    <Stack direction="horizontal" align="center" gap="xs">
      <strong className="flex-1">{t('Compare artifacts', '对比成果')}</strong>
      {(offset > 0 || total > 2) && <>
        <IconButton size="sm" label={t('Previous pair', '上一组')} disabled={!offset} icon="chevron-left" onClick={() => setOffset(Math.max(0, offset - 2))} />
        <span className="tabular-nums text-muted">{offset + 1}–{offset + items.length} / {total}</span>
        <IconButton size="sm" label={t('Next pair', '下一组')} disabled={offset + items.length >= total} icon="chevron-right" onClick={() => setOffset(offset + 2)} />
      </>}
    </Stack>
    {value && <Stack direction="horizontal" gap="xs" align="center">
      <span className="truncate">{t('Selected', '已选')} · {value.name}</span>
      <IconButton icon="x" size="xs" label={t('Clear selection', '取消选择')} disabled={disabled} onClick={() => onChoose(undefined)} />
    </Stack>}
    <div className="collab-choice-grid">
      {items.map(item => {
        const { artifact } = item
        const selected = value?.id === artifact.id
        const image = /^image\/(?:png|jpeg|webp|gif|avif)$/i.test(artifact.mimeType) && artifact.size <= 8 * 1024 * 1024
        const label = t(`Choose ${artifact.name}`, `采用「${artifact.name}」`)
        return <SelectCard key={artifact.id} title={<span className="line-clamp-2" title={artifact.name}>{artifact.name}</span>}
          aria-label={label} selected={selected} disabled={disabled} status={selected ? <HelmxIcon name="check" size={15} /> : undefined}
          onSelect={() => onChoose(selected ? undefined : { id: artifact.id, conversationId: artifact.conversationId, name: artifact.name })}>
          {image ? <MarkdownView text={`![${t('Preview', '预览')}](artifact:${artifact.id})`} conversationId={artifact.conversationId} />
            : <Button size="sm" variant="ghost" icon="file" onClick={() => ctx.openArtifact(artifact.id, { conversationId: artifact.conversationId, mode: 'modal' })}>
              {t('Preview', '预览')} · {formatBytes(artifact.size)}
            </Button>}
        </SelectCard>
      })}
    </div>
  </Stack>
}
