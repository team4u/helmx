import type { ContextReference, OpenScreenOptions } from '@helmx/protocol/browser'
import { parseNavigationTarget, useConversationLink, usePluginDocState } from '@helmx/plugin-client'
import { Button, Callout, KvGrid, PaneToolbar, Stack } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import { ProjectConversationActivity } from './activity.tsx'
import { ProjectArtifacts } from './artifacts.tsx'
import { ProjectDetailState, ProjectReadError } from './detail-state.tsx'
import {
  defaultProjectWorkspace, projectConversationsTarget, projectHomeTarget, projectResourcesTarget, projectsTarget,
  useProjectDetails, useProjectLink, useText,
} from './project-model.ts'
import { ProjectResourceLinks } from './resources.tsx'

type ProjectReferencePreviewProps = {
  reference: ContextReference
  onClose: () => void
  onOpenInWorkbench?: () => void
}

const pinned: OpenScreenOptions = { tabMode: 'pinned' }

export function ProjectReferencePreview({ reference, onClose, onOpenInWorkbench }: ProjectReferencePreviewProps) {
  const t = useText()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const revision = directory.data?.revision
  const query = useProjectDetails(reference.id, revision)
  const openPage = useProjectLink()
  const openConversation = useConversationLink()
  const project = query.data
  if (!project) return <ProjectDetailState query={query} />

  const workspace = defaultProjectWorkspace(project)
  const unset = project.defaultWorkspaceId ? t('Unavailable', '不可用') : t('Not set', '未设置')
  const workbenchTarget = parseNavigationTarget(reference.target)
  const canOpenInWorkbench = onOpenInWorkbench && workbenchTarget?.kind === 'screen'
    && `screen:${workbenchTarget.pluginId}/${workbenchTarget.screenId}` === projectsTarget
    && workbenchTarget.params?.projectId === project.id
  const open = (address: string) => { onClose(); openPage(address, pinned) }
  const jump = (address: string, options?: OpenScreenOptions) => { onClose(); openConversation(address, { ...options, ...pinned }) }
  return <Stack gap="sm">
    <ProjectDetailState query={query} />
    <PaneToolbar density="compact" surface="transparent" border="none" label={t('Project navigation', '项目导航')}
      actions={<>
        <Button size="sm" variant="ghost" icon="list" onClick={() => open(projectConversationsTarget(project.id))}>
          {t('View all conversations', '查看全部会话')}
        </Button>
        {canOpenInWorkbench && <Button size="sm" variant="ghost" icon="panel-right" onClick={() => { onClose(); onOpenInWorkbench() }}>
          {t('Open in workbench', '在工作台打开')}
        </Button>}
        <Button size="sm" variant="primary" icon="arrow-up-right" onClick={() => open(projectHomeTarget(project.id))}>
          {t('Open project', '进入项目')}
        </Button>
      </>} />
    {project.archivedAt !== undefined && <Callout tone="warn">{t('This project is archived.', '此项目已归档。')}</Callout>}
    {project.description && <span className="text-muted line-clamp-2" title={project.description}>{project.description}</span>}
    <KvGrid items={[
      { key: t('Default profile', '默认角色'), value: project.defaultProfileId ?? t('Automatic', '自动选择') },
      { key: t('Workspace node', '工作区节点'), value: workspace ? <span className="mono">{workspace.nodeId}</span> : unset },
      { key: t('Working directory', '工作目录'), value: workspace ? <span className="mono">{workspace.cwd}</span> : unset },
    ]} />
    {directory.error && <ProjectReadError message={t('Could not load project conversation counts.', '无法加载项目会话统计。')}
      detail={directory.error} retry={directory.retry} />}
    <ProjectConversationActivity key={project.id} project={project} directory={directory.data} revision={`${revision}`}
      preview navigation={{ open, jump }} />
    <ProjectResourceLinks home count={project.resources.length} open={() => open(projectResourcesTarget(project.id))} />
    <ProjectArtifacts compact projectId={project.id} onNavigate={onClose} navigationOptions={pinned} />
  </Stack>
}
