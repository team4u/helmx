import './helpers/register-happy-dom.js'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  ensureHappyDom,
  flushMacrotask,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'

ensureHappyDom()
const { AlertDialog, ConfirmDialog } = await import('../src/index.js')

const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

test('ConfirmDialog SSR：inline 渲染 role="alertdialog"、canonical 样式、pending 态与可选 children', () => {
  const html = renderToString(
    e(ConfirmDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: '删除已存密钥？',
      description: '环境变量中的Credentials不会被删除。',
      confirmText: '删除密钥',
      cancelText: '取消',
      danger: true,
      onConfirm: () => {},
    }),
  )
  for (const snippet of [
    'role="alertdialog"',
    'class="helmx-modal-backdrop"',
    'class="helmx-modal helmx-modal-sm"',
    'helmx-modal-header',
    'helmx-modal-footer',
    'class="helmx-modal-body helmx-modal-body-confirm"',
    '删除已存密钥？',
    '环境变量中的Credentials不会被删除。',
    'btn btn-danger btn-sm',
    'btn btn-ghost btn-sm',
    '删除密钥',
    '取消',
  ]) {
    assert.ok(html.includes(snippet), `missing ${snippet}`)
  }
  assert.ok(!html.includes('helmx-modal-header-actions'))
  assert.ok(!html.includes('btn-primary'))

  const pendingHtml = renderToString(
    e(ConfirmDialog, {
      open: true,
      inline: true,
      pending: true,
      danger: true,
      onOpenChange: () => {},
      title: '删除中？',
      onConfirm: () => {},
    }),
  )
  const confirmBtn = pendingHtml.match(/<button[^>]*class="btn btn-danger btn-sm"[^>]*>/)?.[0]
  assert.ok(confirmBtn?.includes('disabled=""') && confirmBtn.includes('aria-busy="true"'))
  assert.ok(pendingHtml.includes('spin-slow'))
  const cancelBtn = pendingHtml.match(/<button[^>]*class="btn btn-ghost btn-sm"[^>]*>/)?.[0]
  assert.ok(cancelBtn?.includes('disabled=""') && !cancelBtn.includes('aria-busy'))

  const extraHtml = renderToString(
    e(
      ConfirmDialog,
      {
        open: true,
        inline: true,
        onOpenChange: () => {},
        title: '确认删除笔记？',
        description: '主说明文本',
        onConfirm: () => {},
      },
      e('div', { className: 'custom-confirm-extra' }, '同时删除关联附件'),
    ),
  )
  assert.ok(
    extraHtml.includes('主说明文本') &&
      extraHtml.includes('custom-confirm-extra') &&
      extraHtml.includes('同时删除关联附件'),
  )
})

test('AlertDialog 原语与复合属性在 SSR 下支持显式与默认 canonical 类名', () => {
  const customHtml = renderToString(
    e(
      AlertDialog,
      { open: true, inline: true },
      e(
        AlertDialog.Portal,
        null,
        e(
          AlertDialog.Overlay,
          { className: 'helmx-modal-backdrop custom-alert-backdrop' },
          e(
            AlertDialog.Content,
            { className: 'helmx-modal helmx-modal-sm' },
            e(AlertDialog.Title, { className: 'helmx-modal-title' }, '底层原语标题'),
            e(AlertDialog.Description, null, '底层原语描述'),
            e(AlertDialog.Cancel, { asChild: true }, e('button', null, '取消')),
            e(AlertDialog.Action, { asChild: true }, e('button', null, '确认')),
          ),
        ),
      ),
    ),
  )
  for (const snippet of [
    'role="alertdialog"',
    'class="helmx-modal-backdrop custom-alert-backdrop"',
    'class="helmx-modal helmx-modal-sm"',
    '底层原语标题',
    '底层原语描述',
    '取消',
    '确认',
  ]) {
    assert.ok(customHtml.includes(snippet))
  }

  const defaultHtml = renderToString(
    e(
      AlertDialog,
      { open: true, inline: true },
      e(
        AlertDialog.Portal,
        null,
        e(
          AlertDialog.Overlay,
          null,
          e(
            AlertDialog.Content,
            null,
            e(AlertDialog.Title, null, '默认词汇标题'),
            e(AlertDialog.Description, null, '默认词汇描述'),
          ),
        ),
      ),
    ),
  )
  assert.ok(defaultHtml.includes('class="helmx-modal-backdrop"'))
  assert.ok(defaultHtml.includes('class="helmx-modal"'))
  assert.ok(defaultHtml.includes('class="helmx-modal-title"'))
})

