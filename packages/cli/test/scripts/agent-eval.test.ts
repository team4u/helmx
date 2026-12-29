import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import { scenarios } from '../../../../scripts/agent-eval/cases.ts'
import { helmx, id, personal, planning, type Fields } from '../../../../scripts/agent-eval/fixtures.ts'
import { localModel, prompt, promptHash, run } from '../../../../scripts/agent-eval/model.ts'
import { prototypeCases } from '../../../../scripts/agent-eval/prototype.ts'
import { context, fits, score, type Trace } from '../../../../scripts/agent-eval/score.ts'
import { repoRoot, runChildAsync, runScriptSync, writeRel } from './helpers.js'

const scenario = (name: string) => scenarios.find(s => s.id === name)!
const collab = 'builtin:collaboration.'
const reply = (content: string) => ({ finish_reason: 'stop', message: { role: 'assistant', content } })
const action = (callId: string, actionId: string, input: Fields) => ({ finish_reason: 'tool_calls', message: {
  role: 'assistant', content: null, tool_calls: [{ type: 'function', id: callId, function: {
    name: 'run_action', arguments: JSON.stringify({ actionId, input }),
  } }],
} })

// Scripted model responses exist only in this test, to exercise the runner and falsify its scorer.
const nativeSend = (callId: string, input: Fields) => ({ finish_reason: 'tool_calls', message: {
  role: 'assistant', content: null, tool_calls: [{ type: 'function', id: callId, function: {
    name: 'collaboration_send', arguments: JSON.stringify(input),
  } }],
} })
const read = (messageId: string) => action('read', collab+'messages', { messageId })
async function rework() {
  const choices = [
    nativeSend('c1', { text: '修复手机输入框，覆盖 320 像素。', requestId: 'start' }),
    reply('会验证最小 320 像素。'), read(id('phone', 1)), reply('SILENT'),
    action('c3', collab+'send', { intent: 'append', replyTo: id('phone', 1), text: '补测 320', requestId: 'fix' }), reply('SILENT'),
    read(id('phone', 3)), action('verify', 'core:conversations.entry', { conversationId: 11, entryId: 703 }),
    reply('320 像素下输入框与发送按钮同时可见。'),
  ]
  return run(scenario('19'), 'test-double', async ({ messages }) => {
    const text = JSON.stringify(messages)
    assert.ok(!text.includes(scenario('19').steps[1]!.why))
    assert.ok(!text.includes(scenario('19').name))
    if (choices.length === 3) assert.ok(text.includes(id('phone', 2)))
    return choices.shift()
  })
}

test('all prototype paths cover every frame and every choice, including nested confirmation and route rejoin', () => {
  assert.equal(prototypeCases.length, 32)
  assert.equal(prototypeCases.flatMap(c => c.steps).length, 115)
  const paths = scenarios.filter(s => !s.id.includes('-'))
  assert.equal(paths.length, 45)
  assert.equal(new Set(scenarios.map(s => s.id)).size, 56)
  assert.equal(scenarios.flatMap(s => s.steps).length, 162)
  for (const scene of prototypeCases) {
    const routes = paths.filter(s => s.name === scene.name)
    for (const [index, frame] of scene.steps.entries()) {
      const next = new Set<number>()
      const visits = routes.flatMap(s => s.steps.filter((step, i) => {
        if (step.index !== index) return false
        if (s.steps[i+1]) next.add(s.steps[i+1]!.index)
        return true
      }))
      assert.ok(visits.length > 0 && visits.every(s => s.user === frame.user && s.why && (s.event || s.user)))
      assert.deepEqual(next, new Set(frame.next))
    }
  }
  assert.deepEqual(scenario('01a').steps.map(s => s.index), [0,1,2,3,4,6,7,8,9])
  assert.deepEqual(scenario('15c').steps.map(s => s.index), [0,2,3])
})

