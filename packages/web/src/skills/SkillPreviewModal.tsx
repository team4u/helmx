import { PluginSlot, useConversationSummaries } from '@helmx/plugin-client'
import { SKILL_CATALOG_SLOT, type SkillCatalogSlotProps } from '@helmx/protocol/browser'
import { useCallback, useMemo, type ReactNode } from 'react'
import { ModalDialog, MonoId, type ModalDialogProps } from '@helmx/ui'
import { ToolbarAction } from '../centers/CenterPrimitives.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversationDetail, useProfilesSlice, useSkills, useStoreActions,
} from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { skillsApi } from './skill-center-model.js'
import { parseSkillReadResult, readScopedSkillFile, type ScopedSkillTransport } from './skill-scope-api.js'
import { conversationSkillScope, skillCenterTarget } from './skill-scope-model.js'
import { SkillProvenance, SkillReaderView, SkillSourceBadgeView } from './SkillReaderView.js'
import { useScopedSkillCatalog, useSkillFiles } from './use-scoped-skills.js'

export interface SkillPreviewModalProps extends Pick<ModalDialogProps, 'suspended' | 'onSuspendedChange'> {
  skillId: string; conversationId?: number
  onClose: () => void; inline?: boolean
  catalogTransport?: Pick<ScopedSkillTransport, 'listCatalog'>
  readTransport?: Pick<ScopedSkillTransport, 'readFile'>
}

export function SkillPreviewModal({
  skillId, conversationId, suspended, onSuspendedChange, onClose, inline = false, catalogTransport, readTransport,
}: SkillPreviewModalProps): ReactNode {
  const { t } = useWebLocale()
  const hubSkills = useSkills()
  const { assetsLoaded } = useProfilesSlice()
  const convDetail = useConversationDetail(conversationId)
  const { byId } = useConversationSummaries(conversationId === undefined ? [] : [conversationId])
  const summary = conversationId === undefined ? undefined : byId.get(conversationId)
  const conv = summary?.missing ? undefined : summary?.summary ?? convDetail
  const actions = useStoreActions()
  const navigateAndClose = useCallback((target: ResolvedTarget) => {
    onClose()
    actions.openTarget(target)
  }, [actions, onClose])

  const scope = useMemo(() => conv === undefined ? undefined : conversationSkillScope(conv), [conv])

  const scopedCatalog = useScopedSkillCatalog(scope, t, 0, catalogTransport)
  const skillsList = scope !== undefined ? (scopedCatalog.catalog?.skills ?? []) : hubSkills

  let catalogLoading = false
  let catalogError: string | null = null
  if (conversationId !== undefined) {
    if (conv === undefined) {
      if (summary?.missing) catalogError = t('skills.preview.conversationNotFound', { id: conversationId })
      else if (summary?.loadError !== undefined) catalogError = t('skills.preview.conversationLoadFailed', { id: conversationId, error: summary.loadError })
      else catalogLoading = true
    } else if (scopedCatalog.loading || (scopedCatalog.catalog === null && scopedCatalog.error === null)) catalogLoading = true
    else if (scopedCatalog.error !== null) catalogError = t('skills.scope.loadFailed', { error: scopedCatalog.error })
  } else if (!assetsLoaded && hubSkills.length === 0) catalogLoading = true

  const skill = useMemo(
    () => (catalogLoading || catalogError !== null ? null : (skillsList.find((s) => s.id === skillId) ?? null)),
    [catalogLoading, catalogError, skillsList, skillId],
  )
  if (!catalogLoading && catalogError === null && skill === null) {
    catalogError = scopedCatalog.error !== null
      ? t('skills.scope.loadFailed', { error: scopedCatalog.error })
      : scopedCatalog.catalog?.nodeUnavailable !== undefined
        ? t('skills.scope.nodeUnavailable', { reason: scopedCatalog.catalog.nodeUnavailable })
        : t('skills.preview.notFound', { id: skillId })
  }

  const reader = useMemo(() => {
    if (scope !== undefined) return (id: string, path?: string) => readScopedSkillFile(scope, id, path, t, readTransport)
    if (readTransport !== undefined) return (id: string, path?: string) => readTransport.readFile(id, path || undefined).then((raw) => parseSkillReadResult(raw, t))
    return (id: string, path?: string) => skillsApi.read(id, path)
  }, [scope, t, readTransport])

  const { registerFiles, files } = useSkillFiles()
  const previewSkills = useMemo(() => skill ? [skill] : [], [skill])
  const displayTitle = skill?.name || skill?.id || skillId
  const canOpenInCenter = skill !== null && skill.origin?.kind !== 'project' && !(skill.origin === undefined && skill.source === 'node' && (skill.sourceRoot !== undefined ? !skill.sourceRoot.startsWith('~/') : scope?.cwd !== undefined))
  const openCenterTarget = skillCenterTarget(scope?.nodeId && scope.nodeId !== 'local' ? scope.nodeId : undefined, { skillId })

  return (
    <ModalDialog
      open allowFullscreen mobilePreview closeWatcher={false} suspended={suspended} onSuspendedChange={onSuspendedChange}
      inline={inline} onClose={onClose} size="lg" flushBody
      icon="sparkles" className="skill-preview-modal"
      title={<span className="preview-modal-title" title={displayTitle}>{displayTitle}</span>}
      titleExtra={<><SkillSourceBadgeView skill={skill} /><MonoId value={skill?.id ?? skillId} /></>}
      headerActions={canOpenInCenter ? (
        <ToolbarAction variant="ghost" icon="arrow-up-right" title={t('skills.preview.openInCenter')} aria-label={t('skills.preview.openInCenter')} onClick={() => navigateAndClose(openCenterTarget)} label={t('skills.preview.openInCenter')} />
      ) : undefined}
      closeLabel={t('common.close')} aria-label={t('skills.drawer.detailsTitle', { name: displayTitle })}
    >
      <div className="skill-preview-modal-body flex-1 flex-col gap-2">
        <SkillProvenance skill={skill} scope={scope} onOpenOwner={navigateAndClose} className="skill-preview-modal-provenance flex-col gap-1 shrink-0 text-sm text-subtle" />
        {skill && <PluginSlot ownerPluginId="builtin:skill" name={SKILL_CATALOG_SLOT}
          slotProps={{ mode: 'preview', skills: previewSkills, registerFiles } satisfies SkillCatalogSlotProps} />}
        <SkillReaderView skill={skill} filePresentation={files.get(skillId)} open inline={inline} nodeScope={scope} readSkill={reader} catalogLoading={catalogLoading} catalogError={catalogError} />
      </div>
    </ModalDialog>
  )
}