test('ConfirmDialog DOM 结构与无障碍契约：role="alertdialog"、标题描述关联与按钮样式', async () => {
  await withMountedRoot(
    e(ConfirmDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: '重置会话上下文？',
      description: 'History is preserved; the model starts from a fresh context.',
      confirmText: 'Reset context',
      cancelText: '放弃操作',
      danger: false,
      onConfirm: () => {},
    }),
    () => {
      const alertContent = document.querySelector('[role="alertdialog"]')!
      assert.ok(alertContent)
      assert.equal(alertContent.getAttribute('data-state'), 'open')
      assert.ok(alertContent.classList.contains('helmx-modal') && alertContent.classList.contains('helmx-modal-sm'))

      const titleEl = alertContent.querySelector('.helmx-modal-title')!
      assert.equal(titleEl.textContent, '重置会话上下文？')
      assert.equal(alertContent.getAttribute('aria-labelledby'), titleEl.id)

      const descEl = alertContent.querySelector('.helmx-modal-body.helmx-modal-body-confirm')!
      assert.equal(descEl.textContent, 'History is preserved; the model starts from a fresh context.')
      assert.equal(alertContent.getAttribute('aria-describedby'), descEl.querySelector('p')?.id)

      const footerButtons = Array.from(alertContent.querySelectorAll('.helmx-modal-footer button'))
      const buttons = Array.from(alertContent.querySelectorAll('button'))
      assert.equal(buttons.length, 2)
      assert.ok(buttons.length === footerButtons.length && buttons.every((b, i) => b === footerButtons[i]))
      assert.ok(alertContent.querySelector('.helmx-modal-header-actions') === null)

      const cancelBtn = buttons.find((b) => b.textContent === '放弃操作')!
      assert.ok(cancelBtn.classList.contains('btn-ghost') && cancelBtn.classList.contains('btn-sm'))
      const confirmBtn = buttons.find((b) => b.textContent === 'Reset context')!
      assert.ok(confirmBtn.classList.contains('btn-primary') && confirmBtn.classList.contains('btn-sm'))
      assert.equal(confirmBtn.hasAttribute('aria-busy'), false)
    },
  )
})

test('ConfirmDialog 交互：确认按钮、取消按钮与 Escape 分别触发对应回调和 onOpenChange(false)', async () => {
  for (const scenario of [
    {
      action: 'confirm' as const,
      title: '确认删除？',
      description: 'This action cannot be undone.',
      confirmText: '确认删除',
      danger: true,
      expectConfirm: true,
      expectCancel: false,
    },
    {
      action: 'cancel' as const,
      title: '确认放弃？',
      cancelText: '暂不放弃',
      expectConfirm: false,
      expectCancel: true,
    },
    {
      action: 'escape' as const,
      title: '未保存修改确认',
      description: '确定放弃吗？',
      expectConfirm: false,
      expectCancel: true,
    },
  ]) {
    let confirmed = false
    let cancelled = false
    let openState = true
    await withMountedRoot(
      e(ConfirmDialog, {
        open: openState,
        inline: true,
        onOpenChange: (open) => (openState = open),
        title: scenario.title,
        description: scenario.description,
        confirmText: scenario.confirmText,
        cancelText: scenario.cancelText,
        danger: scenario.danger,
        onConfirm: () => (confirmed = true),
        onCancel: () => (cancelled = true),
      }),
      async () => {
        const alertContent = document.querySelector('[role="alertdialog"]')!
        assert.ok(alertContent)
        if (scenario.action === 'escape') {
          await actKey(alertContent, 'Escape')
        } else {
          const label = scenario.action === 'confirm' ? scenario.confirmText : scenario.cancelText
          const btn = Array.from(alertContent.querySelectorAll('button')).find((b) => b.textContent === label)
          await actClick(btn)
        }
        assert.equal(confirmed, scenario.expectConfirm)
        assert.equal(cancelled, scenario.expectCancel)
        assert.equal(openState, false)
      },
    )
  }
})

test('ConfirmDialog 焦点回收与 IME Escape 保护：受控关闭恢复触发器焦点，IME Escape 不误关闭', async () => {
  let openState = false
  let cancelCount = 0
  const renderHarness = (open: boolean) =>
    e(
      'main',
      { id: 'helmx-main', tabIndex: -1 },
      e('button', { type: 'button', id: 'confirm-opener' }, 'Delete'),
      e(ConfirmDialog, {
        open,
        inline: true,
        onOpenChange: (next: boolean) => (openState = next),
        title: '确认删除？',
        description: '不可恢复',
        danger: true,
        onConfirm: () => {},
        onCancel: () => (cancelCount += 1),
      }),
    )

  await withMountedRoot(renderHarness(false), async ({ rerender }) => {
    const opener = document.getElementById('confirm-opener') as HTMLButtonElement
    await actRender(() => opener.focus())
    assert.ok(document.activeElement === opener)

    openState = true
    await rerender(renderHarness(true))
    const alertContent = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(alertContent !== null)

    await actEvent(
      alertContent,
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
    )
    await actEvent(
      alertContent,
      new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }),
    )
    assert.equal(openState, true)
    assert.equal(cancelCount, 0)

    openState = false
    await rerender(renderHarness(false))
    await flushMacrotask(20)
    assert.ok(document.activeElement === opener)
  })
})
