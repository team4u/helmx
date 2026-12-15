/**
 * generative-ui 技能与 JSON Render 文档示例的真实校验器契约测试：
 * `SKILL.md`、`references/*.md` 与 `docs/plugins/json-render.md` 中每个 ```ui 块都必须通过
 * `validateSpec`（与 Web 渲染 / `validate_spec` 动作同一份校验器），且文档覆盖全部已注册组件。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath } from 'node:url'

/**
 * 校验契约模块由 @schema 独占维护（`json-render/spec-contract.ts`，与 `validate_spec` 动作同源）。
 * 该提交尚未合入本分支时整个文件显式 skip（带理由），合入后自动生效；届时把此处的动态 import 换成静态 import。
 */
interface SpecIssue { path: string; code: string; message: string; severity: 'error' | 'warning' }
interface SpecContract {
  validateSpec(spec: unknown, options?: { knownActions?: ReadonlySet<string> }): { ok: boolean; issues: SpecIssue[] }
  SPEC_COMPONENT_NAMES: readonly string[]
  SPEC_LIMITS: { maxTableRows: number; maxTableColumns: number; maxChartPoints: number; maxChartSeries: number }
}
const SPEC_CONTRACT_MODULE = '../src/json-render/spec-contract.js'
const loadContract = async (): Promise<SpecContract | null> => {
  try {
    return (await import(/* @vite-ignore */ SPEC_CONTRACT_MODULE)) as SpecContract
  } catch {
    return null
  }
}
const contract: SpecContract | null = await loadContract()
const SKIP_REASON = 'json-render/spec-contract.ts (validate_spec 校验契约) 尚未合入本分支'
const requireContract = (t: { skip: (reason: string) => void }): SpecContract => {
  if (contract === null) t.skip(SKIP_REASON)
  return contract as SpecContract
}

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

/** 示例里引用的插件动作（`builtin:nodes.list` 为文档示例占位）；校验器需能识别它们才不会误报 `invalid_action`。 */
const KNOWN_ACTIONS = new Set(['builtin:nodes.list'])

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

test('文档与技能中存在可校验的 ```ui 示例块', (t) => {
  requireContract(t)
  assert.ok(allBlocks.length >= 10, `expected at least 10 ui example blocks, got ${allBlocks.length}`)
})

test('每个 ```ui 示例都通过真实 validateSpec（零 error 级诊断）', (t) => {
  const { validateSpec } = requireContract(t)
  const failures: string[] = []
  for (const block of allBlocks) {
    const result = validateSpec(block.spec, { knownActions: KNOWN_ACTIONS })
    const errors = result.issues.filter((issue) => issue.severity === 'error')
    if (!result.ok || errors.length > 0) {
      failures.push(`${block.label} #${block.index}: ${errors.map((e) => `${e.code}@${e.path || '/'} ${e.message}`).join('; ')}`)
    }
  }
  assert.deepEqual(failures, [], `examples must validate:\n${failures.join('\n')}`)
})

test('示例中的 ```ui 块 JSON 可解析且非警告级诊断为零', (t) => {
  const { validateSpec } = requireContract(t)
  // JSON.parse 已在提取阶段执行；这里保证 warning 也为零，避免文档示例带着「未知属性」类提示。
  const warnings: string[] = []
  for (const block of allBlocks) {
    const result = validateSpec(block.spec, { knownActions: KNOWN_ACTIONS })
    for (const issue of result.issues.filter((i) => i.severity === 'warning')) {
      warnings.push(`${block.label} #${block.index}: ${issue.code}@${issue.path || '/'} ${issue.message}`)
    }
  }
  assert.deepEqual(warnings, [], `examples must not carry warnings:\n${warnings.join('\n')}`)
})

test('示例集合覆盖全部已注册组件', (t) => {
  const { SPEC_COMPONENT_NAMES } = requireContract(t)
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
  const missing = SPEC_COMPONENT_NAMES.filter((name) => !used.has(name))
  assert.deepEqual(missing, [], `registered components without any documented example: ${missing.join(', ')}`)
})

test('components.md 写明的限额与校验器常量一致', (t) => {
  const { SPEC_LIMITS } = requireContract(t)
  const components = read(`${SKILL_DIR}/references/components.md`)
  for (const [label, value] of [
    ['MAX_TABLE_ROWS', SPEC_LIMITS.maxTableRows],
    ['MAX_TABLE_COLUMNS', SPEC_LIMITS.maxTableColumns],
    ['MAX_CHART_POINTS', SPEC_LIMITS.maxChartPoints],
    ['MAX_CHART_SERIES', SPEC_LIMITS.maxChartSeries],
    ['MAX_FILTER_ENUM_VALUES', 50],
  ] as const) {
    assert.match(components, new RegExp(`${label} = ${value}\\b`), `components.md must state ${label} = ${value}`)
  }
  const skill = read(`${SKILL_DIR}/SKILL.md`)
  assert.ok(!skill.includes('21 '), 'SKILL.md must not advertise the retired 21-primitive count')
  assert.ok(skill.includes('validate_spec'), 'SKILL.md must document validate_spec')
})
