import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Profile, PromptTemplate } from '@helmx/protocol'
import { UiLocaleProvider } from '@helmx/ui'
import { profilesApi } from '../src/profiles/profile-center-model.js'
import { ProfileDetailDialog } from '../src/profiles/ProfileDetailDialog.js'
import { ProfileStartersCard } from '../src/profiles/profile-detail/ProfileStartersCard.js'
import { ProfileSystemPromptCard } from '../src/profiles/profile-detail/ProfileSystemPromptCard.js'
import { TemplateDetailDialog } from '../src/profiles/TemplateDetailDialog.js'
import { assetsApi } from '../src/lib/api.js'
import {
  actClick, actKey, actType, buttonByText, ensureHappyDom, flushMicrotasks,
  resetHappyDom, typeIntoControl, waitForCondition, withMountedRoot,
} from './helpers/dom-harness.js'
import { withTestStore } from './helpers/center-harness.js'
import { withApiStubs, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, jsonResponse } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

const e = React.createElement
ensureHappyDom()

function pastePlainText(target: HTMLElement, text: string): void {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', {
    value: { files: [], items: [], getData: (mime: string) => (mime === 'text/plain' ? text : '') },
  })
  target.dispatchEvent(ev)
}

const profileDrawerEl = (profile: Profile) => <ProfileDetailDialog profile={profile} open inline onClose={() => {}} />

const resourceDialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!

const templateDrawerEl = (template: PromptTemplate) =>
  e(TemplateDetailDialog, { template, isNew: false, open: true, inline: true, onClose: () => {} })

async function withTemplate(template: PromptTemplate, run: (editor: {
  host: HTMLElement
  saved: Record<string, unknown>[]
  deferSave: () => ReturnType<typeof deferred<PromptTemplate>>
  refresh: (changes: Partial<PromptTemplate>) => Promise<void>
}) => Promise<void>) {
  const saved: Record<string, unknown>[] = []
  let gate: ReturnType<typeof deferred<PromptTemplate>> | undefined
  await withApiStubs(assetsApi, {
    saveTemplate: async (id, body) => {
      saved.push(body)
      const pending = gate
      gate = undefined
      return pending ? pending.promise : { id, ...body }
    },
  }, () => withTestStore(templateDrawerEl(template), { locale: 'en', models: [] }, async ({ container: host, rerender }) => {
    await waitForCondition(() => host.querySelector('#template-form-prompt.helmx-md-prosemirror') !== null)
    await run({ host, saved, deferSave: () => (gate = deferred<PromptTemplate>()),
      refresh: (changes) => rerender(templateDrawerEl({ ...template, ...changes })),
    })
  }))
}

afterEach(() => { resetHappyDom() })

