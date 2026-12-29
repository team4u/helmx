import type { ToolDetailProps } from '@helmx/protocol/browser'
import { isRecord, usePluginContext, usePluginTranslator, usePlugins } from '@helmx/plugin-client'
import { Badge, Button, KvGrid, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { MEMORY_COPY as C } from './copy.ts'
import { CORE_TARGET_VALUE } from './models.ts'

export function MemoryUpdateDetail({ status, isError, presentationMeta: meta, input, onClose }: ToolDetailProps) {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { plugins } = usePlugins()
  const projectId = typeof meta?.projectId === 'string' ? meta.projectId : undefined
  const profileId = typeof meta?.profileId === 'string' ? meta.profileId : undefined
  const hasScope = Boolean(projectId) !== Boolean(profileId)
  if (status !== 'done' || isError || !hasScope || typeof meta?.target !== 'string' || !meta.target || typeof meta.changed !== 'boolean') {
    const message = isError || status === 'error' ? C.updateFailed : status === 'running' ? C.updateRunning : C.updateUnknown
    return <ToolDetailSection title={t(C.updateTitle)}><ToolDetailText text={t(message)} /></ToolDetailSection>
  }
  const path = meta.target === CORE_TARGET_VALUE ? meta.target : `memory/${meta.target}.md`
  const result = !meta.changed ? C.unchanged : isRecord(input) && input.mode === 'delete' ? C.deleted : C.updated
  const projectLink = projectId && plugins.some(p => p.id === 'builtin:projects' && p.enabled) ? (
    <Button variant="inline" size="xs" icon="arrow-right" onClick={() => {
      onClose()
      ctx.openScreen(`screen:builtin:projects/projects?projectId=${encodeURIComponent(projectId)}&section=memory`)
    }}>{t(C.viewProject)}</Button>
  ) : null
  return (
    <ToolDetailSection title={t(C.updateTitle)} actions={<Badge tone="neutral">{t(result)}</Badge>}>
      <KvGrid items={[
        { key: t(projectId ? C.project : C.profile), value: <span className="mono">{projectId ?? profileId}</span> },
        { key: t(C.targetSelectLabel), value: <span className="mono">{path}</span> },
      ]} />
      {projectLink}
    </ToolDetailSection>
  )
}
