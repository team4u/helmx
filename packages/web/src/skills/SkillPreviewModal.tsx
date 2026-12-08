/**
 * Dockable skill preview modal for conversation `/skill:<id>` deep-links and
 * host viewer window pool (`modal=skill&id=<skillId>[&conv=<conversationId>]`).
 *
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useMemo, useRef, type ReactNode } from 'react'
import {
  Badge,
  Button,
  HelmxIcon,
  IconButton,
  ModalDialog,
  MonoId,
  Stack,
  type BadgeTone,
  type ModalWindowMode,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversationDetail,
  useConversations,
  useConversationSummary,
  useProfilesSlice,
  useSkills,
  useSseConnected,
  useStoreActions,
} from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import {
  getSkillSourceBadge,
  resolveSkillOwnerTarget,
  skillsApi,
} from './skill-center-model.js'
import {
  parseSkillReadResult,
  readScopedSkillFile,
  type ScopedSkillTransport,
} from './skill-scope-api.js'
import {
  isNodeSourceSkill,
  skillCenterTarget,
  type SkillScope,
} from './skill-scope-model.js'
import { SkillReaderView } from './SkillReaderView.js'
import { useScopedSkillCatalog } from './use-scoped-skills.js'

export interface SkillPreviewModalProps {
  skillId: string
  conversationId?: number
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  inline?: boolean
  catalogTransport?: Pick<ScopedSkillTransport, 'listCatalog'>
  readTransport?: Pick<ScopedSkillTransport, 'readFile'>
}

export function SkillPreviewModal({
  skillId,
  conversationId,
  windowId,
  onWindowModeChange,
  onClose,
  inline = false,
  catalogTransport,
  readTransport,
}: SkillPreviewModalProps): ReactNode {
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const hubSkills = useSkills()
  const { assetsLoaded } = useProfilesSlice()
  const conversations = useConversations()
  const convSummary = useConversationSummary(conversationId)
  const convDetail = useConversationDetail(conversationId)
  const conv = convSummary ?? convDetail
  const sseConnected = useSseConnected()
  const actions = useStoreActions()

  const windowModeRef = useRef<ModalWindowMode>('modal')
  const handleWindowModeChange = useCallback(
    (mode: ModalWindowMode) => {
      windowModeRef.current = mode
      onWindowModeChange?.(mode)
    },
    [onWindowModeChange],
  )

  const navigateAndCloseIfForeground = useCallback(
    (target: ResolvedTarget) => {
      if (windowModeRef.current !== 'docked' && windowModeRef.current !== 'minimized') {
        onClose()
      }
      actions.openTarget(target)
    },
    [actions, onClose],
  )

  const convNodeId = conv !== undefined ? (conv.nodeId && conv.nodeId !== '' ? conv.nodeId : 'local') : undefined
  const convCwd = conv !== undefined ? (conv.cwd && conv.cwd !== '' ? conv.cwd : undefined) : undefined

  const scope = useMemo<SkillScope | undefined>(() => {
    if (conversationId === undefined || convNodeId === undefined) return undefined
    if (convNodeId === 'local' && convCwd === undefined) return undefined
    return {
      nodeId: convNodeId,
      ...(convCwd !== undefined ? { cwd: convCwd } : {}),
    }
  }, [conversationId, convNodeId, convCwd])

  const scopedCatalog = useScopedSkillCatalog(scope, t, 0, catalogTransport)

  let catalogLoading = false
  let catalogError: string | null = null
  const skillsList =
    scope !== undefined ? (scopedCatalog.catalog?.skills ?? []) : hubSkills

  if (conversationId !== undefined) {
    if (conv === undefined) {
      if (!sseConnected && conversations.length === 0) {
        catalogLoading = true
      } else {
        catalogError = t('skills.preview.conversationNotFound', { id: conversationId })
      }
    } else if (scope !== undefined) {
      if (scopedCatalog.loading || (scopedCatalog.catalog === null && scopedCatalog.error === null)) {
        catalogLoading = true
      } else if (scopedCatalog.error !== null) {
        catalogError = t('skills.scope.loadFailed', { error: scopedCatalog.error })
      }
    } else if (!assetsLoaded && hubSkills.length === 0) {
      catalogLoading = true
    }
  } else if (!assetsLoaded && hubSkills.length === 0) {
    catalogLoading = true
  }

  const skill = useMemo(
    () => (catalogLoading || catalogError !== null ? null : (skillsList.find((s) => s.id === skillId) ?? null)),
    [catalogLoading, catalogError, skillsList, skillId],
  )

  if (!catalogLoading && catalogError === null && skill === null) {
    if (scopedCatalog.error !== null) {
      catalogError = t('skills.scope.loadFailed', { error: scopedCatalog.error })
    } else if (scopedCatalog.catalog?.nodeUnavailable !== undefined) {
      catalogError = t('skills.scope.nodeUnavailable', { reason: scopedCatalog.catalog.nodeUnavailable })
    } else {
      catalogError = t('skills.preview.notFound', { id: skillId })
    }
  }

  const isNodeSkill = skill !== null && isNodeSourceSkill(skill)
  const reader = useMemo(() => {
    if (scope !== undefined && isNodeSkill) {
      return (id: string, path?: string) => readScopedSkillFile(scope, id, path, t, readTransport)
    }
    if (readTransport !== undefined) {
      return (id: string, path?: string) =>
        readTransport
          .readFile(id, path !== undefined && path !== '' ? path : undefined)
          .then((raw) => parseSkillReadResult(raw, t))
    }
    return (id: string, path?: string) => skillsApi.read(id, path)
  }, [scope, isNodeSkill, t, readTransport])

  const displayTitle = skill?.name || skill?.id || skillId
  const sourceBadge = skill ? getSkillSourceBadge(skill, t) : null
  const badgeTone: BadgeTone =
    sourceBadge?.variant === 'agents' || sourceBadge?.variant === 'node' || sourceBadge?.variant === 'core'
      ? 'accent'
      : 'neutral'
  const isDiscoveryRoot = skill?.source === 'agents' || skill?.source === 'node'
  const ownerTarget = skill !== null && !isDiscoveryRoot ? resolveSkillOwnerTarget(skill.managedByPlugin) : null

  const canOpenInCenter = skill !== null && !(skill.source === 'node' && scope?.cwd !== undefined)
  const openCenterTarget = skillCenterTarget(
    scope?.nodeId && scope.nodeId !== 'local' ? scope.nodeId : undefined,
    { skillId },
  )

  const showMachineShared = skill?.source === 'agents'
  const showNodeSource = skill?.source === 'node' && scope !== undefined
  const showOwner = ownerTarget !== null && Boolean(skill?.managedByPlugin)
  const hasProvenance = showMachineShared || showNodeSource || showOwner

  return (
    <ModalDialog
      open
      dockable
      windowId={windowId}
      windowTitle={displayTitle}
      onWindowModeChange={handleWindowModeChange}
      inline={inline}
      onClose={onClose}
      size={isMobile ? 'fullscreen' : 'lg'}
      flushBody
      icon="sparkles"
      className="skill-preview-modal"
      title={<span className="preview-modal-title" title={displayTitle}>{displayTitle}</span>}
      titleExtra={
        <>
          {sourceBadge ? (
            <Badge
              tone={badgeTone}
              mono={sourceBadge.variant === 'plugin'}
              title={t('skills.card.sourceTitle', { label: sourceBadge.label })}
            >
              {sourceBadge.label}
            </Badge>
          ) : null}
          <MonoId value={skill?.id ?? skillId} />
        </>
      }
      headerActions={
        canOpenInCenter ? (
          isMobile ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon={<HelmxIcon name="arrow-up-right" size={13} />}
              label={t('skills.preview.openInCenter')}
              onClick={() => navigateAndCloseIfForeground(openCenterTarget)}
            />
          ) : (
            <Button
              variant="ghost"
              size="sm"
              icon="arrow-up-right"
              title={t('skills.preview.openInCenter')}
              onClick={() => navigateAndCloseIfForeground(openCenterTarget)}
            >
              <span className="pane-action-label">{t('skills.preview.openInCenter')}</span>
            </Button>
          )
        ) : undefined
      }
      closeLabel={t('common.close')}
      aria-label={t('skills.drawer.detailsTitle', { name: displayTitle })}
    >
      <div className="skill-preview-modal-body flex-1 flex-col gap-2">
        {hasProvenance ? (
          <div className="skill-preview-modal-provenance flex-col gap-1 shrink-0 text-sm text-subtle">
            {showMachineShared ? (
              <div>{t('skills.drawer.machineSharedRoot')}</div>
            ) : null}
            {showNodeSource ? (
              <div
                className="break-word"
                title={scope.cwd ? `${scope.nodeId} ${scope.cwd}` : scope.nodeId}
              >
                {scope.cwd
                  ? t('skills.drawer.nodeWorkspaceSource', { node: scope.nodeId, cwd: scope.cwd })
                  : t('skills.drawer.nodeSource', { node: scope.nodeId })}
              </div>
            ) : null}
            {showOwner && ownerTarget !== null && skill?.managedByPlugin ? (
              <Stack direction="horizontal" gap="xs" align="center" wrap>
                <span>{t('skills.drawer.managedByOwner', { owner: skill.managedByPlugin })}</span>
                <Button
                  variant="ghost"
                  size="xs"
                  icon="arrow-up-right"
                  onClick={() => navigateAndCloseIfForeground(ownerTarget)}
                >
                  {ownerTarget.tab === 'core'
                    ? t('skills.drawer.openCoreOwner')
                    : t('skills.drawer.openPluginOwner')}
                </Button>
              </Stack>
            ) : null}
          </div>
        ) : null}
        <SkillReaderView
          skill={skill}
          open
          inline={inline}
          readSkill={reader}
          catalogLoading={catalogLoading}
          catalogError={catalogError}
        />
      </div>
    </ModalDialog>
  )
}
