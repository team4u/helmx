/**
 * DOM interaction tests for upgraded `<MarkdownEditor />` surfaces across
 * Profile & Template management:
 * - `ProfileSystemPromptCard` & `ProfileDetailDrawer`: Field ID/aria wiring, `promptSafe`
 *   XML/bracket round-trip, zero false-dirty on async hydration, live char/line counter,
 *   and `systemEdited` PUT submission;
 * - `ProfileStartersCard`: invalid auto-expand with `is-invalid`/`aria-invalid`, `.helmx-md-slot-pill`
 *   highlighting, `{{` quick-pick & toolbar variable builder in WYSIWYG/Source, live
 *   `slotsBadge` updates, and `disabled` state;
 * - `TemplateDetailDrawer`: `#template-form-prompt` wiring, `promptSafe` + `{{...}}` slot
 *   highlighting/insertion, updated syntax hint, `Cmd/Ctrl+Enter` single-shot save, in-flight
 *   `disabled` gating, and same-ID authoritative refreshes (including one landing during an
 *   in-flight save, which must survive the stale save response and stay dirty).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Profile, PromptTemplate } from '@helmx/protocol'
import { UiLocaleProvider } from '@helmx/ui'
import { jsonResponse } from '@helmx/test-kit'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { ProfileStartersCard } from '../src/profiles/profile-detail/ProfileStartersCard.js'
import { ProfileSystemPromptCard } from '../src/profiles/profile-detail/ProfileSystemPromptCard.js'
import { TemplateDetailDrawer } from '../src/profiles/TemplateDetailDrawer.js'
import { assetsApi } from '../src/lib/api.js'
import { ensureHappyDom, flushMicrotasks, resetHappyDom, typeIntoControl, waitForCondition } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

ensureHappyDom()

const mountedRoots: Array<{ root: Root; host: HTMLElement }> = []

function mountNode(node: React.ReactNode): { host: HTMLElement; root: Root } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  mountedRoots.push({ root, host })
  return { host, root }
}

function pastePlainText(target: HTMLElement, text: string): void {
  const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
    clipboardData: {
      files: File[]
      items: DataTransferItem[]
      getData: (mime: string) => string
    }
  }
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: {
      files: [],
      items: [],
      getData: (mime: string) => (mime === 'text/plain' ? text : ''),
    },
  })
  target.dispatchEvent(pasteEvent)
}

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => (b.textContent ?? '').trim() === text,
  )
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!
    act(() => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  resetHappyDom()
})

describe('Profile & Template MarkdownEditor integrations', () => {
  test('ProfileSystemPromptCard wires Field/aria/counter, keeps XML/brackets promptSafe, and switches WYSIWYG <-> Source', async () => {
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

    const { host } = mountNode(e(Harness))
    await waitForCondition(() => host.querySelector('.profile-system-editor .helmx-md-prosemirror') !== null)

    const pm = host.querySelector<HTMLElement>('.profile-system-editor .helmx-md-prosemirror')!
    assert.equal(pm.getAttribute('id'), 'profile-form-system')
    assert.equal(pm.getAttribute('aria-label'), 'System prompt')
    assert.equal(changes.length, 0, 'mount hydration must not emit false systemEdited change')
    assert.match(host.querySelector('.profile-editor-meta')?.textContent ?? '', /59 characters · 5 lines/)

    // Switch to Source mode and verify lossless promptSafe XML + [PRIORITY] round-trip
    const sourceBtn = findButtonByText(host, 'Source')!
    assert.ok(sourceBtn !== undefined)
    act(() => {
      sourceBtn.click()
    })
    const ta = host.querySelector<HTMLTextAreaElement>('.profile-system-editor textarea.helmx-md-source-textarea')!
    assert.ok(ta !== null)
    assert.equal(ta.getAttribute('id'), 'profile-form-system')
    assert.equal(ta.value, '<role>\nYou are a reviewer.\n</role>\n\nCheck [PRIORITY] rules.')
    assert.equal(ta.value.includes('\\<'), false)
    assert.equal(ta.value.includes('\\['), false)

    // Edit in Source mode -> updates counter and onSystemChange
    act(() => {
      typeIntoControl(ta, '<role>\nUpdated.\n</role>')
    })
    assert.equal(latestSystem, '<role>\nUpdated.\n</role>')
    assert.match(host.querySelector('.profile-editor-meta')?.textContent ?? '', /23 characters · 3 lines/)
  })

  test('ProfileDetailDrawer hydrates SYSTEM.md cleanly without false dirty, and submits edited system via PUT', async () => {
    const origFetch = globalThis.fetch
    const savedBodies: Array<Record<string, unknown>> = []
    const listProfile: Profile = {
      id: 'xml-reviewer',
      name: 'XML Reviewer',
      tags: [],
      system: 'Summary only',
    }
    const detailProfile: Profile = {
      ...listProfile,
      system: '<instructions>\n1. Verify invariants\n</instructions>',
    }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/profiles/xml-reviewer')) {
        return jsonResponse(detailProfile)
      }
      if (method === 'PUT' && url.includes('/api/profiles/xml-reviewer')) {
        savedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return jsonResponse({ ...detailProfile, ...(savedBodies[0] ?? {}) })
      }
      return jsonResponse({})
    }) as typeof fetch

    let closeCalls = 0
    try {
      const store = makeTestStore({ profiles: [listProfile], models: [], skills: [] })
      const { host } = mountNode(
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
      )

      await waitForCondition(() => {
        const pm = host.querySelector<HTMLElement>('.profile-system-editor .helmx-md-prosemirror')
        return pm !== null && (pm.textContent ?? '').includes('Verify invariants')
      })

      // Close immediately -> no discard confirmation dialog because async hydration kept systemEdited = false
      const cancelBtn = findButtonByText(host, 'Cancel')!
      act(() => {
        cancelBtn.click()
      })
      assert.equal(closeCalls, 1, 'hydrated SYSTEM.md must not mark form dirty')
      assert.ok(host.querySelector('[role="alertdialog"]') === null)

      // Edit system prompt in Source mode and save -> PUT payload includes updated system
      const sourceBtn = findButtonByText(host.querySelector('.profile-system-editor')!, 'Source')!
      act(() => {
        sourceBtn.click()
      })
      const ta = host.querySelector<HTMLTextAreaElement>('.profile-system-editor textarea.helmx-md-source-textarea')!
      act(() => {
        typeIntoControl(ta, '<instructions>\n1. Enforced\n</instructions>')
      })
      const saveBtn = findButtonByText(host, 'Save profile')!
      await act(async () => {
        saveBtn.click()
      })
      await waitForCondition(() => savedBodies.length === 1)
      assert.equal(savedBodies[0]?.['system'], '<instructions>\n1. Enforced\n</instructions>')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('ProfileStartersCard highlights {{...}} slots, supports {{ quick-pick + toolbar builder, live-updates slotsBadge, and honors disabled', async () => {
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
        e(ProfileStartersCard, {
          starters,
          disabled,
          onStartersChange: setStarters,
          onAdd: () => {},
        }),
      )
    }

    const { host, root } = mountNode(e(Harness))

    // 1. Invalid starter auto-expands with invalid state and mounts ProseMirror with existing text
    await waitForCondition(() => {
      const pm = host.querySelector<HTMLElement>('.profile-starter-prompt .helmx-md-prosemirror')
      return pm !== null && (pm.textContent ?? '').includes('请生成今日工作日报')
    })
    const invalidRoot = host.querySelector('.profile-starter-prompt')!
    assert.ok(invalidRoot.classList.contains('is-invalid'))
    assert.equal(
      invalidRoot.querySelector('.helmx-md-prosemirror')?.getAttribute('aria-invalid'),
      'true',
    )

    // 2. Expand valid starter -> verifies .helmx-md-slot-pill and 1 slot badge
    const toggles = Array.from(host.querySelectorAll<HTMLButtonElement>('.profile-starter-toggle'))
    assert.equal(toggles.length, 2)
    assert.match(toggles[1]!.textContent ?? '', /1 slots/)
    act(() => {
      toggles[1]!.click()
    })

    await waitForCondition(() => host.querySelectorAll('.helmx-md-slot-pill').length === 1)
    assert.equal(host.querySelector('.helmx-md-slot-pill')?.textContent, '{{dir@directory}}')

    // 3. Switch second starter to Source mode and trigger `{{` quick-pick -> inserts {{input}} and updates slotsBadge to 2
    const starterItems = Array.from(host.querySelectorAll<HTMLElement>('.profile-starter-item'))
    const secondItem = starterItems[1]!
    const sourceBtn = findButtonByText(secondItem, 'Source')!
    act(() => {
      sourceBtn.click()
    })
    const ta = secondItem.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
    act(() => {
      typeIntoControl(ta, 'Inspect {{dir@directory}} for {{')
      ta.setSelectionRange(ta.value.length, ta.value.length)
      ta.dispatchEvent(new Event('select', { bubbles: true }))
    })
    await waitForCondition(() => secondItem.querySelector('.helmx-md-quickpick') !== null)
    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => (toggles[1]!.textContent ?? '').includes('2 slots'))
    assert.equal(ta.value, 'Inspect {{dir@directory}} for {{input}}')

    // 4. Toolbar "Insert variable" builder adds another slot -> updates slotsBadge to 3
    const insertVarBtn = secondItem.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')!
    assert.ok(insertVarBtn !== null)
    act(() => {
      insertVarBtn.click()
    })
    await waitForCondition(() => secondItem.querySelector('.helmx-md-slot-popover') !== null)
    const varNameInput = secondItem.querySelector<HTMLInputElement>('.helmx-md-slot-popover input')!
    act(() => {
      typeIntoControl(varNameInput, 'scope')
    })
    await waitForCondition(
      () => secondItem.querySelector('.helmx-md-slot-preview')?.textContent === '{{scope}}',
    )
    act(() => {
      varNameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => (toggles[1]!.textContent ?? '').includes('3 slots'))

    // 5. Disabled prop propagates cleanly to MarkdownEditor
    act(() => {
      root.render(e(Harness, { disabled: true }))
    })
    assert.ok(secondItem.querySelector('.profile-starter-prompt.is-disabled') !== null)
    assert.equal(insertVarBtn.disabled, true)
  })

  test('TemplateDetailDrawer highlights slots, preserves XML tags, inserts via {{ quick-pick, and saves once on Cmd/Ctrl+Enter', async () => {
    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    let resolveSave!: (saved: PromptTemplate) => void
    const origSave = assetsApi.saveTemplate
    assetsApi.saveTemplate = ((id: string, body: Record<string, unknown>) => {
      savedCalls.push({ id, body })
      return new Promise<PromptTemplate>((resolve) => {
        resolveSave = resolve
      })
    }) as unknown as typeof assetsApi.saveTemplate

    const tpl: PromptTemplate = {
      id: 'xml-template',
      label: 'XML Slot Template',
      prompt: '<task>\nInspect {{dir@directory}} and {{risk?}}\n</task>',
    }

    try {
      const store = makeTestStore({ locale: 'en', models: [] })
      const { host } = mountNode(
        e(
          HostStoreProviders,
          { value: store },
          e(TemplateDetailDrawer, {
            template: tpl,
            isNew: false,
            open: true,
            inline: true,
            onClose: () => {},
          }),
        ),
      )

      await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
      const pm = host.querySelector<HTMLElement>('#template-form-prompt.helmx-md-prosemirror')!
      assert.equal(pm.getAttribute('aria-label'), 'Prompt template')

      // Syntax hint notes `{{` and `Insert variable`
      const syntaxHint = host.querySelector('.profile-starters-syntax-hint')?.textContent ?? ''
      assert.match(syntaxHint, /\{\{/)
      assert.match(syntaxHint, /Insert variable/)

      // Slot pills highlight both tokens while <task> / </task> stay editable text
      const pills = Array.from(host.querySelectorAll('.helmx-md-slot-pill')).map((el) => el.textContent)
      assert.deepEqual(pills, ['{{dir@directory}}', '{{risk?}}'])
      assert.ok((pm.textContent ?? '').includes('<task>'))

      // Paste ` {{` in WYSIWYG mode to open `{{` quick-pick and select Directory/Required token
      act(() => {
        pm.focus()
        pastePlainText(pm, ' {{')
      })
      await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null)
      act(() => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => host.querySelector('.helmx-md-quickpick') === null)
      await waitForCondition(() => host.querySelectorAll('.helmx-md-slot-pill').length === 3)

      // Press Ctrl+Enter inside editor -> triggers single save call (not duplicated by window listener)
      await act(async () => {
        pm.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
        )
      })
      assert.equal(savedCalls.length, 1, 'Ctrl+Enter inside editor must save exactly once')
      const submittedPrompt = String(savedCalls[0]!.body['prompt'])
      assert.ok(submittedPrompt.includes('<task>'), 'promptSafe keeps <task> unescaped')
      assert.ok(submittedPrompt.includes('</task>'), 'promptSafe keeps </task> unescaped')
      assert.ok(submittedPrompt.includes('{{input}}'), 'quick-pick token persisted into prompt payload')
      assert.equal(submittedPrompt.includes('\\<'), false)

      // While save is in flight, disabled={true} disables MarkdownEditor
      assert.ok(host.querySelector('.helmx-md-root--field.is-disabled') !== null)

      await act(async () => {
        resolveSave({ ...tpl, prompt: submittedPrompt })
        await Promise.resolve()
      })
      await waitForCondition(() => host.querySelector('.helmx-md-root--field.is-disabled') === null)
    } finally {
      assetsApi.saveTemplate = origSave
    }
  })

  test('TemplateDetailDrawer: a same-ID refresh folds into the open draft (clean rebuilds and saves the refreshed prompt, edited fields survive, in-flight save is not interrupted and keeps a refresh that landed mid-flight)', async () => {
    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    const origSave = assetsApi.saveTemplate
    let resolveSave: ((saved: PromptTemplate) => void) | null = null
    let deferNext = false
    assetsApi.saveTemplate = ((id: string, body: Record<string, unknown>) => {
      savedCalls.push({ id, body })
      const saved: PromptTemplate = { id, ...(body as Omit<PromptTemplate, 'id'>) }
      return deferNext ? new Promise<PromptTemplate>((resolve) => { resolveSave = resolve }) : Promise.resolve(saved)
    }) as unknown as typeof assetsApi.saveTemplate

    const tpl: PromptTemplate = { id: 'sync-template', label: 'Sync', prompt: 'old prompt', autoSend: true }
    try {
      const store = makeTestStore({ locale: 'en', models: [] })
      const render = (template: PromptTemplate, root: Root): Promise<void> =>
        act(async () => {
          root.render(
            e(
              HostStoreProviders,
              { value: store },
              e(TemplateDetailDrawer, { template, isNew: false, open: true, inline: true, onClose: () => {} }),
            ),
          )
        })
      const { host, root } = mountNode(
        e(
          HostStoreProviders,
          { value: store },
          e(TemplateDetailDrawer, { template: tpl, isNew: false, open: true, inline: true, onClose: () => {} }),
        ),
      )
      await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
      const promptText = (): string | undefined => host.querySelector('#template-form-prompt')?.textContent ?? undefined
      const autoSend = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('button[role="checkbox"]')
      const editorDisabled = (): boolean => host.querySelector('.helmx-md-root--field.is-disabled') !== null
      assert.equal(promptText(), 'old prompt')
      assert.equal(autoSend()?.getAttribute('aria-checked'), 'true')

      // Clean draft + same-ID refresh (templates.changed hands over a new object): the open drawer follows the server.
      await render({ ...tpl, prompt: 'new prompt', autoSend: false }, root)
      await waitForCondition(() => promptText() === 'new prompt')
      assert.equal(autoSend()?.getAttribute('aria-checked'), 'false')
      await act(async () => {
        findButtonByText(host, 'Save template')!.click()
      })
      await waitForCondition(() => savedCalls.length === 1)
      assert.equal(savedCalls[0]!.body['prompt'], 'new prompt', 'save must submit the refreshed prompt, never the stale one')
      assert.equal('autoSend' in savedCalls[0]!.body, false)

      // Edited field survives the next refresh; unedited fields take the refreshed value.
      act(() => {
        typeIntoControl(host.querySelector<HTMLInputElement>('#template-form-label')!, 'Edited title')
      })
      await render({ ...tpl, label: 'Sync', prompt: 'third prompt', autoSend: false }, root)
      await waitForCondition(() => promptText() === 'third prompt')
      assert.equal(host.querySelector<HTMLInputElement>('#template-form-label')?.value, 'Edited title')

      // In-flight save: a refresh neither clears the busy state nor surfaces an error; the save settles once.
      deferNext = true
      await act(async () => {
        findButtonByText(host, 'Save template')!.click()
      })
      assert.equal(editorDisabled(), true)
      // State 1: the authoritative refresh (fourth prompt, one-click send back on) lands while the
      // request is in flight; the unedited prompt / checkbox follow the server, busy and error are untouched.
      await render({ ...tpl, label: 'Sync', prompt: 'fourth prompt', autoSend: true }, root)
      assert.equal(editorDisabled(), true, 'refresh must not reset the saving state')
      assert.ok(host.querySelector('[role="alert"]') === null, 'refresh during save must not surface an error')
      assert.equal(host.querySelector<HTMLInputElement>('#template-form-label')?.value, 'Edited title')
      assert.equal(promptText(), 'fourth prompt')
      assert.equal(autoSend()?.getAttribute('aria-checked'), 'true')

      // State 2: the stale third-prompt response settles. It must not roll the draft back to what was
      // submitted: the refreshed draft stays and is dirty against the submitted baseline, not "saved".
      await act(async () => {
        resolveSave!({ id: tpl.id, label: 'Edited title', prompt: 'third prompt' })
        await Promise.resolve()
      })
      await waitForCondition(() => !editorDisabled())
      assert.equal(savedCalls.length, 2)
      assert.equal(savedCalls[1]!.body['prompt'], 'third prompt')
      assert.equal(savedCalls[1]!.body['label'], 'Edited title')
      assert.equal(promptText(), 'fourth prompt', 'a refresh received while saving must survive the settle')
      assert.equal(autoSend()?.getAttribute('aria-checked'), 'true')
      await act(async () => {
        findButtonByText(host, 'Cancel')!.click()
      })
      assert.ok(host.querySelector('[role="alertdialog"]') !== null, 'the refreshed draft is dirty against the submitted baseline')
      await act(async () => {
        findButtonByText(host, 'Keep editing')!.click()
      })
      assert.ok(host.querySelector('[role="alertdialog"]') === null)
      assert.equal(promptText(), 'fourth prompt')

      // State 3: saving again submits exactly the refreshed draft (no stale prompt, no extra fields)
      // and the form resets clean.
      await act(async () => {
        findButtonByText(host, 'Save template')!.click()
        await flushMicrotasks()
      })
      await waitForCondition(() => savedCalls.length === 3)
      assert.deepEqual(savedCalls[2]!.body, { label: 'Edited title', prompt: 'fourth prompt', autoSend: true })
      await act(async () => {
        findButtonByText(host, 'Cancel')!.click()
      })
      assert.ok(host.querySelector('[role="alertdialog"]') === null, 'the form is clean after the second save')
    } finally {
      assetsApi.saveTemplate = origSave
    }
  })

  test('TemplateDetailDrawer & ProfileStartersCard gate autoSend checkbox on template slots and persist autoSend: true', async () => {
    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    const origSave = assetsApi.saveTemplate
    assetsApi.saveTemplate = (async (id: string, body: Record<string, unknown>) => {
      savedCalls.push({ id, body })
      return { id, ...(body as Omit<PromptTemplate, 'id'>) }
    }) as unknown as typeof assetsApi.saveTemplate

    const plainTpl: PromptTemplate = {
      id: 'quick-summary',
      label: 'Quick Summary',
      prompt: 'Summarize the current conversation.',
    }

    try {
      const store = makeTestStore({ locale: 'en', models: [] })
      const { host } = mountNode(
        e(
          HostStoreProviders,
          { value: store },
          e(TemplateDetailDrawer, {
            template: plainTpl,
            isNew: false,
            open: true,
            inline: true,
            onClose: () => {},
          }),
        ),
      )

      await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
      const autoSendCheckbox = host.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
      assert.ok(autoSendCheckbox !== null, 'TemplateDetailDrawer must render autoSend checkbox')
      assert.equal(autoSendCheckbox.disabled, false)
      assert.equal(autoSendCheckbox.getAttribute('aria-checked'), 'false')

      // Check autoSend and save -> PUT payload carries autoSend: true
      act(() => {
        autoSendCheckbox.click()
      })
      assert.equal(autoSendCheckbox.getAttribute('aria-checked'), 'true')

      const saveBtn = findButtonByText(host, 'Save template')!
      await act(async () => {
        saveBtn.click()
      })
      await waitForCondition(() => savedCalls.length === 1)
      assert.equal(savedCalls[0]!.body['autoSend'], true)

      // Adding a {{slot}} in Source mode disables and clears autoSend automatically
      const sourceBtn = findButtonByText(host, 'Source')!
      act(() => {
        sourceBtn.click()
      })
      const ta = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
      act(() => {
        typeIntoControl(ta, 'Summarize {{topic}}')
      })
      assert.equal(autoSendCheckbox.disabled, true)
      assert.equal(autoSendCheckbox.getAttribute('aria-checked'), 'false')

      await act(async () => {
        saveBtn.click()
      })
      await waitForCondition(() => savedCalls.length === 2)
      assert.equal('autoSend' in savedCalls[1]!.body, false)
    } finally {
      assetsApi.saveTemplate = origSave
    }

    // ProfileStartersCard: slotless starter allows toggling autoSend and shows Auto-send badge; slotted starter disables it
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

    const { host: startersHost } = mountNode(e(StartersHarness))
    const toggles = Array.from(startersHost.querySelectorAll<HTMLButtonElement>('.profile-starter-toggle'))
    act(() => {
      toggles[0]!.click()
      toggles[1]!.click()
    })
    const items = Array.from(startersHost.querySelectorAll<HTMLElement>('.profile-starter-item'))
    const firstCheckboxes = Array.from(items[0]!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]'))
    assert.equal(firstCheckboxes.length, 2, 'Profile starter renders pinToEmpty + autoSend checkboxes')
    assert.equal(firstCheckboxes[1]!.disabled, false)
    act(() => {
      firstCheckboxes[1]!.click()
    })
    assert.equal(firstCheckboxes[1]!.getAttribute('aria-checked'), 'true')
    assert.match(toggles[0]!.textContent ?? '', /Auto-send/)

    const secondCheckboxes = Array.from(items[1]!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]'))
    assert.equal(secondCheckboxes[1]!.disabled, true)
    assert.equal(secondCheckboxes[1]!.getAttribute('aria-checked'), 'false')
  })
})
