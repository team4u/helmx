import assert from 'node:assert/strict'
import { test } from 'vitest'
import { evaluateSpecValue, parseExpressionSegments, type EvalScope } from '../src/json-render/client/evaluator.js'
import { resolveActionDescriptor, resolveActionList, resolveComponentProps } from '../src/json-render/client/prop-resolver.js'

const sampleScope: EvalScope = {
  $docs: {
    index: {
      routerConversationId: 2,
      watchdogConversationId: 3,
      workers: [
        { conversationId: 12, profileId: 'coder' },
        { conversationId: 15, profileId: 'researcher' },
      ],
    },
    routing: {
      routerMode: true,
    },
    subscriptions: {
      subscriptions: [{ threadKey: 'pr:101', workerConversationId: 12 }],
    },
    'recall-graph': {
      nodes: [{ id: 'n1', conversationId: 12, profileId: 'coder', outcome: 'completed', summary: '完成修复' }],
    },
  },
  $row: {
    conversationId: 12,
    profileId: 'coder',
  },
  $data: {
    entry: {
      data: {
        meta: {
          workerId: 12,
          summary: '修复已完成',
        },
      },
    },
  },
  $value: false,
}

test('evaluator: 支持点路径、带连字符方括号路径与 JSON Pointer 三种语法', () => {
  assert.deepEqual(parseExpressionSegments('$docs.index.workers'), ['$docs', 'index', 'workers'])
  assert.deepEqual(parseExpressionSegments('$docs["recall-graph"].nodes'), ['$docs', 'recall-graph', 'nodes'])
  assert.deepEqual(parseExpressionSegments('/$docs/index/routerConversationId'), [
    '$docs',
    'index',
    'routerConversationId',
  ])
})

test('evaluator: 整串单表达式严格保持原始 JS 类型（Array / boolean / number）', () => {
  const workers = evaluateSpecValue('{$docs.index.workers}', sampleScope)
  assert.ok(Array.isArray(workers))
  assert.equal((workers as unknown[]).length, 2)

  const recallNodes = evaluateSpecValue('{$docs["recall-graph"].nodes}', sampleScope)
  assert.ok(Array.isArray(recallNodes))
  assert.equal((recallNodes as Array<{ summary: string }>)[0]?.summary, '完成修复')

  const routerMode = evaluateSpecValue('{$docs.routing.routerMode}', sampleScope)
  assert.strictEqual(routerMode, true)

  const pointerVal = evaluateSpecValue('/$docs/index/routerConversationId', sampleScope)
  assert.strictEqual(pointerVal, 2)

  const actionInput = evaluateSpecValue(
    { workerConversationId: '{$row.conversationId}', enabled: '{$value}' },
    sampleScope,
  )
  assert.deepEqual(actionInput, { workerConversationId: 12, enabled: false })
})

test('evaluator: 内嵌模板字符串执行插值拼接并支持 .length', () => {
  const statusText = evaluateSpecValue<string>(
    '活跃 Worker {$docs.index.workers.length} 个；事件订阅 {$docs.subscriptions.subscriptions.length} 条。',
    sampleScope,
  )
  assert.equal(statusText, '活跃 Worker 2 个；事件订阅 1 条。')

  const target = evaluateSpecValue<string>('conversation:{$row.conversationId}', sampleScope)
  assert.equal(target, 'conversation:12')

  const reportSummary = evaluateSpecValue<string>('{$data.entry.data.meta.summary}', sampleScope)
  assert.equal(reportSummary, '修复已完成')
})

test('prop-resolver: 按 SPEC_COMPONENTS 驱动 computed/expr 求值并保留延迟动作模板', () => {
  const scope: EvalScope = {
    $data: { budget: 100, spent: 35, title: 'Q4' },
    $state: { active: true },
  }
  const metric = resolveComponentProps('MetricCard', {
    label: 'Remaining {$data.title}',
    value: { op: 'sub', args: [{ $ref: '$data.budget' }, { $ref: '$data.spent' }] },
    tone: 'ok',
  }, scope)
  assert.equal(metric['label'], 'Remaining Q4')
  assert.equal(metric['value'], 65)
  assert.equal(metric['tone'], 'ok')

  const rawAction = { type: 'helmx:send', text: 'val={$value}' }
  const btn = resolveComponentProps('Button', {
    label: '{$data.title}',
    disabled: '{$state.active}',
    action: rawAction,
    visible: { op: 'eq', left: { $ref: '$state.active' }, right: true },
  }, scope)
  assert.equal(btn['label'], 'Q4')
  assert.equal(btn['disabled'], true)
  // 动作指令与 visible 条件必须原样透传，不能在渲染期提前破坏模板
  assert.strictEqual(btn['action'], rawAction)
  assert.deepEqual(btn['visible'], { op: 'eq', left: { $ref: '$state.active' }, right: true })
})

test('prop-resolver: resolveActionDescriptor / resolveActionList 统一 confirm、variant/tone 与 visible 过滤', () => {
  const scope: EvalScope = { $row: { name: 'api', dangerous: true } }
  const rowDesc = resolveActionDescriptor(
    { label: 'Drop {$row.name}', tone: 'err', confirm: 'Confirm drop {$row.name}?', action: { type: 'helmx:send', text: 'drop' } },
    scope,
    { fallbackLabel: 'Action', confirmFallbackTitle: 'Confirm', allowToneAlias: true },
  )
  assert.equal(rowDesc.label, 'Drop api')
  assert.equal(rowDesc.variant, 'danger')
  assert.deepEqual(rowDesc.confirm, { title: 'Confirm', description: 'Confirm drop api?' })
  assert.equal(rowDesc.visible, true)

  const list = resolveActionList(
    [
      { label: 'Keep', variant: 'primary', action: { type: 'helmx:send', text: 'keep' } },
      { label: 'Hidden', visible: false, action: { type: 'helmx:send', text: 'nope' } },
      { label: 'Danger', variant: 'danger', action: { type: 'helmx:send', text: 'del' } },
    ],
    scope,
    { fallbackLabel: 'Action', confirmFallbackTitle: 'Confirm' },
  )
  assert.equal(list.length, 2)
  assert.equal(list[0]?.label, 'Keep')
  assert.equal(list[0]?.confirm, undefined)
  assert.equal(list[1]?.label, 'Danger')
  assert.deepEqual(list[1]?.confirm, { title: 'Confirm' })
})
