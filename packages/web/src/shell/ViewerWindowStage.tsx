import { Suspense, useContext, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { LoadingState, useIsomorphicLayoutEffect, useModalWindowRegistry, type ModalWindowMode } from '@helmx/ui'
import { isDocumentModal } from '../lib/preview-model.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isSameRightStageState } from '../lib/right-stage-model.js'
import {
  HelmxExternalStoreContext,
  useActiveModal,
  useConversations,
  useLocationTargets,
  useRightStage,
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
  const rightStage = useRightStage()
  const { setActiveModal } = useStoreActions()
  const registry = useModalWindowRegistry()

  const [pool, setPool] = useState<ReadonlyArray<ViewerPoolItem>>(() =>
    isViewerModal(activeModal)
      ? [{ key: viewerModalKey(activeModal), spec: activeModal, parked: false, suspendedByTransient: false }]
      : [],
  )
  const [prevActiveModal, setPrevActiveModal] = useState(activeModal)
  const transientStageRef = useRef<{ primaryTarget: typeof primaryTarget; rightStage: typeof rightStage } | null>(null)
  const pendingRef = useRef<{ matchedParkedKey: string | null; restoreSuspendedSpec: ViewerModalSpec | null }>({
    matchedParkedKey: null,
    restoreSuspendedSpec: null,
  })
  const catalogLoadedRef = useRef(false)
  const parkedOrigins = useRef(new Map<string, HTMLElement>())

  if (activeModal !== prevActiveModal) {
    if (!isTransientOverlayModal(prevActiveModal) && isTransientOverlayModal(activeModal)) {
      transientStageRef.current = { primaryTarget, rightStage }
    }
    const entryStage = transientStageRef.current
    const navigatedWhileTransient =
      isTransientOverlayModal(prevActiveModal) &&
      entryStage !== null &&
      (!isSameResolvedTarget(entryStage.primaryTarget, primaryTarget) ||
        !isSameRightStageState(entryStage.rightStage, rightStage))
    if (!isTransientOverlayModal(activeModal)) transientStageRef.current = null
    const reconciled = reconcileViewerPoolOnActiveModal(pool, prevActiveModal, activeModal, { navigatedWhileTransient })
    setPrevActiveModal(activeModal)
    setPool(reconciled.pool)
    pendingRef.current = {
      matchedParkedKey: reconciled.matchedParkedKey,
      restoreSuspendedSpec: reconciled.restoreSuspendedSpec,
    }
  }

  useIsomorphicLayoutEffect(() => {
    const { matchedParkedKey, restoreSuspendedSpec } = pendingRef.current
    if (matchedParkedKey === null && restoreSuspendedSpec === null) return
    pendingRef.current = { matchedParkedKey: null, restoreSuspendedSpec: null }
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
    if (restoreSuspendedSpec !== null) setActiveModal(restoreSuspendedSpec)
  })

  useIsomorphicLayoutEffect(() => {
    if (conversations.length > 0) {
      catalogLoadedRef.current = true
      const validIds = new Set(conversations.map((c) => c.id))
      setPool((cur) => pruneDeletedConversationsFromPool(cur, validIds))
      return
    }
    if (!catalogLoadedRef.current) return
    catalogLoadedRef.current = false
    setPool((cur) => (cur.length === 0 ? cur : []))
  }, [conversations])

  const activeModalRef = useRef(activeModal)
  activeModalRef.current = activeModal
  const readCurrentModal = () => (externalStore ? externalStore.getActiveModal() : activeModalRef.current)

  useIsomorphicLayoutEffect(() => {
    const parked = new Set(pool.filter((item) => item.parked).map((item) => item.key))
    for (const key of parkedOrigins.current.keys()) {
      if (!parked.has(key)) parkedOrigins.current.delete(key)
    }
  }, [pool])

  const handleModeChange = (key: string, spec: ViewerModalSpec, mode: ModalWindowMode): void => {
    setPool((cur) => applyViewerWindowModeChange(cur, key, mode))
    const curModal = readCurrentModal()
    const memory = externalStore?.previews
    if (mode === 'docked' || mode === 'minimized') {
      if (isViewerModal(curModal) && viewerModalKey(curModal) === key) {
        if (isDocumentModal(spec) && memory?.origin) {
          parkedOrigins.current.set(key, memory.origin)
          memory.origin = null
        }
        setActiveModal(null)
      }
    } else if (!isTransientOverlayModal(curModal)) {
      const origin = parkedOrigins.current.get(key)
      if (memory && origin && curModal !== spec) memory.origin = origin.isConnected ? origin : null
      setActiveModal(spec)
    }
  }

  const handleClose = (key: string): void => {
    setPool((cur) => removeViewerByKey(cur, key))
    const curModal = readCurrentModal()
    if (isViewerModal(curModal) && viewerModalKey(curModal) === key) setActiveModal(null)
  }

  const returnFocusFromDocument = (event: Event): void => {
    const memory = externalStore?.previews
    if (!memory || readCurrentModal() !== null) return
    const origin = memory.origin
    memory.origin = null
    memory.onPromote = undefined
    if (memory.handingOff) {
      memory.handingOff = false
      const right = document.querySelector<HTMLElement>('[data-helmx-panel="split"]:not([hidden])')
      if (right !== null) {
        event.preventDefault()
        right.focus({ preventScroll: true })
      }
      return
    }
    const active = document.activeElement
    if (active?.closest('.composer-textarea')) { event.preventDefault(); return }
    if (origin && isElementVisibleInDocument(origin, { checkInert: true, checkVisibilityStyle: true })) {
      event.preventDefault()
      origin.focus({ preventScroll: true })
    }
  }

  if (pool.length === 0) return null

  return (
    <>
      {pool.map(({ key, spec, parked }) => {
        const onWindowModeChange = (mode: ModalWindowMode) => handleModeChange(key, spec, mode)
        const onClose = () => handleClose(key)
        const loadingLabel =
          spec.kind === 'hub-changelog'
            ? t('shell.hubChangelog.loading')
            : spec.kind === 'skill-preview'
              ? t('skills.drawer.readingContent')
              : t('common.loadingPreview')
        const content =
          spec.kind === 'hub-changelog' ? (
            <HubChangelogModal windowId={key} from={spec.from} onWindowModeChange={onWindowModeChange} onClose={onClose} />
          ) : spec.kind === 'artifact-preview' ? (
            <ArtifactPreviewModal
              windowId={key}
              artifactId={spec.artifactId}
              onCloseAutoFocus={returnFocusFromDocument}
              conversationId={spec.conversationId}
              onWindowModeChange={onWindowModeChange}
              onClose={onClose}
            />
          ) : spec.kind === 'skill-preview' ? (
            <SkillPreviewModal
              windowId={key}
              skillId={spec.skillId}
              conversationId={spec.conversationId}
              onWindowModeChange={onWindowModeChange}
              onClose={onClose}
            />
          ) : (
            <WorkspaceFilePreviewModal
              windowId={key}
              conversationId={spec.conversationId}
              path={spec.path}
              onCloseAutoFocus={returnFocusFromDocument}
              startLine={spec.startLine}
              endLine={spec.endLine}
              onWindowModeChange={onWindowModeChange}
              onClose={onClose}
            />
          )
        return (
          <Suspense
            key={key}
            fallback={
              <div className={parked ? 'screen-loading' : 'screen-loading screen-loading-overlay'}>
                <LoadingState label={loadingLabel} iconSize={13} />
              </div>
            }
          >
            {content}
          </Suspense>
        )
      })}
    </>
  )
}
