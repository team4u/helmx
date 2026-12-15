import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  PopoverRoot, PopoverTrigger, PopoverContent,
  DropdownMenuRoot, DropdownMenuTrigger, DropdownMenuPortal, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuLabel,
  PointDropdownMenu, Tooltip, TooltipProvider, TooltipRoot, TooltipTrigger, TooltipContent,
} from '../src/index.js'

const e = React.createElement
const matchAll = (html: string, res: readonly RegExp[]) => { for (const re of res) assert.match(html, re) }

test('Popover 原语挂载、数据属性与无障碍属性（SSR）', () => {
  matchAll(renderToString(e(PopoverRoot, { open: true },
    e(PopoverTrigger, { asChild: true }, e('button', { type: 'button' }, '触发器')),
    e(PopoverContent, { className: 'custom-popover' }, e('div', null, '浮层正文')))),
    [/aria-haspopup="dialog"/, /aria-expanded="true"/, /data-state="open"/, /role="dialog"/, /helmx-popover-content/, /custom-popover/, /浮层正文/])

  const closed = renderToString(e(PopoverRoot, { open: false },
    e(PopoverTrigger, { asChild: true }, e('button', { type: 'button' }, '触发器')),
    e(PopoverContent, null, '不渲染内容')))
  matchAll(closed, [/aria-expanded="false"/, /data-state="closed"/])
  assert.doesNotMatch(closed, /不渲染内容/)
})

test('DropdownMenu 原语挂载、数据属性与角色属性（SSR）', () => {
  matchAll(renderToString(e(DropdownMenuRoot, { open: true },
    e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button', 'aria-label': '操作菜单' }, '菜单')),
    e(DropdownMenuPortal, null, e(DropdownMenuContent, { className: 'pane-more-popover' },
      e(DropdownMenuLabel, null, 'Conversation actions'),
      e(DropdownMenuItem, { onSelect: () => {} }, 'Rename conversation'),
      e(DropdownMenuSeparator, null),
      e(DropdownMenuItem, { danger: true, onSelect: () => {} }, 'Reset context'))))),
    [
      /aria-haspopup="menu"/, /aria-expanded="true"/, /data-state="open"/, /role="menu"/, /data-radix-menu-content/,
      /helmx-dropdown-content/, /pane-more-popover/, /role="menuitem"/, /Rename conversation/, /role="separator"/,
      /helmx-dropdown-separator/, /popover-separator/, /helmx-dropdown-item-danger/, /popover-item-danger/,
    ])
})

test('Tooltip 原语挂载、无障碍属性与独立使用能力（SSR）', () => {
  matchAll(renderToString(e(TooltipProvider, null, e(TooltipRoot, { open: true },
    e(TooltipTrigger, { asChild: true }, e('button', { type: 'button', 'aria-label': '关闭' }, 'X')),
    e(TooltipContent, null, '关闭弹窗')))),
    [/aria-describedby=/, /role="tooltip"/, /helmx-tooltip-content/, /关闭弹窗/])

  matchAll(renderToString(e(Tooltip, { content: '提示文本', open: true }, e('button', { type: 'button', 'aria-label': '设置' }, 'S'))),
    [/role="tooltip"/, /提示文本/])

  const disabled = renderToString(e(Tooltip, { content: '提示文本', disabled: true }, e('button', { type: 'button', className: 'raw-btn' }, 'Raw')))
  assert.match(disabled, /class="raw-btn"/)
  assert.doesNotMatch(disabled, /role="tooltip"/)
})

test('PointDropdownMenu 原语在无 DOM Node SSR 环境下的关闭态零渲染与打开态坐标渲染', () => {
  assert.equal(renderToString(e(PointDropdownMenu, { point: null, onClose: () => {} }, e(DropdownMenuItem, null, 'Rename'))), '')
  matchAll(renderToString(e(PointDropdownMenu, { point: { x: 96, y: 32 }, onClose: () => {}, 'aria-label': 'Context actions' }, e(DropdownMenuItem, null, 'Rename'))),
    [/helmx-context-menu-anchor/, /--helmx-context-x:96px/, /--helmx-context-y:32px/, /role="menu"/, /Rename/])
})
