import type { ReactNode } from 'react'
import { isPluginSummaryActive, type ResourcePointer } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, ListRow, Select } from '@helmx/ui'
import { nodeIssue } from '../conversation-context.js'
import { useHostNodes, usePlugins } from '../conversation-hooks.js'
import { usePluginLocale } from '../i18n.js'

type WorkspaceResource = Extract<ResourcePointer, { kind: 'workspace' }>

export function WorkspaceSelect({ workspaces, value, onChange, disabled, unsetLabel, label, requireOnline, className, size }: {
  workspaces: readonly WorkspaceResource[]; value: string; onChange: (id: string) => void
  disabled?: boolean; unsetLabel?: string; label?: string; requireOnline?: boolean; className?: string; size?: 'sm' | 'md'
}) {
  const locale = usePluginLocale()
  const nodes = useHostNodes()
  const options = workspaces.map(w => {
    const issue = requireOnline && nodeIssue(nodes, w.nodeId, (en, zh) => locale === 'zh-CN' ? zh : en)
    const detail = `${issue || w.nodeId} · ${w.cwd}`
    return { value: w.id, label: w.name, meta: detail, description: detail, disabled: !!issue }
  })
  return <Select value={value} searchable disabled={disabled || !workspaces.length} className={className} size={size}
    aria-label={label} placeholder={label} popoverClassName="helmx-select-popover-wide"
    options={unsetLabel ? [{ value: '', label: unsetLabel }, ...options] : options} onChange={e => onChange(e.target.value)} />
}

export function ResourceListRow({ resource, actions, disabled, onOpen, onEdit }: {
  resource: ResourcePointer; actions?: ReactNode; disabled?: boolean; onOpen?: () => void; onEdit?: () => void
}) {
  const locale = usePluginLocale()
  const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
  const nodes = useHostNodes()
  const { plugins } = usePlugins()
  const issue = resource.kind !== 'reference' ? nodeIssue(nodes, resource.nodeId, t)
    : !plugins.some(p => p.id === resource.reference.provider && isPluginSummaryActive(p))
      ? t(`Provider unavailable · ${resource.reference.provider}`, `提供方不可用 · ${resource.reference.provider}`) : undefined
  const path = resource.kind === 'reference' ? resource.reference.hint ?? resource.reference.id
    : resource.kind === 'file' ? resource.path : resource.cwd
  const icon = resource.kind === 'workspace' ? 'folder' : resource.kind === 'file' ? 'file' : 'file-text'
  return <ListRow leading={<HelmxIcon name={icon} size={15} />} title={resource.name}
    meta={issue ? <Badge tone="warn">{issue}</Badge> : resource.kind !== 'reference' ? resource.nodeId : undefined}
    description={<span className="mono" title={path}>{path}</span>} actions={actions}
    aria-label={onEdit ? t(`Edit ${resource.name}`, `编辑「${resource.name}」`) : undefined}
    disabled={disabled || (!!issue && !onEdit)} onSelect={onEdit ?? onOpen} />
}
