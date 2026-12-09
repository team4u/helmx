/**
 * `useResourceEditor` 生命周期契约测试（真实 DOM：createRoot + act，happy-dom）：
 * - 切换编辑对象后，上一个作用域迟到的详情 / 保存结果一律丢弃，不得写入新表单或弹出旧错误；
 * - 保存进行中继续输入不被保存完成覆盖，保存成功后表单回到干净基线；
 * - 脏表单关闭先弹丢弃确认，确认后才真正关闭；删除走确认后再调用 remove。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { deferred } from '@helmx/test-kit'
import { flushMicrotasks, resetHappyDom, typeIntoControl, waitForCondition } from './helpers/dom-harness.js'
import { mergeUneditedFields, useResourceEditor, type ResourceEditor } from '../src/ui/use-resource-editor.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')

interface Item {
  id: string
  title: string
}
interface Draft {
  title: string
}

interface HarnessOptions {
  load?: (item: Item) => Promise<Item>
  save?: (draft: Draft) => Promise<Item>
  remove?: () => Promise<void>
  refresh?: boolean
}

async function mountEditor(open: boolean, item: Item | null, options: HarnessOptions = {}): Promise<{
  host: HTMLElement
  rerender: (nextOpen: boolean, nextItem: Item | null) => Promise<void>
  editor: () => ResourceEditor<Draft> | null
  closeCalls: () => number
  saved: () => Item[]
  unmount: () => void
}> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  let latest: ResourceEditor<Draft> | null = null
  let closes = 0
  const savedItems: Item[] = []

  function Harness({ isOpen, current }: { isOpen: boolean; current: Item | null }): React.ReactElement {
    const editor = useResourceEditor<Item, Draft>({
      item: current,
      isNew: current === null,
      open: isOpen,
      scopeKey: current?.id ?? '',
      onClose: () => {
        closes += 1
      },
      toDraft: (it) => ({ title: it?.title ?? '' }),
      ...(options.load !== undefined
        ? {
            load: {
              fetch: options.load,
              merge: (cur: Draft, initial: Draft, loaded: Draft): Draft =>
                cur.title === initial.title ? loaded : cur,
            },
          }
        : {}),
      ...(options.refresh === true ? { refresh: mergeUneditedFields } : {}),
      isDirty: (draft, baseline, isNew) => (isNew ? draft.title !== '' : draft.title !== baseline.title),
      validate: (draft) => (draft.title.trim() === '' ? 'title required' : null),
      save: options.save ?? (async (draft) => ({ id: item?.id ?? 'new', title: draft.title })),
      remove: options.remove,
      onSaved: (saved) => savedItems.push(saved),
    })
    latest = editor
    return React.createElement(
      'div',
      null,
      editor.error !== null
        ? React.createElement('span', { role: 'alert' }, editor.error)
        : null,
      React.createElement('input', {
        'aria-label': 'title',
        value: editor.draft.title,
        onChange: (event) => editor.patch({ title: event.target.value }),
      }),
      React.createElement('button', { onClick: () => void editor.save() }, 'save'),
      React.createElement('button', { onClick: editor.requestClose }, 'close'),
      React.createElement('button', { onClick: editor.requestDelete }, 'delete'),
      React.createElement('button', { onClick: () => void editor.confirmDelete() }, 'confirm-delete'),
      React.createElement('button', { onClick: editor.discard }, 'discard'),
    )
  }

  const render = (nextOpen: boolean, nextItem: Item | null): Promise<void> =>
    act(async () => {
      root.render(React.createElement(Harness, { isOpen: nextOpen, current: nextItem }))
    })
  await render(open, item)

  return {
    host,
    rerender: render,
    editor: () => latest,
    closeCalls: () => closes,
    saved: () => savedItems,
    unmount: () => {
      act(() => root.unmount())
      host.remove()
    },
  }
}

function buttonNamed(host: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === text,
  )
  assert.ok(button !== undefined, `button "${text}" must render`)
  return button
}

test('useResourceEditor: switching the edited item drops the previous scope\'s late detail, save result and error', async () => {
  const firstDetail = deferred<Item>()
  const firstSave = deferred<Item>()
  const loadCalls: string[] = []
  const h = await mountEditor(true, { id: 'a', title: 'A' }, {
    load: (item) => {
      loadCalls.push(item.id)
      return item.id === 'a' ? firstDetail.promise : Promise.resolve({ id: 'b', title: 'B detail' })
    },
    save: () => firstSave.promise,
  })
  try {
    // Edit A, save (in flight), then switch to B while both the detail and the save are pending.
    const input = h.host.querySelector<HTMLInputElement>('input[aria-label="title"]')!
    await act(async () => {
      typeIntoControl(input, 'A edited')
    })
    await act(async () => {
      buttonNamed(h.host, 'save').click()
    })
    await h.rerender(true, { id: 'b', title: 'B' })
    await waitForCondition(() => h.editor()?.draft.title === 'B detail')

    // Late responses from scope A must not touch the B form.
    await act(async () => {
      firstDetail.resolve({ id: 'a', title: 'A detail (late)' })
      firstSave.reject(new Error('A save failed (late)'))
      await flushMicrotasks()
    })
    assert.equal(h.editor()?.draft.title, 'B detail')
    assert.equal(h.editor()?.error, null)
    assert.equal(h.editor()?.saving, false)
    assert.equal(h.saved().length, 0)
    assert.deepEqual(loadCalls, ['a', 'b'])
  } finally {
    h.unmount()
    resetHappyDom()
  }
})

test('useResourceEditor: edits typed during a save survive it, the form settles clean, and close / delete go through confirmation', async () => {
  const pendingSave = deferred<Item>()
  const removed: string[] = []
  const h = await mountEditor(true, { id: 'a', title: 'A' }, {
    save: () => pendingSave.promise,
    remove: async () => {
      removed.push('a')
    },
  })
  try {
    const input = h.host.querySelector<HTMLInputElement>('input[aria-label="title"]')!
    assert.equal(h.editor()?.isDirty, false)

    // Dirty close opens the discard confirmation instead of closing.
    await act(async () => {
      typeIntoControl(input, 'A edited')
    })
    await act(async () => {
      buttonNamed(h.host, 'close').click()
    })
    assert.equal(h.editor()?.showDiscardConfirm, true)
    assert.equal(h.closeCalls(), 0)
    await act(async () => {
      buttonNamed(h.host, 'discard').click()
    })
    assert.equal(h.closeCalls(), 1)
    assert.equal(h.editor()?.showDiscardConfirm, false)

    // Save, keep typing, then let the save settle: the later edit wins and the baseline follows the submission.
    await act(async () => {
      typeIntoControl(input, 'Submitted')
    })
    await act(async () => {
      buttonNamed(h.host, 'save').click()
    })
    assert.equal(h.editor()?.saving, true)
    assert.equal(h.editor()?.busy, true)
    await act(async () => {
      buttonNamed(h.host, 'save').click()
    })
    await act(async () => {
      typeIntoControl(input, 'Typed while saving')
    })
    assert.equal(h.editor()?.draft.title, 'Typed while saving', 'typed during save is registered')
    assert.equal(input.value, 'Typed while saving', 'input keeps typed text')
    await act(async () => {
      pendingSave.resolve({ id: 'a', title: 'Submitted' })
      await flushMicrotasks()
    })
    assert.equal(h.editor()?.draft.title, 'Typed while saving')
    assert.equal(h.editor()?.isDirty, true)
    assert.equal(h.editor()?.saving, false)
    assert.equal(h.saved().length, 1)

    // Delete: request opens the confirmation, confirming runs `remove` and closes it again.
    assert.equal(h.editor()?.canDelete, true)
    await act(async () => {
      buttonNamed(h.host, 'delete').click()
    })
    assert.equal(h.editor()?.showDeleteConfirm, true)
    assert.deepEqual(removed, [])
    await act(async () => {
      buttonNamed(h.host, 'confirm-delete').click()
    })
    await waitForCondition(() => removed.length === 1)
    assert.equal(h.editor()?.showDeleteConfirm, false)
    assert.equal(h.editor()?.deleting, false)
  } finally {
    h.unmount()
    resetHappyDom()
  }
})

test('useResourceEditor: validation issues surface without submitting and clear on the next attempt', async () => {
  const submitted: string[] = []
  const h = await mountEditor(true, { id: 'a', title: 'A' }, {
    save: async (draft) => {
      submitted.push(draft.title)
      return { id: 'a', title: draft.title }
    },
  })
  try {
    const input = h.host.querySelector<HTMLInputElement>('input[aria-label="title"]')!
    await act(async () => {
      typeIntoControl(input, '   ')
    })
    await act(async () => {
      buttonNamed(h.host, 'save').click()
    })
    assert.equal(h.editor()?.error, 'title required')
    assert.ok(h.host.querySelector('[role="alert"]') !== null)
    assert.deepEqual(submitted, [])

    await act(async () => {
      typeIntoControl(input, 'Valid')
    })
    await act(async () => {
      buttonNamed(h.host, 'save').click()
    })
    await waitForCondition(() => submitted.length === 1)
    assert.equal(h.editor()?.error, null)
  } finally {
    h.unmount()
    resetHappyDom()
  }
})

test('useResourceEditor: a same-item refresh rebuilds a clean draft, keeps edited fields and never interrupts an in-flight save', async () => {
  const submitted: string[] = []
  const pendingSave = deferred<Item>()
  const h = await mountEditor(true, { id: 'a', title: 'A' }, {
    refresh: true,
    save: (draft) => {
      submitted.push(draft.title)
      return pendingSave.promise
    },
  })
  try {
    const input = h.host.querySelector<HTMLInputElement>('input[aria-label="title"]')!
    assert.equal(h.editor()?.draft.title, 'A')

    // Clean draft: the refreshed item (same scopeKey) replaces it wholesale and stays clean.
    await h.rerender(true, { id: 'a', title: 'A v2' })
    assert.equal(h.editor()?.draft.title, 'A v2')
    assert.equal(h.editor()?.isDirty, false)

    // Edited field survives the refresh; fields still at the baseline take the refreshed value.
    await act(async () => {
      typeIntoControl(input, 'Mine')
    })
    await h.rerender(true, { id: 'a', title: 'A v3' })
    assert.equal(h.editor()?.draft.title, 'Mine')
    assert.equal(h.editor()?.isDirty, true)

    // Re-rendering with the same object again changes nothing (no re-merge churn).
    const sameObject = { id: 'a', title: 'A v3' }
    await h.rerender(true, sameObject)
    await h.rerender(true, sameObject)
    assert.equal(h.editor()?.draft.title, 'Mine')

    // An in-flight save is not interrupted by a refresh: busy stays, no error, one submit.
    await act(async () => {
      buttonNamed(h.host, 'save').click()
    })
    assert.equal(h.editor()?.saving, true)
    await h.rerender(true, { id: 'a', title: 'A v4' })
    assert.equal(h.editor()?.saving, true, 'refresh must not reset the saving state')
    assert.equal(h.editor()?.error, null)
    assert.equal(h.editor()?.draft.title, 'Mine', 'edited field is kept while saving')
    await act(async () => {
      pendingSave.resolve({ id: 'a', title: 'Mine' })
      await flushMicrotasks()
    })
    assert.equal(h.editor()?.saving, false)
    assert.deepEqual(submitted, ['Mine'])
    assert.equal(h.saved().length, 1)

    // Switching to another item is still a re-scope, not a refresh.
    await h.rerender(true, { id: 'b', title: 'B' })
    assert.equal(h.editor()?.draft.title, 'B')
    assert.equal(h.editor()?.isDirty, false)
  } finally {
    h.unmount()
    resetHappyDom()
  }
})
