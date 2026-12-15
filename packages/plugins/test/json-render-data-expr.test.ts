/**
 * @json-render 声明式数据表达式测试（data-expr）：作用域读取、比较/算术/缺省回退、筛选聚合与资源上限。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ExprError, MAX_AGGREGATE_ROWS, MAX_EXPR_DEPTH, MAX_EXPR_NODES,
  applyFilterExpr, evaluateComputedValue, evaluateCondition, evalAggregate, evalArith, filterRows,
  looseEquals, readRowField, summarizeColumn,
} from '../src/json-render/client/data-expr.js'
import { evaluateSpecValue, isSafeStateKey, SCOPE_ROOTS, type EvalScope } from '../src/json-render/client/evaluator.js'
import {
  ARITH_OPS, COMPARE_OPS, MAX_EXPR_DEPTH as CONTRACT_DEPTH, MAX_EXPR_NODES as CONTRACT_NODES, NUMERIC_VALUE_FORMATS, SPEC_VALUE_FORMATS,
  isAggregateOp, isArithOp, isCompareOp, isExportFormat, isSafeStateKey as contractIsSafeStateKey, isScopeRoot, isSpecValueFormat,
} from '../src/json-render/client/data-contract.js'

const scope: EvalScope = {
  $data: {
    budget: 10_000,
    spent: 7_250.5,
    currency: 'USD',
    owner: { name: 'Ada', team: 'core' },
    tags: ['a', 'b'],
    emptyList: [] as unknown[],
    rows: [
      { id: 1, name: 'alpha', status: 'done', amount: 120, day: '2024-05-01' },
      { id: 2, name: 'beta', status: 'pending', amount: 40, day: '2024-05-02' },
      { id: 3, name: 'gamma', status: 'done', amount: '300', day: '2024-05-03' },
      { id: 4, name: 'delta', status: 'failed', amount: null, day: '2024-05-04' },
    ],
  },
  $state: { filterStatus: 'done', page: 2, query: '', budgetInput: '5000' },
  $result: { refresh: { total: 3, ok: true } },
  $row: { id: 2, name: 'beta', status: 'pending', amount: 40 },
  $selection: { keys: [1, 3], rows: [{ id: 1, amount: 120 }, { id: 3, amount: 300 }] },
  $rows: [{ id: 1, amount: 120 }, { id: 3, amount: 300 }],
  $filter: { search: 'al', column: { status: ['done'] }, external: { field: 'owner', value: 'Ada' } },
}

test('data-expr: $state/$result/$data 作用域读取、$ref 校验与原型链阻断', () => {
  assert.equal(evaluateComputedValue({ $ref: '$state.page' }, scope), 2)
  assert.equal(evaluateComputedValue({ $ref: '$result.refresh.total' }, scope), 3)
  assert.equal(evaluateComputedValue({ $ref: '$data.owner.name' }, scope), 'Ada')
  assert.equal(evaluateComputedValue({ $ref: '$data.missing' }, scope), undefined)
  // 非 $ 开头的 $ref 显式报错，不会误读为字面量
  assert.throws(() => evaluateComputedValue({ $ref: 'constructor' }, scope), ExprError)
  assert.throws(() => evaluateComputedValue({ $ref: 'data.budget' }, scope), ExprError)
  // 原型链逃逸被阻断（作用域根与对象层均仅读自身属性）
  for (const expr of ['{$state.__proto__}', '{$state.constructor}', '{$state.constructor.name}', '{$data.__proto__.polluted}', '{$toString}']) {
    assert.equal(evaluateSpecValue(expr, scope), undefined, expr)
  }
  assert.equal(evaluateSpecValue('{$data.constructor}', { ...scope, $data: { constructor: 'own-value' } }), 'own-value')
  assert.equal(isSafeStateKey('filterStatus'), true)
  assert.equal(isSafeStateKey('_x-1'), true)
  assert.equal(isSafeStateKey('1abc'), false)
  assert.equal(isSafeStateKey('__proto__'), false)
  assert.equal(isSafeStateKey('constructor'), false)
  assert.equal(isSafeStateKey('prototype'), false)
  assert.equal(isSafeStateKey('a'.repeat(65)), false)
  assert.ok(SCOPE_ROOTS.includes('$state') && SCOPE_ROOTS.includes('$result'))
  // Table 批量/筛选与图表选择注入的作用域根均可经 $ref 读取
  for (const root of ['$selection', '$rows', '$filter', '$category', '$series', '$item']) assert.ok((SCOPE_ROOTS as readonly string[]).includes(root), root)
  assert.equal(isScopeRoot('$selection'), true)
  assert.equal(isScopeRoot('$nope'), false)
  assert.equal(evaluateComputedValue({ $ref: '$selection.keys.length' }, scope), 2)
  assert.equal(evaluateComputedValue({ $ref: '$rows[1].amount' }, scope), 300)
  assert.equal(evaluateComputedValue({ $ref: '$filter.external.value' }, scope), 'Ada')
  assert.equal(evaluateComputedValue({ data: { $ref: '$rows' }, op: 'sum', field: 'amount' }, scope), 420)
  assert.equal(evaluateCondition({ op: 'notEmpty', left: { $ref: '$selection.keys' } }, scope), true)
  assert.equal(evaluateCondition('$selection.keys', scope), true)
})

test('data-contract: 纯模块零依赖、枚举/上限单一真源且与 data-expr/data-format 再导出一致', async () => {
  // 纯模块不得引入 @helmx/ui（其根会拉起 React），服务端 validate_spec 可直接 import
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/json-render/client/data-contract.ts', import.meta.url), 'utf8'))
  assert.equal(/from\s+['"]@helmx\/ui['"]/.test(src), false)
  assert.equal(/^import\s/m.test(src), false)
  assert.deepEqual([...SPEC_VALUE_FORMATS], ['text', 'number', 'integer', 'currency', 'percent', 'date', 'datetime', 'bytes', 'duration', 'compact'])
  assert.equal(isSpecValueFormat('datetime'), true)
  assert.equal(isSpecValueFormat('javascript'), false)
  assert.deepEqual([...NUMERIC_VALUE_FORMATS].sort(), ['bytes', 'compact', 'currency', 'duration', 'integer', 'number', 'percent'])
  assert.deepEqual([...COMPARE_OPS].length, 11)
  assert.deepEqual([...ARITH_OPS].length, 10)
  assert.equal(isCompareOp('gte'), true)
  assert.equal(isArithOp('clamp'), true)
  assert.equal(isAggregateOp('avg'), true)
  assert.equal(isAggregateOp('median'), false)
  assert.equal(isExportFormat('markdown'), true)
  assert.equal(isExportFormat('xlsx'), false)
  assert.equal(CONTRACT_DEPTH, MAX_EXPR_DEPTH)
  assert.equal(CONTRACT_NODES, MAX_EXPR_NODES)
  assert.equal(contractIsSafeStateKey('ok_key-1'), true)
  assert.equal(contractIsSafeStateKey('__proto__'), false)
})

test('data-expr: 比较运算（等值/大小/in/contains/isEmpty）与 and/or/not 组合', () => {
  const c = (expr: unknown) => evaluateCondition(expr as never, scope)
  // looseEquals：数字与数字字符串等值，空值字符串占位不当数字
  assert.equal(c({ op: 'eq', left: { $ref: '$state.filterStatus' }, right: 'done' }), true)
  assert.equal(c({ op: 'ne', left: { $ref: '$state.filterStatus' }, right: 'pending' }), true)
  assert.equal(c({ op: 'eq', left: 3, right: '3' }), true)
  assert.equal(c({ op: 'eq', left: true, right: 1 }), false)
  assert.equal(c({ op: 'eq', left: null, right: 0 }), false)
  assert.equal(c({ op: 'eq', left: '—', right: 0 }), false)
  // 大小比较：数值与 ISO 日期
  assert.equal(c({ op: 'gt', left: { $ref: '$data.spent' }, right: 5000 }), true)
  assert.equal(c({ op: 'lte', left: { $ref: '$data.spent' }, right: 7250.5 }), true)
  assert.equal(c({ op: 'lt', left: '2024-05-01', right: '2024-05-02' }), true)
  assert.equal(c({ op: 'gte', left: 'b', right: 'a' }), true)
  // 无法排序的操作数显式报错而不是静默 false
  assert.throws(() => c({ op: 'gt', left: { $ref: '$data.owner' }, right: 1 }), ExprError)
  // in / notIn / contains
  assert.equal(c({ op: 'in', left: { $ref: '$state.filterStatus' }, right: ['done', 'failed'] }), true)
  assert.equal(c({ op: 'notIn', left: 'pending', right: ['done', 'failed'] }), true)
  assert.throws(() => c({ op: 'in', left: 'x', right: 'done' }), ExprError)
  assert.equal(c({ op: 'contains', left: { $ref: '$data.tags' }, right: 'b' }), true)
  assert.equal(c({ op: 'contains', left: 'hello world', right: 'world' }), true)
  assert.equal(c({ op: 'contains', left: { $ref: '$data.owner' }, right: 'team' }), true)
  assert.equal(c({ op: 'contains', left: 42, right: 4 }), false)
  // isEmpty / notEmpty：字符串、数组、对象、null 语义一致
  assert.equal(c({ op: 'isEmpty', left: { $ref: '$state.query' } }), true)
  assert.equal(c({ op: 'isEmpty', left: { $ref: '$data.emptyList' } }), true)
  assert.equal(c({ op: 'isEmpty', left: { $ref: '$data.missing' } }), true)
  assert.equal(c({ op: 'isEmpty', left: { $ref: '$data.owner' } }), false)
  assert.equal(c({ op: 'notEmpty', left: { $ref: '$data.tags' } }), true)
  assert.equal(c({ op: 'eq', left: 'a', right: 'a', not: true }), false)
  // 组合
  assert.equal(c({ and: [{ op: 'eq', left: { $ref: '$state.filterStatus' }, right: 'done' }, { op: 'notEmpty', left: { $ref: '$data.tags' } }] }), true)
  assert.equal(c({ or: [{ op: 'eq', left: 'x', right: 'y' }, { op: 'gt', left: { $ref: '$result.refresh.total' }, right: 2 }] }), true)
  assert.equal(c({ not: { op: 'isEmpty', left: { $ref: '$state.query' } } }), false)
  assert.equal(c({ not: { and: [true, false] } }), true)
  // 字符串/布尔简写
  assert.equal(c(true), true)
  assert.equal(c('$state.query'), false)
  assert.equal(c('$data.tags'), true)
  assert.equal(c('$result.refresh.ok'), true)
  assert.equal(c('$data.missing'), false)
  assert.equal(c(''), false)
  // 非法形态
  for (const bad of [{ and: 'x' }, { or: 1 }, { op: 'nope' }, 42, { foo: 1 }]) assert.throws(() => c(bad), ExprError)
})

test('data-expr: 算术（预算差额、钳制、舍入）与错误输入显式拒绝', () => {
  const a = (expr: unknown) => evalArith(expr as never, scope)
  // 预算差额 = 预算 - 已用，支持嵌套与 $ref
  assert.equal(a({ op: 'sub', args: [{ $ref: '$data.budget' }, { $ref: '$data.spent' }] }), 2749.5)
  assert.equal(a({ op: 'add', args: [1, 2, 3] }), 6)
  assert.equal(a({ op: 'mul', args: [2, { $ref: '$state.page' }] }), 4)
  assert.equal(a({ op: 'div', args: [{ $ref: '$data.budget' }, 4] }), 2500)
  assert.equal(a({ op: 'mod', args: [7, 4] }), 3)
  assert.equal(a({ op: 'min', args: [3, 1, 2] }), 1)
  assert.equal(a({ op: 'max', args: [{ $ref: '$data.budget' }, 1] }), 10_000)
  assert.equal(a({ op: 'clamp', args: [120, 0, 100] }), 100)
  assert.equal(a({ op: 'clamp', args: [-5, 0, 100] }), 0)
  assert.equal(a({ op: 'abs', args: [-3] }), 3)
  assert.equal(a({ op: 'round', args: [3.14159, 2] }), 3.14)
  assert.equal(a({ op: 'round', args: [3.6] }), 4)
  // 嵌套算术：(预算 - 已用) / 预算
  const ratio = a({ op: 'div', args: [{ op: 'sub', args: [{ $ref: '$data.budget' }, { $ref: '$data.spent' }] }, { $ref: '$data.budget' }] })
  assert.ok(Math.abs(ratio - 0.27495) < 1e-9)
  // 数字字符串可参与算术
  assert.equal(a({ op: 'add', args: [{ $ref: '$state.budgetInput' }, 1] }), 5001)
  // 显式错误
  assert.throws(() => a({ op: 'div', args: [1, 0] }), /division by zero/)
  assert.throws(() => a({ op: 'div', args: [1] }), /exactly 2/)
  assert.throws(() => a({ op: 'sub', args: [1] }), /at least 2/)
  assert.throws(() => a({ op: 'add', args: ['abc'] }), /not numeric/)
  assert.throws(() => a({ op: 'add', args: [{ $ref: '$data.owner' }] }), /not numeric/)
  assert.throws(() => a({ op: 'nope', args: [1] }), ExprError)
  assert.throws(() => a({ op: 'round', args: [] }), ExprError)
})

test('data-expr: 筛选与聚合 sum/avg/count/min/max、where 组合与空结果回退', () => {
  // filterRows + where（$row 作用域）
  const done = filterRows(scope.$data!['rows'], { op: 'eq', left: { $ref: '$row.status' }, right: 'done' }, scope)
  assert.deepEqual(done.map((r) => r['id']), [1, 3])
  // applyFilterExpr：select 投影 + limit
  const projected = applyFilterExpr({ data: { $ref: '$data.rows' }, where: { op: 'eq', left: { $ref: '$row.status' }, right: 'done' }, select: ['name', 'amount'], limit: 1 }, scope)
  assert.deepEqual(projected, [{ name: 'alpha', amount: 120 }])
  // 聚合：数字字符串参与，null 跳过
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'sum', field: 'amount' }, scope), 460)
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'avg', field: 'amount' }, scope), 460 / 3)
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'count' }, scope), 4)
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'count', where: { op: 'eq', left: { $ref: '$row.status' }, right: 'failed' } }, scope), 1)
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'min', field: 'amount' }, scope), 40)
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'max', field: 'amount', where: { op: 'eq', left: { $ref: '$row.status' }, right: 'pending' } }, scope), 40)
  // 空结果：默认 0，显式 empty 回退
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'sum', field: 'amount', where: { op: 'eq', left: { $ref: '$row.status' }, right: 'nope' } }, scope), 0)
  assert.equal(evalAggregate({ data: [], op: 'avg', field: 'amount', empty: '—' }, scope), '—')
  assert.equal(evalAggregate({ data: { $ref: '$data.rows' }, op: 'sum', field: 'amount', where: { op: 'eq', left: { $ref: '$row.status' }, right: 'failed' }, empty: 0 }, scope), 0)
  // 错误输入
  assert.throws(() => evalAggregate({ data: 'not-array', op: 'sum', field: 'x' }, scope), /must resolve to an array/)
  assert.throws(() => evalAggregate({ data: [{ a: 1 }, 'scalar'], op: 'sum', field: 'a' }, scope), /must be objects/)
  assert.throws(() => evalAggregate({ data: [], op: 'sum' }, scope), /requires a numeric "field"/)
  assert.throws(() => evalAggregate({ data: [], op: 'sum', field: '' }, scope), ExprError)
  // 字面量数组也可作为 data
  assert.equal(evalAggregate({ data: [{ v: 1 }, { v: 2 }, { v: 3 }], op: 'sum', field: 'v' }, scope), 6)
  // summarizeColumn 一次得到全部统计
  assert.deepEqual(summarizeColumn(scope.$data!['rows'] as Array<Record<string, unknown>>, 'amount'), { count: 3, sum: 460, avg: 460 / 3, min: 40, max: 300 })
  assert.deepEqual(summarizeColumn([], 'amount'), { count: 0, sum: 0, avg: null, min: null, max: null })
  // readRowField 安全路径
  assert.equal(readRowField({ a: { b: [10, 20] } }, 'a.b.1'), 20)
  assert.equal(readRowField({ a: [1, 2] }, 'a.length'), 2)
  assert.equal(readRowField({ a: 1 }, 'constructor'), undefined)
  assert.equal(readRowField({ a: 1 }, 'a.__proto__'), undefined)
  assert.equal(readRowField({ a: 1 }, ''), undefined)
  assert.equal(looseEquals('3', 3), true)
})

test('data-expr: 缺省回退 {value, default} 与 evaluateComputedValue 的类型路由', () => {
  // 缺省回退：missing/null 使用 default，0/false/'' 是真实值不回退
  assert.equal(evaluateComputedValue({ value: { $ref: '$data.missing' }, default: 'fallback' }, scope), 'fallback')
  assert.equal(evaluateComputedValue({ value: { $ref: '$state.query' }, default: 'fallback' }, scope), '')
  assert.equal(evaluateComputedValue({ value: { $ref: '$data.missing' }, default: { $ref: '$data.currency' } }, scope), 'USD')
  assert.equal(evaluateComputedValue({ value: { $ref: '$data.missing' }, default: { op: 'add', args: [1, 2] } }, scope), 3)
  assert.equal(evaluateComputedValue({ value: null, default: 'fb' }, scope), 'fb')
  assert.equal(evaluateComputedValue({ value: 0, default: 'fb' }, scope), 0)
  assert.equal(evaluateComputedValue({ value: false, default: 'fb' }, scope), false)
  // 普通值/路径字符串/对象透传到原求值器（向后兼容）
  assert.equal(evaluateComputedValue('{$data.budget}', scope), 10_000)
  assert.equal(evaluateComputedValue('plain', scope), 'plain')
  assert.deepEqual(evaluateComputedValue({ a: '{$data.currency}', b: 2 }, scope), { a: 'USD', b: 2 })
  assert.deepEqual(evaluateComputedValue(['{$data.currency}'], scope), ['USD'])
  assert.equal(evaluateComputedValue(undefined, scope), undefined)
  assert.equal(evaluateComputedValue(42, scope), 42)
  // 算术 / 聚合 / 筛选 对象在顶层直接可用
  assert.equal(evaluateComputedValue({ op: 'sub', args: [{ $ref: '$data.budget' }, { $ref: '$data.spent' }] }, scope), 2749.5)
  assert.equal(evaluateComputedValue({ data: { $ref: '$data.rows' }, op: 'count' }, scope), 4)
  assert.deepEqual(evaluateComputedValue({ data: { $ref: '$data.rows' }, where: { op: 'eq', left: { $ref: '$row.id' }, right: 1 }, select: ['name'] }, scope), [{ name: 'alpha' }])
  // 计算识别是 opt-in 且形状严格：普通对象恰好带 op/value/default 字段时保持原义透传
  const plainOp = { op: 'rotate', args: [90] }
  assert.deepEqual(evaluateComputedValue(plainOp, scope), plainOp)
  const plainArgs = { op: 'add', args: 'not-an-array' }
  assert.deepEqual(evaluateComputedValue(plainArgs, scope), plainArgs)
  const plainDefault = { value: 1, default: 2, unit: 'ms' }
  assert.deepEqual(evaluateComputedValue(plainDefault, scope), plainDefault)
  const plainDefaultOnly = { default: 'x' }
  assert.deepEqual(evaluateComputedValue(plainDefaultOnly, scope), plainDefaultOnly)
  // 普通属性位（evaluateSpecValue）即使形状完全匹配表达式也绝不计算
  const exprShaped = { op: 'add', args: [1, 2] }
  assert.deepEqual(evaluateSpecValue(exprShaped, scope), exprShaped)
  const refShaped = { $ref: '$data.budget' }
  assert.deepEqual(evaluateSpecValue(refShaped, scope), refShaped)
})

test('data-expr: 深层嵌套、节点预算与聚合行数上限显式报错', () => {
  assert.equal(MAX_EXPR_DEPTH, 8)
  assert.equal(MAX_EXPR_NODES, 128)
  assert.equal(MAX_AGGREGATE_ROWS, 20_000)
  // 深度：嵌套 8 层算术仍在深度上限内（abs(1) + 1×8 = 9），第 9 层超过上限
  let deep: unknown = { op: 'abs', args: [1] }
  for (let i = 0; i < MAX_EXPR_DEPTH; i++) deep = { op: 'add', args: [deep, 1] }
  assert.equal(evaluateComputedValue(deep, scope), 1 + MAX_EXPR_DEPTH)
  deep = { op: 'add', args: [deep, 1] }
  assert.throws(() => evaluateComputedValue(deep, scope), /maximum nesting depth/)
  // 条件深度
  let cond: unknown = true
  for (let i = 0; i < MAX_EXPR_DEPTH + 1; i++) cond = { not: cond }
  assert.throws(() => evaluateCondition(cond as never, scope), /maximum nesting depth/)
  // 节点预算：宽度爆炸的 and 列表
  const wide = { and: Array.from({ length: MAX_EXPR_NODES + 1 }, () => true) }
  assert.throws(() => evaluateCondition(wide as never, scope), /maximum node budget/)
  // 聚合行数上限
  const tooMany = Array.from({ length: MAX_AGGREGATE_ROWS + 1 }, () => ({ v: 1 }))
  assert.throws(() => evalAggregate({ data: tooMany, op: 'sum', field: 'v' }, scope), /row limit/)
  // 正好到上限可用
  const atLimit = Array.from({ length: MAX_AGGREGATE_ROWS }, () => ({ v: 1 }))
  assert.equal(evalAggregate({ data: atLimit, op: 'sum', field: 'v' }, scope), MAX_AGGREGATE_ROWS)
})
