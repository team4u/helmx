import { useEffect, useMemo, useState } from 'react'
import type { OpenScreenOptions } from '@helmx/protocol/browser'
import { PluginQueryState, useConversationLink, useConversations, usePluginContext, usePluginDoc, usePluginQuery } from '@helmx/plugin-client'
import { Badge, Button, CopyButton, EmptyState, HelmxIcon, IconButton, List, ListRow, ScreenSection, SearchBox, formatBytes, formatTime } from '@helmx/ui'
import type { ProjectArtifactPage } from '../artifacts.ts'
import type { ProjectDirectory } from '../contracts.ts'
import { ProjectReadError } from './detail-state.tsx'
import { ProjectPager } from './shared.tsx'
import { projectAncestor, projectResourcesTarget, useProjectLink, useText } from './project-model.ts'

interface ArtifactProps {
  projectId: string; compact: boolean; mode?: 'preview' | 'modal'; onNavigate?: (navigate: () => void) => void
  navigationOptions?: OpenScreenOptions
}

export function ProjectArtifacts(props: ArtifactProps) {
  return <ArtifactList key={`${props.projectId}/${props.compact}`} {...props} />
}

function ArtifactList({ projectId, compact, mode = 'modal', onNavigate, navigationOptions }: ArtifactProps) {
  const ctx = usePluginContext()
  const t = useText()
  const openSource = useConversationLink()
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
      const { current, missing } = projectAncestor(byId, c)
      return missing === undefined && directory?.byConversation[current.id] === projectId
    }).sort((a, b) => a.id - b.id).map(c => [c.id, c.completionSeq, c.title])
    return JSON.stringify([directory?.revision, changes])
  }, [conversations, directory, projectId])
  const query = usePluginQuery<ProjectArtifactPage>('artifacts', { projectId, offset, limit, ...(q && { q }) }, {
    delay: q ? 200 : 0, revision,
  })
  const data = query.ready ? query.data : undefined
  useEffect(() => { if (data && offset && offset >= data.total) setOffset(0) }, [data, offset])
  const title = compact ? t('Recent artifacts', '最近成果') : t('Project artifacts', '项目成果')
  const labels = { user: t('User attachment', '用户附件'), generated: t('Generated', '生成成果'),
    registered: t('Registered', '已登记'), upload: t('Upload', '上传文件') }
  const navigate = (open: () => void) => onNavigate ? onNavigate(open) : open()
  return <ScreenSection title={title} count={data?.total} rule titleExtra={<>
    <IconButton size="sm" icon="refresh-cw" label={t('Refresh artifacts', '刷新成果')} onClick={query.retry} />
    {compact && <Button size="sm" variant="inline" onClick={() => navigate(() => openPage(projectResourcesTarget(projectId), navigationOptions))}>
      {t('All artifacts', '全部成果')}
    </Button>}
  </>}>
    {!compact && <SearchBox size="sm" value={search} ariaLabel={t('Search artifacts', '搜索成果')}
      placeholder={t('File, type, ID or conversation', '文件名、类型、编号或会话标题')}
      onChange={value => { setSearch(value); setOffset(0) }} />}
    {query.error ? <ProjectReadError message={t('Could not load project artifacts.', '无法加载项目成果。')} detail={query.error} retry={query.retry} />
      : <PluginQueryState query={{ ...query, data }} />}
    {data && (data.total === 0 ? <EmptyState compact title={q ? t('No matching artifacts', '没有匹配的成果') : t('No artifacts yet', '还没有成果')} />
      : <List label={title} density={compact ? 'compact' : 'default'}>{data.items.map(({ artifact, conversationTitle, entryId, source }) => {
        const { id, conversationId, name } = artifact
        const copy = t(`Copy reference to ${name}`, `复制「${name}」的引用`)
        const jump = entryId ? t(`View source message for ${name}`, `查看「${name}」的原文`) : t(`Open source conversation for ${name}`, `打开「${name}」的来源会话`)
        return <ListRow key={id} title={name} leading={<HelmxIcon name="file" size={14} />} meta={<Badge>{labels[source]}</Badge>}
          description={<span className="tabular-nums">{!compact && `${formatTime(artifact.createdAt)} · ${formatBytes(artifact.size)} · `}#{conversationId} {conversationTitle}</span>}
          onSelect={() => {
            const options = { conversationId, mode } as const
            navigate(() => ctx.openArtifact(id, options))
          }} trailing={<>
            <IconButton size="sm" icon="message-square" label={jump} onClick={() => {
              navigate(() => openSource(`conversation:${conversationId}${entryId ? `?entry=${entryId}` : ''}`, navigationOptions))
            }} />
            <CopyButton text={`artifact:${id}`} ariaLabel={copy} title={copy} />
          </>} />
      })}</List>)}
    {!compact && data && <ProjectPager offset={offset} size={limit} total={data.total} change={setOffset} />}
  </ScreenSection>
}
