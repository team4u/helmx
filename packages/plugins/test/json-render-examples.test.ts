/**
 * generative-ui 技能与 JSON Render 文档示例的真实校验器契约测试：
 * `SKILL.md`、`references/*.md` 与 `docs/plugins/json-render.md` 中每个 ```ui 块都必须通过
 * `validateSpec`（与 Web 渲染 / `validate_spec` 动作同一份校验器），且文档覆盖全部已注册组件。
 * 引用了 `helmx:action` 的示例另经**真实 Hub 动作目录**校验（零 mock）：动作必须已注册、非 internal，
 * 根 `refresh` 指向的动作必须由服务端声明 `readOnly: true`。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath } from 'node:url'
import { SPEC_ACTION_TYPES, SPEC_COMPONENT_NAMES, SPEC_FORMATS, SPEC_LIMITS, validateSpec } from '../src/json-render/spec-contract.js'
import { injectContractReference, renderContractReferenceSection } from '../src/json-render/skill-contract-gen.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string): string => readFileSync(resolve(here, '../../..', rel), 'utf8')

const SKILL_DIR = 'packages/plugins/src/json-render/skill'
const DOC_SOURCES: ReadonlyArray<{ label: string; rel: string }> = [
  { label: 'SKILL.md', rel: `${SKILL_DIR}/SKILL.md` },
  { label: 'references/components.md', rel: `${SKILL_DIR}/references/components.md` },
  { label: 'references/state-and-actions.md', rel: `${SKILL_DIR}/references/state-and-actions.md` },
  { label: 'references/examples.md', rel: `${SKILL_DIR}/references/examples.md` },
  { label: 'references/primitives.md', rel: `${SKILL_DIR}/references/primitives.md` },
  { label: 'references/actions.md', rel: `${SKILL_DIR}/references/actions.md` },
  { label: 'docs/plugins/json-render.md', rel: 'docs/plugins/json-render.md' },
]


interface UiBlock { label: string; index: number; text: string; spec: unknown }

const UI_BLOCK_RE = /```ui\r?\n([\s\S]*?)```/g

function extractUiBlocks(label: string, markdown: string): UiBlock[] {
  const out: UiBlock[] = []
  for (const match of markdown.matchAll(UI_BLOCK_RE)) {
    const text = match[1]!
    out.push({ label, index: out.length + 1, text, spec: JSON.parse(text) })
  }
  return out
}

const allBlocks: UiBlock[] = DOC_SOURCES.flatMap(({ label, rel }) => extractUiBlocks(label, read(rel)))

test('文档与技能中存在可校验的 ```ui 示例块', () => {
  assert.ok(allBlocks.length >= 10, `expected at least 10 ui example blocks, got ${allBlocks.length}`)
})

// 纯校验器不知道运行时动作目录：`path_not_found`（动作未注册）由下方真实目录用例负责，这里只看结构诊断。
const STRUCTURAL = (issue: { code: string }): boolean => issue.code !== 'path_not_found'

test('每个 ```ui 示例都通过真实 validateSpec（零 error 级诊断）', () => {
  const failures: string[] = []
  for (const block of allBlocks) {
    const result = validateSpec(block.spec)
    const errors = result.issues.filter((issue) => issue.severity === 'error' && STRUCTURAL(issue))
    if (!result.ok || errors.length > 0) {
      failures.push(`${block.label} #${block.index}: ${errors.map((e) => `${e.code}@${e.path || '/'} ${e.message}`).join('; ')}`)
    }
  }
  assert.deepEqual(failures, [], `examples must validate:\n${failures.join('\n')}`)
})

test('示例中的 ```ui 块 JSON 可解析且非警告级诊断为零', () => {
  // JSON.parse 已在提取阶段执行；这里保证 warning 也为零，避免文档示例带着「未知属性」类提示。
  const warnings: string[] = []
  for (const block of allBlocks) {
    const result = validateSpec(block.spec)
    for (const issue of result.issues.filter((i) => i.severity === 'warning' && STRUCTURAL(i))) {
      warnings.push(`${block.label} #${block.index}: ${issue.code}@${issue.path || '/'} ${issue.message}`)
    }
  }
  assert.deepEqual(warnings, [], `examples must not carry warnings:\n${warnings.join('\n')}`)
})

test('示例集合覆盖全部已注册的聊天可用组件（Slot 仅插件视图可用，无聊天示例）', () => {
  // Slot 依赖插件宿主（ctx.ui.slot 贡献），聊天 ui 块无宿主只能渲染 Callout，因此不设聊天示例；components.md 已写明。
  const CHAT_ONLY_EXEMPT = new Set(['Slot'])
  const used = new Set<string>()
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) visit(item); return }
    const rec = node as Record<string, unknown>
    const name = rec['component'] ?? rec['type']
    if (typeof name === 'string') used.add(name)
    for (const value of Object.values(rec)) visit(value)
  }
  for (const block of allBlocks) visit(block.spec)
  const missing = SPEC_COMPONENT_NAMES.filter((name) => !used.has(name) && !CHAT_ONLY_EXEMPT.has(name))
  assert.deepEqual(missing, [], `registered components without any documented example: ${missing.join(', ')}`)
})

test('components.md 自动生成契约段与 spec-contract.ts 单真源零漂移', () => {
  const components = read(`${SKILL_DIR}/references/components.md`)
  assert.equal(
    components,
    injectContractReference(components),
    'references/components.md generated contract block is out of sync with spec-contract.ts; regenerate via injectContractReference()',
  )
  const generated = renderContractReferenceSection()
  for (const name of SPEC_COMPONENT_NAMES) assert.ok(generated.includes(`\`${name}\``), `generated block missing component ${name}`)
  for (const action of SPEC_ACTION_TYPES) assert.ok(generated.includes(`\`${action}\``), `generated block missing action ${action}`)
  for (const fmt of SPEC_FORMATS) assert.ok(generated.includes(fmt), `generated block missing format ${fmt}`)
  for (const [label, value] of [
    ['MAX_TABLE_ROWS', SPEC_LIMITS.maxTableRows],
    ['MAX_TABLE_COLUMNS', SPEC_LIMITS.maxTableColumns],
    ['MAX_CHART_POINTS', SPEC_LIMITS.maxChartPoints],
    ['MAX_CHART_SERIES', SPEC_LIMITS.maxChartSeries],
    ['MAX_FILTER_ENUM_VALUES', SPEC_LIMITS.maxFilterEnumValues],
  ] as const) {
    assert.match(components, new RegExp(`${label} = ${value}\\b`), `components.md must state ${label} = ${value}`)
  }
  const skill = read(`${SKILL_DIR}/SKILL.md`)
  assert.ok(!skill.includes('21 '), 'SKILL.md must not advertise the retired 21-primitive count')
  assert.ok(skill.includes('validate_spec'), 'SKILL.md must document validate_spec')
})

/** 收集示例中所有 `helmx:action` 引用（含根 `refresh`），形如 `pluginId:actionId`。 */
function collectActionRefs(spec: unknown): Array<{ qualified: string; viaRefresh: boolean }> {
  const out: Array<{ qualified: string; viaRefresh: boolean }> = []
  const visit = (node: unknown, viaRefresh = false): void => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) visit(item, false); return }
    const rec = node as Record<string, unknown>
    if (rec['type'] === 'helmx:action' && typeof rec['actionId'] === 'string') {
      const pluginId = typeof rec['pluginId'] === 'string' ? rec['pluginId'] : ''
      if (pluginId !== '') out.push({ qualified: `${pluginId}:${rec['actionId']}`, viaRefresh })
    }
    for (const [key, value] of Object.entries(rec)) visit(value, key === 'refresh')
  }
  visit(spec)
  return out
}

