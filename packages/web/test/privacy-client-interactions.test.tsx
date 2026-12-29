import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act, createElement as e, type ComponentType } from 'react'
import { deferred } from '@helmx/test-kit'
import type { ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import type { Config, PreviewResult } from '../../plugins/src/privacy/client/types.js'
import type { ContextReceiptDetailSlotProps } from '../../plugins/src/context-receipt/detail-slot.js'
import { createBuiltinHostHarness, loadBuiltinExports } from './helpers/builtin-clients.js'
import { withApiStubs } from './helpers/fetch-stub.js'
import { makePlugin } from './helpers/fixtures.js'
import { pluginsApi } from '../src/lib/api.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actClick, actKey, actType, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { actPointerDown, getByLabel, getByRole, queryByLabel } from './helpers/dom-interactions.js'

ensureHappyDom()
afterEach(resetHappyDom)

const { PluginClientContext } = await import('@helmx/plugin-client')
const PLUGIN_ID = 'builtin:privacy'
const { PrivacySettings, PrivacyProviderSection } = await loadBuiltinExports<{
  PrivacySettings: ComponentType<import('@helmx/protocol/browser').EditorSectionProps>
  PrivacyProviderSection: ComponentType<ModelProviderDetailSlotProps>
  PrivacyReceipt: ComponentType<ContextReceiptDetailSlotProps>
}>(PLUGIN_ID, { PrivacySettings: 'index.tsx', PrivacyProviderSection: 'index.tsx', PrivacyReceipt: 'index.tsx' }, true)

const makeConfig = (extra: Partial<Config> = {}): Config => ({
  actions: {}, words: [], prefixes: [], patterns: [], allow: [], skipProviders: [], maskProviders: [], ...extra,
})
const button = (scope: ParentNode, name: string) => getByRole<HTMLButtonElement>(scope, 'button', { name, exact: true })
const textarea = (scope: ParentNode, name: string) => getByLabel<HTMLTextAreaElement>(scope, name, { exact: true })
const select = (scope: ParentNode, name: string) => getByLabel<HTMLButtonElement>(scope, name, { exact: true, selector: 'button[role="combobox"]' })

async function choose(scope: ParentNode, label: string, option: string) {
  await actPointerDown(select(scope, label), { pointerType: 'mouse' })
  await actClick(getByRole(document.body, 'option', { name: option, exact: true }))
}

const tickPreview = () => act(async () => { await vi.advanceTimersByTimeAsync(300) })

test('edits bilingual privacy rules, recovers from action errors, and previews the current draft without saving the sample', async () => {
  let baseline = makeConfig()
  const oldPreview = deferred<PreviewResult>()
  let loaded = false
  let saved = false
  const host = createBuiltinHostHarness({
    pluginId: PLUGIN_ID, locale: 'zh-CN',
    onAction: (pluginId, action, input) => {
      assert.equal(pluginId, PLUGIN_ID)
      if (action === 'get') {
        if (!loaded) { loaded = true; throw new Error('offline') }
        return { config: baseline, revision: 'rev' }
      }
      if (action === 'save') {
        if (!saved) { saved = true; throw new Error('sensitive backend diagnostic') }
        return { config: input['config'] }
      }
      if (action === 'preview') {
        if (input['text'] === 'first sample') return oldPreview.promise
        if (input['text'] === 'invalid sample') throw new Error('raw preview diagnostic: invalid sample')
        return { text: '[masked]', hits: [{ kind: 'CUSTOM', action: 'mask', count: 2 }] }
      }
      throw new Error(`Unexpected action ${action}`)
    },
  })

  await host.withMount(e(PrivacySettings), async ({ container }) => {
    assert.match(getByRole(container, 'alert').textContent ?? '', /无法加载隐私规则/)
    await actClick(button(container, '重试'))
    assert.equal(button(container, '保存').disabled, true)
    assert.equal(select(container, 'API 密钥').textContent, '默认 · 掩码')
    assert.equal(select(container, '邮箱地址').textContent, '默认 · 忽略')
    await choose(container, '邮箱地址', '提醒')
    await actType(textarea(container, '敏感词'), 'sample-word\nsecond-word')
    await actType(textarea(container, '前缀'), 'sample_')
    await actType(textarea(container, '正则表达式'), '^sample-\\d+$')
    await actType(textarea(container, '例外'), 'example.test')
    await actClick(button(container, '供应商覆盖'))
    await actType(textarea(container, '跳过保护'), 'sandbox')
    await actType(textarea(container, '强制掩码'), 'sandbox')
    assert.match(getByRole(container, 'alert').textContent ?? '', /只能出现在一份/)
    assert.equal(button(container, '保存').disabled, true)
    await actType(textarea(container, '强制掩码'), 'ollama')
    const expected = makeConfig({
      actions: { EMAIL: 'warn' }, words: ['sample-word', 'second-word'], prefixes: ['sample_'],
      patterns: ['^sample-\\d+$'], allow: ['example.test'], skipProviders: ['sandbox'], maskProviders: ['ollama'],
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const sample = textarea(container, '样例文本')
      await actType(sample, 'first sample')
      await tickPreview()
      await actType(sample, 'invalid sample')
      await tickPreview()
      assert.match(getByRole(container, 'alert').textContent ?? '', /无法检测样例/)
      assert.doesNotMatch(container.textContent ?? '', /raw preview diagnostic/)
      assert.equal(queryByLabel(container, '预览结果'), null)
      await actType(sample, 'latest sample')
      await tickPreview()
      const output = textarea(container, '预览结果')
      assert.equal(output.value, '[masked]')
      assert.match(container.textContent ?? '', /自定义命中 · 掩码\s*×2/)
      await act(async () => oldPreview.resolve({ text: 'obsolete preview', hits: [] }))
      assert.equal(output.value, '[masked]')
      assert.deepEqual(host.logs.actions.filter(entry => entry.actionId === 'preview').map(entry => entry.input),
        ['first sample', 'invalid sample', 'latest sample'].map(text => ({ text, config: expected })))
      await actType(sample, '')
      assert.equal(queryByLabel(container, '预览结果'), null)
    } finally {
      vi.useRealTimers()
    }

    await actClick(button(container, '保存'))
    assert.match(getByRole(container, 'alert').textContent ?? '', /无法保存隐私规则/)
    assert.doesNotMatch(container.textContent ?? '', /sensitive backend diagnostic/)
    baseline = makeConfig({ actions: { TOKEN: 'block' }, maskProviders: ['new-provider'] })
    await actClick(button(container, '保存'))
    assert.match(getByRole(container, 'status').textContent ?? '', /已保存/)
    assert.deepEqual(host.logs.actions.filter(entry => entry.actionId === 'save').map(entry => entry.input), [
      { revision: 'rev', config: expected },
      { revision: 'rev', config: { ...expected, actions: { TOKEN: 'block', EMAIL: 'warn' }, maskProviders: ['new-provider', 'ollama'] } },
    ])
    assert.deepEqual(host.logs.submissions, [])
  })
})

test('privacy drafts survive failed and successful refreshes, cancel restores current rules, and stale reads cannot undo a save', async () => {
  let baseline = makeConfig({ words: ['initial'] })
  const save = deferred<{ config: Config }>()
  const refresh = deferred<{ config: Config }>()
  const states: string[] = []
  const host = createBuiltinHostHarness({ pluginId: PLUGIN_ID, onAction: (_plugin, action) => {
    if (action === 'save') return save.promise
    return { config: baseline, revision: 'revision' }
  } })
  const registerEditSection = (state: string) => { states.push(state); return () => { states.push('idle') } }
  const render = (callAction: typeof host.ctx.callAction) => e(PluginClientContext.Provider, { value: { ...host.ctx, callAction } }, e(PrivacySettings, { registerEditSection }))
  await host.withMount(render(host.ctx.callAction), async ({ container, rerender }) => {
    const words = () => textarea(container, 'Sensitive words')
    await choose(container, 'Email address', 'Warn')
    await actType(words(), 'my rule')
    await actClick(button(container, 'Custom detection and exceptions'))
    assert.match(container.textContent ?? '', /Unsaved/)
    assert.equal(states.at(-1), 'dirty')
    await rerender(render(async () => { throw new Error('failed refresh') }))
    assert.match(getByRole(container, 'alert').textContent ?? '', /Could not load/)
    await actClick(button(container, 'Custom detection and exceptions'))
    assert.equal(words().value, 'my rule')
    baseline = makeConfig({ actions: { TOKEN: 'block' }, words: ['updated'] })
    await rerender(render(host.ctx.callAction))
    assert.equal(select(container, 'Email address').textContent, 'Warn')
    assert.equal(select(container, 'Token').textContent, 'Block')
    assert.equal(words().value, 'my rule')
    await actClick(button(container, 'Cancel'))
    assert.equal(words().value, 'updated')
    assert.equal(select(container, 'Email address').textContent, 'Default · Ignore')
    assert.equal(states.at(-1), 'idle')
    assert.ok(button(container, 'Save').disabled)

    await actType(words(), 'final')
    await actKey(words(), 'Enter', { ctrlKey: true })
    assert.equal(states.at(-1), 'busy')
    assert.ok(words().disabled && button(container, 'Cancel').disabled && button(container, 'Save').disabled)
    await rerender(render(async () => refresh.promise))
    await act(async () => save.resolve({ config: { ...baseline, words: ['final'] } }))
    await act(async () => refresh.resolve({ config: baseline }))
    assert.equal(words().value, 'final')
    assert.equal(states.at(-1), 'idle')
    assert.equal(host.logs.actions.filter(item => item.actionId === 'save').length, 1)
  })
})

test('concurrent privacy changes to the same list never silently overwrite a saved rule', async () => {
  let config = makeConfig({ words: ['A'] })
  const host = createBuiltinHostHarness({ pluginId: PLUGIN_ID, onAction: () => ({ config, revision: 'rev' }) })
  await host.withMount(e(PrivacySettings), async ({ container }) => {
    const words = textarea(container, 'Sensitive words')
    await actType(words, 'A\nC')
    config = makeConfig({ words: ['A', 'B'] })
    await actClick(button(container, 'Save'))
    assert.equal(host.logs.actions.filter(item => item.actionId === 'save').length, 0)
    assert.match(getByRole(container, 'alert').textContent ?? '', /changed/)
    assert.equal(words.value, 'A\nC')
    await actClick(button(container, 'Cancel'))
    assert.equal(words.value, 'A\nB')
  })
})

test('plugin details guard the privacy panel and keep its save shortcut separate from the schema form', async () => {
  const { PluginDetailDialog } = await import('../src/plugins/PluginDetailDialog.js')
  const plugin = makePlugin({ id: PLUGIN_ID, enabled: true, clientHashes: { 'index.tsx': 'seeded' } })
  const pending = deferred<{ config: Config }>()
  const host = createBuiltinHostHarness({
    pluginId: PLUGIN_ID, plugins: [plugin], uiContributions: [{ pluginId: PLUGIN_ID, surface: 'settings.panel',
      spec: { id: 'privacy-settings', label: 'Privacy masking', client: { module: 'index.tsx', export: 'PrivacySettings' } } }],
    onAction: (_plugin, action) => action === 'save' ? pending.promise : { config: makeConfig(), revision: 'rev' },
  })
  let closes = 0, schemaWrites = 0
  seedPluginClientModule(PLUGIN_ID, 'index.tsx', { PrivacySettings })
  try {
    await withApiStubs(pluginsApi, {
      getConfig: async () => ({ schema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', title: 'Note' } } }, values: { note: 'old' } }),
      setConfig: async () => { schemaWrites++; return { ok: true } },
    }, () => host.withMount(e(PluginDetailDialog, {
      plugin, open: true, inline: true, onClose: () => { closes++ }, toggling: false, onToggleEnabled: async () => {},
    }), async ({ container }) => {
      const close = button(container, 'Close')
      const words = textarea(container, 'Sensitive words')
      await actType(words, 'draft')
      await actClick(close)
      assert.equal(closes, 0)
      await actClick(button(container, 'Keep editing'))
      assert.equal(words.value, 'draft')
      const note = container.querySelector<HTMLInputElement>('input[aria-label="Note"]')!
      await actType(note, 'other draft')
      await actKey(note, 'Enter', { ctrlKey: true })
      assert.equal(schemaWrites, 0)
      assert.match(container.textContent!, /Save or cancel the changes below/)
      await actKey(words, 'Enter', { ctrlKey: true })
      assert.ok(close.disabled)
      assert.equal(schemaWrites, 0)
      await act(async () => pending.resolve({ config: makeConfig({ words: ['draft'] }) }))
      assert.ok(!close.disabled)
      await actClick(button(container, 'Cancel'))
      await actClick(close)
      assert.equal(closes, 1)
    }))
  } finally {
    resetPluginClientCache()
  }
})

test('switching providers discards the local selection and saving updates only the selected provider in the latest config', async () => {
  let config = makeConfig({ actions: { TOKEN: 'warn' }, words: ['stored word'], skipProviders: ['lan', 'other'] })
  const host = createBuiltinHostHarness({
    pluginId: PLUGIN_ID,
    onAction: (_pluginId, action, input) => {
      if (action === 'save') config = input['config'] as Config
      return { config, revision: 'rev' }
    },
  })
  const detail = (providerId: string, isNew = false) => e(PrivacyProviderSection, { providerId, isNew, isDynamic: false })
  await host.withMount(detail('ollama'), async ({ container, rerender }) => {
    assert.match(container.textContent ?? '', /skips protection by default/)
    await choose(container, 'Privacy protection', 'Force masking')
    await rerender(detail('lm-studio'))
    assert.equal(select(container, 'Privacy protection').textContent, 'Default')
    assert.equal(button(container, 'Save protection').disabled, true)
    await rerender(detail('lmstudio'))
    assert.match(container.textContent ?? '', /skips protection by default/)
    await rerender(detail('custom-lan'))
    assert.match(container.textContent ?? '', /uses your privacy rules by default/)
    await rerender(detail('lan'))
    assert.equal(select(container, 'Privacy protection').textContent, 'Skip protection')
    await choose(container, 'Privacy protection', 'Force masking')
    await actClick(button(container, 'Cancel'))
    assert.equal(select(container, 'Privacy protection').textContent, 'Skip protection')
    assert.ok(button(container, 'Save protection').disabled)
    await choose(container, 'Privacy protection', 'Force masking')
    config = { ...config, patterns: ['^latest'], maskProviders: ['recent-provider'] }
    await actClick(button(container, 'Save protection'))
    assert.deepEqual(config, makeConfig({
      actions: { TOKEN: 'warn' }, words: ['stored word'], patterns: ['^latest'],
      skipProviders: ['other'], maskProviders: ['recent-provider', 'lan'],
    }))
    assert.equal(button(container, 'Save protection').disabled, true)
    const callCount = host.logs.actions.length
    await rerender(detail('', true))
    assert.equal(container.textContent, '')
    assert.equal(host.logs.actions.length, callCount)
  })
})
