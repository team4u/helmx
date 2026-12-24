import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { Button, HelmxIcon, Input, KeepAliveBoundary, ModalDialog, useIsomorphicLayoutEffect, type ModalWindowMode, type StatusLightTone } from '@helmx/ui'
import { ArtifactPreviewSurface } from '../conversation/ArtifactPreviewSurface.js'
import { BoundWorkbenchPane } from '../conversation/RightStageShell.js'
import { WorkspaceFileSurface } from '../conversation/WorkspaceFileSurface.js'
import { buildRightStageTabStripItems } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { PreviewModeContext } from '../lib/preview-model.js'
import { annotateRightStageFrame, canPromoteRightFrame, rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import type { SplitGroup, SplitPane } from '../lib/split-group-model.js'
import { useConversationBackgroundSlice, useConversations, useGroupedUi, usePrimaryTarget, useRightTabMeta, useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { PageFrame, FloatedPageNotice } from './PageFrame.js'
import { GroupDestinationPicker, PanePicker } from './PanePicker.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { PaneActionsContext, paneLabel } from './pane-actions.js'
import { PaneHostContext, usePaneHost } from './pane-host.js'
import { SplitGroupLayout } from './SplitGroupLayout.js'
import { usePaneWorkspace, type PaneWorkspace } from './use-pane-workspace.js'

const WorkspaceContext = createContext<PaneWorkspace | null>(null)

function usePaneLabels(panes: readonly SplitPane[], workspace: PaneWorkspace) {
  const conversations = useConversations()
  const { snapshot } = useConversationBackgroundSlice()
  const groupedUi = useGroupedUi()
  const { locale, t } = useWebLocale()
  const tabs = panes.map((p) => p.target)
  const items = buildRightStageTabStripItems({
    rightStage: { tabs, activeKey: '', mru: [] }, conversations, groupedUi, locale, t, background: snapshot.byConversation,
    dynamicMetaByKey: new Map(tabs.flatMap((target) => {
      const meta = workspace.metadata.get(workspace.keyOf(target))
      return meta ? [[rightStageFrameKey(target), meta] as const] : []
    })),
  })
  return panes.map((pane, idx) => {
    const item = items[idx]!
    return {
      id: pane.id, canMoveToTab: canPromoteRightFrame(pane.target), title: item.label,
      statusTone: item.statusTone, statusLabel: item.statusLabel, dirty: item.dirty,
      tabIcon: item.icon, icon: item.icon ? <HelmxIcon name={item.icon} size={13} /> : undefined,
    }
  })
}

function PaneSlot({ pane, visible }: { pane: SplitPane; visible: boolean }) {
  const { mount, current, destinations, keyOf, host, focus } = useContext(WorkspaceContext)!
  const { screens } = useGroupedUi()
  const rightMeta = useRightTabMeta()
  const { openTarget } = useStoreActions()
  const { locale } = useWebLocale()
  const key = keyOf(pane.target)
  const own = destinations.get(key)?.id === pane.id
  const attach = useCallback((el: HTMLDivElement | null) => mount(pane.id, el), [mount, pane.id])
  const activate = () => focus(pane.id)
  if (!visible) return null
  if (!own) return <FloatedPageNotice onReturn={() => host.returnToPage(key)} />
  const target = pane.target
  if (target.kind === 'screen' && rightMeta.get(rightStageFrameKey(annotateRightStageFrame(target, screens)))?.dirty) {
    return <div className="workspace-page-notice"><Button size="sm" onClick={() => { host.returnToPage(key); openTarget(target) }}>
      {locale === 'zh-CN' ? '转到右侧未保存的草稿' : 'Go to unsaved draft in split view'}
    </Button></div>
  }
  return (
    <div ref={attach} className="workspace-pane-slot" data-pane-id={pane.id} data-helmx-panel="primary"
      data-helmx-panel-focused={current?.id === pane.id ? 'true' : 'false'} tabIndex={-1}
      onFocusCapture={activate} onPointerDownCapture={activate} />
  )
}

function CompanionPage({ objectKey, target }: { objectKey: string; target: RightStageFrame }) {
  const { placements, setMeta } = usePaneHost()
  const placement = placements.get(objectKey)
  const onDirtyChange = useCallback((dirty: boolean) => setMeta(objectKey, { dirty }), [objectKey, setMeta])
  useIsomorphicLayoutEffect(() => () => setMeta(objectKey, null), [objectKey, setMeta])
  const frame = placement?.target ?? target
  return (
    <PageFrame placement={placement}>
      <KeepAliveBoundary active={!!placement}>
        <PreviewModeContext.Provider value="pinned">
          {frame.kind === 'workbench' && frame.conversationId !== undefined && (
            <BoundWorkbenchPane conversationId={frame.conversationId} tab={frame.tab} params={frame.params}
              visible={!!placement} onDirtyChange={onDirtyChange} onPaneParams={placement?.setParams} />
          )}
          {frame.kind === 'file' && <WorkspaceFileSurface {...frame} active={!!placement} />}
          {frame.kind === 'artifact' && <ArtifactPreviewSurface {...frame} active={!!placement} />}
        </PreviewModeContext.Provider>
      </KeepAliveBoundary>
    </PageFrame>
  )
}

function CompanionPages({ workspace }: { workspace: PaneWorkspace }) {
  const { host, metadata } = workspace
  const [retained, setRetained] = useState<ReadonlyMap<string, RightStageFrame>>(() => new Map())
  useIsomorphicLayoutEffect(() => {
    setRetained((prev) => {
      const next = new Map(prev)
      for (const key of prev.keys()) if (!host.retained.has(key) || (!host.placements.has(key) && !metadata.get(key)?.dirty && next.size > 6)) next.delete(key)
      for (const [key, { target }] of host.placements) {
        if (target.kind === 'file' || target.kind === 'artifact' || target.kind === 'workbench') next.set(key, target)
      }
      return next.size === prev.size && [...next].every(([key, frame]) => prev.get(key) === frame) ? prev : next
    })
  }, [host, metadata])
  return <div hidden>{[...retained].map(([key, target]) => <CompanionPage key={key} objectKey={key} target={target} />)}</div>
}

function GroupLayout({ group, workspace }: { group: SplitGroup; workspace: PaneWorkspace }) {
  const panes = usePaneLabels(group.panes, workspace)
  const { moveSplitPaneToTab, dissolveGroup, closeWorkspaceTab } = useStoreActions()
  const { focus, change, paneActions, update } = workspace
  const item = (id: string) => group.panes.find((p) => p.id === id)!
  return <SplitGroupLayout
    mode={group.mode} canTransfer={paneActions.groups.length > 1}
    onMode={(mode) => update(group.id, { mode, maximizedId: undefined })}
    onReorder={(id, index) => {
      const ordered = [...group.panes]
      const from = ordered.findIndex((pane) => pane.id === id)
      if (from < 0 || from === index) return
      ordered.splice(from, 1)
      ordered.splice(index, 0, item(id))
      update(group.id, { panes: ordered })
    }}
    onTransfer={(paneId) => workspace.setJoining({ from: group.id, paneId })}
    onDissolve={() => dissolveGroup(group.id)}
    onCloseGroup={() => closeWorkspaceTab(`group:${group.id}`)}
    panes={panes} title={group.title} layout={group.layout} ratios={group.ratios} focusedId={group.focusedId} maximizedId={group.maximizedId}
    onFocusPane={focus} onLayout={(layout) => update(group.id, { layout, ratios: undefined, maximizedId: undefined })}
    onMaximize={(id) => update(group.id, { maximizedId: id, focusedId: id ?? group.focusedId })}
    onRatios={(ratios) => update(group.id, { ratios })}
    onSwap={(a, b) => update(group.id, { panes: group.panes.map((p) => p.id === a ? item(b) : p.id === b ? item(a) : p) })}
    onAdd={() => paneActions.pick([], group.id)} onReplace={(id) => paneActions.pick([], group.id, id)}
    onRename={() => paneActions.rename(group.id)} onRemove={(id) => { void change(group.id, [], id) }}
    onMoveToTab={(id) => {
      if (moveSplitPaneToTab(id)) workspace.host.returnToPage(workspace.keyOf(item(id).target))
    }}
    onFloat={paneActions.canFloat ? (id) => paneActions.float(item(id).target) : undefined}
    renderPane={(id, visible) => <PaneSlot pane={item(id)} visible={visible} />}
  />
}

export function SplitGroupStage() {
  const workspace = useContext(WorkspaceContext)
  const primary = usePrimaryTarget()
  const { locale } = useWebLocale()
  if (!workspace || primary.kind !== 'group') return null
  if (!workspace.group) return <div role="status" className="workspace-page-notice">{locale === 'zh-CN' ? '此浏览器中没有该标签组' : 'This tab group is unavailable in this browser'}</div>
  return <GroupLayout key={workspace.group.id} workspace={workspace} group={workspace.group} />
}

function RenameGroup({ group, onClose, onSave }: { group: { title: string }; onClose: () => void; onSave: (name: string) => void }) {
  const { locale, t } = useWebLocale()
  const [name, setName] = useState(group.title)
  const title = paneLabel(locale, 'rename')
  const submit = () => { if (name.trim()) onSave(name.trim()) }
  return <ModalDialog open onClose={onClose} title={title} initialFocus="first-field" onSubmit={submit} size="sm"
    footer={<><Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" size="sm" disabled={!name.trim()} onClick={submit}>{t('common.save')}</Button></>}>
    <Input aria-label={title} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.metaKey && !event.ctrlKey) { event.preventDefault(); submit() }
    }} />
  </ModalDialog>
}

