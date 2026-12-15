import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { AlertDialog, ConfirmDialog, type ConfirmDialogProps } from '../src/index.js'
import { actClick, actEvent, actKey, actRender, assertExcludesAll, assertIncludesAll, buttonByText, flushMacrotask, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
const noop = () => {}
const mkConfirm = (props: Partial<ConfirmDialogProps> & { title: string }, ...children: React.ReactNode[]) =>
  e(ConfirmDialog, { open: true, inline: true, onOpenChange: noop, onConfirm: noop, ...props }, ...children)

afterEach(() => resetHappyDom())

test('ConfirmDialog SSR：inline 渲染 role="alertdialog"、canonical 样式、pending 态与可选 children', () => {
  const html = renderToString(mkConfirm({ danger: true, title: '删除已存密钥？', description: '环境变量中的Credentials不会被删除。', confirmText: '删除密钥', cancelText: '取消' }))
  assertIncludesAll(html, [
    'role="alertdialog"', 'class="helmx-modal-backdrop"', 'class="helmx-modal helmx-modal-sm"', 'helmx-modal-header',
    'helmx-modal-footer', 'class="helmx-modal-body helmx-modal-body-confirm"', '删除已存密钥？',
    '环境变量中的Credentials不会被删除。', 'btn btn-danger btn-sm', 'btn btn-ghost btn-sm', '删除密钥', '取消',
  ])
  assertExcludesAll(html, ['helmx-modal-header-actions', 'btn-primary'])

  const pendingHtml = renderToString(mkConfirm({ pending: true, danger: true, title: '删除中？' }))
  const confirmBtn = pendingHtml.match(/<button[^>]*class="btn btn-danger btn-sm"[^>]*>/)?.[0]
  const cancelBtn = pendingHtml.match(/<button[^>]*class="btn btn-ghost btn-sm"[^>]*>/)?.[0]
  assert.ok(confirmBtn?.includes('disabled=""') && confirmBtn.includes('aria-busy="true"') && pendingHtml.includes('spin-slow'))
  assert.ok(cancelBtn?.includes('disabled=""') && !cancelBtn.includes('aria-busy'))

  const extraHtml = renderToString(mkConfirm({ title: '确认删除笔记？', description: '主说明文本' }, e('div', { className: 'custom-confirm-extra' }, '同时删除关联附件')))
  assertIncludesAll(extraHtml, ['主说明文本', 'custom-confirm-extra', '同时删除关联附件'])
})

test('AlertDialog 原语与复合属性在 SSR 下支持显式与默认 canonical 类名', () => {
  const customHtml = renderToString(
    e(AlertDialog, { open: true, inline: true },
      e(AlertDialog.Portal, null,
        e(AlertDialog.Overlay, { className: 'helmx-modal-backdrop custom-alert-backdrop' },
          e(AlertDialog.Content, { className: 'helmx-modal helmx-modal-sm' },
            e(AlertDialog.Title, { className: 'helmx-modal-title' }, '底层原语标题'),
            e(AlertDialog.Description, null, '底层原语描述'),
            e(AlertDialog.Cancel, { asChild: true }, e('button', null, '取消')),
            e(AlertDialog.Action, { asChild: true }, e('button', null, '确认')))))),
  )
  assertIncludesAll(customHtml, ['role="alertdialog"', 'class="helmx-modal-backdrop custom-alert-backdrop"', 'class="helmx-modal helmx-modal-sm"', '底层原语标题', '底层原语描述', '取消', '确认'])

  const defaultHtml = renderToString(
    e(AlertDialog, { open: true, inline: true },
      e(AlertDialog.Portal, null,
        e(AlertDialog.Overlay, null, e(AlertDialog.Content, null, e(AlertDialog.Title, null, '默认词汇标题'), e(AlertDialog.Description, null, '默认词汇描述'))))),
  )
  assertIncludesAll(defaultHtml, ['class="helmx-modal-backdrop"', 'class="helmx-modal"', 'class="helmx-modal-title"'])
})

test('ConfirmDialog DOM 结构与无障碍契约：role="alertdialog"、标题描述关联与按钮样式', async () => {
  await withMountedRoot(
    mkConfirm({ danger: false, title: '重置会话上下文？', description: 'History is preserved; the model starts from a fresh context.', confirmText: 'Reset context', cancelText: '放弃操作' }),
    () => {
      const alertContent = document.querySelector('[role="alertdialog"]')!
      assert.ok(alertContent && alertContent.getAttribute('data-state') === 'open' && alertContent.classList.contains('helmx-modal') && alertContent.classList.contains('helmx-modal-sm'))

      const titleEl = alertContent.querySelector('.helmx-modal-title')!
      const descEl = alertContent.querySelector('.helmx-modal-body.helmx-modal-body-confirm')!
      assert.deepEqual([titleEl.textContent, alertContent.getAttribute('aria-labelledby'), descEl.textContent, alertContent.getAttribute('aria-describedby')], ['重置会话上下文？', titleEl.id, 'History is preserved; the model starts from a fresh context.', descEl.querySelector('p')?.id])

      const footerButtons = [...alertContent.querySelectorAll('.helmx-modal-footer button')]
      const buttons = [...alertContent.querySelectorAll('button')]
      assert.ok(buttons.length === 2 && buttons.length === footerButtons.length && buttons.every((b, i) => b === footerButtons[i]) && alertContent.querySelector('.helmx-modal-header-actions') === null)

      const cancelBtn = buttonByText(alertContent, '放弃操作')
      const confirmBtn = buttonByText(alertContent, 'Reset context')
      assert.ok(cancelBtn.classList.contains('btn-ghost') && cancelBtn.classList.contains('btn-sm'))
      assert.ok(confirmBtn.classList.contains('btn-primary') && confirmBtn.classList.contains('btn-sm') && !confirmBtn.hasAttribute('aria-busy'))
    },
  )
})

test.each([
  { action: 'confirm' as const, title: '确认删除？', description: 'This action cannot be undone.', confirmText: '确认删除', danger: true, expectConfirm: true, expectCancel: false },
  { action: 'cancel' as const, title: '确认放弃？', cancelText: '暂不放弃', expectConfirm: false, expectCancel: true },
  { action: 'escape' as const, title: '未保存修改确认', description: '确定放弃吗？', expectConfirm: false, expectCancel: true },
])('ConfirmDialog 交互($action)：触发对应回调与 onOpenChange(false)', async (s) => {
  let confirmed = false, cancelled = false, openState = true
  await withMountedRoot(
    mkConfirm({ ...s, open: openState, onOpenChange: (open) => (openState = open), onConfirm: () => (confirmed = true), onCancel: () => (cancelled = true) }),
    async () => {
      const alertContent = document.querySelector('[role="alertdialog"]')!
      assert.ok(alertContent)
      if (s.action === 'escape') await actKey(alertContent, 'Escape')
      else await actClick(buttonByText(alertContent, (s.action === 'confirm' ? s.confirmText : s.cancelText)!))
      assert.deepEqual([confirmed, cancelled, openState], [s.expectConfirm, s.expectCancel, false])
    },
  )
})

test('ConfirmDialog 焦点回收与 IME Escape 保护：受控关闭恢复触发器焦点，IME Escape 不误关闭', async () => {
  let openState = false, cancelCount = 0
  const renderHarness = (open: boolean) =>
    e('main', { id: 'helmx-main', tabIndex: -1 },
      e('button', { type: 'button', id: 'confirm-opener' }, 'Delete'),
      mkConfirm({ open, onOpenChange: (next) => (openState = next), title: '确认删除？', description: '不可恢复', danger: true, onCancel: () => (cancelCount += 1) }))

  await withMountedRoot(renderHarness(false), async ({ rerender }) => {
    const opener = document.getElementById('confirm-opener') as HTMLButtonElement
    await actRender(() => opener.focus())
    assert.ok(document.activeElement === opener)

    openState = true
    await rerender(renderHarness(true))
    const alertContent = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(alertContent !== null)

    await actEvent(alertContent, new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    await actEvent(alertContent, new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }))
    assert.deepEqual([openState, cancelCount], [true, 0])

    openState = false
    await rerender(renderHarness(false))
    await flushMacrotask(20)
    assert.ok(document.activeElement === opener)
  })
})
