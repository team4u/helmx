import './helpers/register-happy-dom.js'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()
const ReactDOMClient = await import('react-dom/client')
const { AlertDialog, ConfirmDialog } = await import('../src/index.js')

const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

test('ConfirmDialog SSR (renderToString)：inline={true} 或纯 Node 环境自动内联降级，渲染 role="alertdialog" 与 Quiet Surface 样式', () => {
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

  assert.ok(html.length > 0, 'SSR 渲染结果不得为空串')
  assert.ok(html.includes('role="alertdialog"'), '必须具备 role="alertdialog" 无障碍语义')
  assert.ok(html.includes('class="helmx-modal-backdrop"'), '必须绑定 canonical .helmx-modal-backdrop 遮罩')
  assert.ok(html.includes('class="helmx-modal helmx-modal-sm"'), '弹窗容器必须复用 canonical .helmx-modal + sm 档位（与 ModalDialog 同词汇）')
  assert.ok(!html.includes('class="modal'), '不得再输出任何旧 .modal-* 词汇')
  assert.ok(html.includes('helmx-modal-header') && html.includes('helmx-modal-footer'), '必须复用 ModalShell 的头/底栏骨架')
  assert.ok(html.includes('class="helmx-modal-body helmx-modal-body-confirm"'), '描述主体应使用 .helmx-modal-body-confirm 样式类而非内联样式')
  assert.ok(!html.includes('helmx-modal-header-actions'), '双确认框不渲染头部关闭按钮区，关闭只由取消/确认承担')
  assert.ok(html.includes('删除已存密钥？'), '必须直出标题文案')
  assert.ok(html.includes('环境变量中的Credentials不会被删除。'), '必须直出描述文案')
  assert.ok(html.includes('btn btn-danger btn-sm'), 'danger=true 时确认按钮为 Button danger/sm 变体')
  assert.ok(html.includes('btn btn-ghost btn-sm'), '取消按钮为 Button ghost/sm 变体')
  assert.ok(!html.includes('btn-primary'), 'danger=true 时不得出现 primary 确认按钮')
  assert.ok(html.includes('删除密钥'), '确认按钮文案正确')
  assert.ok(html.includes('取消'), '取消按钮文案正确')
})

