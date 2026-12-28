import { PluginQueryState, usePluginQuery, type ScreenParamsScope, type UseScreenDialogResult } from '@helmx/plugin-client'
import { Badge, Button, CardGrid, EmptyState, IconButton, Screen, ScreenToolbar, SearchBox, SelectCard, Stack, TabCount, Tabs, TabsList, TabsTrigger, formatTime } from '@helmx/ui'
import type { ProjectListResult } from '../actions.js'
import type { Project, ProjectDirectory } from '../contracts.ts'
import type { ProjectSummary } from '../conversation-catalog.js'
import { projectConversationsTarget, useProjectLink, useProjectQueryRevision, useProjectStandby, useText } from './project-model.ts'

function ProjectCard({ project, summary, updated, open }: {
  project: Project; summary?: ProjectSummary; updated: number; open: () => void
}) {
  const t = useText()
  const openLink = useProjectLink()
  const standby = useProjectStandby(project)
  const archived = project.archivedAt !== undefined
  const { count = 0, running, waiting, recent } = summary ?? {}
  const next = waiting ?? recent
  const name = next?.title || `#${next?.id}`
  const start = t(`New conversation in ${project.name}`, `在「${project.name}」新建会话`)
  return <SelectCard data-project-id={project.id} onSelect={open} title={project.name} icon={archived ? 'archive' : 'folder'}
    subtitle={<span className="tabular-nums">{formatTime(updated)}</span>}
    badges={waiting ? <Badge tone="warn">{t('Approval needed', '待审批')}</Badge>
      : !!running && <Badge tone="accent">{t(`${running} running`, `${running} 进行中`)}</Badge>}
    description={project.description}
    footer={<>
      {next ? <Button size="xs" variant="ghost" className="min-w-0" icon={waiting ? 'alert-circle' : 'message-square'}
        title={name} aria-label={waiting ? t(`Review ${name}`, `前往审批「${name}」`) : t(`Continue ${name}`, `继续「${name}」`)}
        onClick={() => openLink(`conversation:${next.id}`)}>
        <span className="truncate">{name}</span>
      </Button> : <span className="text-subtle">{t('No conversations yet', '还没有会话')}</span>}
      {!archived && <IconButton size="xs" icon="plus" label={start} title={standby.issue ?? start} disabled={!!standby.issue} onClick={() => standby.open()} />}
    </>}>
    <Stack direction="horizontal" align="center" gap="sm" className="text-muted tabular-nums" wrap>
      {summary && <span>{t(count === 1 ? '1 conversation' : `${count} conversations`, `${count} 个会话`)}</span>}
      <span>{t(`${project.resources.length} resources`, `${project.resources.length} 项资料`)}</span>
    </Stack>
  </SelectCard>
}

export function ProjectList({ scope, directory, dialog }: {
  scope: ScreenParamsScope; directory?: ProjectDirectory; dialog: UseScreenDialogResult
}) {
  const t = useText()
  const { params, setParams } = scope
  const openLink = useProjectLink()
  const changes = useProjectQueryRevision()
  const result = usePluginQuery<ProjectListResult>('list', { includeArchived: true, includeActivity: true }, { revision: `${directory?.revision}/${changes.revision}` })
  const summaries = new Map(result.data?.summaries?.map(summary => [summary.projectId, summary]))
  const projects = result.data?.projects ?? []
  const archived = params.archived === '1'
  const filter = params.filter ?? ''
  const count = projects.filter(p => p.archivedAt !== undefined).length
  const updated = (p: Project) => Math.max(p.updatedAt, summaries.get(p.id)?.recent?.updatedAt ?? 0)
  const term = filter.trim().toLowerCase()
  const visible = projects.filter(p => (p.archivedAt !== undefined) === archived &&
    [p.name, p.description, summaries.get(p.id)?.recent?.title, ...p.resources.map(r => r.name)].some(v => v?.toLowerCase().includes(term)))
    .sort((a, b) => updated(b) - updated(a))
  const label = t('Projects', '项目')
  const search = t('Search projects', '搜索项目')
  const create = t('New project', '新建项目')
  return <Screen layout="contained" title={label} tabTitle={label} icon="folder"
    actions={<Button variant="primary" size="sm" icon="plus" aria-label={create} onClick={() => dialog.openItem('create')}><span className="pane-action-label">{create}</span></Button>}
    toolbar={<ScreenToolbar label={label} actions={<SearchBox size="sm" variant="toolbar" ariaLabel={search} placeholder={search}
      value={filter} onChange={value => setParams({ filter: value || undefined })} />}>
      <Tabs variant="pills" size="sm" value={archived ? 'archived' : 'active'} onValueChange={v => setParams({ archived: v === 'archived' ? '1' : undefined })}>
        <TabsList aria-label={label}>
          <TabsTrigger value="active">{t('Active', '活跃')}<TabCount>{projects.length - count}</TabCount></TabsTrigger>
          <TabsTrigger value="archived">{t('Archived', '已归档')}<TabCount>{count}</TabCount></TabsTrigger>
        </TabsList>
      </Tabs>
    </ScreenToolbar>}>
    {changes.error && <PluginQueryState query={changes} />}
    <PluginQueryState query={result} />
    {result.data && (visible.length ? <CardGrid aria-label={label} gap="sm">{visible.map(p => <ProjectCard key={p.id} project={p} updated={updated(p)}
      summary={summaries.get(p.id)}
      open={() => openLink(projectConversationsTarget(p.id))} />)}</CardGrid>
      : <EmptyState prominent icon={filter ? 'search' : 'folder'} title={filter ? t('No matching projects', '没有匹配的项目')
        : archived ? t('No archived projects', '没有已归档的项目') : t('No projects yet', '还没有项目')}
        hint={!filter && !archived ? t('Create a project to keep related conversations and resources together.', '新建项目，集中管理相关会话和资料。') : undefined} />)}
  </Screen>
}
