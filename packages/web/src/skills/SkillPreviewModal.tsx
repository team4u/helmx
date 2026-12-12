import { useCallback, useMemo, useRef, type ReactNode } from 'react'
import { ModalDialog, MonoId, type ModalWindowMode } from '@helmx/ui'
import { ToolbarAction } from '../centers/CenterPrimitives.js'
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
import { skillsApi } from './skill-center-model.js'
import { parseSkillReadResult, readScopedSkillFile, type ScopedSkillTransport } from './skill-scope-api.js'
import { isNodeSourceSkill, skillCenterTarget, type SkillScope } from './skill-scope-model.js'
import { SkillProvenance, SkillReaderView, SkillSourceBadgeView } from './SkillReaderView.js'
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

  const navigateAndCloseIfForeground = useCallback(
    (target: ResolvedTarget) => {
      if (windowModeRef.current !== 'docked' && windowModeRef.current !== 'minimized') onClose()
      actions.openTarget(target)
    },
    [actions, onClose],
  )

  const convNodeId = conv ? (conv.nodeId || 'local') : undefined
  const convCwd = conv?.cwd || undefined
  const scope = useMemo<SkillScope | undefined>(() => {
    if (conversationId === undefined || convNodeId === undefined) return undefined
    if (convNodeId === 'local' && convCwd === undefined) return undefined
    return { nodeId: convNodeId, ...(convCwd !== undefined ? { cwd: convCwd } : {}) }
  }, [conversationId, convNodeId, convCwd])

  const scopedCatalog = useScopedSkillCatalog(scope, t, 0, catalogTransport)
  const skillsList = scope !== undefined ? (scopedCatalog.catalog?.skills ?? []) : hubSkills

  let catalogLoading = false
  let catalogError: string | null = null
  if (conversationId !== undefined) {
    if (conv === undefined) {
      if (!sseConnected && conversations.length === 0) catalogLoading = true
      else catalogError = t('skills.preview.conversationNotFound', { id: conversationId })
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
    catalogError =
      scopedCatalog.error !== null
        ? t('skills.scope.loadFailed', { error: scopedCatalog.error })
        : scopedCatalog.catalog?.nodeUnavailable !== undefined
          ? t('skills.scope.nodeUnavailable', { reason: scopedCatalog.catalog.nodeUnavailable })
          : t('skills.preview.notFound', { id: skillId })
  }

  const isNodeSkill = skill !== null && isNodeSourceSkill(skill)
  const reader = useMemo(() => {
    if (scope !== undefined && isNodeSkill) {
      return (id: string, path?: string) => readScopedSkillFile(scope, id, path, t, readTransport)
    }
    if (readTransport !== undefined) {
      return (id: string, path?: string) =>
        readTransport.readFile(id, path || undefined).then((raw) => parseSkillReadResult(raw, t))
    }
    return (id: string, path?: string) => skillsApi.read(id, path)
  }, [scope, isNodeSkill, t, readTransport])

  const displayTitle = skill?.name || skill?.id || skillId
  const canOpenInCenter = skill !== null && !(skill.source === 'node' && scope?.cwd !== undefined)
  const openCenterTarget = skillCenterTarget(
    scope?.nodeId && scope.nodeId !== 'local' ? scope.nodeId : undefined,
    { skillId },
  )

  return (
    <ModalDialog
      open
      dockable
      windowId={windowId}
      windowTitle={displayTitle}
      onWindowModeChange={(mode) => { windowModeRef.current = mode; onWindowModeChange?.(mode) }}
      inline={inline}
      onClose={onClose}
      size={isMobile ? 'fullscreen' : 'lg'}
      flushBody
      icon="sparkles"
      className="skill-preview-modal"
      title={<span className="preview-modal-title" title={displayTitle}>{displayTitle}</span>}
      titleExtra={
        <>
          <SkillSourceBadgeView skill={skill} />
          <MonoId value={skill?.id ?? skillId} />
        </>
      }
      headerActions={
        canOpenInCenter ? (
          <ToolbarAction
            variant="ghost"
            icon="arrow-up-right"
            title={t('skills.preview.openInCenter')}
            aria-label={t('skills.preview.openInCenter')}
            onClick={() => navigateAndCloseIfForeground(openCenterTarget)}
            label={t('skills.preview.openInCenter')}
          />
        ) : undefined
      }
      closeLabel={t('common.close')}
      aria-label={t('skills.drawer.detailsTitle', { name: displayTitle })}
    >
      <div className="skill-preview-modal-body flex-1 flex-col gap-2">
        <SkillProvenance
          skill={skill}
          scope={scope}
          onOpenOwner={navigateAndCloseIfForeground}
          className="skill-preview-modal-provenance flex-col gap-1 shrink-0 text-sm text-subtle"
        />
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
