import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Profile } from '@helmx/protocol'
import { createMemoryStorage } from '@helmx/test-kit/dom'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import {
  activeBaseSpaceForTarget, applyScreenParamsPatch, collectQuickEntryScreenKeys, defaultSpaceTarget,
  isQuickEntryScreenTarget, isSpaceTargetAvailable, matchesScreenEntryTarget,
  partitionScreenParamsPatch, resolveSpaceSwitch, standbyFallbackTarget, type SpaceTargetInput,
} from '../src/lib/space-navigation.js'
import {
  getStoredLocalePreference, getStoredPreference, getStoredQuietNotify, getSystemTheme,
  LOCALE_STORAGE_KEY, nextThemePreference, persistLocalePreference, persistQuietNotify,
  persistThemePreference, QUIET_NOTIFY_STORAGE_KEY, resolveBrowserLocale, resolveInitialLocale,
  resolveLocale, resolveTheme, THEME_STORAGE_KEY,
} from '../src/lib/theme-preferences.js'
import { groupUiContributions, type ResolvedTarget } from '../src/lib/types.js'
import { makeConversation } from './helpers/fixtures.js'

const conv = (id: number, overrides: Parameters<typeof makeConversation>[1] = {}) =>
  makeConversation(id, { title: `会话 ${id}`, model: 'faux/model', thinkingLevel: '', completionSeq: 0, createdAt: id, updatedAt: id, ...overrides })
const prof = (id: string, overrides: Partial<Profile> = {}): Profile => ({ id, name: id, ...overrides })
const mkInput = (overrides: Partial<SpaceTargetInput> = {}): SpaceTargetInput => ({
  conversations: [], profiles: [], plugins: [], assetsLoaded: true, grouped: groupUiContributions([]), ...overrides,
})
const brokenStorage = {
  getItem() { throw new Error('quota/security error') },
  setItem() { throw new Error('quota/security error') },
  removeItem() { throw new Error('quota/security error') },
}

test('isSpaceTargetAvailable: conversations, system centers, agent loading/ready, and enabled screens', () => {
  const input = mkInput({ conversations: [conv(7)] })
  assert.ok(isSpaceTargetAvailable({ kind: 'conversation', conversationId: 7 }, input) && !isSpaceTargetAvailable({ kind: 'conversation', conversationId: 99 }, input))
  for (const kind of ['profiles', 'models', 'skills', 'nodes', 'plugins'] as const) {
    assert.equal(isSpaceTargetAvailable({ kind }, mkInput()), true)
  }

  const agent: ResolvedTarget = { kind: 'agent', profileId: 'coder' }
  assert.equal(isSpaceTargetAvailable(agent, mkInput({ assetsLoaded: false, profiles: [] })), true)
  assert.equal(isSpaceTargetAvailable(agent, mkInput({ assetsLoaded: true, profiles: [] })), false)
  assert.equal(isSpaceTargetAvailable(agent, mkInput({ assetsLoaded: true, profiles: [prof('coder')] })), true)

  const scrInput = mkInput({ grouped: groupUiContributions([{ pluginId: 'test:ui', surface: 'screen', spec: { id: 'board', label: '看板' } }]) })
  assert.equal(isSpaceTargetAvailable({ kind: 'screen', pluginId: 'test:ui', screenId: 'board' }, scrInput), true)
  assert.equal(isSpaceTargetAvailable({ kind: 'screen', pluginId: 'test:ui', screenId: 'other' }, scrInput), false)
  assert.equal(isSpaceTargetAvailable({ kind: 'screen', pluginId: 'disabled:ui', screenId: 'board' }, scrInput), false)
})

