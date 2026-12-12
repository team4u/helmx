/**
 * DOM interaction tests for upgraded `<MarkdownEditor />` surfaces across Profile & Template management:
 * - `ProfileSystemPromptCard` & `ProfileDetailDrawer`: Field ID/aria, `promptSafe` round-trip, zero false-dirty, PUT;
 * - `ProfileStartersCard`: invalid auto-expand, `.helmx-md-slot-pill`, `{{` quick-pick, toolbar builder, `disabled`;
 * - `TemplateDetailDrawer`: slot highlighting/insertion, Cmd/Ctrl+Enter save, same-ID refresh, `autoSend` gating.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Profile, PromptTemplate } from '@helmx/protocol'
import { UiLocaleProvider } from '@helmx/ui'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { ProfileStartersCard } from '../src/profiles/profile-detail/ProfileStartersCard.js'
import { ProfileSystemPromptCard } from '../src/profiles/profile-detail/ProfileSystemPromptCard.js'
import { TemplateDetailDrawer } from '../src/profiles/TemplateDetailDrawer.js'
import { assetsApi } from '../src/lib/api.js'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { deferred, jsonResponse } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

const e = React.createElement
ensureHappyDom()

function pastePlainText(target: HTMLElement, text: string): void {
  const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
    clipboardData: { files: File[]; items: DataTransferItem[]; getData: (mime: string) => string }
  }
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: { files: [], items: [], getData: (mime: string) => (mime === 'text/plain' ? text : '') },
  })
  target.dispatchEvent(pasteEvent)
}

async function withStubbedSaveTemplate<T>(
  impl: (id: string, body: Record<string, unknown>) => Promise<PromptTemplate>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = assetsApi.saveTemplate
  assetsApi.saveTemplate = impl as unknown as typeof assetsApi.saveTemplate
  try {
    return await fn()
  } finally {
    assetsApi.saveTemplate = orig
  }
}

afterEach(() => {
  resetHappyDom()
})

describe('Profile & Template MarkdownEditor integrations', () => {
  test('ProfileSystemPromptCard wires Field/aria/counter, keeps XML/brackets promptSafe, switches WYSIWYG <-> Source', async () => {
    let latestSystem = '<role>\nYou are a reviewer.\n</role>\n\nCheck [PRIORITY] rules.'
    const changes: string[] = []

    function Harness() {
      const [val, setVal] = React.useState(latestSystem)
      return e(
        UiLocaleProvider,
        { locale: 'en' },
        e(ProfileSystemPromptCard, {
          system: val,
          onSystemChange: (next) => {
            latestSystem = next
            changes.push(next)
            setVal(next)
          },
        }),
      )
    }

    await withMountedRoot(e(Harness), async ({ host }) => {
      await waitForCondition(() => host.querySelector('.profile-system-editor .helmx-md-prosemirror') !== null)
      const pm = host.querySelector<HTMLElement>('.profile-system-editor .helmx-md-prosemirror')!
      assert.equal(pm.getAttribute('id'), 'profile-form-system')
      assert.equal(pm.getAttribute('aria-label'), 'System prompt')
      assert.equal(changes.length, 0)
      assert.match(host.querySelector('.profile-editor-meta')?.textContent ?? '', /59 characters · 5 lines/)

      await actClick(buttonByText(host, /^Source$/))
      const ta = host.querySelector<HTMLTextAreaElement>('.profile-system-editor textarea.helmx-md-source-textarea')!
      assert.equal(ta.getAttribute('id'), 'profile-form-system')
      assert.equal(ta.value, '<role>\nYou are a reviewer.\n</role>\n\nCheck [PRIORITY] rules.')
      assert.equal(ta.value.includes('\\<'), false)
      assert.equal(ta.value.includes('\\['), false)

      await actType(ta, '<role>\nUpdated.\n</role>')
      assert.equal(latestSystem, '<role>\nUpdated.\n</role>')
      assert.match(host.querySelector('.profile-editor-meta')?.textContent ?? '', /23 characters · 3 lines/)
    })
  })

  test('ProfileDetailDrawer hydrates SYSTEM.md cleanly without false dirty, and submits edited system via PUT', async () => {
    const savedBodies: Array<Record<string, unknown>> = []
    const listProfile: Profile = { id: 'xml-reviewer', name: 'XML Reviewer', tags: [], system: 'Summary only' }
    const detailProfile: Profile = { ...listProfile, system: '<instructions>\n1. Verify invariants\n</instructions>' }

    await withFetchStub(
      async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET' && url.includes('/api/profiles/xml-reviewer')) return jsonResponse(detailProfile)
        if (method === 'PUT' && url.includes('/api/profiles/xml-reviewer')) {
          savedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          return jsonResponse({ ...detailProfile, ...(savedBodies[0] ?? {}) })
        }
        return jsonResponse({})
      },
      async () => {
        let closeCalls = 0
        const store = makeTestStore({ profiles: [listProfile], models: [], skills: [] })
        await withMountedRoot(
          e(
            HostStoreProviders,
            { value: store },
            e(ProfileDetailDrawer, {
              profile: listProfile,
              isNew: false,
              open: true,
              inline: true,
              onClose: () => {
                closeCalls += 1
              },
            }),
          ),
          async ({ host }) => {
            await waitForCondition(() =>
              (host.querySelector('.profile-system-editor .helmx-md-prosemirror')?.textContent ?? '').includes(
                'Verify invariants',
              ),
            )
            await actClick(buttonByText(host, /^Cancel$/))
            assert.equal(closeCalls, 1)
            assert.ok(host.querySelector('[role="alertdialog"]') === null)

            await actClick(buttonByText(host.querySelector('.profile-system-editor')!, /^Source$/))
            await actType(
              host.querySelector<HTMLTextAreaElement>('.profile-system-editor textarea.helmx-md-source-textarea'),
              '<instructions>\n1. Enforced\n</instructions>',
            )
            await actClick(buttonByText(host, /^Save profile$/))
            await waitForCondition(() => savedBodies.length === 1)
            assert.equal(savedBodies[0]?.['system'], '<instructions>\n1. Enforced\n</instructions>')
          },
        )
      },
    )
  })

  test('ProfileStartersCard highlights {{...}} slots, supports {{ quick-pick + builder, live slotsBadge & disabled', async () => {
    const initialStarters = [
      { key: 's-invalid', label: '', prompt: '请生成今日工作日报' },
      { key: 's-valid', label: 'Review', prompt: 'Inspect {{dir@directory}}' },
    ]
    function Harness({ disabled = false }: { disabled?: boolean }) {
      const [starters, setStarters] = React.useState(initialStarters)
      const store = React.useMemo(() => makeTestStore({ locale: 'en', models: [] }), [])
      return e(
        HostStoreProviders,
        { value: store },
        e(ProfileStartersCard, { starters, disabled, onStartersChange: setStarters, onAdd: () => {} }),
      )
    }

    await withMountedRoot(e(Harness), async ({ host, rerender }) => {
      await waitForCondition(() =>
        (host.querySelector('.profile-starter-prompt .helmx-md-prosemirror')?.textContent ?? '').includes(
          '请生成今日工作日报',
        ),
      )
      const invalidRoot = host.querySelector('.profile-starter-prompt')!
      assert.ok(invalidRoot.classList.contains('is-invalid'))
      assert.equal(invalidRoot.querySelector('.helmx-md-prosemirror')?.getAttribute('aria-invalid'), 'true')

      const toggles = [...host.querySelectorAll<HTMLButtonElement>('.profile-starter-toggle')]
      assert.equal(toggles.length, 2)
      assert.match(toggles[1]!.textContent ?? '', /1 slots/)
      await actClick(toggles[1])

      await waitForCondition(() => host.querySelectorAll('.helmx-md-slot-pill').length === 1)
      assert.equal(host.querySelector('.helmx-md-slot-pill')?.textContent, '{{dir@directory}}')

      const secondItem = host.querySelectorAll<HTMLElement>('.profile-starter-item')[1]!
      await actClick(buttonByText(secondItem, /^Source$/))
      const ta = secondItem.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
      act(() => {
        typeIntoControl(ta, 'Inspect {{dir@directory}} for {{')
        ta.setSelectionRange(ta.value.length, ta.value.length)
        ta.dispatchEvent(new Event('select', { bubbles: true }))
      })
      await waitForCondition(() => secondItem.querySelector('.helmx-md-quickpick') !== null)
      await actKey(ta, 'Enter')
      await waitForCondition(() => (toggles[1]!.textContent ?? '').includes('2 slots'))
      assert.equal(ta.value, 'Inspect {{dir@directory}} for {{input}}')

      const insertVarBtn = secondItem.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')!
      await actClick(insertVarBtn)
      await waitForCondition(() => secondItem.querySelector('.helmx-md-slot-popover') !== null)
      const varNameInput = secondItem.querySelector<HTMLInputElement>('.helmx-md-slot-popover input')!
      await actType(varNameInput, 'scope')
      await waitForCondition(() => secondItem.querySelector('.helmx-md-slot-preview')?.textContent === '{{scope}}')
      await actKey(varNameInput, 'Enter')
      await waitForCondition(() => (toggles[1]!.textContent ?? '').includes('3 slots'))

      await rerender(e(Harness, { disabled: true }))
      assert.ok(secondItem.querySelector('.profile-starter-prompt.is-disabled') !== null)
      assert.equal(insertVarBtn.disabled, true)
    })
  })

  test('TemplateDetailDrawer highlights slots, preserves XML, inserts via {{ quick-pick, saves once on Ctrl+Enter', async () => {
    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    const saveGate = deferred<PromptTemplate>()
    const tpl: PromptTemplate = {
      id: 'xml-template',
      label: 'XML Slot Template',
      prompt: '<task>\nInspect {{dir@directory}} and {{risk?}}\n</task>',
    }

    await withStubbedSaveTemplate(
      (id, body) => {
        savedCalls.push({ id, body })
        return saveGate.promise
      },
      async () => {
        const store = makeTestStore({ locale: 'en', models: [] })
        await withMountedRoot(
          e(
            HostStoreProviders,
            { value: store },
            e(TemplateDetailDrawer, { template: tpl, isNew: false, open: true, inline: true, onClose: () => {} }),
          ),
          async ({ host }) => {
            await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
            const pm = host.querySelector<HTMLElement>('#template-form-prompt.helmx-md-prosemirror')!
            assert.equal(pm.getAttribute('aria-label'), 'Prompt template')

            const syntaxHint = host.querySelector('.profile-starters-syntax-hint')?.textContent ?? ''
            assert.match(syntaxHint, /\{\{/)
            assert.match(syntaxHint, /Insert variable/)
            assert.deepEqual(
              [...host.querySelectorAll('.helmx-md-slot-pill')].map((el) => el.textContent),
              ['{{dir@directory}}', '{{risk?}}'],
            )
            assert.ok((pm.textContent ?? '').includes('<task>'))

            act(() => {
              pm.focus()
              pastePlainText(pm, ' {{')
            })
            await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null)
            await actKey(pm, 'Enter')
            await waitForCondition(() => host.querySelector('.helmx-md-quickpick') === null)
            await waitForCondition(() => host.querySelectorAll('.helmx-md-slot-pill').length === 3)

            await actKey(pm, 'Enter', { ctrlKey: true })
            assert.equal(savedCalls.length, 1)
            const submittedPrompt = String(savedCalls[0]!.body['prompt'])
            assert.ok(submittedPrompt.includes('<task>'))
            assert.ok(submittedPrompt.includes('</task>'))
            assert.ok(submittedPrompt.includes('{{input}}'))
            assert.equal(submittedPrompt.includes('\\<'), false)
            assert.ok(host.querySelector('.helmx-md-root--field.is-disabled') !== null)

            await act(async () => {
              saveGate.resolve({ ...tpl, prompt: submittedPrompt })
              await Promise.resolve()
            })
            await waitForCondition(() => host.querySelector('.helmx-md-root--field.is-disabled') === null)
          },
        )
      },
    )
  })

  test('TemplateDetailDrawer: same-ID refresh folds into open draft and survives mid-flight save', async () => {
    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    let gate: ReturnType<typeof deferred<PromptTemplate>> | null = null
    let deferNext = false
    const tpl: PromptTemplate = { id: 'sync-template', label: 'Sync', prompt: 'old prompt', autoSend: true }

    await withStubbedSaveTemplate(
      (id, body) => {
        savedCalls.push({ id, body })
        const saved: PromptTemplate = { id, ...(body as Omit<PromptTemplate, 'id'>) }
        if (!deferNext) return Promise.resolve(saved)
        gate = deferred<PromptTemplate>()
        return gate.promise
      },
      async () => {
        const store = makeTestStore({ locale: 'en', models: [] })
        const drawerEl = (template: PromptTemplate) =>
          e(
            HostStoreProviders,
            { value: store },
            e(TemplateDetailDrawer, { template, isNew: false, open: true, inline: true, onClose: () => {} }),
          )
        const mounted = await mountDomRoot(drawerEl(tpl))
        const { host } = mounted
        try {
          await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
          const promptText = () => host.querySelector('#template-form-prompt')?.textContent ?? undefined
          const autoSend = () => host.querySelector<HTMLButtonElement>('button[role="checkbox"]')
          const editorDisabled = () => host.querySelector('.helmx-md-root--field.is-disabled') !== null
          assert.equal(promptText(), 'old prompt')
          assert.equal(autoSend()?.getAttribute('aria-checked'), 'true')

          await mounted.rerender(drawerEl({ ...tpl, prompt: 'new prompt', autoSend: false }))
          await waitForCondition(() => promptText() === 'new prompt')
          assert.equal(autoSend()?.getAttribute('aria-checked'), 'false')
          await actClick(buttonByText(host, /^Save template$/))
          await waitForCondition(() => savedCalls.length === 1)
          assert.equal(savedCalls[0]!.body['prompt'], 'new prompt')
          assert.equal('autoSend' in savedCalls[0]!.body, false)

          await actType(host.querySelector<HTMLInputElement>('#template-form-label'), 'Edited title')
          await mounted.rerender(drawerEl({ ...tpl, label: 'Sync', prompt: 'third prompt', autoSend: false }))
          await waitForCondition(() => promptText() === 'third prompt')
          assert.equal(host.querySelector<HTMLInputElement>('#template-form-label')?.value, 'Edited title')

          deferNext = true
          await actClick(buttonByText(host, /^Save template$/))
          assert.equal(editorDisabled(), true)
          await mounted.rerender(drawerEl({ ...tpl, label: 'Sync', prompt: 'fourth prompt', autoSend: true }))
          assert.equal(editorDisabled(), true)
          assert.ok(host.querySelector('[role="alert"]') === null)
          assert.equal(host.querySelector<HTMLInputElement>('#template-form-label')?.value, 'Edited title')
          assert.equal(promptText(), 'fourth prompt')
          assert.equal(autoSend()?.getAttribute('aria-checked'), 'true')

          await act(async () => {
            gate!.resolve({ id: tpl.id, label: 'Edited title', prompt: 'third prompt' })
            await Promise.resolve()
          })
          await waitForCondition(() => !editorDisabled())
          assert.equal(savedCalls.length, 2)
          assert.equal(savedCalls[1]!.body['prompt'], 'third prompt')
          assert.equal(savedCalls[1]!.body['label'], 'Edited title')
          assert.equal(promptText(), 'fourth prompt')
          assert.equal(autoSend()?.getAttribute('aria-checked'), 'true')

          await actClick(buttonByText(host, /^Cancel$/))
          assert.ok(host.querySelector('[role="alertdialog"]') !== null)
          await actClick(buttonByText(host, /^Keep editing$/))
          assert.ok(host.querySelector('[role="alertdialog"]') === null)
          assert.equal(promptText(), 'fourth prompt')

          deferNext = false
          await actClick(buttonByText(host, /^Save template$/))
          await flushMicrotasks()
          await waitForCondition(() => savedCalls.length === 3)
          assert.deepEqual(savedCalls[2]!.body, { label: 'Edited title', prompt: 'fourth prompt', autoSend: true })
          await actClick(buttonByText(host, /^Cancel$/))
          assert.ok(host.querySelector('[role="alertdialog"]') === null)
        } finally {
          mounted.unmount()
        }
      },
    )
  })

  test('TemplateDetailDrawer & ProfileStartersCard gate autoSend checkbox on slots and persist autoSend: true', async () => {
    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    const plainTpl: PromptTemplate = {
      id: 'quick-summary',
      label: 'Quick Summary',
      prompt: 'Summarize the current conversation.',
    }

    await withStubbedSaveTemplate(
      async (id, body) => {
        savedCalls.push({ id, body })
        return { id, ...(body as Omit<PromptTemplate, 'id'>) }
      },
      async () => {
        const store = makeTestStore({ locale: 'en', models: [] })
        await withMountedRoot(
          e(
            HostStoreProviders,
            { value: store },
            e(TemplateDetailDrawer, { template: plainTpl, isNew: false, open: true, inline: true, onClose: () => {} }),
          ),
          async ({ host }) => {
            await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
            const autoSendCheckbox = host.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
            assert.equal(autoSendCheckbox.disabled, false)
            assert.equal(autoSendCheckbox.getAttribute('aria-checked'), 'false')

            await actClick(autoSendCheckbox)
            assert.equal(autoSendCheckbox.getAttribute('aria-checked'), 'true')
            const saveBtn = buttonByText(host, /^Save template$/)
            await actClick(saveBtn)
            await waitForCondition(() => savedCalls.length === 1)
            assert.equal(savedCalls[0]!.body['autoSend'], true)

            await actClick(buttonByText(host, /^Source$/))
            await actType(
              host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea'),
              'Summarize {{topic}}',
            )
            assert.equal(autoSendCheckbox.disabled, true)
            assert.equal(autoSendCheckbox.getAttribute('aria-checked'), 'false')

            await actClick(saveBtn)
            await waitForCondition(() => savedCalls.length === 2)
            assert.equal('autoSend' in savedCalls[1]!.body, false)
          },
        )
      },
    )

    function StartersHarness() {
      const [starters, setStarters] = React.useState([
        { key: 's1', label: 'Daily Digest', prompt: 'Summarize today' },
        { key: 's2', label: 'Slotted', prompt: 'Check {{topic}}' },
      ])
      const store = React.useMemo(() => makeTestStore({ locale: 'en', models: [] }), [])
      return e(
        HostStoreProviders,
        { value: store },
        e(ProfileStartersCard, { starters, disabled: false, onStartersChange: setStarters, onAdd: () => {} }),
      )
    }

    await withMountedRoot(e(StartersHarness), async ({ host }) => {
      const toggles = [...host.querySelectorAll<HTMLButtonElement>('.profile-starter-toggle')]
      await actClick(toggles[0])
      await actClick(toggles[1])
      const items = [...host.querySelectorAll<HTMLElement>('.profile-starter-item')]
      const firstCbs = [...items[0]!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.equal(firstCbs.length, 2)
      assert.equal(firstCbs[1]!.disabled, false)
      await actClick(firstCbs[1])
      assert.equal(firstCbs[1]!.getAttribute('aria-checked'), 'true')
      assert.match(toggles[0]!.textContent ?? '', /Auto-send/)

      const secondCbs = [...items[1]!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.equal(secondCbs[1]!.disabled, true)
      assert.equal(secondCbs[1]!.getAttribute('aria-checked'), 'false')
    })
  })
})
