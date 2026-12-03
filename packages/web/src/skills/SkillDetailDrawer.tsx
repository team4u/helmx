import type * as React from 'react'
import type { SkillSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  DetailDrawer,
  HelmxIcon,
  MonoId,
  Stack,
  type BadgeTone,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { getStandbyDraft, standbyDraftKey, updateStandbyDraft } from '../conversation/standby-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useOptionalStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import {
  buildSkillKitSyncDraft,
  formatSkillKitAssetSummary,
  getSkillKitBadge,
  getSkillSourceBadge,
  isSkillKitPendingSync,
  resolveSkillKitSyncTarget,
  resolveSkillOwnerTarget,
  summarizeSkillReferences,
  type SkillKitStatusSummary,
} from './skill-center-model.js'
import type { SkillScope } from './skill-scope-model.js'
import { SkillReaderView } from './SkillReaderView.js'

export interface SkillDetailDrawerProps {
  skill: SkillSummary | null
  open: boolean
  onClose: () => void
  /** Whether the parent SkillCenter is mounted in the split pane (keeps owner navigation pane-aware). */
  isSplit?: boolean
  /** Optional pane-aware owner navigation callback (defaults to store openTarget honoring `isSplit`). */
  onOpenOwner?: (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => void
  /** Optional companion kit status resolved from the builtin:skill-kits.status plugin action. */
  kitStatus?: SkillKitStatusSummary
  /** Optional override for the assistant kit-sync handoff button. */
  onSyncKit?: (skill: SkillSummary) => void
  /** Render inline explicitly (for tests and unified SSR assertions). */
  inline?: boolean
  /** Initial content injection (mainly for SSR tests asserting the doc area). */
  initialContent?: string
  /** Custom file reading implementation; defaults to skillsApi.read. */
  readSkill?: (id: string, path?: string) => Promise<{ text: string }>
  /** Physical coordinates of the current scope: node-sourced skills display
   * their node workspace provenance (and are read via the caller's reader). */
  nodeScope?: SkillScope
}

/**
 * Skill center detail drawer with a compact file reader:
 * - built on the Radix UI Dialog wrapper, 520px-560px right slide-over;
 * - header shows the name, source & companion-kit badges, skill ID, provenance,
 *   optional assistant sync handoff button (prefills standby draft only), and
 *   the close button;
 * - delegates file selection, Markdown/source dual-mode rendering, and copy
 *   handling to `<SkillReaderView>`;
 * - follows the zero-emoji rule and Fast Refresh conventions strictly.
 */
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

  const sourceBadge = skill ? getSkillSourceBadge(skill, t) : null
  const badgeTone: BadgeTone =
    sourceBadge?.variant === 'agents' || sourceBadge?.variant === 'node' || sourceBadge?.variant === 'core'
      ? 'accent'
      : 'neutral'
  const refSummary = skill ? summarizeSkillReferences(skill.references) : null
  const kitBadge = skill !== null && refSummary !== null
    ? getSkillKitBadge(refSummary.hasKit, kitStatus, t)
    : null
  const showSyncKitButton = skill !== null && isSkillKitPendingSync(kitStatus)
  const kitAssetSummary =
    kitStatus !== undefined && kitStatus.status !== 'invalid_manifest'
      ? formatSkillKitAssetSummary(kitStatus, t)
      : ''
  const isDiscoveryRoot = skill?.source === 'agents' || skill?.source === 'node'
  const ownerTarget = skill !== null && !isDiscoveryRoot ? resolveSkillOwnerTarget(skill.managedByPlugin) : null

  const handleSyncKit = (targetSkill: SkillSummary): void => {
    if (onSyncKit !== undefined) {
      onSyncKit(targetSkill)
      return
    }
    const target = resolveSkillKitSyncTarget()
    const draftKey = standbyDraftKey({ panel: 'primary', profileId: target.profileId })
    const currentDraft = getStandbyDraft(draftKey)
    if (!currentDraft.sending && currentDraft.conversationId === undefined) {
      updateStandbyDraft(draftKey, {
        text: buildSkillKitSyncDraft(targetSkill.id, t),
        templateSession: undefined,
      })
    }
    openStandbyWithFocus(
      { panel: 'primary', profileId: target.profileId },
      () => actions?.openTarget(target),
    )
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
        sourceBadge || kitBadge ? (
          <>
            {sourceBadge && (
              <Badge
                tone={badgeTone}
                mono={sourceBadge.variant === 'plugin'}
                title={t('skills.card.sourceTitle', { label: sourceBadge.label })}
              >
                {sourceBadge.label}
              </Badge>
            )}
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
          {skill?.source === 'agents' && (
            <div className="text-subtle">{t('skills.drawer.machineSharedRoot')}</div>
          )}
          {skill?.source === 'node' && nodeScope !== undefined && (
            <div
              className="text-subtle break-word"
              title={nodeScope.cwd ? `${nodeScope.nodeId} ${nodeScope.cwd}` : nodeScope.nodeId}
            >
              {nodeScope.cwd
                ? t('skills.drawer.nodeWorkspaceSource', { node: nodeScope.nodeId, cwd: nodeScope.cwd })
                : t('skills.drawer.nodeSource', { node: nodeScope.nodeId })}
            </div>
          )}
          {ownerTarget !== null && skill?.managedByPlugin && (
            <Stack direction="horizontal" gap="xs" align="center" wrap className="text-subtle">
              <span>{t('skills.drawer.managedByOwner', { owner: skill.managedByPlugin })}</span>
              {(onOpenOwner !== undefined || actions !== null) && (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="arrow-up-right"
                  onClick={() => {
                    if (onOpenOwner !== undefined) onOpenOwner(ownerTarget)
                    else actions?.openTarget(ownerTarget, isSplit ? { split: true } : undefined)
                  }}
                >
                  {ownerTarget.tab === 'core'
                    ? t('skills.drawer.openCoreOwner')
                    : t('skills.drawer.openPluginOwner')}
                </Button>
              )}
            </Stack>
          )}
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
          {showSyncKitButton && skill !== null && (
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
