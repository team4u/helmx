import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React from 'react'
import { afterEach, test } from 'vitest'
import {
  Dialog, DialogContent, DialogPortal, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  FloatingPortalContainerHost, TimelineDetailGroup, TimelineDetailRow, PointDropdownMenu, Popover, PopoverContent, PopoverPortal, PopoverTrigger, Select, Tooltip,
} from '../src/index.js'
import { actClick, flushMacrotask, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
const noop = (): void => {}
const SCOPE = '.helmx-floating-portal-container'

afterEach(() => resetHappyDom())

const openPopover = (id: string, container?: HTMLElement) =>
  e(Popover, { open: true },
    e(PopoverTrigger, { asChild: true }, e('button', { type: 'button', id: `${id}-trigger` }, 'open')),
    e(PopoverPortal, { container }, e(PopoverContent, { id }, 'layer body')))

test('作用域内的 Popover / DropdownMenu / Select / Tooltip / 右键菜单全部 portal 进宿主节点', async () => {
  await withMountedRoot(
    e(FloatingPortalContainerHost, null,
      openPopover('scoped-popover'),
      e(DropdownMenu, { open: true },
        e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button' }, 'menu')),
        e(DropdownMenuContent, { portalled: true, id: 'scoped-menu' }, e(DropdownMenuItem, null, 'Rename'))),
      e(Select, { open: true, value: 'a', onChange: noop, 'aria-label': 'scoped select', options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] }),
      e(Tooltip, { content: 'scoped tip', open: true }, e('button', { type: 'button' }, 'tip')),
      e(PointDropdownMenu, { point: { x: 24, y: 24 }, onClose: noop, portalled: true, id: 'scoped-context-menu' }, e(DropdownMenuItem, null, 'Rename'))),
    async () => {
      await flushMacrotask(0)
      const scope = document.querySelector<HTMLElement>(SCOPE)
      assert.ok(scope !== null)
      const popover = document.getElementById('scoped-popover')!
      const menu = document.getElementById('scoped-menu')!
      const listbox = document.querySelector('[role="listbox"]')!
      const tooltip = document.querySelector('[role="tooltip"]')!
      const anchor = document.querySelector('.helmx-context-menu-anchor')!
      const contextMenu = document.getElementById('scoped-context-menu')
      for (const [name, node] of [['popover', popover], ['menu', menu], ['listbox', listbox], ['tooltip', tooltip], ['anchor', anchor], ['context menu', contextMenu]] as const) {
        assert.ok(node !== null && node !== undefined, `${name} rendered`)
        assert.ok(scope.contains(node), `${name} portals into the scope container`)
      }
    },
  )
})

test('显式容器优先，切换宿主作用域时保留触发器', async () => {
  const explicit = document.createElement('div')
  document.body.appendChild(explicit)
  const render = (active: boolean) =>
    e(FloatingPortalContainerHost, { active },
      openPopover('scoped-popover'),
      openPopover('explicit-popover', explicit),
      e(DropdownMenu, { open: true },
        e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button' }, 'menu')),
        e(DropdownMenuPortal, { container: explicit },
          e(DropdownMenuContent, { id: 'explicit-menu' }, e(DropdownMenuItem, null, 'Rename')))))

  try {
    await withMountedRoot(render(true), async ({ host, rerender }) => {
      const scope = host.querySelector(SCOPE)!
      const trigger = document.getElementById('scoped-popover-trigger')
      assert.ok(trigger !== null && scope.contains(document.getElementById('scoped-popover')))
      assert.ok(explicit.contains(document.getElementById('explicit-popover')))
      assert.ok(explicit.contains(document.getElementById('explicit-menu')))

      await rerender(render(false))
      const layer = document.getElementById('scoped-popover')
      assert.ok(layer !== null && document.body.contains(layer) && !host.contains(layer))
      assert.ok(document.getElementById('scoped-popover-trigger') === trigger)
      assert.ok(explicit.contains(document.getElementById('explicit-popover')))

      await rerender(render(true))
      assert.ok(scope.contains(document.getElementById('scoped-popover')))
    })
  } finally {
    explicit.remove()
  }
})

test('portal 出去的 Dialog 重置作用域（层回到 <body>），inline Dialog 继承作用域', async () => {
  const dialogWithLayer = (inline: boolean, layerId: string) =>
    e(Dialog, { open: true, inline },
      e(DialogPortal, null,
        e(DialogContent, { id: `${layerId}-dialog` },
          e(DialogTitle, null, 'Title'),
          openPopover(layerId),
          e(Select, { open: true, value: 'a', onChange: noop, 'aria-label': `${layerId} select`, options: [{ value: 'a', label: 'Alpha' }] }))))

  await withMountedRoot(
    e(FloatingPortalContainerHost, null, dialogWithLayer(false, 'portalled'), dialogWithLayer(true, 'inline')),
    async ({ host }) => {
      await flushMacrotask(0)
      const scope = document.querySelector<HTMLElement>(SCOPE)!
      assert.ok(scope !== null)
      const portalledDialog = document.getElementById('portalled-dialog')!
      const inlineDialog = document.getElementById('inline-dialog')!
      assert.ok(portalledDialog !== null && inlineDialog !== null)
      // The host node only receives layers: the inline dialog stays in place beside it, the portalled
      // dialog belongs to the global overlay stack in <body>.
      assert.ok(host.contains(inlineDialog) && !scope.contains(inlineDialog))
      assert.ok(!host.contains(portalledDialog) && document.body.contains(portalledDialog))
      const portalledLayer = document.getElementById('portalled')!
      const inlineLayer = document.getElementById('inline')!
      assert.ok(portalledLayer !== null && !scope.contains(portalledLayer))
      assert.ok(inlineLayer !== null && scope.contains(inlineLayer))
      // One Select per dialog: the portalled dialog's listbox left the scope, the inline dialog's stayed.
      const listboxes = [...document.querySelectorAll('[role="listbox"]')]
      assert.ok(listboxes.length === 2)
      assert.ok(listboxes.filter((node) => scope.contains(node)).length === 1)
      assert.ok(listboxes.filter((node) => !scope.contains(node) && document.body.contains(node)).length === 1)
    },
  )
})

test('时间线详情正文继承弹窗层级，浮层离开来源侧栏', async () => {
  await withMountedRoot(<FloatingPortalContainerHost>
    <TimelineDetailGroup previousLabel="Previous" nextLabel="Next">
      <TimelineDetailRow title="Report">{openPopover('detail-popover')}</TimelineDetailRow>
    </TimelineDetailGroup>
  </FloatingPortalContainerHost>, async ({ host }) => {
    await actClick(host.querySelector('button'))
    await flushMacrotask(0)
    const popover = document.getElementById('detail-popover')!
    const dialog = document.querySelector<HTMLElement>('.helmx-timeline-detail')!
    assert.ok(!host.querySelector(SCOPE)!.contains(popover))
    assert.ok(Number(popover.style.zIndex) > Number(dialog.style.zIndex))
  })
})
