/**
 * 插件详情抽屉与配置表单纯模型契约测试。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginSummary } from '@helmx/protocol'
import { buildSchemaFormInitialState, extractSchemaFormFields } from '@helmx/plugin-client/pure'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions, type HelmxStoreValue } from '../src/lib/types.js'
import {
  buildPluginConfigPatch, buildResetFieldPayload, canResetPluginConfigField, configPathValue,
  pluginConfigAnchor, pluginConfigSource, updatePluginConfigDraft,
} from '../src/plugins/plugin-detail/plugin-config-form-model.js'
import { analyzePluginExposure, evaluatePluginReadinessChecks } from '../src/plugins/plugin-detail/plugin-security-model.js'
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

test('插件配置只提交改过的叶子，数组和字典整体替换，重置保留原始嵌套键', () => {
  const config: PluginConfigResponse = {
    schema: {
      type: 'object', additionalProperties: false,
      properties: {
        'connection/proxy': {
          type: 'object', additionalProperties: false, required: ['host'], properties: {
            host: { type: 'string' },
            'max~tries': { type: 'integer', default: 3, minimum: 1, 'x-helmx': { title: { en: 'Retries', 'zh-CN': '重试' } } },
            enabled: { type: 'boolean', default: true },
            servers: {
              type: 'array', items: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: { type: 'string' }, port: { type: 'integer' } } },
            },
            weights: { type: 'object', additionalProperties: { type: 'number' } },
          },
        },
        token: { type: 'string', 'x-helmx': { secret: true } },
        optional: { type: 'object', additionalProperties: false, properties: { owner: { type: 'string' }, secure: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } } },
        tags: { type: 'array', items: { type: 'string' }, default: ['blue'] },
      },
    },
    values: {
      'connection/proxy': { host: 'example.com', 'max~tries': 5, enabled: true, servers: [{ address: 'one', port: 80 }, { address: 'two', port: 443 }], weights: { a: 1, b: 2 } },
      token: '******', tags: ['blue'],
    },
    sources: {
      'connection/proxy': { host: 'configured', 'max~tries': 'configured', enabled: 'default', servers: 'configured', weights: 'configured' },
      token: 'configured', tags: 'default',
    },
  }
  const { fields } = extractSchemaFormFields(config.schema, { locale: 'zh-CN', allowSecrets: true })
  const baseline = buildSchemaFormInitialState(fields, config.values).values
  const diff = (draft: typeof baseline) => buildPluginConfigPatch(fields, draft, baseline, config, 'en', enT)
  const connection = fields.find((field) => field.key === 'connection/proxy')!
  const retries = connection.fields!.find((field) => field.key === 'max~tries')!
  const host = connection.fields!.find((field) => field.key === 'host')!
  const retryPath = [connection.key, retries.key]

  assert.equal(retries.label, '重试')
  assert.equal(baseline.token, '')
  assert.equal(pluginConfigSource(configPathValue(config.sources, [connection.key])), 'configured')
  assert.equal(canResetPluginConfigField(host, 'configured', 'example.com'), false)
  assert.equal(canResetPluginConfigField(retries, 'configured', 5), true)
  assert.equal(canResetPluginConfigField(retries, 'default', 3), false)
  assert.equal(pluginConfigAnchor('test:config', retryPath), 'config:test:config/connection~1proxy/max~0tries')
  assert.deepEqual(buildResetFieldPayload(retryPath), { 'connection/proxy': { 'max~tries': null } })
  assert.deepEqual(diff(baseline).payload, {})
  const added = buildSchemaFormInitialState(fields, { ...config.values, optional: { owner: 'team' } }).values
  assert.deepEqual(diff(added).payload, { optional: { owner: 'team' } })
  assert.deepEqual(diff(updatePluginConfigDraft(baseline, retryPath, '05')).payload, {})
  assert.deepEqual(diff(updatePluginConfigDraft(baseline, retryPath, '3')).payload, { 'connection/proxy': { 'max~tries': 3 } })
  assert.ok(diff(updatePluginConfigDraft(baseline, retryPath, '0')).fieldErrors['/connection~1proxy/max~0tries'])
  assert.deepEqual(diff(updatePluginConfigDraft(baseline, [connection.key], undefined)).payload, { 'connection/proxy': null })

  const replacements = buildSchemaFormInitialState(fields, {
    'connection/proxy': { ...config.values['connection/proxy'] as Record<string, unknown>, servers: [{ address: 'one', port: 8080 }], weights: { b: 2, c: 3 } },
    tags: [' blue '],
  }).values
  assert.deepEqual(diff({ ...replacements, token: '  ******  ' }).payload, {
    'connection/proxy': { servers: [{ address: 'one', port: 8080 }], weights: { b: 2, c: 3 } },
  })
  assert.deepEqual(diff({ ...baseline, token: '  replacement-token  ' }).payload, { token: 'replacement-token' })
  assert.deepEqual(diff({ ...baseline, token: '   ' }).payload, {})

  const invalidReplacement = buildSchemaFormInitialState(fields, {
    ...config.values, 'connection/proxy': { ...config.values['connection/proxy'] as Record<string, unknown>, servers: [{ port: 80 }] },
  }).values
  assert.ok(diff(invalidReplacement).fieldErrors['/connection~1proxy/servers/0/address'])
})

test('安全投影读取 JSON Schema 凭据和嵌套配置引用', () => {
  const config: PluginConfigResponse = {
    schema: {
      type: 'object', additionalProperties: false, required: ['token'], properties: {
        token: { type: 'string', 'x-helmx': { secret: true } },
        remote: {
          type: 'object', title: 'Remote', additionalProperties: false, required: ['owner'], properties: {
            node: { type: 'string', title: 'Node', format: 'node' },
            owner: { type: 'string', title: 'Owner', format: 'profile' },
          },
        },
      },
    },
    values: { token: '******', remote: { node: 'missing-node' } },
    sources: { token: 'configured', remote: { node: 'configured', owner: 'unset' } },
  }
  const plugin = makePlugin()
  const exposure = analyzePluginExposure(plugin, null, config)
  assert.deepEqual([exposure.secretCount, exposure.configuredSecretCount], [1, 1])
  const readiness = evaluatePluginReadinessChecks({ plugin, allPlugins: [plugin], manifest: null, config, nodes: [], profiles: [], models: [], locale: 'en', t: enT })
  assert.match(readiness.find((check) => check.id === 'required-config')!.detail!, /Remote \/ Owner/)
  assert.match(readiness.find((check) => check.id === 'references')!.detail!, /Remote \/ Node:.*missing-node/)
})