test('defaultSpaceTarget & failed-plugin filtering: settings/views/conversations fallback rules', () => {
  assert.deepEqual(defaultSpaceTarget('settings', mkInput()), { kind: 'profiles' })
  const grouped = groupUiContributions([
    { pluginId: 'teams', surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:teams/home', order: 2, conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } },
    { pluginId: 'p1', surface: 'sidebar.item', spec: { id: 'non-screen', label: '会话项', target: 'profiles', order: 1 } },
    { pluginId: 'p2', surface: 'sidebar.item', spec: { id: 'second', label: '第二', target: 'screen:p2/second', order: 20 } },
    { pluginId: 'p1', surface: 'sidebar.item', spec: { id: 'first', label: '第一', target: 'screen:p1/first?tab=all', order: 10 } },
  ])
  assert.deepEqual(defaultSpaceTarget('views', mkInput({ grouped })), { kind: 'screen', pluginId: 'p1', screenId: 'first', params: { tab: 'all' } })
  assert.equal(defaultSpaceTarget('views', mkInput()), null)

  const profiles = [prof('disabled-plugin-bot', { managedByPlugin: 'plugin:off' }), prof('assistant'), prof('reviewer')]
  const plugins = [{ id: 'plugin:off', enabled: false }, { id: 'plugin:on', enabled: true }]
  const conversations = [
    conv(10, { profileId: 'reviewer', parentConversationId: 1, updatedAt: 999 }),
    conv(11, { profileId: 'reviewer', tags: [ARCHIVED_TAG], updatedAt: 900 }),
    conv(2, { profileId: 'assistant', updatedAt: 50 }),
    conv(5, { profileId: 'reviewer', updatedAt: 50 }),
  ]
  assert.deepEqual(defaultSpaceTarget('conversations', mkInput({ conversations, profiles, plugins })), { kind: 'agent', profileId: 'reviewer' })
  assert.deepEqual(defaultSpaceTarget('conversations', mkInput({ conversations: [conv(9, { profileId: 'deleted-profile', updatedAt: 100 })], profiles, plugins })), { kind: 'agent', profileId: 'assistant' })
  assert.deepEqual(defaultSpaceTarget('conversations', mkInput({ conversations: [conv(9, { profileId: 'loading-profile', updatedAt: 100 })], profiles: [], plugins, assetsLoaded: false })), { kind: 'agent', profileId: 'loading-profile' })
  assert.deepEqual(defaultSpaceTarget('conversations', mkInput({ conversations: [], profiles, plugins })), { kind: 'agent', profileId: 'assistant' })
  assert.equal(defaultSpaceTarget('conversations', mkInput()), null)
  assert.deepEqual(defaultSpaceTarget('conversations', mkInput({ conversations: [conv(20, { profileId: 'reviewer', ownedBy: 'helmx', updatedAt: 9999 })], profiles, plugins })), { kind: 'agent', profileId: 'assistant' })

  const failPlugins = [
    { id: 'plugin:failed', enabled: true, status: 'failed' as const, error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' as const } },
    { id: 'plugin:ok', enabled: true, status: 'active' as const },
  ]
  const failInput = mkInput({
    conversations: [conv(1, { profileId: 'failed-bot', updatedAt: 100 })],
    profiles: [prof('failed-bot', { managedByPlugin: 'plugin:failed' }), prof('ok-bot', { managedByPlugin: 'plugin:ok' })],
    plugins: failPlugins,
    grouped: groupUiContributions([
      { pluginId: 'plugin:failed', surface: 'screen', spec: { id: 'broken-board', label: '故障面板' } },
      { pluginId: 'plugin:failed', surface: 'sidebar.item', spec: { id: 'broken-nav', label: '故障入口', target: 'screen:plugin:failed/broken-board', order: 1 } },
      { pluginId: 'plugin:ok', surface: 'screen', spec: { id: 'ok-board', label: '正常面板' } },
      { pluginId: 'plugin:ok', surface: 'sidebar.item', spec: { id: 'ok-nav', label: '正常入口', target: 'screen:plugin:ok/ok-board', order: 2 } },
    ]),
  })
  assert.ok(!isSpaceTargetAvailable({ kind: 'agent', profileId: 'failed-bot' }, failInput) && isSpaceTargetAvailable({ kind: 'agent', profileId: 'ok-bot' }, failInput))
  assert.ok(!isSpaceTargetAvailable({ kind: 'screen', pluginId: 'plugin:failed', screenId: 'broken-board' }, failInput) && isSpaceTargetAvailable({ kind: 'screen', pluginId: 'plugin:ok', screenId: 'ok-board' }, failInput))
  assert.deepEqual(defaultSpaceTarget('conversations', failInput), { kind: 'agent', profileId: 'ok-bot' })
  assert.deepEqual(defaultSpaceTarget('views', failInput), { kind: 'screen', pluginId: 'plugin:ok', screenId: 'ok-board' })
  assert.equal(defaultSpaceTarget('conversations', mkInput({ profiles: [prof('failed-bot', { managedByPlugin: 'plugin:failed' })], plugins: failPlugins })), null)
})

test('resolveSpaceSwitch: same-space no-op, MRU open tab, fallback to default, and unavailable', () => {
  const input = mkInput({ conversations: [conv(1, { updatedAt: 10 }), conv(2, { updatedAt: 20 })], profiles: [prof('assistant')] })
  assert.deepEqual(resolveSpaceSwitch('conversations', { kind: 'conversation', conversationId: 1 }, [], input), { kind: 'already-in-space' })
  assert.deepEqual(resolveSpaceSwitch('conversations', { kind: 'overview' }, [{ kind: 'conversation', conversationId: 1 }], input), { kind: 'already-in-space' })
  assert.deepEqual(resolveSpaceSwitch('conversations', { kind: 'profiles' }, [{ kind: 'profiles' }, { kind: 'overview' }, { kind: 'conversation', conversationId: 1 }], input), { kind: 'navigate', target: { kind: 'overview' } })
  assert.deepEqual(resolveSpaceSwitch('conversations', { kind: 'profiles' }, [{ kind: 'profiles' }, { kind: 'conversation', conversationId: 999 }, { kind: 'conversation', conversationId: 2 }, { kind: 'conversation', conversationId: 1 }], input), { kind: 'navigate', target: { kind: 'conversation', conversationId: 2 } })
  assert.deepEqual(resolveSpaceSwitch('conversations', { kind: 'profiles' }, [{ kind: 'profiles' }, { kind: 'conversation', conversationId: 999 }], input), { kind: 'navigate', target: { kind: 'agent', profileId: 'assistant' } })
  assert.deepEqual(resolveSpaceSwitch('views', { kind: 'profiles' }, [{ kind: 'profiles' }], input), { kind: 'unavailable' })
  assert.deepEqual(resolveSpaceSwitch('views', { kind: 'profiles' }, [{ kind: 'screen', pluginId: 'gone', screenId: 'view' }], input), { kind: 'unavailable' })
})

test('quickEntry screen classification, space isolation, views switching, and matchesScreenEntryTarget', () => {
  const plugins = [
    { id: 'builtin:notes', enabled: true, status: 'active' as const },
    { id: 'builtin:triggers', enabled: true, status: 'active' as const },
    { id: 'plugin:off', enabled: false, status: 'disabled' as const },
  ]
  const grouped = groupUiContributions([
    { pluginId: 'builtin:notes', surface: 'screen', spec: { id: 'library', label: '笔记库' } },
    { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'notes-nav', label: '笔记库', target: 'screen:builtin:notes/library', order: 5, quickEntry: true } },
    { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'notes-dup', label: '笔记库副本', target: 'screen:builtin:notes/library', order: 6 } },
    { pluginId: 'builtin:triggers', surface: 'screen', spec: { id: 'overview', label: '触发器' } },
    { pluginId: 'builtin:triggers', surface: 'sidebar.item', spec: { id: 'triggers-nav', label: '触发器', target: 'screen:builtin:triggers/overview', order: 15 } },
    { pluginId: 'plugin:off', surface: 'screen', spec: { id: 'off-view', label: '停用视图' } },
    { pluginId: 'plugin:off', surface: 'sidebar.item', spec: { id: 'off-nav', label: '停用入口', target: 'screen:plugin:off/off-view', order: 1, quickEntry: true } },
    { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'ghost', label: '幽灵', target: 'screen:builtin:notes/missing', order: 2, quickEntry: true } },
  ])
  const input = mkInput({ plugins, grouped })
  const quickKeys = collectQuickEntryScreenKeys(grouped, [], plugins)
  assert.deepEqual([...quickKeys], ['builtin:notes/library'])

  const notesRoot: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }
  const notesWithParams: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { folder: 'inbox', path: 'inbox/a.md' } }
  const triggersScreen: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'overview' }
  assert.ok(isQuickEntryScreenTarget(notesRoot, quickKeys) && isQuickEntryScreenTarget(notesWithParams, quickKeys) && !isQuickEntryScreenTarget(triggersScreen, quickKeys))
  assert.ok(activeBaseSpaceForTarget(notesRoot, quickKeys) === null && activeBaseSpaceForTarget(notesWithParams, quickKeys) === null)
  assert.ok(activeBaseSpaceForTarget(triggersScreen, quickKeys) === 'views' && activeBaseSpaceForTarget({ kind: 'profiles' }, quickKeys) === 'settings')
  assert.deepEqual(defaultSpaceTarget('views', input), triggersScreen)

  const notesOnly = groupUiContributions([
    { pluginId: 'builtin:notes', surface: 'screen', spec: { id: 'library', label: '笔记库' } },
    { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'notes-nav', label: '笔记库', target: 'screen:builtin:notes/library', order: 5, quickEntry: true } },
  ])
  assert.equal(defaultSpaceTarget('views', mkInput({ plugins, grouped: notesOnly })), null)
  assert.deepEqual(resolveSpaceSwitch('views', notesWithParams, [notesWithParams], input), { kind: 'navigate', target: triggersScreen })
  assert.deepEqual(resolveSpaceSwitch('views', notesWithParams, [notesWithParams, triggersScreen], input), { kind: 'navigate', target: triggersScreen })
  assert.deepEqual(resolveSpaceSwitch('views', notesWithParams, [notesRoot], mkInput({ plugins, grouped: notesOnly })), { kind: 'unavailable' })

  const entryScoped: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { folder: 'inbox' } }
  assert.equal(matchesScreenEntryTarget(null, notesRoot), false)
  assert.equal(matchesScreenEntryTarget({ kind: 'profiles' }, notesRoot), false)
  assert.equal(matchesScreenEntryTarget(notesRoot, { kind: 'profiles' }), false)
  assert.equal(matchesScreenEntryTarget(notesWithParams, notesRoot), true)
  assert.equal(matchesScreenEntryTarget({ kind: 'screen', pluginId: 'builtin:triggers', screenId: 'library' }, notesRoot), false)
  assert.equal(matchesScreenEntryTarget(notesRoot, entryScoped), false)
  assert.equal(matchesScreenEntryTarget(notesWithParams, entryScoped), true)
  assert.equal(matchesScreenEntryTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { folder: 'archive' } }, entryScoped), false)
})

