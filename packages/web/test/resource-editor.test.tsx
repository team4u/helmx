import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { deferred } from '@helmx/test-kit'
import { actClick, actType, buttonByText, flushMicrotasks, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { mergeUneditedFields, useResourceEditor, type ResourceEditor } from '../src/ui/use-resource-editor.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { act } = await import('react')
const e = React.createElement

interface Item { id: string; title: string }
interface Draft { title: string }
interface HarnessOptions {
  load?: (item: Item) => Promise<Item>
  save?: (draft: Draft) => Promise<Item>
  remove?: () => Promise<void>
  refresh?: boolean
}

afterEach(() => { resetHappyDom() })

async function withEditor(
  item: Item | null,
  options: HarnessOptions,
  fn: (h: {
    host: HTMLElement
    input: () => HTMLInputElement
    rerender: (nextOpen: boolean, nextItem: Item | null) => Promise<void>
    editor: () => ResourceEditor<Draft> | null
    closeCalls: () => number
    saved: () => Item[]
    clickBtn: (label: string) => Promise<void>
  }) => Promise<void>,
): Promise<void> {
  let latest: ResourceEditor<Draft> | null = null
  let closes = 0
  const savedItems: Item[] = []

  function Harness({ isOpen, current }: { isOpen: boolean; current: Item | null }) {
    const editor = useResourceEditor<Item, Draft>({
      item: current, isNew: current === null, open: isOpen, scopeKey: current?.id ?? '',
      onClose: () => { closes += 1 },
      toDraft: (it) => ({ title: it?.title ?? '' }),
      ...(options.load !== undefined ? { load: { fetch: options.load, merge: (cur: Draft, init: Draft, loaded: Draft) => (cur.title === init.title ? loaded : cur) } } : {}),
      ...(options.refresh === true ? { refresh: mergeUneditedFields } : {}),
      isDirty: (draft, baseline, isNew) => (isNew ? draft.title !== '' : draft.title !== baseline.title),
      validate: (draft) => (draft.title.trim() === '' ? 'title required' : null),
      save: options.save ?? (async (draft) => ({ id: item?.id ?? 'new', title: draft.title })),
      remove: options.remove,
      onSaved: (saved) => savedItems.push(saved),
    })
    latest = editor
    return e(
      'div', null,
      editor.error !== null ? e('span', { role: 'alert' }, editor.error) : null,
      e('input', { 'aria-label': 'title', value: editor.draft.title, onChange: (ev: React.ChangeEvent<HTMLInputElement>) => editor.patch({ title: ev.target.value }) }),
      e('button', { onClick: () => void editor.save() }, 'save'),
      e('button', { onClick: editor.requestClose }, 'close'),
      e('button', { onClick: editor.requestDelete }, 'delete'),
      e('button', { onClick: () => void editor.confirmDelete() }, 'confirm-delete'),
      e('button', { onClick: editor.discard }, 'discard'),
    )
  }

  return withMountedRoot(e(Harness, { isOpen: true, current: item }), ({ host, rerender }) => fn({
    host,
    input: () => host.querySelector<HTMLInputElement>('input[aria-label="title"]')!,
    rerender: (nextOpen, nextItem) => rerender(e(Harness, { isOpen: nextOpen, current: nextItem })),
    editor: () => latest,
    closeCalls: () => closes,
    saved: () => savedItems,
    clickBtn: (label) => actClick(buttonByText(host, new RegExp(`^${label}$`))!),
  }))
}

test('useResourceEditor: scope switch drops late detail/save/error; validation blocks and clears on retry', async () => {
  const firstDetail = deferred<Item>()
  const firstSave = deferred<Item>()
  const loadCalls: string[] = []
  await withEditor(
    { id: 'a', title: 'A' },
    {
      load: (it) => { loadCalls.push(it.id); return it.id === 'a' ? firstDetail.promise : Promise.resolve({ id: 'b', title: 'B detail' }) },
      save: () => firstSave.promise,
    },
    async (h) => {
      await actType(h.input(), 'A edited')
      await h.clickBtn('save')
      await h.rerender(true, { id: 'b', title: 'B' })
      await waitForCondition(() => h.editor()?.draft.title === 'B detail')
      await act(async () => {
        firstDetail.resolve({ id: 'a', title: 'A detail (late)' })
        firstSave.reject(new Error('A save failed (late)'))
        await flushMicrotasks()
      })
      assert.deepEqual([h.editor()?.draft.title, h.editor()?.error, h.editor()?.saving, h.saved().length], ['B detail', null, false, 0])
      assert.deepEqual(loadCalls, ['a', 'b'])
    },
  )

  const lateDetail = deferred<Item>()
  const submitted: string[] = []
  await withEditor(
    { id: 'a', title: 'A' },
    { load: () => lateDetail.promise, save: async (draft) => { submitted.push(draft.title); return { id: 'a', title: draft.title } } },
    async (h) => {
      await actType(h.input(), '   ')
      await h.clickBtn('save')
      assert.ok(h.editor()?.error === 'title required' && h.host.querySelector('[role="alert"]') !== null && submitted.length === 0)
      await actType(h.input(), 'Valid')
      await h.clickBtn('save')
      await waitForCondition(() => submitted.length === 1)
      await act(async () => { lateDetail.resolve({ id: 'a', title: 'Stale detail' }) })
      assert.deepEqual([h.editor()?.error, h.editor()?.draft.title, h.editor()?.isDirty], [null, 'Valid', false])
    },
  )
})

test('useResourceEditor: dirty discard, in-flight edits survive save, delete confirmation, and same-item refresh', async () => {
  const pendingSave = deferred<Item>()
  const removed: string[] = []
  await withEditor(
    { id: 'a', title: 'A' },
    { save: () => pendingSave.promise, remove: async () => { removed.push('a') } },
    async (h) => {
      assert.equal(h.editor()?.isDirty, false)
      await h.clickBtn('save')
      assert.ok(!h.editor()?.busy)
      await actType(h.input(), 'A edited')
      await h.clickBtn('close')
      assert.deepEqual([h.editor()?.showDiscardConfirm, h.closeCalls()], [true, 0])
      await h.clickBtn('discard')
      assert.deepEqual([h.closeCalls(), h.editor()?.showDiscardConfirm], [1, false])

      await actType(h.input(), 'Submitted')
      await h.clickBtn('save')
      assert.deepEqual([h.editor()?.saving, h.editor()?.busy], [true, true])
      await h.clickBtn('save')
      await h.clickBtn('close')
      assert.deepEqual([h.editor()?.showDiscardConfirm, h.closeCalls()], [false, 1])
      await actType(h.input(), 'Typed while saving')
      assert.deepEqual([h.editor()?.draft.title, h.input().value], ['Typed while saving', 'Typed while saving'])
      await act(async () => { pendingSave.resolve({ id: 'a', title: 'Submitted' }); await flushMicrotasks() })
      assert.deepEqual([h.editor()?.draft.title, h.editor()?.isDirty, h.editor()?.saving, h.saved().length], ['Typed while saving', true, false, 1])

      assert.equal(h.editor()?.canDelete, true)
      await h.clickBtn('delete')
      assert.deepEqual([h.editor()?.showDeleteConfirm, removed.length], [true, 0])
      await h.clickBtn('confirm-delete')
      await waitForCondition(() => removed.length === 1)
      assert.deepEqual([h.editor()?.showDeleteConfirm, h.editor()?.deleting], [false, false])
    },
  )

  const submitted: string[] = []
  const refreshSave = deferred<Item>()
  await withEditor(
    { id: 'a', title: 'A' },
    { refresh: true, save: (draft) => { submitted.push(draft.title); return refreshSave.promise } },
    async (h) => {
      await h.rerender(true, { id: 'a', title: 'A v2' })
      assert.deepEqual([h.editor()?.draft.title, h.editor()?.isDirty], ['A v2', false])

      await actType(h.input(), 'Mine')
      const sameObj = { id: 'a', title: 'A v3' }
      await h.rerender(true, sameObj)
      await h.rerender(true, sameObj)
      assert.deepEqual([h.editor()?.draft.title, h.editor()?.isDirty], ['Mine', true])

      await h.clickBtn('save')
      await h.rerender(true, { id: 'a', title: 'A v4' })
      assert.deepEqual([h.editor()?.saving, h.editor()?.error, h.editor()?.draft.title], [true, null, 'Mine'])
      await act(async () => { refreshSave.resolve({ id: 'a', title: 'Mine' }); await flushMicrotasks() })
      assert.deepEqual([h.editor()?.saving, submitted, h.saved().length], [false, ['Mine'], 1])

      await h.rerender(true, { id: 'b', title: 'B' })
      assert.deepEqual([h.editor()?.draft.title, h.editor()?.isDirty], ['B', false])
    },
  )
})