test('ConfirmDialog DOM 结构与无障碍契约：role="alertdialog"、标题与描述关联、按钮样式', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  await act(async () => {
    root.render(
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
    )
  })

  const alertContent = document.querySelector('[role="alertdialog"]')
  assert.ok(alertContent, '必须挂载 role="alertdialog" 容器')
  assert.equal(alertContent.getAttribute('data-state'), 'open')

  assert.ok(alertContent.classList.contains('helmx-modal') && alertContent.classList.contains('helmx-modal-sm'), '容器为 canonical .helmx-modal.helmx-modal-sm')
  assert.ok(alertContent.classList.contains('modal') === false && alertContent.classList.contains('modal-confirm') === false, '容器不再携带旧 .modal / .modal-confirm')

  const titleEl = alertContent.querySelector('.helmx-modal-title')
  assert.ok(titleEl, '必须包含 .helmx-modal-title')
  assert.equal(titleEl.textContent, '重置会话上下文？')
  assert.equal(alertContent.getAttribute('aria-labelledby'), titleEl.id, '标题经 Radix AlertDialogTitle 关联到 alertdialog')

  const descEl = alertContent.querySelector('.helmx-modal-body.helmx-modal-body-confirm')
  assert.ok(descEl, '必须包含描述容器')
  assert.equal(descEl.textContent, 'History is preserved; the model starts from a fresh context.')
  assert.equal(alertContent.getAttribute('aria-describedby'), descEl.querySelector('p')?.id, '描述经 Radix AlertDialogDescription 关联到 alertdialog')

  const footerButtons = Array.from(alertContent.querySelectorAll('.helmx-modal-footer button'))
  const buttons = Array.from(alertContent.querySelectorAll('button'))
  assert.ok(buttons.length === footerButtons.length && buttons.every((b, i) => b === footerButtons[i]), '仅底栏包含确认与取消两个按钮，头部无关闭按钮')
  assert.equal(buttons.length, 2, '包含确认与取消两个按钮')
  assert.ok(alertContent.querySelector('.helmx-modal-header-actions') === null, '无头部关闭按钮区')

  const cancelBtn = buttons.find((b) => b.textContent === '放弃操作')
  assert.ok(cancelBtn, '取消按钮文案为放弃操作')
  assert.ok(cancelBtn.classList.contains('btn-ghost') && cancelBtn.classList.contains('btn-sm'), '取消按钮为 Button ghost/sm')

  const confirmBtn = buttons.find((b) => b.textContent === 'Reset context')
  assert.ok(confirmBtn, '确认按钮文案为重置上下文')
  assert.ok(confirmBtn.classList.contains('btn-primary') && confirmBtn.classList.contains('btn-sm'), 'danger=false 时确认按钮为 Button primary/sm')
  assert.equal(confirmBtn.hasAttribute('aria-busy'), false, '非 pending 时确认按钮不带 aria-busy')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('ConfirmDialog 交互：点击确认按钮触发 onConfirm 回调与 onOpenChange(false)', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let confirmed = false
  let cancelled = false
  let openState = true

  await act(async () => {
    root.render(
      e(ConfirmDialog, {
        open: openState,
        inline: true,
        onOpenChange: (open) => {
          openState = open
        },
        title: '确认删除？',
        description: 'This action cannot be undone.',
        confirmText: '确认删除',
        danger: true,
        onConfirm: () => {
          confirmed = true
        },
        onCancel: () => {
          cancelled = true
        },
      }),
    )
  })

  const alertContent = document.querySelector('[role="alertdialog"]')
  assert.ok(alertContent)

  const confirmBtn = Array.from(alertContent.querySelectorAll('button')).find((b) => b.textContent === '确认删除')
  assert.ok(confirmBtn, '找到确认按钮')

  await act(async () => {
    confirmBtn.click()
  })

  assert.equal(confirmed, true, '必须触发 onConfirm')
  assert.equal(cancelled, false, '不可触发 onCancel')
  assert.equal(openState, false, '必须触发 onOpenChange(false)')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('ConfirmDialog 交互：点击取消按钮触发 onCancel 回调与 onOpenChange(false)', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let confirmed = false
  let cancelled = false
  let openState = true

  await act(async () => {
    root.render(
      e(ConfirmDialog, {
        open: openState,
        inline: true,
        onOpenChange: (open) => {
          openState = open
        },
        title: '确认放弃？',
        cancelText: '暂不放弃',
        onConfirm: () => {
          confirmed = true
        },
        onCancel: () => {
          cancelled = true
        },
      }),
    )
  })

  const alertContent = document.querySelector('[role="alertdialog"]')
  assert.ok(alertContent)

  const cancelBtn = Array.from(alertContent.querySelectorAll('button')).find((b) => b.textContent === '暂不放弃')
  assert.ok(cancelBtn, '找到取消按钮')

  await act(async () => {
    cancelBtn.click()
  })

  assert.equal(confirmed, false, '不可触发 onConfirm')
  assert.equal(cancelled, true, '必须触发 onCancel')
  assert.equal(openState, false, '必须触发 onOpenChange(false)')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('ConfirmDialog 交互：Esc 键盘响应触发 onCancel 回调与 onOpenChange(false)', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let confirmed = false
  let cancelled = false
  let openState = true

  await act(async () => {
    root.render(
      e(ConfirmDialog, {
        open: openState,
        inline: true,
        onOpenChange: (open) => {
          openState = open
        },
        title: '未保存修改确认',
        description: '确定放弃吗？',
        onConfirm: () => {
          confirmed = true
        },
        onCancel: () => {
          cancelled = true
        },
      }),
    )
  })

  const alertContent = document.querySelector('[role="alertdialog"]')
  assert.ok(alertContent)

  await act(async () => {
    alertContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  assert.equal(confirmed, false, 'Esc 不得触发 onConfirm')
  assert.equal(cancelled, true, 'Esc 必须触发 onCancel')
  assert.equal(openState, false, 'Esc 必须触发 onOpenChange(false)')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('AlertDialog 原语与复合属性在 SSR 下行为一致', () => {
  const html = renderToString(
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

  assert.ok(html.includes('role="alertdialog"'))
  assert.ok(html.includes('class="helmx-modal-backdrop custom-alert-backdrop"'))
  assert.ok(html.includes('class="helmx-modal helmx-modal-sm"'))
  assert.ok(html.includes('底层原语标题'))
  assert.ok(html.includes('底层原语描述'))
  assert.ok(html.includes('取消'))
  assert.ok(html.includes('确认'))
})

test('AlertDialog 底层原语默认绑定 canonical helmx-modal-* 词汇（无需显式 className）', () => {
  const html = renderToString(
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
  assert.ok(html.includes('class="helmx-modal-backdrop"'), 'Overlay 默认 .helmx-modal-backdrop')
  assert.ok(html.includes('class="helmx-modal"'), 'Content 默认 .helmx-modal')
  assert.ok(html.includes('class="helmx-modal-title"'), 'Title 默认 .helmx-modal-title')
  assert.ok(!/class="modal/.test(html), '不得回退到旧 .modal-* 词汇')
})

test('ConfirmDialog pending：确认按钮经 Button pending 进入 busy 态（禁用 + aria-busy + 加载图标）', () => {
  const html = renderToString(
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
  const confirmBtn = html.match(/<button[^>]*class="btn btn-danger btn-sm"[^>]*>/)?.[0]
  assert.ok(confirmBtn, '找到 danger 确认按钮')
  assert.ok(confirmBtn.includes('disabled=""'), 'pending 时确认按钮禁用')
  assert.ok(confirmBtn.includes('aria-busy="true"'), 'pending 时确认按钮标记 aria-busy')
  assert.ok(html.includes('spin-slow'), 'pending 时确认按钮渲染加载图标')
  const cancelBtn = html.match(/<button[^>]*class="btn btn-ghost btn-sm"[^>]*>/)?.[0]
  assert.ok(cancelBtn?.includes('disabled=""'), 'pending 时取消按钮禁用')
  assert.ok(!cancelBtn?.includes('aria-busy'), '取消按钮不进入 busy 态')
})

test('ConfirmDialog 支持在 description 下方渲染可选 children 内容', () => {
  const html = renderToString(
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
  assert.ok(html.includes('主说明文本'))
  assert.ok(html.includes('custom-confirm-extra'))
  assert.ok(html.includes('同时删除关联附件'))
})

test('ConfirmDialog 焦点回收与 IME Escape 保护：受控关闭恢复触发器焦点，IME 组合态 Escape 不误关闭', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let openState = false
  let cancelCount = 0

  function Harness({ open }: { open: boolean }) {
    return e(
      'main',
      { id: 'helmx-main', tabIndex: -1 },
      e('button', { type: 'button', id: 'confirm-opener' }, 'Delete'),
      e(ConfirmDialog, {
        open,
        inline: true,
        onOpenChange: (next: boolean) => {
          openState = next
        },
        title: '确认删除？',
        description: '不可恢复',
        danger: true,
        onConfirm: () => {},
        onCancel: () => {
          cancelCount += 1
        },
      }),
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness, { open: false }))
    })
    const opener = document.getElementById('confirm-opener') as HTMLButtonElement
    act(() => {
      opener.focus()
    })
    assert.ok(document.activeElement === opener)

    openState = true
    await act(async () => {
      root.render(e(Harness, { open: true }))
    })
    const alertContent = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(alertContent !== null)

    // IME composition Escape (both isComposing and keyCode=229) must not close or call onCancel
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
    const key229Esc = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true })
    await act(async () => {
      alertContent.dispatchEvent(imeEsc)
      alertContent.dispatchEvent(key229Esc)
    })
    assert.equal(openState, true, 'IME Escape must keep ConfirmDialog open')
    assert.equal(cancelCount, 0, 'IME Escape must not invoke onCancel')

    // Closing ConfirmDialog restores focus to opener (never drops to document.body)
    openState = false
    await act(async () => {
      root.render(e(Harness, { open: false }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert.ok(document.activeElement === opener, 'controlled ConfirmDialog restores focus to opener on close')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
