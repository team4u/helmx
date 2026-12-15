import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { formatMessage, translateMessage, type MessageTable } from '../src/i18n/messages.js'
import { createWebTranslator, webMessages } from '../src/i18n/catalog.js'
import { commonMessages } from '../src/i18n/resources/common.js'
import { composerMessages } from '../src/i18n/resources/composer.js'
import { conversationMessages } from '../src/i18n/resources/conversation.js'
import { modalsMessages } from '../src/i18n/resources/modals.js'
import { modelsMessages } from '../src/i18n/resources/models.js'
import { nodesMessages } from '../src/i18n/resources/nodes.js'
import { pluginsMessages } from '../src/i18n/resources/plugins.js'
import { profilesMessages } from '../src/i18n/resources/profiles.js'
import { shellMessages } from '../src/i18n/resources/shell.js'
import { skillsMessages } from '../src/i18n/resources/skills.js'
import { uiMessages } from '../src/i18n/resources/ui.js'
import { withMountedRoot } from './helpers/dom-harness.js'
import { makeTestStore, HelmxExternalStoreContext } from './helpers/store.js'

const DOMAIN_TABLES: Array<[string, MessageTable]> = [
  ['common', commonMessages], ['conversation', conversationMessages], ['composer', composerMessages],
  ['shell', shellMessages], ['ui', uiMessages], ['models', modelsMessages], ['nodes', nodesMessages],
  ['plugins', pluginsMessages], ['profiles', profilesMessages], ['skills', skillsMessages], ['modals', modalsMessages],
]

test('catalog completeness, zero cross-table collisions, and translator invariants', () => {
  const entries = Object.entries(webMessages)
  assert.ok(entries.length >= 20)
  for (const [key, entry] of entries) {
    assert.ok(typeof entry.en === 'string' && entry.en.trim() !== '', `${key}.en`)
    assert.ok(typeof entry['zh-CN'] === 'string' && entry['zh-CN'].trim() !== '', `${key}.zh-CN`)
  }

  const owners = new Map<string, string>()
  const collisions: string[] = []
  for (const [name, table] of DOMAIN_TABLES) {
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

test('useWebLocale consumers switch en -> zh-CN -> en immediately via setLocale', async () => {
  const { MaximizeRightStageButton } = await import('../src/ui/SplitControls.js')
  const store = makeTestStore({ locale: 'en' })
  try {
    await withMountedRoot(
      React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(MaximizeRightStageButton, { maximized: false, onToggle: () => {} })),
      async ({ host }) => {
        const toggle = host.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!
        assert.ok(toggle !== null && toggle.getAttribute('aria-label') === 'Expand right panel' && toggle.getAttribute('title') === null)
        await act(async () => { toggle.focus() })
        assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, 'Expand right panel')

        await act(async () => { store.setLocale('zh-CN') })
        assert.ok(store.getPrefsSlice().locale === 'zh-CN' && host.querySelector('.right-stage-maximize-btn')!.getAttribute('aria-label') === '最大化右侧面板')
        assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, '最大化右侧面板')

        await act(async () => { store.setLocale('en') })
        assert.ok(store.getPrefsSlice().locale === 'en' && host.querySelector('.right-stage-maximize-btn')!.getAttribute('aria-label') === 'Expand right panel')
      },
    )
  } finally { localStorage.removeItem('helmx:locale') }
})
