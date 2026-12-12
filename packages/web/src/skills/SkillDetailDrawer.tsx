import type * as React from 'react'
import type { SkillSummary } from '@helmx/protocol/browser'
import { Badge, Button, DetailDrawer, HelmxIcon, MonoId, Stack } from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { getStandbyDraft, standbyDraftKey, updateStandbyDraft } from '../conversation/standby-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useOptionalStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import {
  buildSkillKitSyncDraft,
  formatSkillKitAssetSummary,
  getSkillKitBadge,
  isSkillKitPendingSync,
  resolveSkillKitSyncTarget,
  summarizeSkillReferences,
  type SkillKitStatusSummary,
} from './skill-center-model.js'
import type { SkillScope } from './skill-scope-model.js'
import { SkillProvenance, SkillReaderView, SkillSourceBadgeView } from './SkillReaderView.js'

export interface SkillDetailDrawerProps {
  skill: SkillSummary | null
  open: boolean
  onClose: () => void
  isSplit?: boolean
  onOpenOwner?: (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => void
  kitStatus?: SkillKitStatusSummary
  onSyncKit?: (skill: SkillSummary) => void
  inline?: boolean
  initialContent?: string
  readSkill?: (id: string, path?: string) => Promise<{ text: string }>
  nodeScope?: SkillScope
}

export function SkillDetailDrawer({
  skill,
  open,
  onClose,
  isSplit = false,
  onOpenOwner,
  kitStatus,
  onSyncKit,
  inline = false,
  initialContent,
  readSkill,
  nodeScope,
}: SkillDetailDrawerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const actions = useOptionalStoreActions()
  const refSummary = skill ? summarizeSkillReferences(skill.references) : null
  const kitBadge = skill !== null && refSummary !== null ? getSkillKitBadge(refSummary.hasKit, kitStatus, t) : null
  const kitAssetSummary =
    kitStatus !== undefined && kitStatus.status !== 'invalid_manifest'
      ? formatSkillKitAssetSummary(kitStatus, t)
      : ''

  const handleOpenOwner =
    onOpenOwner !== undefined || actions !== null
      ? (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => {
          if (onOpenOwner) onOpenOwner(target)
          else actions?.openTarget(target, isSplit ? { split: true } : undefined)
        }
      : undefined

  const handleSyncKit = (targetSkill: SkillSummary): void => {
    if (onSyncKit) { onSyncKit(targetSkill); return }
    const target = resolveSkillKitSyncTarget()
    const draftKey = standbyDraftKey({ panel: 'primary', profileId: target.profileId })
    const currentDraft = getStandbyDraft(draftKey)
    if (!currentDraft.sending && currentDraft.conversationId === undefined) {
      updateStandbyDraft(draftKey, { text: buildSkillKitSyncDraft(targetSkill.id, t), templateSession: undefined })
    }
    openStandbyWithFocus({ panel: 'primary', profileId: target.profileId }, () => actions?.openTarget(target))
  }

  return (
    <DetailDrawer
      open={open}
      inline={inline}
      onClose={onClose}
      overlayClassName="skill-drawer-backdrop"
      className="skill-drawer-content"
      title={skill?.name || skill?.id || t('skills.drawer.detailsFallback')}
      titleClassName="break-word"
      titleExtra={
        skill || kitBadge ? (
          <>
            <SkillSourceBadgeView skill={skill} />
            {kitBadge && (
              <Badge
                tone={kitBadge.tone}
                icon={kitBadge.icon}
                title={kitBadge.title}
                data-kit-status={kitStatus?.status ?? 'manifest'}
              >
                {kitBadge.label}
              </Badge>
            )}
          </>
        ) : undefined
      }
      meta={skill ? <MonoId value={skill.id} /> : undefined}
      metaClassName="text-subtle break-word"
      belowTitle={
        <>
          <SkillProvenance skill={skill} scope={nodeScope} onOpenOwner={handleOpenOwner} lineClassName="text-subtle" />
          {kitStatus?.status === 'invalid_manifest' && (
            <div className="skill-drawer-kit-warning break-word" role="alert">
              <HelmxIcon name="alert-triangle" size={12} />
              <span>
                {kitStatus.error
                  ? t('skills.kit.invalidManifestDetail', { error: kitStatus.error })
                  : t('skills.kit.badgeInvalidTitle')}
              </span>
            </div>
          )}
          {skill !== null && isSkillKitPendingSync(kitStatus) && (
            <Stack direction="horizontal" gap="xs" align="center" wrap className="skill-drawer-kit-bar">
              {kitAssetSummary !== '' && <span className="text-subtle">{kitAssetSummary}</span>}
              <Button
                variant="secondary"
                size="xs"
                icon="bot"
                className="skill-drawer-kit-sync-btn"
                title={t('skills.kit.syncWithAssistantTitle', { id: skill.id })}
                onClick={() => handleSyncKit(skill)}
              >
                {t('skills.kit.syncWithAssistant')}
              </Button>
            </Stack>
          )}
        </>
      }
      aria-label={
        skill
          ? t('skills.drawer.detailsTitle', { name: skill.name || skill.id })
          : t('skills.drawer.detailsFallback')
      }
      closeLabel={t('common.close')}
    >
      <SkillReaderView
        skill={skill}
        open={open}
        inline={inline}
        initialContent={initialContent}
        readSkill={readSkill}
      />
    </DetailDrawer>
  )
}
