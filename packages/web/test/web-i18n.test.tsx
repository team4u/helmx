import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { act } from 'react'
import { formatMessage, translateMessage, type MessageEntry } from '../src/i18n/messages.js'
import { createWebTranslator, webMessageDomains, webMessages } from '../src/i18n/catalog.js'
import { withMountedRoot } from './helpers/dom-harness.js'
import { makeTestStore, HelmxExternalStoreContext } from './helpers/store.js'

test('catalog completeness, zero cross-table collisions, and translator invariants', () => {
  const entries = Object.entries(webMessages)
  assert.ok(entries.length >= 20)
  for (const [key, entry] of entries) {
    assert.ok(typeof entry.en === 'string' && entry.en.trim() !== '', `${key}.en`)
    assert.ok(typeof entry['zh-CN'] === 'string' && entry['zh-CN'].trim() !== '', `${key}.zh-CN`)
  }

  const owners = new Map<string, string>()
  const collisions: string[] = []
  for (const [name, table] of Object.entries(webMessageDomains)) {
    for (const key of Object.keys(table)) {
      const prev = owners.get(key)
      if (prev !== undefined) collisions.push(`${key} in ${prev} + ${name}`)
      else owners.set(key, name)
    }
  }
  assert.deepEqual(collisions, [])
  assert.equal(entries.length, owners.size)

  const en = createWebTranslator('en'), zh = createWebTranslator('zh-CN')
  assert.ok(en('ui.split.maximizeRight') === 'Expand right panel' && zh('ui.split.maximizeRight') === '最大化右侧面板' && createWebTranslator('en') === en)
  assert.equal(formatMessage('Conversation #{id} failed: {reason}', { id: 7, reason: 'gone' }), 'Conversation #7 failed: gone')
  assert.equal(formatMessage('Keep {unknown} verbatim', { known: 'x' }), 'Keep {unknown} verbatim')
  assert.equal(formatMessage('No params'), 'No params')
  assert.equal(translateMessage({}, 'en', 'not.a.key'), 'not.a.key')
})

test('shared labels have one translation across Web message domains', () => {
  // Treat a trailing ellipsis as presentation when comparing established shared labels.
  const signature = (entry: MessageEntry) => JSON.stringify([entry.en, entry['zh-CN']].map((text) => text.trim().replace(/(?:…|\.\.\.)$/, '')))
  const owners = new Map<string, string>()
  for (const [key, entry] of Object.entries({ ...webMessageDomains.common, ...webMessageDomains.status })) {
    const value = signature(entry)
    assert.equal(owners.get(value), undefined, `Shared translation duplicated by ${key}`)
    owners.set(value, key)
  }
  const duplicates = Object.entries(webMessages).flatMap(([key, entry]) => {
    const canonical = owners.get(signature(entry))
    return canonical !== undefined && canonical !== key ? [`${key} → ${canonical}`] : []
  })
  assert.deepEqual(duplicates, [], 'Reuse the shared key for equivalent copy. Keep domain-specific wording where it conveys a different meaning.')
})

test('useWebLocale consumers switch en -> zh-CN -> en immediately via setLocale', async () => {
  const { MaximizeRightStageButton } = await import('../src/ui/SplitControls.js')
  const { TurnLiveIndicator } = await import('../src/conversation/TurnLiveIndicator.js')
  const { ConversationActivityLineView } = await import('../src/conversation/ConversationActivityLine.js')
  const store = makeTestStore({ locale: 'en' })
  try {
    await withMountedRoot(
      <HelmxExternalStoreContext.Provider value={store}>
        <MaximizeRightStageButton maximized={false} onToggle={() => {}} />
        <ConversationActivityLineView activity={{ kind: 'generating', text: 'Live text' }} />
        <TurnLiveIndicator status="awaitingApproval" elapsedMs={12_000} />
      </HelmxExternalStoreContext.Provider>,
      async ({ host }) => {
        const liveStatuses = () => Array.from(host.querySelectorAll('.msg-live-indicator'), (status) => status.textContent)
        const toggle = host.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!
        assert.ok(toggle !== null && toggle.getAttribute('aria-label') === 'Expand right panel' && toggle.getAttribute('title') === null)
        assert.deepEqual(liveStatuses(), ['Generating', 'Waiting for approval · 12s'])
        assert.equal(host.querySelector('.conv-activity-line')?.getAttribute('title'), 'Generating · Live text')
        await act(async () => { toggle.focus() })
        assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, 'Expand right panel')

        await act(async () => { store.setLocale('zh-CN') })
        assert.ok(store.getPrefsSlice().locale === 'zh-CN' && host.querySelector('.right-stage-maximize-btn')!.getAttribute('aria-label') === '最大化右侧面板')
        assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, '最大化右侧面板')
        assert.deepEqual(liveStatuses(), ['生成中', '等待审批 · 12s'])
        assert.equal(host.querySelector('.conv-activity-line')?.getAttribute('title'), '生成中 · Live text')

        await act(async () => { store.setLocale('en') })
        assert.ok(store.getPrefsSlice().locale === 'en' && host.querySelector('.right-stage-maximize-btn')!.getAttribute('aria-label') === 'Expand right panel')
        assert.deepEqual(liveStatuses(), ['Generating', 'Waiting for approval · 12s'])
      },
    )
  } finally { localStorage.removeItem('helmx:locale') }
})
