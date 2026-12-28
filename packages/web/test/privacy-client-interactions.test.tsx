import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act, createElement as e, type ComponentType } from 'react'
import { deferred } from '@helmx/test-kit'
import type { ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import type { Config, PreviewResult } from '../../plugins/src/privacy/client/types.js'
import type { ContextReceiptDetailSlotProps } from '../../plugins/src/context-receipt/detail-slot.js'
import { createBuiltinHostHarness, loadBuiltinExports } from './helpers/builtin-clients.js'
import { actClick, actType, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { actPointerDown, getByLabel, getByRole, queryByLabel } from './helpers/dom-interactions.js'

ensureHappyDom()
afterEach(resetHappyDom)

const PLUGIN_ID = 'builtin:privacy'
const { PrivacySettings, PrivacyProviderSection } = await loadBuiltinExports<{
  PrivacySettings: ComponentType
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
    assert.equal(button(container, '保存隐私规则').disabled, true)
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
    assert.equal(button(container, '保存隐私规则').disabled, true)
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

    await actClick(button(container, '保存隐私规则'))
    assert.match(getByRole(container, 'alert').textContent ?? '', /无法保存隐私规则/)
    assert.doesNotMatch(container.textContent ?? '', /sensitive backend diagnostic/)
    baseline = makeConfig({ actions: { TOKEN: 'block' }, maskProviders: ['new-provider'] })
    await actClick(button(container, '保存隐私规则'))
    assert.match(getByRole(container, 'status').textContent ?? '', /已保存/)
    assert.deepEqual(host.logs.actions.filter(entry => entry.actionId === 'save').map(entry => entry.input), [
      { revision: 'rev', config: expected },
      { revision: 'rev', config: { ...expected, actions: { TOKEN: 'block', EMAIL: 'warn' }, maskProviders: ['new-provider', 'ollama'] } },
    ])
    assert.deepEqual(host.logs.submissions, [])
  })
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
