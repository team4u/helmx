import { useEffect, useMemo, useState } from 'react'
import { PluginQueryState, useConversations, usePluginContext, usePluginDoc, usePluginQuery } from '@helmx/plugin-client'
import { Badge, Button, CopyButton, EmptyState, HelmxIcon, IconButton, List, ListRow, ScreenSection, SearchBox, Stack, formatBytes, formatTime } from '@helmx/ui'
import type { ProjectArtifactPage } from '../artifacts.ts'
import type { ProjectDirectory } from '../contracts.ts'
import { projectTarget, useProjectConversationLink, useProjectLink, useText } from './project-model.ts'

interface ArtifactProps { projectId: string; compact: boolean; onNavigate?: () => void }

export function ProjectArtifacts(props: ArtifactProps) {
  return <ArtifactList key={`${props.projectId}/${props.compact}`} {...props} />
}

function ArtifactList({ projectId, compact, onNavigate }: ArtifactProps) {
  const ctx = usePluginContext()
  const t = useText()
  const openSource = useProjectConversationLink()
  const openPage = useProjectLink()
  const [offset, setOffset] = useState(0)
  const [search, setSearch] = useState('')
  const limit = compact ? 3 : 30
  const q = search.trim()
  const directory = usePluginDoc<ProjectDirectory>('directory')
  const conversations = useConversations()
  // A completed execution can deliver a file without changing the project directory.
  const revision = useMemo(() => {
    const byId = new Map(conversations.map(c => [c.id, c]))
    const changes = conversations.filter(c => {
      const seen = new Set<number>()
      let root = byId.get(c.id)
      while (root?.parentConversationId !== undefined && !seen.has(root.id)) {
        seen.add(root.id)
        root = byId.get(root.parentConversationId)
      }
      return root && directory?.byConversation[root.id] === projectId
    }).sort((a, b) => a.id - b.id).map(c => [c.id, c.completionSeq, c.title])
    return JSON.stringify([directory?.revision, changes])
  }, [conversations, directory, projectId])
  const query = usePluginQuery<ProjectArtifactPage>('artifacts', { projectId, offset, limit, ...(q && { q }) }, {
    delay: q ? 200 : 0, revision,
  })
  const data = query.ready ? query.data : undefined
  useEffect(() => { if (data && offset && offset >= data.total) setOffset(0) }, [data, offset])
  const title = compact ? t('Recent artifacts', '最近成果') : t('Project artifacts', '项目成果')
  const mode = compact && !onNavigate ? 'preview' : 'modal'
  const labels = { user: t('User attachment', '用户附件'), generated: t('Generated', '生成成果'),
    registered: t('Registered', '已登记'), upload: t('Upload', '上传文件') }
  return <ScreenSection title={title} count={data?.total} rule titleExtra={<>
    <IconButton size="sm" icon="refresh-cw" label={t('Refresh artifacts', '刷新成果')} onClick={query.retry} />
    {compact && <Button size="sm" variant="inline" onClick={() => { openPage(`${projectTarget(projectId)}&tab=resources`); onNavigate?.() }}>
      {t('View all', '查看全部')}
    </Button>}
  </>}>
    {!compact && <SearchBox size="sm" value={search} ariaLabel={t('Search artifacts', '搜索成果')}
      placeholder={t('File, type, ID or conversation', '文件名、类型、编号或会话标题')}
      onChange={value => { setSearch(value); setOffset(0) }} />}
    <PluginQueryState query={{ ...query, data }} />
    {data && (data.total === 0 ? <EmptyState compact title={q ? t('No matching artifacts', '没有匹配的成果') : t('No artifacts yet', '还没有成果')} />
      : <List label={title} density={compact ? 'compact' : 'default'}>{data.items.map(({ artifact, conversationTitle, entryId, source }) => {
        const { id, conversationId, name } = artifact
        const copy = t(`Copy reference to ${name}`, `复制「${name}」的引用`)
        const jump = entryId ? t(`View source message for ${name}`, `查看「${name}」的原文`) : t(`Open source conversation for ${name}`, `打开「${name}」的来源会话`)
        return <ListRow key={id} title={name} leading={<HelmxIcon name="file" size={14} />} meta={<Badge>{labels[source]}</Badge>}
          description={<span className="tabular-nums">{!compact && `${formatTime(artifact.createdAt)} · ${formatBytes(artifact.size)} · `}#{conversationId} {conversationTitle}</span>}
          onSelect={() => {
            const options = { conversationId, mode } as const
            ctx.openArtifact(id, options)
            onNavigate?.()
          }} trailing={<>
            <IconButton size="sm" icon="message-square" label={jump} onClick={() => {
              openSource(`conversation:${conversationId}${entryId ? `?entry=${entryId}` : ''}`)
              onNavigate?.()
            }} />
            <CopyButton text={`artifact:${id}`} ariaLabel={copy} title={copy} />
          </>} />
      })}</List>)}
    {!compact && data && (offset > 0 || data.total > limit) && <Stack direction="horizontal" align="center" justify="center">
      <IconButton size="sm" icon="chevron-left" label={t('Previous page', '上一页')} disabled={!offset} onClick={() => setOffset(offset - limit)} />
      <span className="tabular-nums">{offset / limit + 1} / {Math.ceil(data.total / limit)}</span>
      <IconButton size="sm" icon="chevron-right" label={t('Next page', '下一页')} disabled={offset + limit >= data.total} onClick={() => setOffset(offset + limit)} />
    </Stack>}
  </ScreenSection>
}
