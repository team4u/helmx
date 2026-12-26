import { Suspense, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { LoadingState, useIsomorphicLayoutEffect } from '@helmx/ui'
import { isDocumentModal } from '../lib/preview-model.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isSameRightStageState } from '../lib/right-stage-model.js'
import {
  useHelmxExternalStore,
  useActiveModal,
  useHelmxSelector,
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
  isTransientOverlayModal,
  isViewerModal,
  pruneDeletedConversationsFromPool,
  reconcileViewerPoolOnActiveModal,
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
  const externalStore = useHelmxExternalStore()!
  const activeModal = useActiveModal()
  const summaries = useHelmxSelector(state => state.summaryById)
  const { primaryTarget } = useLocationTargets()
  const rightStage = useRightStage()
  const { setActiveModal } = useStoreActions()

  const [pool, setPool] = useState<ReadonlyArray<ViewerPoolItem>>(() =>
    reconcileViewerPoolOnActiveModal([], null, activeModal).pool,
  )
  const [prevActiveModal, setPrevActiveModal] = useState(activeModal)
  const transientStageRef = useRef<{ primaryTarget: typeof primaryTarget; rightStage: typeof rightStage } | null>(null)
  const restoreRef = useRef<ViewerModalSpec | undefined>(undefined)
  const catalogLoadedRef = useRef(false)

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
    const reconciled = reconcileViewerPoolOnActiveModal(pool, prevActiveModal, activeModal, navigatedWhileTransient)
    setPrevActiveModal(activeModal)
    setPool(reconciled.pool)
    restoreRef.current = reconciled.restore
  }

  useIsomorphicLayoutEffect(() => {
    if (!restoreRef.current) return
    const spec = restoreRef.current
    restoreRef.current = undefined
    setActiveModal(spec)
  })

  useIsomorphicLayoutEffect(() => {
    if (summaries.size) catalogLoadedRef.current = true
    if (catalogLoadedRef.current) setPool(cur => {
      if (!cur.length) return cur
      const next = pruneDeletedConversationsFromPool(cur, summaries)
      return next.length === cur.length ? cur : next
    })
  }, [summaries])

  const changeSuspension = ({ key, spec, suspension }: ViewerPoolItem, suspend: boolean): void => {
    const current = externalStore.getActiveModal()
    const memory = externalStore.previews
    if (suspend) {
      if (!isViewerModal(current) || viewerModalKey(current) !== key) return
      const source: ViewerPoolItem['suspension'] = {}
      if (isDocumentModal(spec)) {
        if (memory.origin) source.origin = new WeakRef(memory.origin)
        source.onPromote = memory.onPromote
        memory.origin = null
        memory.onPromote = undefined
      }
      setPool(items => items.map(item => item.key === key ? { ...item, suspension: source } : item))
      setActiveModal(null)
    } else if (suspension && current === null) {
      if (isDocumentModal(spec)) {
        const origin = suspension.origin?.deref()
        memory.origin = origin?.isConnected ? origin : null
        memory.onPromote = suspension.onPromote
      }
      setActiveModal(spec)
    }
  }

  const handleClose = (key: string): void => {
    setPool(items => items.filter(item => item.key !== key))
    const curModal = externalStore.getActiveModal()
    if (isViewerModal(curModal) && viewerModalKey(curModal) === key) setActiveModal(null)
  }

  const returnFocusFromDocument = (event: Event): void => {
    const memory = externalStore.previews
    if (externalStore.getActiveModal() !== null) return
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
      {pool.map(item => {
        const { key, spec, suspension } = item
        const previewProps = {
          suspended: !!suspension,
          onSuspendedChange: (suspended: boolean) => changeSuspension(item, suspended),
          onClose: () => handleClose(key),
        }
        const loadingLabel =
          spec.kind === 'hub-changelog'
            ? t('shell.hubChangelog.loading')
            : spec.kind === 'skill-preview'
              ? t('skills.drawer.readingContent')
              : t('common.loadingPreview')
        const content =
          spec.kind === 'hub-changelog' ? (
            <HubChangelogModal {...previewProps} from={spec.from} />
          ) : spec.kind === 'artifact-preview' ? (
            <ArtifactPreviewModal {...previewProps} artifactId={spec.artifactId} conversationId={spec.conversationId}
              onCloseAutoFocus={returnFocusFromDocument} />
          ) : spec.kind === 'skill-preview' ? (
            <SkillPreviewModal {...previewProps} skillId={spec.skillId} conversationId={spec.conversationId} />
          ) : (
            <WorkspaceFilePreviewModal {...previewProps} conversationId={spec.conversationId} path={spec.path}
              startLine={spec.startLine} endLine={spec.endLine} onCloseAutoFocus={returnFocusFromDocument} />
          )
        return (
          <Suspense
            key={key}
            fallback={suspension ? null : (
              <div className="screen-loading screen-loading-overlay">
                <LoadingState label={loadingLabel} iconSize={13} />
              </div>
            )}
          >
            {content}
          </Suspense>
        )
      })}
    </>
  )
}
