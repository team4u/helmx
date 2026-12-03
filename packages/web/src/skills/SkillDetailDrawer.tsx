import type * as React from 'react'
import type { SkillSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  DetailDrawer,
  MonoId,
  Stack,
  type BadgeTone,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useOptionalStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import {
  getSkillSourceBadge,
  resolveSkillOwnerTarget,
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
 * - header shows the icon, name, source badge (built-in / shared / workspace /
 *   plugin), skill ID and the close button;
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
  const isDiscoveryRoot = skill?.source === 'agents' || skill?.source === 'node'
  const ownerTarget = skill !== null && !isDiscoveryRoot ? resolveSkillOwnerTarget(skill.managedByPlugin) : null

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
        sourceBadge ? (
          <Badge
            tone={badgeTone}
            mono={sourceBadge.variant === 'plugin'}
            title={t('skills.card.sourceTitle', { label: sourceBadge.label })}
          >
            {sourceBadge.label}
          </Badge>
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
