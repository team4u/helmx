import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  EmptyState, IconButton, TabStrip, isImeComposingEvent, PaneToolbar, StatusLight, TabCountButton, TabSwitcherDialog,
  type StatusLightTone, type TabStripItem,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { COMPACT_MOBILE_MAX_WIDTH, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import {
  planSplitGroup, resizeSplitGroup, sizeSplitGroup, splitGroupGridSpan, splitGroupGridTracks,
  type SplitGroupDivider, type SplitGroupLayoutMode, type SplitGroupSizes,
} from './split-group-layout-model.js'
import type { WorkspaceGroup } from '../lib/split-group-model.js'
import { paneLabel } from './pane-actions.js'
import './split-group-layout.css'

export type { SplitGroupLayoutMode } from './split-group-layout-model.js'

export interface SplitGroupLayoutProps {
  panes: readonly {
    id: string
    title: string
    canMoveToTab?: boolean
    statusTone?: StatusLightTone
    statusLabel?: string
    dirty?: boolean
    tabIcon?: TabStripItem['icon']
    icon?: ReactNode
  }[]
  title: string
  mode: WorkspaceGroup['mode']
  canTransfer: boolean
  onMode: (mode: WorkspaceGroup['mode']) => void
  onReorder: (id: string, index: number) => void
  onTransfer: (id: string) => void
  onDissolve: () => void
  onCloseGroup: () => void
  layout: SplitGroupLayoutMode
  focusedId: string
  maximizedId?: string
  /** Normalized column shares followed by row shares. Single-track axes are omitted. */
  ratios?: readonly number[]
  onLayout: (layout: SplitGroupLayoutMode) => void
  onFocusPane: (id: string) => void
  onMaximize: (id: string | undefined) => void
  onRatios: (ratios: readonly number[]) => void
  onSwap: (a: string, b: string) => void
  onAdd: () => void
  onRename: () => void
  onReplace: (id: string) => void
  onRemove: (id: string) => void
  onMoveToTab: (id: string) => void
  onFloat?: (id: string) => void
  renderPane: (id: string, visible: boolean) => ReactNode
}

const layouts = {
  auto: 'layout-grid', columns: 'columns', rows: 'rows-3', grid: 'layout-grid', primary: 'panel-right',
} as const satisfies Record<SplitGroupLayoutMode, string>
const layoutModes = Object.keys(layouts) as SplitGroupLayoutMode[]
const paneDragType = 'application/x-helmx-split-pane'

const copy = {
  en: {
    layouts: { auto: 'Automatic', columns: 'Columns', rows: 'Rows', grid: 'Grid', primary: 'Primary and secondary' },
    groupMenu: 'Tab group actions', paneMenu: 'Pane actions',
    tiled: 'Tile panes', single: 'Show one tab', layout: 'Layout', reset: 'Reset sizes',
    primary: 'Make primary pane',
    remove: 'Close pane', moveToTab: 'Move to standalone tab',
    maximize: 'Maximize pane', restore: 'Restore layout', promote: 'Swap with primary pane',
    switchPane: 'Switch panes', search: 'Find a pane', empty: 'No panes', noMatches: 'No matching panes',
    resize: { column: 'Resize columns', row: 'Resize rows' },
    resizeHint: 'Drag or use arrow keys to resize. Double-click or press Enter to reset.',
    status: { working: 'Working', background: 'Background', blocked: 'Blocked', done: 'Done', failed: 'Failed', aborted: 'Aborted', pending: 'Pending', idle: 'Idle' },
  },
  'zh-CN': {
    layouts: { auto: '自动布局', columns: '左右平铺', rows: '上下平铺', grid: '网格布局', primary: '主副布局' },
    groupMenu: '标签组操作', paneMenu: '窗格操作',
    tiled: '平铺', single: '单页', layout: '布局', reset: '重置尺寸',
    primary: '设为主窗格',
    remove: '关闭窗格', moveToTab: '移到独立标签页',
    maximize: '放大窗格', restore: '恢复布局', promote: '与主窗格交换',
    switchPane: '切换窗格', search: '查找窗格', empty: '没有窗格', noMatches: '没有匹配的窗格',
    resize: { column: '调整列宽', row: '调整行高' },
    resizeHint: '拖动或按方向键调整尺寸，双击或按回车键复位。',
    status: { working: '进行中', background: '后台运行', blocked: '等待处理', done: '已完成', failed: '失败', aborted: '已中止', pending: '待处理', idle: '空闲' },
  },
}

function SplitGroupSeparator({ divider, sizes, defaultShares, controls, label, hint, onRatios }: {
  divider: SplitGroupDivider
  sizes: SplitGroupSizes
  defaultShares: readonly number[]
  controls: string
  label: string
  hint: string
  onRatios: SplitGroupLayoutProps['onRatios']
}) {
  const { axis, index, cross } = divider
  const vertical = axis === 'column'
  const { shares, minShare, pixels } = sizes[axis]
  const leading = shares[index]!
  const trailing = shares[index + 1]!
  const offset = shares.slice(0, index).reduce((total, share) => total + share, 0)
  const percent = (share: number) => Math.round(share * 1000) / 10
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ id: number; start: number; sizes: SplitGroupSizes; latest: number } | null>(null)
  const coordinate = (event: PointerEvent<HTMLDivElement>) => vertical ? event.clientX : event.clientY
  const resize = (next: number) => onRatios(resizeSplitGroup(sizes, divider, next))
  const reset = () => resize((leading + trailing) * defaultShares[index]! / (defaultShares[index]! + defaultShares[index + 1]!))

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pixels <= 0 || dragRef.current) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragRef.current = { id: event.pointerId, start: coordinate(event), sizes, latest: leading }
    setDragging(true)
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (drag?.id !== event.pointerId) return
    const { shares: initial, minShare: minimum, pixels: extent } = drag.sizes[axis]
    const pair = initial[index]! + initial[index + 1]!
    const next = Math.max(minimum, Math.min(pair - minimum, initial[index]! + (coordinate(event) - drag.start) / extent))
    if (next === drag.latest) return
    drag.latest = next
    onRatios(resizeSplitGroup(drag.sizes, divider, next))
  }

  function finishPointer(event: PointerEvent<HTMLDivElement>) {
    if (dragRef.current?.id !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || dragRef.current) return
    const step = 0.05
    const key = event.key
    if (key === 'Enter' || key === '0') reset()
    else if (key === 'Home') resize(minShare)
    else if (key === 'End') resize(leading + trailing - minShare)
    else if (key === (vertical ? 'ArrowLeft' : 'ArrowUp')) resize(leading - step)
    else if (key === (vertical ? 'ArrowRight' : 'ArrowDown')) resize(leading + step)
    else return
    event.preventDefault()
  }

  const track = String(index * 2 + 2)
  const crossSpan = splitGroupGridSpan(cross)
  return (
    <div
      className="split-group-separator"
      role="separator"
      tabIndex={0}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={percent(offset + minShare)}
      aria-valuemax={percent(offset + leading + trailing - minShare)}
      aria-valuenow={percent(offset + leading)}
      title={hint}
      style={vertical ? { gridColumn: track, gridRow: crossSpan } : { gridRow: track, gridColumn: crossSpan }}
      data-dragging={dragging || undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => { handlePointerMove(event); finishPointer(event) }}
      onPointerCancel={finishPointer}
      onLostPointerCapture={finishPointer}
      onDoubleClick={reset}
      onKeyDown={handleKeyDown}
    />
  )
}

