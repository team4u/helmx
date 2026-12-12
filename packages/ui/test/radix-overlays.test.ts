import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  PopoverRoot,
  PopoverTrigger,
  PopoverContent,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  DropdownMenuPortal,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  PointDropdownMenu,
  Tooltip,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
  TooltipContent,
} from '../src/index.js'

const e = React.createElement

test('Popover 原语挂载、数据属性与无障碍属性（SSR）', () => {
  const openHtml = renderToString(
    e(
      PopoverRoot,
      { open: true },
      e(PopoverTrigger, { asChild: true }, e('button', { type: 'button' }, '触发器')),
      e(PopoverContent, { className: 'custom-popover' }, e('div', null, '浮层正文')),
    ),
  )
  for (const re of [
    /aria-haspopup="dialog"/,
    /aria-expanded="true"/,
    /data-state="open"/,
    /role="dialog"/,
    /helmx-popover-content/,
    /custom-popover/,
    /浮层正文/,
  ]) {
    assert.match(openHtml, re)
  }

  const closedHtml = renderToString(
    e(
      PopoverRoot,
      { open: false },
      e(PopoverTrigger, { asChild: true }, e('button', { type: 'button' }, '触发器')),
      e(PopoverContent, null, '不渲染内容'),
    ),
  )
  assert.match(closedHtml, /aria-expanded="false"/)
  assert.match(closedHtml, /data-state="closed"/)
  assert.doesNotMatch(closedHtml, /不渲染内容/)
})

test('DropdownMenu 原语挂载、数据属性与角色属性（SSR）', () => {
  const menuHtml = renderToString(
    e(
      DropdownMenuRoot,
      { open: true },
      e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button', 'aria-label': '操作菜单' }, '菜单')),
      e(
        DropdownMenuPortal,
        null,
        e(
          DropdownMenuContent,
          { className: 'pane-more-popover' },
          e(DropdownMenuLabel, null, 'Conversation actions'),
          e(DropdownMenuItem, { onSelect: () => {} }, 'Rename conversation'),
          e(DropdownMenuSeparator, null),
          e(DropdownMenuItem, { danger: true, onSelect: () => {} }, 'Reset context'),
        ),
      ),
    ),
  )
  for (const re of [
    /aria-haspopup="menu"/,
    /aria-expanded="true"/,
    /data-state="open"/,
    /role="menu"/,
    /data-radix-menu-content/,
    /helmx-dropdown-content/,
    /pane-more-popover/,
    /role="menuitem"/,
    /Rename conversation/,
    /role="separator"/,
    /helmx-dropdown-separator/,
    /popover-separator/,
    /helmx-dropdown-item-danger/,
    /popover-item-danger/,
  ]) {
    assert.match(menuHtml, re)
  }
})

test('Tooltip 原语挂载、无障碍属性与独立使用能力（SSR）', () => {
  const primitiveHtml = renderToString(
    e(
      TooltipProvider,
      null,
      e(
        TooltipRoot,
        { open: true },
        e(TooltipTrigger, { asChild: true }, e('button', { type: 'button', 'aria-label': '关闭' }, 'X')),
        e(TooltipContent, null, '关闭弹窗'),
      ),
    ),
  )
  for (const re of [/aria-describedby=/, /role="tooltip"/, /helmx-tooltip-content/, /关闭弹窗/]) {
    assert.match(primitiveHtml, re)
  }

  const wrapperHtml = renderToString(
    e(Tooltip, { content: '提示文本', open: true }, e('button', { type: 'button', 'aria-label': '设置' }, 'S')),
  )
  assert.match(wrapperHtml, /role="tooltip"/)
  assert.match(wrapperHtml, /提示文本/)

  const disabledHtml = renderToString(
    e(Tooltip, { content: '提示文本', disabled: true }, e('button', { type: 'button', className: 'raw-btn' }, 'Raw')),
  )
  assert.match(disabledHtml, /class="raw-btn"/)
  assert.doesNotMatch(disabledHtml, /role="tooltip"/)
})

test('PointDropdownMenu 原语在无 DOM Node SSR 环境下的关闭态零渲染与打开态坐标渲染', () => {
  assert.equal(
    renderToString(e(PointDropdownMenu, { point: null, onClose: () => {} }, e(DropdownMenuItem, null, 'Rename'))),
    '',
  )

  const openHtml = renderToString(
    e(
      PointDropdownMenu,
      { point: { x: 96, y: 32 }, onClose: () => {}, 'aria-label': 'Context actions' },
      e(DropdownMenuItem, null, 'Rename'),
    ),
  )
  for (const re of [
    /helmx-context-menu-anchor/,
    /--helmx-context-x:96px/,
    /--helmx-context-y:32px/,
    /role="menu"/,
    /Rename/,
  ]) {
    assert.match(openHtml, re)
  }
})
