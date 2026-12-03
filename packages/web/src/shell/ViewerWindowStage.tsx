/**
 * Bounded keep-alive viewer stage for host preview windows
 * (`ArtifactPreviewModal`, `WorkspaceFilePreviewModal`, `HubChangelogModal`, `SkillPreviewModal`).
 *
 * Keeps docked and minimized viewer instances mounted with stable React keys
 * across `activeModal` transitions, `Mod+K` / `Mod+/` transient command modals,
 * and conversation switches, while pruning viewers bound to deleted conversations.
 *
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import {
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import {
  LoadingState,
  useModalWindowRegistry,
  type ModalWindowMode,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isSameRightStageStack } from '../lib/right-stage-model.js'
import {
  HelmxExternalStoreContext,
  useActiveModal,
  useConversations,
  useLocationTargets,
  useRightStack,
  useStoreActions,
} from '../lib/store-context.js'
import { isSameResolvedTarget } from '../lib/types.js'
import type { ArtifactPreviewModalProps } from '../conversation/ArtifactPreviewModal.js'
import type { WorkspaceFilePreviewModalProps } from '../conversation/WorkspaceFilePreviewModal.js'
import type { HubChangelogModalProps } from '../modals/HubChangelogModal.js'
import type { SkillPreviewModalProps } from '../skills/SkillPreviewModal.js'
import {
  applyViewerWindowModeChange,
  isTransientOverlayModal,
  isViewerModal,
  pruneDeletedConversationsFromPool,
  reconcileViewerPoolOnActiveModal,
  removeViewerByKey,
  viewerModalKey,
  type ViewerModalSpec,
  type ViewerPoolItem,
} from './viewer-window-pool-model.js'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export interface ViewerWindowStageProps {
  ArtifactPreviewModal: ComponentType<ArtifactPreviewModalProps>
  WorkspaceFilePreviewModal: ComponentType<WorkspaceFilePreviewModalProps>
  HubChangelogModal: ComponentType<HubChangelogModalProps>
  SkillPreviewModal: ComponentType<SkillPreviewModalProps>
}

export function ViewerWindowStage({
  ArtifactPreviewModal,
  WorkspaceFilePreviewModal,
  HubChangelogModal,
  SkillPreviewModal,
}: ViewerWindowStageProps): ReactNode {
  const { t } = useWebLocale()
  const externalStore = useContext(HelmxExternalStoreContext)
  const activeModal = useActiveModal()
  const conversations = useConversations()
  const { primaryTarget } = useLocationTargets()
  const rightStack = useRightStack()
  const { setActiveModal } = useStoreActions()
  const registry = useModalWindowRegistry()

  const [pool, setPool] = useState<ReadonlyArray<ViewerPoolItem>>(() =>
    isViewerModal(activeModal)
      ? [{ key: viewerModalKey(activeModal), spec: activeModal, parked: false, suspendedByTransient: false }]
      : [],
  )
  const [prevActiveModal, setPrevActiveModal] = useState(activeModal)
  const transientEntryStageRef = useRef<{
    primaryTarget: typeof primaryTarget
    rightStack: typeof rightStack
  } | null>(null)
  const pendingActionRef = useRef<{
    matchedParkedKey: string | null
    restoreSuspendedSpec: ViewerModalSpec | null
  }>({ matchedParkedKey: null, restoreSuspendedSpec: null })
  const catalogLoadedRef = useRef(false)

  if (activeModal !== prevActiveModal) {
    if (!isTransientOverlayModal(prevActiveModal) && isTransientOverlayModal(activeModal)) {
      transientEntryStageRef.current = { primaryTarget, rightStack }
    }
    const entryStage = transientEntryStageRef.current
    const navigatedWhileTransient =
      isTransientOverlayModal(prevActiveModal) &&
      entryStage !== null &&
      (!isSameResolvedTarget(entryStage.primaryTarget, primaryTarget) ||
        !isSameRightStageStack(entryStage.rightStack, rightStack))

    if (!isTransientOverlayModal(activeModal)) {
      transientEntryStageRef.current = null
    }

    const reconciled = reconcileViewerPoolOnActiveModal(pool, prevActiveModal, activeModal, {
      navigatedWhileTransient,
    })
    setPrevActiveModal(activeModal)
    setPool(reconciled.pool)
    pendingActionRef.current = {
      matchedParkedKey: reconciled.matchedParkedKey,
      restoreSuspendedSpec: reconciled.restoreSuspendedSpec,
    }
  }

  useIsomorphicLayoutEffect(() => {
    const { matchedParkedKey, restoreSuspendedSpec } = pendingActionRef.current
    if (matchedParkedKey === null && restoreSuspendedSpec === null) return
    pendingActionRef.current = { matchedParkedKey: null, restoreSuspendedSpec: null }

    if (matchedParkedKey !== null && registry !== null) {
      const entry = registry.getEntry(matchedParkedKey)
      if (entry?.mode === 'minimized') {
        const willDock = entry.restoreMode === 'docked' && registry.getSnapshot().canDock
        registry.restore(matchedParkedKey)
        if (willDock) {
          if (externalStore) externalStore.pendingHistoryMode = 'replace'
          setActiveModal(null)
        }
      } else if (entry?.mode === 'docked') {
        if (externalStore) externalStore.pendingHistoryMode = 'replace'
        setActiveModal(null)
      }
      return
    }

    if (restoreSuspendedSpec !== null) {
      setActiveModal(restoreSuspendedSpec)
    }
  })

  useIsomorphicLayoutEffect(() => {
    if (conversations.length > 0) {
      catalogLoadedRef.current = true
      const validIds = new Set(conversations.map((c) => c.id))
      setPool((current) => pruneDeletedConversationsFromPool(current, validIds))
      return
    }
    if (!catalogLoadedRef.current) return
    catalogLoadedRef.current = false
    setPool((current) => (current.length === 0 ? current : []))
  }, [conversations])

  const activeModalRef = useRef(activeModal)
  activeModalRef.current = activeModal
  const readCurrentModal = () => (externalStore ? externalStore.getActiveModal() : activeModalRef.current)

  const handleWindowModeChange = (key: string, spec: ViewerModalSpec, mode: ModalWindowMode): void => {
    setPool((current) => applyViewerWindowModeChange(current, key, mode))
    const currentModal = readCurrentModal()
    if (mode === 'docked' || mode === 'minimized') {
      if (isViewerModal(currentModal) && viewerModalKey(currentModal) === key) {
        setActiveModal(null)
      }
    } else if (!isTransientOverlayModal(currentModal)) {
      setActiveModal(spec)
    }
  }

  const handleCloseViewer = (key: string): void => {
    setPool((current) => removeViewerByKey(current, key))
    const currentModal = readCurrentModal()
    if (isViewerModal(currentModal) && viewerModalKey(currentModal) === key) {
      setActiveModal(null)
    }
  }

  if (pool.length === 0) return null

  return (
    <>
      {pool.map((item) => {
        const { key, spec, parked } = item
        const fallbackClass = parked ? 'screen-loading' : 'screen-loading screen-loading-overlay'
        const onModeChange = (mode: ModalWindowMode) => handleWindowModeChange(key, spec, mode)
        const onClose = () => handleCloseViewer(key)

        if (spec.kind === 'hub-changelog') {
          return (
            <Suspense
              key={key}
              fallback={
                <div className={fallbackClass}>
                  <LoadingState label={t('shell.hubChangelog.loading')} iconSize={13} />
                </div>
              }
            >
              <HubChangelogModal
                windowId={key}
                from={spec.from}
                onWindowModeChange={onModeChange}
                onClose={onClose}
              />
            </Suspense>
          )
        }

        if (spec.kind === 'artifact-preview') {
          return (
            <Suspense
              key={key}
              fallback={
                <div className={fallbackClass}>
                  <LoadingState label={t('conv.shell.loadingPreview')} iconSize={13} />
                </div>
              }
            >
              <ArtifactPreviewModal
                windowId={key}
                artifactId={spec.artifactId}
                conversationId={spec.conversationId}
                onWindowModeChange={onModeChange}
                onClose={onClose}
              />
            </Suspense>
          )
        }

        if (spec.kind === 'skill-preview') {
          return (
            <Suspense
              key={key}
              fallback={
                <div className={fallbackClass}>
                  <LoadingState label={t('skills.drawer.readingContent')} iconSize={13} />
                </div>
              }
            >
              <SkillPreviewModal
                windowId={key}
                skillId={spec.skillId}
                conversationId={spec.conversationId}
                onWindowModeChange={onModeChange}
                onClose={onClose}
              />
            </Suspense>
          )
        }

        return (
          <Suspense
            key={key}
            fallback={
              <div className={fallbackClass}>
                <LoadingState label={t('conv.shell.loadingPreview')} iconSize={13} />
              </div>
            }
          >
            <WorkspaceFilePreviewModal
              windowId={key}
              conversationId={spec.conversationId}
              path={spec.path}
              startLine={spec.startLine}
              endLine={spec.endLine}
              onWindowModeChange={onModeChange}
              onClose={onClose}
            />
          </Suspense>
        )
      })}
    </>
  )
}