export function SplitGroupLayout({
  panes, title, mode, canTransfer, onMode, onReorder, onTransfer, onDissolve, onCloseGroup, layout, focusedId, maximizedId, ratios,
  onLayout, onFocusPane, onMaximize, onRatios, onSwap, onAdd, onRename, onReplace, onRemove, onMoveToTab, onFloat, renderPane,
}: SplitGroupLayoutProps) {
  const { locale, t } = useWebLocale()
  const labels = copy[locale]
  const groupId = useId()
  const stageRef = useRef<HTMLDivElement>(null)
  const switcherTriggerRef = useRef<HTMLButtonElement>(null)
  const dragSourceRef = useRef<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [{ width, height }, setSize] = useState({ width: 0, height: 0 })
  const narrowViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const narrow = narrowViewport || (width > 0 && width <= COMPACT_MOBILE_MAX_WIDTH)
  const tabbed = !narrow && mode === 'single'
  const maximized = mode === 'single' ? undefined : panes.find((pane) => pane.id === maximizedId)
  const focused = panes.find((pane) => pane.id === focusedId) ?? panes[0]
  const single = narrow || tabbed || maximized !== undefined
  const active = maximized ?? focused
  const canDrag = !single && panes.length > 1
  const primary = layout === 'primary' && canDrag ? panes[0] : undefined
  const plan = useMemo(() => planSplitGroup(layout, panes.length), [layout, panes.length])
  const sizes = sizeSplitGroup(plan, ratios, width, height)
  const paneDomId = (index: number) => `${groupId}-pane-${index}`

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = (width: number, height: number) => setSize((prev) => prev.width === width && prev.height === height ? prev : { width, height })
    measure(stage.clientWidth, stage.clientHeight)
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  useEffect(() => { if (!narrow) setSwitcherOpen(false) }, [narrow])

  function clearDrag() {
    dragSourceRef.current = null
    setDropTarget(null)
  }

  function dragSourceFor(event: DragEvent<HTMLElement>): string | null {
    const source = dragSourceRef.current
    if (!canDrag || source === null || !panes.some((pane) => pane.id === source)) return null
    return event.currentTarget.contains(event.target as Node) && event.dataTransfer.types.includes(paneDragType) ? source : null
  }

  function activatePane(event: FocusEvent<HTMLElement> | PointerEvent<HTMLElement>, id: string, visible: boolean) {
    if (visible && id !== focusedId && event.currentTarget.contains(event.target as Node)) onFocusPane(id)
  }

  const items = panes.map(({ id, title, statusTone, statusLabel, tabIcon, dirty }) => ({
    key: id, label: title, icon: tabIcon, dirty, statusTone,
    statusLabel: statusLabel ?? (statusTone && labels.status[statusTone]),
  }))
  const canDissolve = panes.every((pane) => pane.canMoveToTab)

  function memberItems(id: string) {
    const pane = panes.find((item) => item.id === id)
    if (!pane) return null
    const first = panes[0]
    return (
      <>
        {!tabbed && first && (first.id !== id || layout !== 'primary') && (
          <DropdownMenuItem icon="arrow-left" onSelect={() => {
            if (first.id !== id) onSwap(first.id, id)
            if (layout !== 'primary') onLayout('primary')
          }}>{layout === 'primary' ? labels.promote : labels.primary}</DropdownMenuItem>
        )}
        {pane.canMoveToTab && <DropdownMenuItem icon="arrow-up-right" onSelect={() => onMoveToTab(id)}>{labels.moveToTab}</DropdownMenuItem>}
        {canTransfer && <DropdownMenuItem icon="folder" onSelect={() => onTransfer(id)}>{paneLabel(locale, 'transfer')}</DropdownMenuItem>}
        {onFloat && <DropdownMenuItem icon="picture-in-picture-2" onSelect={() => onFloat(id)}>{paneLabel(locale, 'float')}</DropdownMenuItem>}
        <DropdownMenuItem icon="refresh-cw" onSelect={() => onReplace(id)}>{paneLabel(locale, 'replace')}</DropdownMenuItem>
      </>
    )
  }
  const add = <IconButton icon="plus" size="sm" label={paneLabel(locale, 'add')} onClick={onAdd} />
  const groupItems = (
    <>
      {narrow && active && <DropdownMenuItem icon="x" onSelect={() => onRemove(active.id)}>{labels.remove}</DropdownMenuItem>}
      <DropdownMenuItem icon="edit" onSelect={onRename}>{paneLabel(locale, 'rename')}</DropdownMenuItem>
      {!narrow && (
        <DropdownMenuItem icon="layers" disabled={!canDissolve} onSelect={onDissolve}
          description={canDissolve ? undefined : paneLabel(locale, 'cantDissolve')}>
          {paneLabel(locale, 'dissolve')}
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem icon="x" onSelect={onCloseGroup}>{paneLabel(locale, 'closeGroup')}</DropdownMenuItem>
    </>
  )
  const actions = (
    <>
      {narrow && (
        <TabCountButton ref={switcherTriggerRef} count={panes.length} ariaLabel={labels.switchPane} title={labels.switchPane}
          aria-haspopup="dialog" aria-expanded={switcherOpen} data-state={switcherOpen ? 'open' : undefined} onClick={() => setSwitcherOpen(true)} />
      )}
      {!narrow && (
        <>
          {!tabbed && add}
          <IconButton icon={tabbed ? 'layout-grid' : 'square'} size="sm" label={tabbed ? labels.tiled : labels.single}
            title={tabbed ? labels.tiled : labels.single} onClick={() => onMode(tabbed ? 'tiled' : 'single')} />
          {!tabbed && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><IconButton icon={layouts[layout]} size="sm" label={labels.layout} /></DropdownMenuTrigger>
              <DropdownMenuContent portalled>
                {layoutModes.map((value) => (
                  <DropdownMenuItem key={value} icon={layouts[value]} role="menuitemradio" aria-checked={layout === value}
                    checked={layout === value} onSelect={() => onLayout(value)}>{labels.layouts[value]}</DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem icon="rotate-ccw" onSelect={() => onLayout(layout)}>{labels.reset}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      )}
      {!tabbed && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton icon="more" size="sm" label={labels.groupMenu} /></DropdownMenuTrigger>
          <DropdownMenuContent portalled>
            {groupItems}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  )
  return (
    <section className="split-group-layout" aria-label={title} data-single={tabbed || narrow || undefined}>
      {tabbed ? (
        <TabStrip variant="panel" collapse="never" ariaLabel={title} items={items} activeKey={active?.id ?? ''}
          onActivate={onFocusPane} onClose={onRemove} onReorder={onReorder} renderMenuItems={(item) => memberItems(item.key)}
          afterList={add} beforeMenu={actions} containerMenuItems={groupItems}
          labels={{ close: labels.remove, tabActions: labels.groupMenu, allTabs: labels.switchPane,
            openTabsCount: (count) => `${labels.switchPane} (${count})` }} />
      ) : (
        <PaneToolbar label={title} density="compact" actions={actions}
          meta={<span className="helmx-pane-toolbar-title" title={title}>{title}</span>} />
      )}
      <div
        ref={stageRef}
        className="split-group-stage"
        style={single ? { gridTemplateColumns: 'minmax(0, 1fr)', gridTemplateRows: 'minmax(0, 1fr)' } : {
          gridTemplateColumns: splitGroupGridTracks(sizes.column.shares),
          gridTemplateRows: splitGroupGridTracks(sizes.row.shares),
        }}
      >
        {panes.length === 0 && <EmptyState compact title={labels.empty} />}
        {panes.map((pane, index) => {
          const cell = plan.cells[index]!
          const visible = !single || pane.id === active?.id
          const isMaximized = pane.id === maximized?.id
          const promote = primary && primary.id !== pane.id ? () => onSwap(primary.id, pane.id) : undefined
          const statusLabel = items[index]!.statusLabel
          return (
            <section
              key={pane.id}
              id={paneDomId(index)}
              className="split-group-pane"
              data-pane-id={pane.id}
              data-focused={visible && pane.id === active?.id ? true : undefined}
              data-drop-target={canDrag && dropTarget === pane.id ? true : undefined}
              aria-label={pane.title}
              hidden={!visible}
              inert={!visible}
              style={single ? { gridArea: '1 / 1' } : { gridColumn: splitGroupGridSpan(cell.column), gridRow: splitGroupGridSpan(cell.row) }}
              onPointerDownCapture={(event) => { if (event.button === 0) activatePane(event, pane.id, visible) }}
              onFocusCapture={(event) => activatePane(event, pane.id, visible)}
              onDragOverCapture={(event) => {
                const source = dragSourceFor(event)
                if (source === null) return
                event.preventDefault()
                event.stopPropagation()
                event.dataTransfer.dropEffect = source === pane.id ? 'none' : 'move'
                setDropTarget(source === pane.id ? null : pane.id)
              }}
              onDragLeave={(event) => {
                if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
                setDropTarget((target) => target === pane.id ? null : target)
              }}
              onDropCapture={(event) => {
                const source = dragSourceFor(event)
                if (source === null) return
                event.preventDefault()
                event.stopPropagation()
                clearDrag()
                if (source !== pane.id) onSwap(source, pane.id)
              }}
            >
              <PaneToolbar
                className="split-group-pane-toolbar"
                density="compact"
                label={pane.title}
                meta={(
                  <div
                    className="split-group-pane-title"
                    draggable={canDrag}
                    onDoubleClick={(event) => {
                      if (!(event.target instanceof Element && event.target.closest('button, input, a'))) promote?.()
                    }}
                    onDragStart={(event) => {
                      if (!canDrag) { event.preventDefault(); return }
                      dragSourceRef.current = pane.id
                      event.dataTransfer.setData(paneDragType, pane.id)
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragEnd={clearDrag}
                  >
                    <div className="split-group-page-header" />
                    {pane.icon && <span className="split-group-pane-icon" aria-hidden="true">{pane.icon}</span>}
                    <span className="helmx-pane-toolbar-title" title={pane.title}>{pane.title}</span>
                  </div>
                )}
                actions={(
                  <>
                    {!narrow && !tabbed && (
                      <>
                        {(panes.length > 1 || isMaximized) && (
                          <IconButton icon={isMaximized ? 'minimize-2' : 'maximize-2'} size="sm"
                            label={isMaximized ? labels.restore : labels.maximize} onClick={() => onMaximize(isMaximized ? undefined : pane.id)} />
                        )}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild><IconButton icon="more" size="sm" label={labels.paneMenu} /></DropdownMenuTrigger>
                          <DropdownMenuContent portalled>
                            {memberItems(pane.id)}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem icon="x" onSelect={() => onRemove(pane.id)}>{labels.remove}</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </>
                    )}
                    {!tabbed && pane.statusTone !== undefined && statusLabel !== undefined && <StatusLight tone={pane.statusTone} size="sm" label={statusLabel} title={statusLabel} />}
                  </>
                )}
              />
              <div className="split-group-pane-body">{renderPane(pane.id, visible)}</div>
            </section>
          )
        })}
        {!single && plan.dividers.map((divider) => (
          <SplitGroupSeparator key={`${layout}-${panes.length}-${divider.axis}-${divider.index}`} divider={divider} sizes={sizes}
            defaultShares={plan.defaults[divider.axis]} controls={divider.controls.map(paneDomId).join(' ')}
            label={`${labels.resize[divider.axis]} ${divider.index + 1}`} hint={labels.resizeHint} onRatios={onRatios} />
        ))}
      </div>
      {narrow && (
        <TabSwitcherDialog
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          title={labels.switchPane}
          items={items}
          onClose={onRemove}
          activeKey={active?.id ?? ''}
          onActivate={(id) => {
            if (maximized && maximized.id !== id) onMaximize(undefined)
            if (id !== focusedId) onFocusPane(id)
          }}
          onCloseAutoFocus={(event) => {
            const trigger = switcherTriggerRef.current
            if (!trigger) return
            event.preventDefault()
            trigger.focus({ preventScroll: true })
          }}
          labels={{ close: t('common.close'), closeTab: labels.remove, searchPlaceholder: labels.search, searchAriaLabel: labels.search, emptyText: labels.empty, noResultsText: labels.noMatches }}
        />
      )}
    </section>
  )
}