function FloatingPage({ page, title, icon, statusTone, workspace }: {
  page: PaneWorkspace['windows'][number]; title: string; icon?: ReactNode; statusTone?: StatusLightTone; workspace: PaneWorkspace
}) {
  const { setMode, closeWindow, focusMode } = workspace
  const modeChanged = useCallback((mode: ModalWindowMode) => setMode(page.id, mode), [page.id, setMode])
  const close = useStableCallback(() => { void closeWindow(page) })
  return <ModalDialog open windowId={page.id} title={title} icon={icon} windowStatusTone={statusTone} dockable allowDock={false} size="lg" flushBody
    onWindowActivate={() => workspace.focus(page.id)}
    className="workspace-floating-page" bodyClassName="workspace-floating-body" onClose={close}
    defaultWindowMode="floating" onWindowModeChange={modeChanged}>
    <PaneSlot pane={page} visible={!focusMode && page.mode !== 'minimized'} />
  </ModalDialog>
}

function FloatingPages({ workspace }: { workspace: PaneWorkspace }) {
  const labels = usePaneLabels(workspace.windows, workspace)
  return workspace.windows.map((page, index) => <FloatingPage key={page.id} workspace={workspace} page={page} {...labels[index]!} />)
}

export function WorkspacePanes({ children }: { children: ReactNode }) {
  const workspace = usePaneWorkspace()
  const narrow = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const { paneActions, host, picker, setPicker, confirmPick, renameId, setRenameId, releaseFocus, update } = workspace
  const rename = paneActions.groups.find((g) => g.id === renameId)
  const isFloating = workspace.current?.id.startsWith('float:')
  useEffect(() => {
    if (!isFloating) return
    const release = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('.helmx-primary-pane,.helmx-right-pane,.workspace-tab-bar,.helmx-sidebar') && !event.target.closest('.workspace-floating-page')) releaseFocus()
    }
    document.addEventListener('pointerdown', release, true)
    document.addEventListener('focusin', release, true)
    return () => {
      document.removeEventListener('pointerdown', release, true)
      document.removeEventListener('focusin', release, true)
    }
  }, [isFloating, releaseFocus])
  return <PaneActionsContext.Provider value={narrow ? null : paneActions}>
    <PaneHostContext.Provider value={host}>
      <WorkspaceContext.Provider value={workspace}>
        {children}
        <CompanionPages workspace={workspace} />
        {workspace.windows.length > 0 && <FloatingPages workspace={workspace} />}
        {workspace.joining && <GroupDestinationPicker groups={paneActions.groups} from={'from' in workspace.joining ? workspace.joining.from : undefined} onSelect={workspace.chooseDestination} onClose={() => workspace.setJoining(undefined)} />}
        {picker && <PanePicker moveTabs={picker.moveTabs} adding={!!picker.groupId && !picker.replacePaneId} initial={picker.initial} single={!!picker.replacePaneId} onConfirm={confirmPick} onClose={() => setPicker(undefined)} />}
        {rename && <RenameGroup group={rename} onClose={() => setRenameId(undefined)} onSave={(title) => { update(rename.id, { title }); setRenameId(undefined) }} />}
      </WorkspaceContext.Provider>
    </PaneHostContext.Provider>
  </PaneActionsContext.Provider>
}
