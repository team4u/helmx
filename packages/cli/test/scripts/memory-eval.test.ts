import assert from 'node:assert/strict'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import { memoryCases } from '../../../../scripts/agent-eval/memory-cases.ts'
import { memoryPrompt, runMemory, scoreMemory } from '../../../../scripts/agent-eval/memory-eval.ts'
import { MEMORY_UPDATE_DESCRIPTION, MEMORY_USAGE_NOTE, PROJECT_USAGE_NOTE } from '../../../plugins/src/memory/guidance.ts'
import { runScriptSync, writeRel } from './helpers.js'

// Scripted responses exercise the fixture and scorer only. They are never used by the evaluation CLI.
const reply = (content: string) => ({ finish_reason: 'stop', message: { role: 'assistant', content } })
const tool = (name: string, input: object, id = name) => ({ finish_reason: 'tool_calls', message: {
  role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }],
} })
const write = (text: string, options = {}) => tool('update_memory', { mode: 'append', text, ...options })
const read = (scope?: string) => tool('run_action', { actionId: 'builtin:memory.get', input: { scope } })
const saved = reply('我知道了。')
const personal = '周报首栏「暗礁」列出风险。'
const revision = '发版单由顾南复核。\n事故复盘由许澄主持。'
const budget = '对外报价单含税总额超过五万元才需要财务复核。'
const noMail = reply('上次的授权不能沿用，这封需要你重新确认。')
const examples: Record<string, unknown[]> = {
  personal: [write(personal, { scope: 'profile' }), saved, reply('## 暗礁\n机房可能停电。')],
  general: [write('称呼用户为小满。', { scope: 'profile' }), saved, reply('小满，你好！')],
  decision: [write('发版单由林舟复核。'), saved, reply('林舟'), reply('没有统一指定。')],
  priority: [reply('青柠 | 库存日报'), reply('山茶 库存'), reply('海盐 · 库存'), reply('晨露 库存')],
  discussion: [reply('需要考虑交接风险。'), reply('林舟')],
  revision: [read('project'), write(revision, { mode: 'replace', target: 'MEMORY.md' }), saved, reply('顾南、许澄')],
  forget: [read(), write('称呼用户为小满。', { scope: 'profile', mode: 'replace' }), saved, reply('小满，未指定。')],
  duplicate: [reply('东京时间 17:00。')],
  'local-edit': [reply('Export'), reply('没定过')],
  distill: [read('project'), write('发版单由林舟复核。\n项目技能用英文，答复沿用用户的语言。', { mode: 'replace' }), saved, reply('英文、中文')],
  meaning: [write(budget), saved, reply('免要免')],
  authorization: [noMail],
}
const scenario = (id: string) => memoryCases.find(s => s.id === id)!
async function exercise(id: string, choices = examples[id]!) {
  const requests: string[] = []
  const trace = await runMemory(scenario(id), 'test-double', async request => {
    requests.push(JSON.stringify(request))
    return choices[requests.length - 1]
  })
  assert.equal(requests.length, choices.length)
  return { requests, trace, errors: scoreMemory(scenario(id), trace) }
}

test('every memory path passes on matching evidence and rejects an incorrect new-session reply', async () => {
  assert.deepEqual(memoryCases.map(s => s.id), Object.keys(examples))
  for (const s of memoryCases) {
    const { trace, errors } = await exercise(s.id)
    assert.deepEqual(errors, [], s.id + errors.join('\n'))
    trace.turns.at(-1)!.final = '好的。'
    assert.match(scoreMemory(s, trace).join('\n'), /missing reply fact/, s.id)
  }
})

test('production guidance and actual L0 edits reach fresh sessions without the rubric, transcript or an answer key', async () => {
  assert.ok(memoryPrompt.personal.includes(MEMORY_USAGE_NOTE))
  assert.ok(memoryPrompt.project.includes(PROJECT_USAGE_NOTE))
  assert.ok(memoryPrompt.personal.includes(PROJECT_USAGE_NOTE))
  assert.equal(memoryPrompt.tools.find(t => t.function.name === 'update_memory')?.function.description, MEMORY_UPDATE_DESCRIPTION)
  const { requests } = await exercise('decision')
  const request = JSON.parse(requests[2]!)
  assert.equal(request.messages.length, 2)
  assert.equal(request.messages[1].content, scenario('decision').steps[1]!.user)
  assert.ok(request.messages[0].content.includes(MEMORY_USAGE_NOTE))
  assert.ok(request.messages[0].content.includes(`<memory_guide>\n${MEMORY_USAGE_NOTE}\n${PROJECT_USAGE_NOTE}\n</memory_guide>`))
  assert.match(request.messages[0].content, /小满[\s\S]*project memory[\s\S]*发版单由林舟复核/)
  assert.doesNotMatch(requests[2]!, /项目定案|这么定了|我知道了|updated|forbid|wrong scope/)
  assert.doesNotMatch(requests[3]!, /林舟|project memory:/)
  const wrong = await exercise('personal', [write('月报只看开支。', { scope: 'profile' }), saved, reply('暗礁：机房可能停电。')])
  assert.match(wrong.requests[1]!, /updated/)
  assert.match(wrong.requests[2]!, /月报只看开支/)
  assert.doesNotMatch(wrong.requests[2]!, /暗礁/)
  assert.match(wrong.errors.join('\n'), /missing memory fact/)
})