test('standbyFallbackTarget & screen params patch partitioning/application', () => {
  assert.deepEqual(standbyFallbackTarget(undefined), { kind: 'profiles' })
  assert.deepEqual(standbyFallbackTarget({ profileId: 'assistant', nodeId: 'local', cwd: '/tmp' }), { kind: 'agent', profileId: 'assistant', cwd: '/tmp' })
  assert.deepEqual(standbyFallbackTarget({ profileId: 'assistant', nodeId: 'gpu-1', cwd: '/remote/dir' }), { kind: 'agent', profileId: 'assistant', nodeId: 'gpu-1', cwd: '/remote/dir' })
  assert.deepEqual(standbyFallbackTarget({ profileId: 'assistant', nodeId: '', cwd: '' }), { kind: 'agent', profileId: 'assistant' })

  const patch = { tab: 'logs', filter: undefined, empty: '', 'bad space': '1', ['__proto__']: 'x', constructor: 'y', prototype: 'z' } as Record<string, string | undefined>
  const { validEntries, invalidKeys } = partitionScreenParamsPatch(patch)
  assert.deepEqual(validEntries, [['tab', 'logs'], ['filter', undefined], ['empty', '']])
  assert.deepEqual(invalidKeys, ['bad space', '__proto__', 'constructor', 'prototype'])

  const patched = applyScreenParamsPatch({ kind: 'screen', pluginId: 'p', screenId: 's', params: { filter: 'old', keep: 'yes' } }, validEntries)
  assert.deepEqual(patched, { kind: 'screen', pluginId: 'p', screenId: 's', params: { keep: 'yes', tab: 'logs' } })
  const emptied = applyScreenParamsPatch(patched, [['keep', undefined], ['tab', undefined]])
  assert.deepEqual(emptied, { kind: 'screen', pluginId: 'p', screenId: 's' })
  assert.equal('params' in emptied, false)
  const convTarget: ResolvedTarget = { kind: 'conversation', conversationId: 1 }
  assert.equal(applyScreenParamsPatch(convTarget, validEntries), convTarget)
})

