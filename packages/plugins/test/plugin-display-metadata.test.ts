/**
 * 内置插件显示元数据 LocalizedText 契约测试：
 * - 定义层（PluginDefinition.name/description）、UI 扩展点（label/title/
 *   description）与 configSchema（x-helmx.title/description）必须声明为
 *   `{ en, 'zh-CN' }` 双语资源且各语文案非空（本地化铺开的登记不变量）；
 * - 注册期执行文案（action/tool 的 description、promptSnippet/
 *   promptGuidelines、cli.description 与 input/outputSchema 内全部
 *   description 机器描述）固定英文：类型为纯 string（不得变 LocalizedText）
 *   且不含中文字符；
 * - 采集方式：对 25 个内置插件工厂以全透传录制 ctx 执行 definePlugin，
 *   只读登记事实，不 mock 行为（getConfig 返回空对象触发缺省路径）。
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { parseNonEmptyLocalizedText, pluginConfigMetadata, pluginConfigProperties, type JsonSchema, type LocalizedText, type PluginActionSpec, type PluginToolSpec } from '@helmx/protocol'

import { BUILTIN_PLUGIN_FACTORIES } from '../../hub/src/builtin-plugins.js'
import { recordPlugin } from './helpers/plugin-registration.js'

const recordAllPlugins = () => Promise.all(BUILTIN_PLUGIN_FACTORIES.map(factory => recordPlugin(factory())))

/** 双语资源断言：必须是 { en, 'zh-CN' } 形态且两种语文案 trim 后非空。 */
function assertFullyLocalized(where: string, value: unknown): void {
  assert.ok(typeof value === 'object' && value !== null, `${where} 必须声明为 { en, 'zh-CN' } 双语资源（当前：${JSON.stringify(value)}）`)
  assert.notEqual(parseNonEmptyLocalizedText(value as LocalizedText), undefined, `${where} 必须通过 parseNonEmptyLocalizedText 边界校验`)
  const map = value as Record<string, unknown>
  for (const locale of ['en', 'zh-CN'] as const) {
    const text = map[locale]
    assert.ok(typeof text === 'string' && text.trim().length > 0, `${where} 缺少非空 ${locale} 文案`)
  }
}

const HAN = /[\u4e00-\u9fff]/

/** 深走 JSON Schema（input/outputSchema）：全部 description 机器描述固定英文。 */
function assertEnglishSchemaDescriptions(where: string, node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => assertEnglishSchemaDescriptions(`${where}[${i}]`, child))
    return
  }
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'description' && typeof value === 'string') {
      assert.equal(HAN.test(value), false, `${where}.description 执行文案必须固定英文（不得中文/不得 LocalizedText）`)
      continue
    }
    assertEnglishSchemaDescriptions(`${where}.${key}`, value)
  }
}

test('显示元数据：全部内置插件 name/description 与 UI/configSchema 文案为 en+zh-CN 双语资源', async () => {
  const registrations = await recordAllPlugins()
  assert.equal(registrations.length, 25, '内置插件工厂数量')
  assert.equal(new Set(registrations.map(r => r.definition.id)).size, registrations.length)
  for (const { definition, ui, configSchema } of registrations) {
    assertFullyLocalized(`${definition.id} definition.name`, definition.name)
    assertFullyLocalized(`${definition.id} definition.description`, definition.description)
    for (const { surface, spec } of ui) {
      const where = `${definition.id} ${surface}#${String(spec['id'])}`
      for (const field of ['label', 'title', 'description'] as const) {
        if (spec[field] !== undefined) assertFullyLocalized(`${where}.${field}`, spec[field])
      }
    }
    const assertConfigCopy = (schema: JsonSchema, prefix: string): void => {
      for (const [key, field] of Object.entries(pluginConfigProperties(schema) ?? {})) {
        const path = `${prefix}.${key}`
        const meta = pluginConfigMetadata(field)
        assertFullyLocalized(`${path}.title`, meta?.title)
        if (meta?.description !== undefined) assertFullyLocalized(`${path}.description`, meta.description)
        assertConfigCopy(field, path)
      }
    }
    for (const schema of configSchema) assertConfigCopy(schema, `${definition.id} config`)
  }
})

function assertExecutionCopy(where: string, spec: PluginActionSpec<unknown, unknown> | PluginToolSpec<unknown>) {
  assert.ok(typeof spec.description === 'string' && spec.description.length > 0, `${where}.description 必须是非空纯 string`)
  assert.equal(HAN.test(spec.description), false, `${where}.description 必须固定英文`)
  for (const field of ['promptSnippet', 'promptGuidelines'] as const) {
    const value = spec[field]
    if (value !== undefined) assert.equal(HAN.test(JSON.stringify(value)), false, `${where}.${field} 必须固定英文`)
  }
  assertEnglishSchemaDescriptions(`${where}.inputSchema`, spec.inputSchema)
}

test('执行文案：action/tool 注册描述固定英文纯 string（不本地化、无中文）', async () => {
  const registrations = await recordAllPlugins()
  for (const { definition, actions, tools } of registrations) {
    for (const action of actions) {
      const where = `${definition.id} action#${String(action.id)}`
      assertExecutionCopy(where, action)
      if (typeof action.exposeAsTool === 'object' && action.exposeAsTool !== null && action.exposeAsTool.description !== undefined) {
        const toolDesc = action.exposeAsTool.description
        assert.ok(typeof toolDesc === 'string' && toolDesc.length > 0, `${where} exposeAsTool.description 必须是非空纯 string`)
        assert.equal(HAN.test(toolDesc), false, `${where} exposeAsTool.description 必须固定英文`)
      }
      const cliDescription = action.cli?.description
      if (cliDescription !== undefined) {
        assert.ok(typeof cliDescription === 'string', `${where} cli.description 必须是纯 string`)
        assert.equal(HAN.test(cliDescription as string), false, `${where} cli.description 必须固定英文`)
      }
      assertEnglishSchemaDescriptions(`${where}.outputSchema`, action.outputSchema)
    }
    for (const tool of tools) assertExecutionCopy(`${definition.id} tool#${tool.name}`, tool)
  }
})