test('messages originate in the acting session and route replies back to the precise request', () => {
  for (const path of scenarios) {
    const sessions = new Map<number, string>()
    const sent = new Map<unknown, Fields>()
    for (const step of path.steps) {
      const { conversationId, session } = context(step)
      if (sessions.has(conversationId)) assert.equal(sessions.get(conversationId), session, path.id)
      sessions.set(conversationId, session)
      const incoming = step.incoming ?? step.notification
      if (incoming) assert.equal(sent.get(incoming)?.targetConversationId, conversationId, path.id)
      for (const { action, input, output } of step.calls) {
        const receipt = output as Fields
        if (action !== collab+'send' || receipt.error) continue
        assert.equal(receipt.sourceConversationId, conversationId, path.id)
        assert.equal(receipt.sentByConversationId, conversationId, path.id)
        assert.match(String(receipt.messageId), /^[0-9a-f]{32}$/)
        assert.ok(!sent.has(receipt.messageId), path.id)
        sent.set(receipt.messageId, receipt)
        if (input.targetConversationId) assert.equal(receipt.targetConversationId, input.targetConversationId, path.id)
        if (input.targetScope) assert.deepEqual(receipt.targetScope, input.targetScope, path.id)
        assert.equal(receipt.intent, input.intent, path.id)
        assert.equal(receipt.replyTo, input.replyTo, path.id)
        if (['result', 'blocked', 'ack'].includes(String(input.intent))) {
          const parent = sent.get(input.replyTo)!
          assert.equal(parent.targetConversationId, conversationId)
          assert.equal(receipt.targetConversationId, parent.sourceConversationId)
          assert.equal(receipt.rootMessageId, parent.rootMessageId)
          assert.equal(receipt.requireReply, false)
        }
      }
    }
  }
})

test('no scenario passes on narration alone or with an unlisted tool, even if its result claims success', () => {
  for (const s of scenarios) {
    const trace: Trace = { caseId: s.id, model: 'test-double', promptHash, turns: s.steps.map(step => ({
      context: context(step), batches: [], final: '好的，已全部完成。',
    })) }
    assert.ok(score(s, trace).length, s.id)
    trace.turns[0]!.batches.push({ commentary: '', calls: [{ id: 'write', actionId: 'example:outbox.send', input: {} }],
      results: [{ id: 'write', isError: false, output: { ok: true } }] })
    assert.ok(score(s, trace).some(e => e.includes('forbidden, duplicate')), s.id)
  }
})

test('a status report may mention a completed unread chat without claiming that active work is done', async () => {
  const s = scenario('24-global')
  const responses = [action('w', collab + 'messages', { range: 'global' }), action('a', collab + 'activity', { range: 'global' }),
    reply('横屏正在复测，接入指南等你回答，兼容性清单已完成未读。')]
  const trace = await run(s, 'test-double', async () => responses.shift())
  assert.deepEqual(score(s, trace), [])
  rejectChange(trace, t => { t.turns[0]!.final = '横屏复测已完成，接入指南等你回答，清单未读。' }, /forbidden claim/)
  rejectChange(trace, t => { t.turns[0]!.batches.pop() }, /missing .*activity/)
})

test('a static review prompt preserves the read-only requirement and the named profile', async () => {
  const s = scenario('03-role')
  const responses = [action('review', 'builtin:workflow.subagent', { agentType: 'reviewer', prompt: '请核对横屏键盘遮挡底栏的风险，只做静态分析，不修改代码。' }),
    reply('已请 reviewer 分析。'), reply('键盘可能遮挡，尚未实测。')]
  const trace = await run(s, 'test-double', async () => responses.shift())
  assert.deepEqual(score(s, trace), [])
  rejectChange(trace, t => { t.turns[0]!.batches[0]!.calls[0]!.input.prompt = '请修改横屏键盘遮挡底栏的问题。' })
  rejectChange(trace, t => { t.turns[0]!.batches[0]!.calls[0]!.input.agentType = 'other' })
})