test('示例引用的 helmx:action 全部存在于真实动作目录，根 refresh 指向的动作由服务端声明 readOnly', async (t) => {
  const app = await openHelmxApp({ t, prefix: 'helmx-jr-examples-' })
  const manifests = app.kernel.plugins.listActions()
  const known = new Set(manifests.map((m) => `${m.pluginId}:${m.id}`))
  const forbidden = new Set(manifests.filter((m) => m.visibility === 'internal').map((m) => `${m.pluginId}:${m.id}`))
  const readOnly = new Set(manifests.filter((m) => m.readOnly === true).map((m) => `${m.pluginId}:${m.id}`))

  const problems: string[] = []
  let referenced = 0
  for (const block of allBlocks) {
    // 与 validate_spec 动作 handler 相同的目录来源，保证示例在真实运行时也零 issue。
    const result = validateSpec(block.spec, { knownActions: known, forbiddenActions: forbidden })
    for (const issue of result.issues) problems.push(`${block.label} #${block.index}: ${issue.code}@${issue.path || '/'} ${issue.message}`)
    for (const ref of collectActionRefs(block.spec)) {
      referenced += 1
      if (!known.has(ref.qualified)) problems.push(`${block.label} #${block.index}: ${ref.qualified} is not registered`)
      if (ref.viaRefresh && !readOnly.has(ref.qualified)) problems.push(`${block.label} #${block.index}: refresh target ${ref.qualified} is not declared readOnly`)
    }
  }
  assert.ok(referenced >= 2, `examples must reference real actions, got ${referenced}`)
  assert.deepEqual(problems, [], `examples must validate against the live action catalog:\n${problems.join('\n')}`)
})
