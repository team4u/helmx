import { useState } from 'react'
import type { ProfileResource } from '@helmx/protocol/browser'
import { ResourceEditorDialog, ResourceListRow } from '@helmx/plugin-client'
import { Button, Card, HelperText, List } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'

export function ProfileResourcesCard({ resources, disabled, onChange }: {
  resources: ProfileResource[]; disabled: boolean; onChange: (next: ProfileResource[]) => void
}) {
  const { t } = useWebLocale()
  const [editing, setEditing] = useState<ProfileResource | null>()
  const title = t('profiles.drawer.resources.title')
  return <Card variant="subtle" title={title} actions={
    <Button size="sm" icon="plus" aria-label={t('profiles.drawer.resources.add')} disabled={disabled} onClick={() => setEditing(null)}>{t('common.add')}</Button>
  }>
    {resources.length ? <List density="compact" label={title}>
      {resources.map(resource => <ResourceListRow key={resource.id} resource={resource} disabled={disabled} onEdit={() => setEditing(resource)} />)}
    </List> : <HelperText>{t('profiles.drawer.resources.hint')}</HelperText>}
    {editing !== undefined && <ResourceEditorDialog allowWorkspace={false} resources={resources} item={editing ?? undefined} pending={disabled}
      submitLabel={t('profiles.drawer.resources.apply')} onClose={() => setEditing(undefined)}
      onChange={next => {
        if (!next.every(resource => resource.kind !== 'workspace')) throw new Error('Profiles only accept files and references')
        onChange(next)
        setEditing(undefined)
      }} />}
  </Card>
}