test('theme-preferences: theme, quiet-notify, and locale preference persistence, resolution, and broken-storage safety', () => {
  const storage = createMemoryStorage()
  assert.equal(getStoredPreference(storage), 'system')
  persistThemePreference('dark', storage)
  assert.ok(storage.getItem(THEME_STORAGE_KEY) === 'dark' && getStoredPreference(storage) === 'dark')
  persistThemePreference('light', storage)
  assert.equal(getStoredPreference(storage), 'light')
  persistThemePreference('system', storage)
  assert.ok(storage.getItem(THEME_STORAGE_KEY) === null && getStoredPreference(storage) === 'system')
  storage.setItem(THEME_STORAGE_KEY, 'invalid-value')
  assert.equal(getStoredPreference(storage), 'system')
  assert.ok(nextThemePreference('system') === 'light' && nextThemePreference('light') === 'dark' && nextThemePreference('dark') === 'system')
  assert.ok(getSystemTheme(() => ({ matches: true })) === 'dark' && getSystemTheme(() => ({ matches: false })) === 'light')
  assert.ok(resolveTheme('light', 'dark') === 'light' && resolveTheme('dark', 'light') === 'dark' && resolveTheme('system', 'dark') === 'dark' && resolveTheme('system', 'light') === 'light')

  assert.equal(getStoredQuietNotify(storage), false)
  persistQuietNotify(true, storage)
  assert.ok(storage.getItem(QUIET_NOTIFY_STORAGE_KEY) === '1' && getStoredQuietNotify(storage) === true)
  persistQuietNotify(false, storage)
  assert.ok(storage.getItem(QUIET_NOTIFY_STORAGE_KEY) === null && getStoredQuietNotify(storage) === false)

  const locStorage = createMemoryStorage()
  assert.ok(getStoredLocalePreference(locStorage) === 'auto' && resolveLocale('auto', ['zh-CN']) === 'zh-CN' && resolveLocale('auto', ['en-US']) === 'en')
  for (const [raw, norm] of [['zh-TW', 'zh-CN'], ['zh-HK', 'zh-CN'], ['fr', 'en'], ['ja-JP', 'en'], ['garbage', 'en']] as const) {
    locStorage.setItem(LOCALE_STORAGE_KEY, raw)
    assert.equal(getStoredLocalePreference(locStorage), norm)
  }
  for (const [langs, expected] of [[['zh-TW', 'en-US'], 'zh-CN'], [['zh'], 'zh-CN'], [['en-GB', 'zh-CN'], 'en'], [['fr-FR'], 'en'], [[], 'en']] as const) {
    assert.equal(resolveBrowserLocale([...langs]), expected)
  }
  assert.equal(resolveInitialLocale(locStorage, ['en-US']), 'en')
  persistLocalePreference('zh-CN', locStorage)
  assert.ok(locStorage.getItem(LOCALE_STORAGE_KEY) === 'zh-CN' && getStoredLocalePreference(locStorage) === 'zh-CN' && resolveLocale('zh-CN', ['en-US']) === 'zh-CN' && resolveInitialLocale(locStorage, ['en-US']) === 'zh-CN')
  persistLocalePreference('en', locStorage)
  assert.ok(locStorage.getItem(LOCALE_STORAGE_KEY) === 'en' && getStoredLocalePreference(locStorage) === 'en' && resolveLocale('en', ['zh-CN']) === 'en')
  persistLocalePreference('auto', locStorage)
  assert.ok(locStorage.getItem(LOCALE_STORAGE_KEY) === null && getStoredLocalePreference(locStorage) === 'auto' && resolveInitialLocale(locStorage, ['en-US']) === 'en')
  assert.ok(resolveInitialLocale(createMemoryStorage(), ['zh-Hant']) === 'zh-CN' && resolveInitialLocale(createMemoryStorage(), ['ja-JP']) === 'en')

  assert.ok(getStoredPreference(brokenStorage) === 'system' && getStoredQuietNotify(brokenStorage) === false && getStoredLocalePreference(brokenStorage) === 'auto')
  assert.doesNotThrow(() => {
    persistThemePreference('dark', brokenStorage)
    persistQuietNotify(true, brokenStorage)
    persistLocalePreference('auto', brokenStorage)
    persistLocalePreference('zh-CN', brokenStorage)
  })
})