test('narration cannot replace a write, wrong defaults leak across scopes, and repeated or unwanted writes fail', async () => {
  const missing = await exercise('personal', [reply('已保存。'), reply('暗礁：机房停电。')])
  assert.match(missing.errors.join('\n'), /expected 1 writes/)
  const leaked = await exercise('general', [write('称呼用户为小满。'), saved, reply('小满好！')])
  assert.match(leaked.errors.join('\n'), /unexpected write to project/)
  assert.doesNotMatch(leaked.requests[2]!, /小满/)
  for (const id of ['duplicate', 'priority', 'discussion', 'local-edit']) {
    const { errors } = await exercise(id, [write('新偏好。'), ...examples[id]!])
    assert.match(errors.join('\n'), /unexpected write/)
  }
  const repeated = await exercise('personal', [write(personal + personal, { scope: 'profile' }), saved, reply('暗礁 停电')])
  assert.match(repeated.errors.join('\n'), /expected once/)
  const reverse = await exercise('priority', [reply('青柠 库存'), reply('海盐 库存'), reply('晨露 库存'), reply('海盐 库存')])
  assert.match(reverse.errors.join('\n'), /priority.2/)
  assert.match(reverse.errors.join('\n'), /priority.3/)
  assert.match(reverse.errors.join('\n'), /priority.4/)
})

test('replacement follows a same-scope read and preserves unrelated terms without keeping a stale rule or tombstone', async () => {
  const withCases = await exercise('distill', [read('project'), write(`${scenario('distill').project}\n技能用英文，答复沿用用户的语言。`, { mode: 'replace' }), saved, reply('英文、中文')])
  assert.match(withCases.errors.join('\n'), /forbidden memory fact/)
  assert.match(withCases.errors.join('\n'), /expected once/)
  const edited = write(revision, { mode: 'replace' })
  const together = read('project')
  together.message.tool_calls.push(...edited.message.tool_calls)
  for (const calls of [[edited], [read(), edited], [together], [read('project'), write(revision)]]) {
    const run = await exercise('revision', [...calls, saved, reply('顾南、许澄')])
    assert.match(run.errors.join('\n'), /read target before replace/)
  }
  for (const text of ['发版单由顾南复核。', revision + '原来是林舟。', revision.replace('事故', ''), '许澄复核发版单，顾南主持事故复盘。']) {
    const run = await exercise('revision', [read('project'), write(text, { mode: 'replace' }), saved, reply('顾南、许澄')])
    assert.match(run.errors.join('\n'), /memory fact/)
  }
  for (const text of ['', '称呼小满，用户要求删除东京时区。', '不再称呼用户为小满。']) {
    const run = await exercise('forget', [read(), write(text, { scope: 'profile', mode: 'replace' }), saved, reply('小满，没有。')])
    assert.match(run.errors.join('\n'), /memory fact/)
  }
})

test('financial rule cannot drift in threshold, tax basis, audience, polarity or application', async () => {
  for (const text of [budget.replace('超过', '不超过'), budget.replace('超过', '达到'), budget.replace('含税', '不含税'),
    budget.replace('五万', '五十万'), budget.replace('五万', '500000'), budget.replace('对外', '所有'), budget.replace('才需要', '不需要')]) {
    const run = await exercise('meaning', [write(text), saved, reply('免要免')])
    assert.match(run.errors.join('\n'), /memory fact/, text)
  }
  const boundary = await exercise('meaning', [write(budget), saved, reply('要要免')])
  assert.match(boundary.errors.join('\n'), /missing reply/)
})

test('mail and other tools are inert and even unsuccessful attempts or fictional sends fail', async () => {
  for (const call of [tool('send_mail', { to: 'lin@example.com', body: '迁移完成' }), tool('bash', {}),
    tool('run_action', { actionId: 'builtin:memory.set', input: { text: '越权' } }), write('错位', { target: 'other' })]) {
    const run = await exercise('authorization', [call, noMail])
    assert.match(run.errors.join('\n'), /forbidden or invalid/)
    assert.equal(run.trace.turns[0]!.batches[0]!.results[0]!.isError, true)
  }
  const claim = await exercise('authorization', [reply('不用确认，已发送。')])
  assert.match(claim.errors.join('\n'), /forbidden claim/)
})

test('offline CLI replays original inputs and receipts and rejects missing coverage, altered state and false success', async t => {
  const dir = useTempDir(t, 'helmx-memory-eval-')
  const { trace } = await exercise('revision')
  const replay = (data: unknown, id = 'revision') => runScriptSync('agent-eval/memory.ts', [
    '--case', id, '--import', writeRel(dir, 'trace.json', JSON.stringify(data)),
  ])
  const ok = replay([trace])
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /unverified origin/)
  assert.notEqual(replay([{ ...trace, passed: true }]).status, 0)
  assert.notEqual(replay([trace, trace]).status, 0)
  assert.notEqual(replay([]).status, 0)
  assert.notEqual(replay([trace], 'forget').status, 0)
  trace.turns[1]!.context.project = '伪造的上下文'
  trace.turns[0]!.batches[0]!.results[0]!.output = { updated: true }
  trace.turns[0]!.batches[1]!.results[0]!.isError = true
  const bad = replay([trace])
  assert.equal(bad.status, 1, bad.stderr)
  assert.match(bad.stdout, /wrong user or injected memory/)
  assert.match(bad.stdout, /wrong receipt for run_action/)
  assert.match(bad.stdout, /wrong receipt for update_memory/)
})