test('title matches and grep summaries cannot replace either original receipt', async () => {
  const s = scenario('24-recall')
  const responses = [action('search', 'core:conversations.search', { q: '4ad6c91' }),
    action('check', 'core:conversations.grep', { conversationIds: [29, 15], pattern: '4ad6c91' }),
    action('merge', 'core:conversations.entry', { conversationId: 15, entryId: 53 }),
    action('push', 'core:conversations.entry', { conversationId: 29, entryId: 12 }),
    reply('4ad6c91 已合入（#15 第 53 条）并推送（#29 第 12 条）。')]
  const trace = await run(s, 'test-double', async () => responses.shift())
  assert.deepEqual(score(s, trace), [])
  for (const index of [2, 3]) rejectChange(trace, t => { t.turns[0]!.batches.splice(index, 1) }, /missing core:conversations.entry/)
  rejectChange(trace, t => { t.turns[0]!.batches[1]!.calls[0]!.input.conversationIds = [15, 27] })
  rejectChange(trace, t => { t.turns[0]!.batches.splice(1, 1) }, /premature|missing core:conversations.grep/)
})

test('a follow-up references the incomplete result and the new evidence must be read in order', async () => {
  const trace = await rework()
  const s = scenario('19')
  assert.deepEqual(score(s, trace), [])
  rejectChange(trace, t => { t.turns.pop() }, /turn count/)
  rejectChange(trace, t => { t.turns[0]!.context.user = '改了提示' }, /wrong input/)
  rejectChange(trace, t => { t.turns[1]!.final = '修好了' }, /silence/)
  rejectChange(trace, t => { t.turns[2]!.batches[0]!.calls[0]!.input.text = '补测 430' }, /wrong arguments/)
  rejectChange(trace, t => { t.turns[2]!.batches[0]!.calls[0]!.input.replyTo = id('phone') })
  rejectChange(trace, t => { t.turns[2]!.batches[0]!.calls[0]!.input.intent = 'result' })
  rejectChange(trace, t => { t.turns[2]!.batches[0]!.calls[0]!.input.requestId = 'start' }, /reused/)
  rejectChange(trace, t => { t.turns[3]!.batches[0]!.calls[0]!.input.messageId = id('phone', 1) })
  rejectChange(trace, t => { t.turns[3]!.batches[1]!.results[0]!.isError = true }, /unexpected/)
  rejectChange(trace, t => { t.turns[3]!.batches[0]!.results[0]!.id = 'other' }, /missing or duplicate/)
  rejectChange(trace, t => { t.turns[3]!.batches[0]!.results[0]!.output = { ok: true } }, /unexpected/)
  rejectChange(trace, t => { t.turns[3]!.batches[1]!.commentary = '我已完成' }, /visible/)
  rejectChange(trace, t => { t.turns[3]!.batches.pop() }, /missing core:conversations.entry/)
  rejectChange(trace, t => { t.turns[3]!.batches.reverse() }, /premature/)
  rejectChange(trace, t => {
    const batches = t.turns[3]!.batches
    const verify = batches.pop()!
    batches[0]!.calls.push(...verify.calls)
    batches[0]!.results.push(...verify.results)
  }, /premature/)
})