describe('Profile & Template MarkdownEditor integrations', () => {
  test('ProfileSystemPromptCard & ProfileDetailDialog: promptSafe XML/brackets, zero false-dirty hydration, and PUT submit', async () => {
    let latestSystem = '<role>\nYou are a reviewer.\n</role>\n\nCheck [PRIORITY] rules.'
    const changes: string[] = []
    function PromptHarness() {
      const [val, setVal] = React.useState(latestSystem)
      return e(UiLocaleProvider, { locale: 'en' }, e(ProfileSystemPromptCard, {
        system: val,
        onSystemChange: (next) => { latestSystem = next; changes.push(next); setVal(next) },
      }))
    }
    await withMountedRoot(e(PromptHarness), async ({ host }) => {
      await waitForCondition(() => host.querySelector('.profile-system-editor .helmx-md-prosemirror') !== null)
      const pm = host.querySelector<HTMLElement>('.profile-system-editor .helmx-md-prosemirror')!
      assert.deepEqual([pm.getAttribute('id'), pm.getAttribute('aria-label'), changes.length], ['profile-form-system', 'System prompt', 0])
      assert.match(host.querySelector('.profile-editor-meta')?.textContent ?? '', /59 characters · 5 lines/)

      await actClick(buttonByText(host, /^Source$/))
      const ta = host.querySelector<HTMLTextAreaElement>('.profile-system-editor textarea.helmx-md-source-textarea')!
      assert.equal(ta.getAttribute('id'), 'profile-form-system')
      assert.equal(ta.value, '<role>\nYou are a reviewer.\n</role>\n\nCheck [PRIORITY] rules.')
      assert.ok(!ta.value.includes('\\<') && !ta.value.includes('\\['))

      await actType(ta, '<role>\nUpdated.\n</role>')
      assert.equal(latestSystem, '<role>\nUpdated.\n</role>')
      assert.match(host.querySelector('.profile-editor-meta')?.textContent ?? '', /23 characters · 3 lines/)
    })

    const savedBodies: Array<Record<string, unknown>> = []
    const listProfile: Profile = { id: 'xml-reviewer', name: 'XML Reviewer', tags: [], system: 'Summary only' }
    const detailProfile: Profile = { ...listProfile, system: '<instructions>\n1. Verify invariants\n</instructions>' }
    await withFetchStub(
      async (input, init) => {
        const url = String(input)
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
          e(HostStoreProviders, { value: store }, e(ProfileDetailDialog, { profile: listProfile, isNew: false, open: true, inline: true, onClose: () => { closeCalls += 1 } })),
          async ({ host }) => {
            await waitForCondition(() => (host.querySelector('.profile-system-editor .helmx-md-prosemirror')?.textContent ?? '').includes('Verify invariants'))
            await actClick(buttonByText(host, /^Cancel$/))
            assert.ok(closeCalls === 1 && host.querySelector('[role="alertdialog"]') === null)

            await actClick(buttonByText(host.querySelector('.profile-system-editor')!, /^Source$/))
            await actType(host.querySelector<HTMLTextAreaElement>('.profile-system-editor textarea.helmx-md-source-textarea'), '<instructions>\n1. Enforced\n</instructions>')
            await actClick(buttonByText(host, /^Save profile$/))
            await waitForCondition(() => savedBodies.length === 1)
            assert.equal(savedBodies[0]?.['system'], '<instructions>\n1. Enforced\n</instructions>')
          },
        )
      },
    )
  })

  test('profile PUT keeps refreshed resources on rename and preserves a local clear across refreshes', async () => {
    const profile: Profile = { id: 'builder', name: 'Builder' }
    const resources: NonNullable<Profile['resources']> = [
      { kind: 'workspace', id: 'src', name: 'Source', nodeId: 'local', cwd: '/src' },
      { kind: 'file', id: 'plan', name: 'Plan', nodeId: 'local', path: '/plan.md' },
      { kind: 'reference', id: 'ref', name: 'Guide', reference: { provider: 'builtin:notes', id: 'guide.md', label: 'Guide' } },
    ]
    const saved: Profile[] = []
    await withFetchStub(async (_input, init) => {
      if (init?.method === 'PUT') saved.push(JSON.parse(String(init.body)))
      return jsonResponse({ ...(saved.at(-1) ?? profile), system: 'Detail only' })
    }, () => withTestStore(profileDrawerEl(profile), {}, async ({ host, rerender }) => {
      const system = () => host.querySelector('#profile-form-system')?.textContent
      await waitForCondition(() => system() === 'Detail only')
      await rerender(profileDrawerEl({ ...profile, resources }))
      assert.equal(system(), 'Detail only')
      await actType(host.querySelector<HTMLInputElement>('#profile-form-name'), 'Renamed')
      await actClick(buttonByText(host, 'Save profile'))
      assert.deepEqual([saved[0]?.name, saved[0]?.resources], ['Renamed', resources])
      assert.ok(!('system' in saved[0]!))

      await rerender(profileDrawerEl({ ...saved[0]!, resources: resources.slice(2) }))
      await actClick(host.querySelector('button[aria-label="Edit Guide"]'))
      await actClick(buttonByText(resourceDialog(), 'Remove resource'))
      await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Remove'))
      await rerender(profileDrawerEl({ ...saved[0]!, resources: resources.slice(1) }))
      await actClick(buttonByText(host, 'Save profile'))
      assert.deepEqual(saved[1]?.resources, [])
    }))
  })

  test('late profile detail fills the prompt without reverting refreshed resources or marking them dirty', async () => {
    const file = { kind: 'file', id: 'plan', name: 'Plan', nodeId: 'local', path: '/plan.md' } as const
    const profile: Profile = { id: 'builder', resources: [file] }
    const updated: Profile = { ...profile, resources: [{ ...file, name: 'Updated' }] }
    const gate = deferred<Profile>()
    await withApiStubs(profilesApi, { get: () => gate.promise }, () =>
      withTestStore(profileDrawerEl(profile), {}, async ({ host, rerender }) => {
        await rerender(profileDrawerEl(updated))
        await act(async () => { gate.resolve({ ...profile, system: 'Detail only' }) })
        assert.ok(host.querySelector('button[aria-label="Edit Updated"]'))
        assert.equal(host.querySelector('#profile-form-system')?.textContent, 'Detail only')
        await actClick(buttonByText(host, 'Cancel'))
        assert.ok(host.querySelector('[role="alertdialog"]') === null)
      }))
  })

  test('profile resource edits are staged until profile save, even without Projects or Notes', async () => {
    const profile: Profile = { id: 'builder', nodeId: 'local', cwd: '/default', restrictToCwd: true, resources: [
      { kind: 'workspace', id: 'docs', name: 'Docs', nodeId: 'local', cwd: '/docs' },
      { kind: 'reference', id: 'ref', name: 'Guide', reference: { provider: 'builtin:notes', id: 'guide.md', label: 'Guide', icon: 'book' } },
    ] }
    const saved: Profile[] = []
    await withFetchStub(async (_input, init) => {
      if (init?.method === 'PUT') saved.push(JSON.parse(String(init.body)))
      return jsonResponse(saved.at(-1) ?? profile)
    }, () => withTestStore(
      profileDrawerEl(profile),
      { profiles: [profile], nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'build', kind: 'byom', online: true }] },
      async ({ host, rerender }) => {
        await flushMicrotasks()
        for (const kind of ['workspace', 'file']) {
          await actClick(buttonByText(host, 'Add resource'))
          if (kind === 'file') await actClick(buttonByText(resourceDialog(), 'File'))
          await actClick(resourceDialog().querySelector('[role="combobox"]'))
          await actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent === 'build'))
          const [path, name] = resourceDialog().querySelectorAll('input')
          await actType(path!, kind === 'file' ? '/src/readme.md' : '/src')
          await actType(name!, 'doCS')
          assert.ok(buttonByText(resourceDialog(), 'Apply').disabled)
          await actType(name!, '')
          await actKey(name!, 'Enter', { ctrlKey: true })
          await waitForCondition(() => document.querySelectorAll('[role="dialog"]').length === 1)
        }
        await actClick(host.querySelector('button[aria-label="Edit Guide"]'))
        assert.match(resourceDialog().textContent!, /Reference picker unavailable/)
        await actType(resourceDialog().querySelector('input'), 'Handbook')
        await actClick(buttonByText(resourceDialog(), 'Apply'))
        await actClick(host.querySelector('button[aria-label="Edit Docs"]'))
        await actClick(buttonByText(resourceDialog(), 'Remove resource'))
        await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Remove'))
        assert.equal(saved.length, 0)
        await rerender(profileDrawerEl({ ...profile, resources: [] }))
        await actClick(buttonByText(host, 'Save profile'))
        await waitForCondition(() => saved.length === 1)
        const body = saved[0]!
        assert.deepEqual([body.nodeId, body.cwd, body.restrictToCwd], ['local', '/default', true])
        assert.deepEqual(body.resources?.[0], { ...profile.resources![1], name: 'Handbook' })
        assert.deepEqual(body.resources?.slice(1).map(({ id, ...rest }) => rest), [
          { kind: 'workspace', nodeId: 'build', cwd: '/src', name: 'src' },
          { kind: 'file', nodeId: 'build', path: '/src/readme.md', name: 'readme.md' },
        ])
      },
    ))
  })

  test('ProfileStartersCard: slot pills, {{ quick-pick, slot builder, disabled state, and autoSend slot gating', async () => {
    const initialStarters = [
      { key: 's-invalid', label: '', prompt: '请生成今日工作日报' },
      { key: 's-valid', label: 'Review', prompt: 'Inspect {{dir@directory}}' },
    ]
    function Harness({ disabled = false, initial = initialStarters }: { disabled?: boolean; initial?: typeof initialStarters }) {
      const [starters, setStarters] = React.useState(initial)
      const store = React.useMemo(() => makeTestStore({ locale: 'en', models: [] }), [])
      return e(HostStoreProviders, { value: store }, e(ProfileStartersCard, { starters, disabled, onStartersChange: setStarters, onAdd: () => {} }))
    }

    await withMountedRoot(e(Harness), async ({ host, rerender }) => {
      await waitForCondition(() => (host.querySelector('.profile-starter-prompt .helmx-md-prosemirror')?.textContent ?? '').includes('请生成今日工作日报'))
      const invalidRoot = host.querySelector('.profile-starter-prompt')!
      assert.ok(invalidRoot.classList.contains('is-invalid') && invalidRoot.querySelector('.helmx-md-prosemirror')?.getAttribute('aria-invalid') === 'true')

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
      assert.ok(secondItem.querySelector('.profile-starter-prompt.is-disabled') !== null && insertVarBtn.disabled === true)
    })

    const initial = [
      { key: 's1', label: 'Daily Digest', prompt: 'Summarize today' },
      { key: 's2', label: 'Slotted', prompt: 'Check {{topic}}' },
    ]
    await withMountedRoot(e(Harness, { initial }), async ({ host }) => {
      const toggles = [...host.querySelectorAll<HTMLButtonElement>('.profile-starter-toggle')]
      await actClick(toggles[0]); await actClick(toggles[1])
      const items = [...host.querySelectorAll<HTMLElement>('.profile-starter-item')]
      const firstCbs = [...items[0]!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.deepEqual([firstCbs.length, firstCbs[1]!.disabled], [2, false])
      await actClick(firstCbs[1])
      assert.equal(firstCbs[1]!.getAttribute('aria-checked'), 'true')
      assert.match(toggles[0]!.textContent ?? '', /Auto-send/)
      const secondCbs = [...items[1]!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.deepEqual([secondCbs[1]!.disabled, secondCbs[1]!.getAttribute('aria-checked')], [true, 'false'])
    })
  })

  test('TemplateDetailDialog: slot quick-pick, XML preservation, Ctrl+Enter save, and autoSend gating', async () => {
    const tpl: PromptTemplate = { id: 'xml-template', label: 'XML Slot Template', prompt: '<task>\nInspect {{dir@directory}} and {{risk?}}\n</task>' }

    await withTemplate(tpl, async ({ host, saved, deferSave }) => {
      const saveGate = deferSave()
      const pm = host.querySelector<HTMLElement>('#template-form-prompt.helmx-md-prosemirror')!
      assert.equal(pm.getAttribute('aria-label'), 'Prompt template')
      const hint = host.querySelector('.profile-starters-syntax-hint')?.textContent ?? ''
      assert.ok(hint.includes('{{') && hint.includes('Insert variable') && (pm.textContent ?? '').includes('<task>'))
      assert.deepEqual([...host.querySelectorAll('.helmx-md-slot-pill')].map((el) => el.textContent), ['{{dir@directory}}', '{{risk?}}'])

      act(() => { pm.focus(); pastePlainText(pm, ' {{') })
      await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null)
      await actKey(pm, 'Enter')
      await waitForCondition(() => host.querySelector('.helmx-md-quickpick') === null && host.querySelectorAll('.helmx-md-slot-pill').length === 3)

      await actKey(pm, 'Enter', { ctrlKey: true })
      assert.equal(saved.length, 1)
      const submitted = String(saved[0]!['prompt'])
      assert.ok(submitted.includes('<task>') && submitted.includes('</task>') && submitted.includes('{{input}}') && !submitted.includes('\\<'))
      assert.ok(host.querySelector('.helmx-md-root--field.is-disabled') !== null)

      await act(async () => { saveGate.resolve({ ...tpl, prompt: submitted }); await Promise.resolve() })
      await waitForCondition(() => host.querySelector('.helmx-md-root--field.is-disabled') === null)
    })

    const quick = { id: 'quick-summary', label: 'Quick Summary', prompt: 'Summarize the current conversation.' }
    await withTemplate(quick, async ({ host, saved }) => {
      const cb = host.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
      assert.deepEqual([cb.disabled, cb.getAttribute('aria-checked')], [false, 'false'])
      await actClick(cb)
      assert.equal(cb.getAttribute('aria-checked'), 'true')
      const saveBtn = buttonByText(host, /^Save template$/)
      await actClick(saveBtn)
      await waitForCondition(() => saved.length === 1)
      assert.equal(saved[0]!['autoSend'], true)

      await actClick(buttonByText(host, /^Source$/))
      await actType(host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea'), 'Summarize {{topic}}')
      assert.deepEqual([cb.disabled, cb.getAttribute('aria-checked')], [true, 'false'])
      await actClick(saveBtn)
      await waitForCondition(() => saved.length === 2)
      assert.equal('autoSend' in saved[1]!, false)
    })
  })

  test('TemplateDetailDialog: same-ID refresh folds into open draft and survives mid-flight save', async () => {
    const tpl: PromptTemplate = { id: 'sync-template', label: 'Sync', prompt: 'old prompt', autoSend: true }

    await withTemplate(tpl, async ({ host, saved, deferSave, refresh }) => {
      const promptText = () => host.querySelector('#template-form-prompt')?.textContent ?? undefined
      const autoSend = () => host.querySelector<HTMLButtonElement>('button[role="checkbox"]')
      const editorDisabled = () => host.querySelector('.helmx-md-root--field.is-disabled') !== null
      assert.deepEqual([promptText(), autoSend()?.getAttribute('aria-checked')], ['old prompt', 'true'])

      await refresh({ prompt: 'new prompt', autoSend: false })
      await waitForCondition(() => promptText() === 'new prompt')
      assert.equal(autoSend()?.getAttribute('aria-checked'), 'false')
      await actClick(buttonByText(host, /^Save template$/))
      await waitForCondition(() => saved.length === 1)
      assert.deepEqual([saved[0]!['prompt'], 'autoSend' in saved[0]!], ['new prompt', false])

      await actType(host.querySelector<HTMLInputElement>('#template-form-label'), 'Edited title')
      await refresh({ label: 'Sync', prompt: 'third prompt', autoSend: false })
      await waitForCondition(() => promptText() === 'third prompt')
      assert.equal(host.querySelector<HTMLInputElement>('#template-form-label')?.value, 'Edited title')

      const gate = deferSave()
      await actClick(buttonByText(host, /^Save template$/))
      assert.equal(editorDisabled(), true)
      await refresh({ label: 'Sync', prompt: 'fourth prompt', autoSend: true })
      assert.ok(editorDisabled() && host.querySelector('[role="alert"]') === null)
      assert.deepEqual([host.querySelector<HTMLInputElement>('#template-form-label')?.value, promptText(), autoSend()?.getAttribute('aria-checked')], ['Edited title', 'fourth prompt', 'true'])

      await act(async () => { gate.resolve({ id: tpl.id, label: 'Edited title', prompt: 'third prompt' }); await Promise.resolve() })
      await waitForCondition(() => !editorDisabled())
      assert.deepEqual([saved.length, saved[1]!['prompt'], saved[1]!['label'], promptText(), autoSend()?.getAttribute('aria-checked')], [2, 'third prompt', 'Edited title', 'fourth prompt', 'true'])

      await actClick(buttonByText(host, /^Cancel$/))
      assert.ok(host.querySelector('[role="alertdialog"]') !== null)
      await actClick(buttonByText(host, /^Keep editing$/))
      assert.ok(host.querySelector('[role="alertdialog"]') === null && promptText() === 'fourth prompt')

      await actClick(buttonByText(host, /^Save template$/))
      await flushMicrotasks()
      await waitForCondition(() => saved.length === 3)
      assert.deepEqual(saved[2]!, { label: 'Edited title', prompt: 'fourth prompt', autoSend: true })
      await actClick(buttonByText(host, /^Cancel$/))
      assert.ok(host.querySelector('[role="alertdialog"]') === null)
    })
  })
})
