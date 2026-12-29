import type * as React from 'react'
import { PluginSlot } from '@helmx/plugin-client'
import {
  SKILL_BADGE_SLOT, SKILL_DETAIL_SECTION_SLOT, type SkillBadgeSlotProps, type SkillCenterScope,
  type SkillDetailSlotProps, type SkillFilePresentation, type SkillSummary,
} from '@helmx/protocol/browser'
import { ModalDialog, MonoId } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useOptionalStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import type { SkillScope } from './skill-scope-model.js'
import { SkillProvenance, SkillReaderView, SkillSourceBadgeView } from './SkillReaderView.js'

export interface SkillDetailDialogProps {
  skill: SkillSummary | null; open: boolean; onClose: () => void; isSplit?: boolean
  onOpenOwner?: (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => void
  centerScope?: SkillCenterScope; filePresentation?: ReadonlyMap<string, SkillFilePresentation>
  inline?: boolean; initialContent?: string
  readSkill?: (id: string, path?: string) => Promise<{ text: string }>; nodeScope?: SkillScope
}

export function SkillDetailDialog({
  skill, open, onClose, isSplit = false, onOpenOwner, centerScope, filePresentation,
  inline = false, initialContent, readSkill, nodeScope,
}: SkillDetailDialogProps): React.JSX.Element {
  const { t } = useWebLocale()
  const actions = useOptionalStoreActions()
  const handleOpenOwner = onOpenOwner !== undefined || actions !== null
    ? (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => (onOpenOwner ? onOpenOwner(target) : actions?.openTarget(target, isSplit ? { split: true } : undefined))
    : undefined

  return (
    <ModalDialog size="lg" allowFullscreen
      open={open} inline={inline} closeWatcher={false} onClose={onClose} className="skill-detail-dialog" bodyClassName="skill-detail-dialog-body"
      title={skill?.name || skill?.id || t('skills.drawer.detailsFallback')}
      titleExtra={skill ? (
        <>
          <SkillSourceBadgeView skill={skill} />
          {centerScope && <PluginSlot ownerPluginId="builtin:skill" name={SKILL_BADGE_SLOT} inline
            slotProps={{ scope: centerScope, skill, placement: 'detail' } satisfies SkillBadgeSlotProps} />}
        </>
      ) : undefined}
      meta={skill ? <MonoId value={skill.id} /> : undefined}
      headerDetails={
        <>
          {skill?.disableModelInvocation && <div className="text-subtle">{t('skills.drawer.explicitUse')}</div>}
          <SkillProvenance skill={skill} scope={nodeScope} onOpenOwner={handleOpenOwner} lineClassName="text-subtle" />
          {skill && centerScope && <PluginSlot ownerPluginId="builtin:skill" name={SKILL_DETAIL_SECTION_SLOT}
            slotProps={{ scope: centerScope, skill } satisfies SkillDetailSlotProps} />}
        </>
      }
      aria-label={skill ? t('skills.drawer.detailsTitle', { name: skill.name || skill.id }) : t('skills.drawer.detailsFallback')}
      closeLabel={t('common.close')}
    >
      <SkillReaderView skill={skill} open={open} inline={inline} initialContent={initialContent} nodeScope={nodeScope} readSkill={readSkill} filePresentation={filePresentation} />
    </ModalDialog>
  )
}