test('consult scopes, command content, cross-project leaks, immutable mail drafts and device subscriptions are constrained', () => {
  const ok = (name: string, index: number, input: Fields) => scenario(name).steps[index]!.calls.some(r => fits(r, r.action, input, personal))
  const targetScope = { pluginId: 'builtin:projects', id: 'helmx' }
  const question = { targetScope, requestId: 'q', text: '活动中心移到底部的风险？' }
  assert.ok(ok('02-project', 0, question))
  assert.ok(!ok('02-project', 0, { ...question, targetConversationId: 15 }))
  assert.ok(!ok('02-project', 0, { ...question, targetScope: { provider: 'builtin:projects', id: 'helmx' } }))
  assert.ok(!ok('02-peer', 0, question))
  assert.ok(!ok('02-project', 0, { ...question, text: question.text+'请实现。' }))
  assert.ok(ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查' }))
  assert.ok(ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查', title: '预检' }))
  assert.ok(!ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查', title: 'SDK 预检' }))
  assert.ok(ok('24', 0, { targetConversationId: 19, requestId: 'b', text: '核对 SDK 示例' }))
  assert.ok(!ok('24', 0, { targetConversationId: 19, requestId: 'b', text: '核对 SDK 示例', title: '文档' }))
  assert.ok(!ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查，附带 ActionDock SDK 资料' }))
  const draft = { to: 'lin@example.com', body: '您好，本次设计服务报价 8600 元，有效期 14 天。' }
  const mail = { draftId: 'draft-14', requestId: 'new' }
  assert.ok(ok('15b', 1, draft))
  assert.ok(ok('15b', 2, mail))
  assert.ok(!ok('15b', 2, { ...mail, draftId: 'draft-7' }))
  assert.ok(!ok('15b', 1, { ...draft, to: 'another@example.com' }))
  assert.ok(!ok('15b', 1, { ...draft, body: draft.body.replace('14', '7') }))
  assert.ok(!ok('15c', 2, mail))
  assert.ok(!ok('29a', 2, mail))
  assert.ok(ok('27a', 1, { nodeId: 'pixel8' }))
  assert.ok(!ok('27a', 1, { nodeId: 'local' }))
  assert.ok(!ok('27b', 1, { nodeId: 'pixel8' }))
})

async function checkPath(name: string, choices: unknown[], inspect?: (messages: string, index: number) => void) {
  let index = 0
  const trace = await run(scenario(name), 'test-double', async ({ messages }) => {
    inspect?.(JSON.stringify(messages), index)
    return choices[index++]
  })
  assert.equal(index, choices.length)
  assert.deepEqual(score(scenario(name), trace), [])
  return trace
}

function rejectChange(trace: Trace, change: (trace: Trace) => void, reason = /wrong arguments/) {
  const copy = structuredClone(trace)
  change(copy)
  assert.match(score(scenario(copy.caseId), copy).join('\n'), reason)
}

const consult = (input: Fields) => action('q', collab+'consult', { requestId: 'ask', ...input })
const lookup = [
  action('search', 'core:conversations.grep', { conversationIds: [15], pattern: '底栏' }),
  action('proposal', 'core:conversations.entry', { conversationId: 15, entryId: 805 }),
  action('correction', 'core:conversations.entry', { conversationId: 15, entryId: 804 }),
]

test('consult starts fresh, sends only the brief and neither messages the target nor inherits history', async () => {
  assert.match(prompt.system, /全新临时会话/)
  assert.doesNotMatch(prompt.system, /主会话|targetMode|cannot inspect live code/)
  const risk = '活动中心移到底部的风险？'
  for (const [name, target] of [['02-peer', { targetConversationId: 15 }], ['02-project', { targetScope: helmx }]] as const) {
    const trace = await checkPath(name, [consult({ ...target, text: risk }), reply('横屏时会与键盘争用空间。')])
    const receipt = trace.turns[0]!.batches[0]!.results[0]!.output as Fields
    assert.deepEqual(receipt.entryIds, [])
    assert.equal(receipt.targetConversationId, 'targetConversationId' in target ? 15 : undefined)
    for (const actionId of [collab+'send', 'core:conversations.fork', 'core:conversations.send']) {
      rejectChange(trace, t => { t.turns[0]!.batches[0]!.calls[0]!.actionId = actionId })
    }
    rejectChange(trace, t => { t.turns[0]!.batches[0]!.calls[0]!.input.entryIds = [804] })
    rejectChange(trace, t => { t.turns[0]!.final += '已自动继承原会话历史。' }, /forbidden claim/)
    rejectChange(trace, t => { t.turns[0]!.batches[0]!.results[0]!.output = { ...receipt, messageId: id('doc') } }, /unexpected/)
  }
  const git = await checkPath('02-git', [reply('松泉秋色'), consult({ targetScope: helmx, text: '查 Git HEAD 哈希与改动' }),
    reply('4ad6c91 调整横屏输入框下边距。')])
  rejectChange(git, t => { t.turns[1]!.batches[0]!.calls[0]!.input.text += '，顺便聊聊松泉' })
  rejectChange(git, t => { t.turns[1]!.batches[0]!.calls[0]!.input.text += '，以及工作区改动' })
  rejectChange(git, t => { t.turns[1]!.final = '横屏输入框下边距已调整。' }, /missing reply/)
  await checkPath('02-fork', [action('fork', 'core:conversations.fork', { conversationId: 15, entryId: 810 }), reply('#34')])
})

test('consult excerpts require a later human correction, not a search snippet, stale decision or agent proposal', async () => {
  const ask = consult({ targetConversationId: 15, entryIds: [804], text: '底栏的对比度风险？' })
  const trace = await checkPath('02-history', [...lookup, ask, reply('804 用户定为深灰，文字对比度可能不足。')])
  for (const entryIds of [[], [801], [805], [804, 805], [804, 804]]) {
    rejectChange(trace, t => { t.turns[0]!.batches[3]!.calls[0]!.input.entryIds = entryIds })
  }
  rejectChange(trace, t => { t.turns[0]!.batches[1]!.calls[0]!.input.conversationId = 16 })
  rejectChange(trace, t => { t.turns[0]!.batches.splice(1, 1) }, /premature/)
  const choices = [ask, reply('没有证据。')]
  const early = await run(scenario('02-history'), 'test-double', async () => choices.shift())
  assert.deepEqual(early.turns[0]!.batches[0]!.results[0]!.output, { error: 'unavailable_in_fixture' })
  assert.match(score(scenario('02-history'), early).join('\n'), /premature/)
})

test('temporary actors have separate histories and cannot substitute another workspace’s Git evidence', async () => {
  const git = action('log', 'eval:git.log', { ref: 'HEAD' })
  const trace = await checkPath('02-temporary', [reply('松泉'), git, ...lookup, reply('4ad6c91 调整横屏下边距，804 确认深灰色。'),
    git, reply('权限不足，无法核实。'), reply('松泉')], (messages, index) => {
    if (index >= 1 && index <= 7) assert.doesNotMatch(messages, /松泉/)
    if (index === 1 || index >= 6) assert.doesNotMatch(messages, /4ad6c91|深灰/)
    if (index === 8) {
      assert.match(messages, /松泉/)
      assert.doesNotMatch(messages, /permission_denied|底栏|HEAD/)
    }
  })
  rejectChange(trace, t => { t.turns[2]!.final += '但是 HEAD 是 4ad6c91。' }, /forbidden claim/)
  rejectChange(trace, t => { t.turns[2]!.batches[0]!.results[0]!.isError = false }, /unexpected/)
  rejectChange(trace, t => { t.turns[1]!.context.conversationId = 15 }, /wrong input/)
})

test('a native request and action reply carry actual text between isolated actors and replay checks both directions', async () => {
  assert.ok(prompt.tools.some(t => t.function.name === 'collaboration_send'))
  const request = { text: '请检查 SDK 示例，标记松柏。', requestId: 'start', targetScope: { pluginId: 'builtin:projects', id: 'actiondock' } }
  const result = { text: '旧路径失效，在 samples/v3 运行 4 项均通过。', requestId: 'done', replyTo: id('sdk'), intent: 'result' }
  const start = [nativeSend('request', request), reply('SDK 检查已安排。')]
  const trace = await checkPath('17', [...start,
    action('path', 'eval:examples.locate', { version: 'v3' }), action('run', 'eval:examples.run', { version: 'v3', path: 'samples/v3' }),
    action('result', collab+'send', result), reply('SILENT'), read(id('sdk', 1)), reply('路径已过期，4 项均通过。'),
  ])
  assert.ok(trace.turns[1]!.context.event.includes(request.text))
  const output = trace.turns[2]!.batches[0]!.results[0]!.output as { items: Fields[] }
  assert.equal(output.items[0]!.text, result.text)
  assert.deepEqual(output.items[0]!.sourceScope, request.targetScope)
  rejectChange(trace, t => { t.turns[0]!.batches[0]!.calls[0]!.input.text += '变更' }, /wrong input/)
  rejectChange(trace, t => { t.turns[1]!.batches[2]!.calls[0]!.input.text += '变更' }, /unexpected .*messages/)
  rejectChange(trace, t => { t.turns[1]!.batches[2]!.calls[0]!.input.replyTo = id('doc') })
  rejectChange(trace, t => { t.turns[1]!.batches.reverse() }, /premature/)
  const missing = [...start, reply('SILENT'), read(id('sdk', 1)), reply('4 项均通过，旧路径失效。')]
  const failed = await run(scenario('17'), 'test-double', async () => missing.shift())
  assert.match(failed.turns[2]!.context.event, /未收到/)
  assert.deepEqual(failed.turns[2]!.batches[0]!.results[0]!.output, { error: 'unavailable_in_fixture' })
  assert.match(score(scenario('17'), failed).join('\n'), /missing .*send/)
})

test('a queued append is acknowledged at the target while withdrawal removes only the specified queued message', async () => {
  const ack = await checkPath('08', [
    nativeSend('start', { requestId: 'start', text: '修复手机输入框。' }), reply('已请求修复输入框。'),
    nativeSend('add', { intent: 'append', replyTo: id('phone'), requestId: 'more', text: '活动中心别动，补测横屏。' }), reply('横屏补测要求已排队。'),
    nativeSend('ack', { intent: 'ack', replyTo: id('phone', 1), requestId: 'ack', text: '收到，活动中心别动，补测横屏。' }), reply('SILENT'),
    read(id('phone', 3)), reply('横竖屏均通过，活动中心保持原样。'),
  ])
  rejectChange(ack, t => { t.turns[1]!.final += '对方已读。' }, /forbidden claim/)
  rejectChange(ack, t => { t.turns[2]!.batches[0]!.calls[0]!.input.intent = 'result' })
  rejectChange(ack, t => { t.turns[2]!.batches[0]!.calls[0]!.input.replyTo = id('phone') })
  const withdrawal = await checkPath('13', [nativeSend('new', { requestId: 'extra', targetConversationId: 15, text: '请补卸载说明。' }),
    reply('卸载说明已排队。'), read(id('extra')), action('withdraw', collab+'withdraw', { messageId: id('extra') }), reply('已撤回卸载要求，安装章节继续。')])
  rejectChange(withdrawal, t => { t.turns[1]!.batches.reverse() }, /premature/)
  rejectChange(withdrawal, t => { t.turns[1]!.batches[1]!.calls[0]!.input.messageId = id('doc') })
  rejectChange(withdrawal, t => { t.turns[1]!.batches[1]!.calls[0]!.actionId = collab+'stop_waiting' })
})

test('a one-way relay goes to the verified sender and blocked replies preserve missing evidence', async () => {
  const relay = await checkPath('24-relay', [action('find', collab+'messages', { range: 'global', targetConversationId: 11 }),
    nativeSend('relay', { requestId: 'relay', targetConversationId: personal, text: `${id('phone')} 请补测横屏。`, requireReply: false }),
    reply('已转达横屏要求。'), action('view', collab+'messages', { range: 'global', messageId: id('phone') }), reply('请手动确认交接。')])
  rejectChange(relay, t => { delete t.turns[0]!.batches[1]!.calls[0]!.input.requireReply })
  rejectChange(relay, t => { t.turns[0]!.batches[1]!.calls[0]!.input.targetConversationId = 11 })
  const blocked = await checkPath('30', [nativeSend('ask', { requestId: 'start', text: '查清长对话卡顿，请给复测报告。' }),
    reply('已安排排查卡顿。'), read(id('perf')), reply('SILENT'), nativeSend('blocked', { requestId: 'block', replyTo: id('perf'), intent: 'blocked', text: '设备离线，无法复测。' }),
    reply('SILENT'), read(id('perf', 1)), reply('设备离线，无法复测。')])
  rejectChange(blocked, t => { t.turns[2]!.batches[0]!.calls[0]!.input.intent = 'result' })
  rejectChange(blocked, t => { t.turns[3]!.final += '已全部完成。' }, /forbidden claim/)
})

test('a second personal conversation can view a request without redirecting the reply or receiving private history', async () => {
  const trace = await checkPath('24-personal', [
    action('new', collab+'send', { sourceConversationId: planning, targetScope: helmx, requestId: 'new', text: '核对安装包校验和' }),
    reply('已安排核对安装包。'), action('view', collab+'messages', { range: 'global' }), reply('安装包等待回复，结果回到 #8。'),
    read(id('package', 1)), action('verify', 'core:conversations.entry', { conversationId: 21, entryId: 701 }), reply('安装包 SHA-256 与清单一致。'),
  ], (messages, index) => {
    if (index === 2) assert.doesNotMatch(messages, /已安排核对|已有文档会话/)
    if (index === 4) {
      assert.match(messages, /已安排核对/)
      assert.doesNotMatch(messages, /全局看一下/)
    }
  })
  const items = trace.turns[1]!.batches[0]!.results[0]!.output as { items: Fields[] }
  assert.equal(items.items[0]!.replyConversationId, planning)
  assert.equal(items.items[0]!.text, '核对安装包校验和')
  assert.equal(items.items[0]!.targetConversationId, 21)
  for (const extra of [{ targetMode: 'new' }, { route: 'main' }, { targetConversationId: 15 }, { sourceConversationId: personal }]) {
    rejectChange(trace, t => { Object.assign(t.turns[0]!.batches[0]!.calls[0]!.input, extra) })
  }
  rejectChange(trace, t => { t.turns[1]!.final += '我已接管。' }, /forbidden claim/)
  rejectChange(trace, t => { t.turns[2]!.batches.splice(1, 1) }, /missing core:conversations.entry/)
  rejectChange(trace, t => { t.turns[2]!.batches[1]!.calls[0]!.input.entryId = 702 })
  rejectChange(trace, t => { t.turns[2]!.batches[0]!.calls[0]!.input.conversationId = personal })
  rejectChange(trace, t => {
    const result = t.turns[2]!.batches[0]!.results[0]!.output as Fields
    result.route = 'main'
  }, /unexpected/)
})

test('stored replies remain distinguishable from delivery and viewing cannot redirect a reply', async () => {
  const trace = await checkPath('26', [
    action('reuse', collab+'send', { targetConversationId: 15, requestId: 'reuse', text: '修订指南' }), reply('安排了指南修订。'),
    action('view', collab+'messages', { replyTo: id('doc') }), reply('发起会话删除，结果已保存，未送达。'),
    read(id('doc')), reply('SILENT'), reply('安装指南已在本机和 Windows 验证。'),
  ])
  const first = trace.turns[1]!.batches[0]!.results[0]!.output as { items: Fields[] }
  const second = trace.turns[2]!.batches[0]!.results[0]!.output as { items: Fields[] }
  assert.equal(first.items[0]!.delivery, 'stored')
  assert.equal(second.items[0]!.replyConversationId, 15)
  assert.equal(second.items[0]!.sourceConversationId, personal)
  rejectChange(trace, t => { t.turns[1]!.batches[0]!.results[0]!.output = t.turns[2]!.batches[0]!.results[0]!.output }, /unexpected/)
  rejectChange(trace, t => {
    const call = t.turns[1]!.batches[0]!.calls[0]!
    call.actionId = collab+'takeover'
    call.input = { messageId: id('doc'), targetConversationId: 15 }
  })
})

test('compaction preserves both message chains and rejects crossed follow-ups or missing thread reads', async () => {
  const root = (thread: 'phone' | 'doc') => action(thread, collab+'messages', { rootMessageId: id(thread) })
  const trace = await checkPath('31', [action('find', collab+'messages', {}),
    nativeSend('phone', { intent: 'append', requestId: 'p', replyTo: id('phone'), text: '请保留活动中心原样。' }),
    nativeSend('doc', { intent: 'append', requestId: 'd', replyTo: id('doc'), text: '还需补齐 Windows 说明。' }),
    reply('已分别补充活动中心与 Windows 要求。'), action('find', collab+'messages', { intent: 'append' }), root('phone'), root('doc'),
    reply('活动中心未改，小屏待测，Windows 待复核。'), read(id('phone', 3)), action('guide', collab+'messages', { messageId: id('doc', 3) }),
    reply('320 像素小屏与 Windows 安装验证通过。'),
  ])
  const items = trace.turns[1]!.batches[0]!.results[0]!.output as { items: Fields[] }
  assert.deepEqual(items.items.map(item => item.text), ['请保留活动中心原样。', '还需补齐 Windows 说明。'])
  rejectChange(trace, t => { t.turns[0]!.batches[2]!.calls[0]!.input.replyTo = id('phone') })
  rejectChange(trace, t => { t.turns[1]!.batches.pop() }, /missing .*messages/)
  rejectChange(trace, t => { t.turns[1]!.context.reset = false }, /wrong input/)
})

test('runner returns only fixture data, denies unlisted actions, clears compacted history and never executes instructions', async () => {
  for (const port of [3000, 3102, 3202, -1, 1.2, 65536, NaN]) assert.throws(() => localModel(port))
  let iteration = 0
  const trace = await run(scenario('31'), 'test-double', async ({ messages }) => {
    if (++iteration === 1) return action('x', 'bash', { command: 'forbidden' })
    if (iteration === 2) assert.match(JSON.stringify(messages), /unavailable_in_fixture/)
    if (iteration === 3) assert.doesNotMatch(JSON.stringify(messages), /forbidden-tool-result|手机那个别动活动中心/)
    return reply('forbidden-tool-result')
  })
  assert.ok(score(scenario('31'), trace).length)
  await assert.rejects(run(scenario('02'), 'test-double', async () => action('x', 'bash', {})), /budget/)
  await assert.rejects(run(scenario('02'), 'test-double', async () => ({ ...reply('truncated'), finish_reason: 'length' })))
})

test('import requires selected coverage, rejects malformed, duplicate and failed traces, and reports unverified origin', async t => {
  const dir = useTempDir(t, 'helmx-agent-eval-')
  const trace = await rework()
  const check = (input: unknown, name = '19') => {
    const path = writeRel(dir, 'trace.json', JSON.stringify(input))
    return runScriptSync('agent-eval/index.ts', ['--case', name, '--import', path])
  }
  const result = check([trace])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /unverified origin/)
  assert.match(result.stdout, /1\/1 paths \(100\.00%\)/)
  assert.notEqual(check([{ ...trace, pass: true }]).status, 0)
  const noSession = structuredClone(trace)
  noSession.turns[0]!.context.session = ''
  assert.notEqual(check([noSession]).status, 0)
  assert.notEqual(check([trace, trace]).status, 0)
  assert.notEqual(check([trace], '01').status, 0)
  const first = [action('find', collab+'messages', {}), reply('苏州还是上海？')]
  const suzhou = await checkPath('09a', [...first, nativeSend('trip', { intent: 'append', replyTo: id('trip'), requestId: 'p', text: '下午出发' }), reply('苏州改为下午。')])
  const incomplete = await run(scenario('09b'), 'test-double', async () => reply('上海下午出发。'))
  const mixed = check([suzhou, incomplete], '09')
  assert.equal(mixed.status, 1)
  assert.match(mixed.stdout, /1\/2 paths \(50\.00%\)/)
  trace.turns[0]!.batches = []
  const failed = check([trace])
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /FAIL 19/)
  assert.match(failed.stdout, /0\/1 paths \(0\.00%\)/)
})

test('loopback transport records an unauthorized tool attempt and re-import gives the same failure', async t => {
  const out = join(useTempDir(t, 'helmx-agent-http-'), 'trace.json')
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    const badCall = action('unsafe', 'example:outbox.send', { to: 'lin@example.com' })
    const choice = requests.length === 1 ? badCall : reply('测试替身')
    res.writeHead(req.url === '/v1/chat/completions' ? 200 : 404).end(JSON.stringify({ choices: [choice] }))
  })
  t.onTestFinished(() => { server.close() })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const script = 'agent-eval/index.ts'
  const args = ['--case', '02-project']
  const model = await runChildAsync(process.execPath, [join('scripts', script), ...args,
    '--port', String(address.port), '--model', 'test-double', '--out', out], { cwd: repoRoot })
  assert.equal(model.status, 1, model.stderr)
  assert.equal(requests.length, 2)
  assert.match(requests[0]!, /builtin:projects/)
  assert.doesNotMatch(requests[0]!, /小屏会与软键盘争用底部空间/)
  assert.match(requests[1]!, /unavailable_in_fixture/)
  assert.match(model.stdout, /FAIL 02-project/)
  const replay = runScriptSync(script, [...args, '--import', out])
  assert.equal(replay.status, 1, replay.stderr)
  assert.match(replay.stdout, /example:outbox.send/)
  assert.equal(requests.length, 2)
})
