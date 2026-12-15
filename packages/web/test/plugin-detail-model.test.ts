/**
 * 插件详情抽屉与配置表单纯模型契约测试。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions, type HelmxStoreValue } from '../src/lib/types.js'
import {
  canResetPluginConfigField,
  initialPluginConfigValues,
  pluginConfigFieldId,
  resolveConfigFieldTitle,
} from '../src/plugins/plugin-detail/plugin-config-form-model.js'
import {
  pluginDrawerScreens,
  pluginDrawerTitle,
  pluginDrawerVersionLabel,
  pluginManagedSkills,
} from '../src/plugins/plugin-detail/plugin-detail-model.js'
import type { PluginConfigResponse } from '../src/lib/api.js'
import { makePlugin as basePlugin } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const makePlugin = (partial: Partial<PluginSummary> = {}): PluginSummary =>
  basePlugin({ id: 'builtin:workflow', name: '工作流引擎', version: 'v1.2.0', enabled: true, status: 'active', ...partial })

test('plugin-detail-model：标题、版本、仅活跃 Screen 入口与受管技能过滤', () => {
  assert.equal(pluginDrawerTitle(makePlugin(), 'zh-CN', enT), '工作流引擎')
  assert.equal(pluginDrawerTitle(null, 'en', enT), 'Plugin details')
  assert.equal(pluginDrawerVersionLabel(makePlugin()), 'v1.2.0')
  assert.equal(pluginDrawerVersionLabel(makePlugin({ version: '1.2.0' })), 'v1.2.0')
  assert.equal(pluginDrawerVersionLabel(makePlugin({ version: undefined })), null)

  const grouped = groupUiContributions([{
    pluginId: 'builtin:workflow', surface: 'screen',
    spec: { id: 'runs', label: 'Runs', client: { module: 'index.tsx', export: 'Runs' } },
  }] as HelmxStoreValue['uiContributions'])
  assert.deepEqual(pluginDrawerScreens(makePlugin(), grouped).map((s) => s.screenId), ['runs'])
  assert.deepEqual(pluginDrawerScreens(makePlugin({ status: 'failed' }), grouped), [])
  assert.deepEqual(pluginDrawerScreens(makePlugin({ enabled: false, status: 'disabled' }), grouped), [])
  assert.deepEqual(pluginDrawerScreens(makePlugin(), undefined), [])

  const skills = [
    { id: 'a', name: 'A', source: 'plugin', managedByPlugin: 'builtin:workflow' },
    { id: 'b', name: 'B', source: 'agents', managedByPlugin: 'builtin:workflow' },
    { id: 'c', name: 'C', source: 'plugin', managedByPlugin: 'builtin:other' },
    { id: 'd', name: 'D', source: 'hub' },
  ] as never
  assert.deepEqual(pluginManagedSkills(skills, 'builtin:workflow').map((s) => s.id), ['a'])
  assert.deepEqual(pluginManagedSkills(undefined, 'builtin:workflow'), [])
})

test('plugin-config-form-model：初值（secret 恒空）、重置裁决、字段 ID 与标题解析', () => {
  const values = initialPluginConfigValues({
    pluginId: 'builtin:workflow',
    schema: {
      token: { type: 'string', secret: true },
      limit: { type: 'number', default: 5 },
      tags: { type: 'string[]', default: ['x'] },
      enabled: { type: 'boolean' },
      mode: { type: 'string', enum: ['a', 'b'] },
    },
    values: { token: '******', limit: 9 },
    sources: { token: 'configured' },
  } as PluginConfigResponse)
  assert.deepEqual(values, { token: '', limit: 9, tags: ['x'], enabled: false, mode: '' })

  const reqNoDef = { type: 'string', required: true } as never
  const secret = { type: 'string', secret: true } as never
  const plain = { type: 'string', default: 'x' } as never
  assert.equal(canResetPluginConfigField(reqNoDef, 'configured', 'v'), false)
  assert.equal(canResetPluginConfigField(plain, 'configured', 'v'), true)
  assert.equal(canResetPluginConfigField(plain, 'default', 'v'), false)
  assert.equal(canResetPluginConfigField(secret, undefined, '******'), true)
  assert.equal(canResetPluginConfigField(secret, undefined, ''), false)

  assert.equal(pluginConfigFieldId('builtin:workflow', 'limit'), 'helmx-plugin-config-builtin:workflow-limit')
  const schema = { type: 'string', label: { 'zh-CN': '上限', en: 'Limit' } } as never
  assert.equal(resolveConfigFieldTitle(schema, 'limit', 'zh-CN'), '上限')
  assert.equal(resolveConfigFieldTitle(schema, 'limit', 'en'), 'Limit')
  assert.equal(resolveConfigFieldTitle({ type: 'string' } as never, 'limit', 'en'), 'limit')
})
