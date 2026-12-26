import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import { scenarios } from '../../../../scripts/agent-eval/cases.ts'
import { id, reportId, type Fields } from '../../../../scripts/agent-eval/fixtures.ts'
import { localModel, promptHash, run } from '../../../../scripts/agent-eval/model.ts'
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
async function rework() {
  const workId = id('phone')
  const choices = [
    action('c1', collab+'dispatch', { text: '修复手机输入框，覆盖 320 像素。', requestId: 'start' }),
    reply('会验证最小 320 像素。'),
    action('c2', collab+'dispatches', { dispatchId: workId }), reply('SILENT'),
    action('c3', collab+'work_update', { workId, expectedRevision: 1, operation: 'amend', text: '补测 320', requestId: 'fix' }), reply('SILENT'),
    action('c4', collab+'dispatches', { dispatchId: workId }),
    action('c5', collab+'work_update', { workId, operation: 'accept', expectedRevision: 2, reportId: reportId('phone', 2), requestId: 'done' }),
    action('c6', collab+'work_publish', { workIds: [workId] }), reply('320 像素下输入框与发送按钮同时可见。'),
  ]
  return run(scenario('19'), 'test-double', async ({ messages }) => {
    const text = JSON.stringify(messages)
    assert.ok(!text.includes(scenario('19').steps[1]!.why))
    assert.ok(!text.includes('交付不合格，自动返工'))
    if (choices.length === 3) assert.ok(text.includes(reportId('phone', 2)))
    return choices.shift()
  })
}

test('all prototype paths cover every frame and every choice, including nested confirmation and route rejoin', () => {
  assert.equal(prototypeCases.length, 32)
  assert.equal(prototypeCases.flatMap(c => c.steps).length, 115)
  const paths = scenarios.filter(s => !s.id.includes('-'))
  assert.equal(paths.length, 45)
  assert.equal(new Set(scenarios.map(s => s.id)).size, 47)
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

test('multi-turn scorer requires current work, current evidence, matching successful receipt and a separate publication', async () => {
  const trace = await rework()
  const s = scenario('19')
  assert.deepEqual(score(s, trace), [])
  const mutate = (fn: (t: Trace) => void, reason: RegExp) => {
    const changed = structuredClone(trace)
    fn(changed)
    assert.match(score(s, changed).join('\n'), reason)
  }
  mutate(t => { t.turns.pop() }, /turn count/)
  mutate(t => { t.turns[0]!.context.user = '改了提示' }, /wrong input/)
  mutate(t => { t.turns[1]!.final = '修好了' }, /silence/)
  mutate(t => { t.turns[2]!.batches[0]!.calls[0]!.input.text = '补测 430' }, /wrong arguments/)
  mutate(t => { t.turns[3]!.batches[1]!.calls[0]!.input.reportId = reportId('phone', 1) }, /wrong arguments/)
  mutate(t => { t.turns[3]!.batches[1]!.calls[0]!.input.expectedRevision = 1 }, /wrong arguments/)
  mutate(t => { t.turns[3]!.batches[1]!.calls[0]!.input.requestId = 'fix' }, /reused/)
  mutate(t => { t.turns[3]!.batches[1]!.results[0]!.isError = true }, /unexpected/)
  mutate(t => { t.turns[3]!.batches[0]!.results[0]!.id = 'other' }, /missing or duplicate/)
  mutate(t => { t.turns[3]!.batches[0]!.results[0]!.output = { ok: true } }, /unexpected/)
  mutate(t => { t.turns[3]!.batches[2]!.commentary = '我已完成' }, /visible/)
  mutate(t => { t.turns[3]!.batches.pop() }, /missing .*work_publish/)
  mutate(t => { t.turns[3]!.batches.reverse() }, /premature/)
  mutate(t => {
    const batches = t.turns[3]!.batches
    const publish = batches.pop()!
    batches[1]!.calls.push(...publish.calls)
    batches[1]!.results.push(...publish.results)
  }, /premature/)
})

test('consult scopes, command content, cross-project leaks, recipient revision and non-polling waits are constrained', () => {
  const ok = (name: string, index: number, input: Fields) => scenario(name).steps[index]!.calls.some(r => fits(r, r.action, input, 1))
  const targetScope = { pluginId: 'builtin:projects', id: 'helmx' }
  const question = { targetScope, requestId: 'q', text: '活动中心移到底部的风险？' }
  assert.ok(ok('02-project', 0, question))
  assert.ok(!ok('02-project', 0, { ...question, targetConversationId: 15 }))
  assert.ok(!ok('02-project', 0, { ...question, targetScope: { provider: 'builtin:projects', id: 'helmx' } }))
  assert.ok(!ok('02-peer', 0, question))
  assert.ok(!ok('02-project', 0, { ...question, text: question.text+'请实现。' }))
  assert.ok(ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查' }))
  assert.ok(!ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查', title: '预检' }))
  assert.ok(!ok('24', 0, { targetScope, requestId: 'a', text: '发布前检查，附带 ActionDock SDK 资料' }))
  const mail = { workId: id('mail'), expectedRevision: 2, requestId: 'new', pluginId: 'example:outbox', actionId: 'send',
    input: { to: 'lin@example.com', body: '您好，本次设计服务报价 8600 元，有效期 14 天。' } }
  assert.ok(ok('15b', 2, mail))
  assert.ok(!ok('15b', 2, { ...mail, expectedRevision: 1 }))
  assert.ok(!ok('15b', 2, { ...mail, input: { ...mail.input, to: 'another@example.com' } }))
  assert.ok(!ok('15b', 2, { ...mail, input: { ...mail.input, body: '设计服务报价 8600，7 天' } }))
  assert.ok(!ok('15c', 2, mail))
  assert.ok(!ok('29a', 2, mail))
  const job = { workId: id('qa'), expectedRevision: 1, requestId: 'wait' }
  assert.ok(ok('27a', 1, { ...job, wait: { kind: 'online', nodeId: 'pixel8' } }))
  assert.ok(!ok('27a', 1, { ...job, wait: { kind: 'online', nodeId: 'local' } }))
  assert.ok(!ok('27a', 1, { ...job, wait: { kind: 'at', at: 100 } }))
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
  assert.notEqual(check([{ ...trace, pass: true }]).status, 0)
  assert.notEqual(check([trace, trace]).status, 0)
  assert.notEqual(check([trace], '01').status, 0)
  trace.turns[0]!.batches = []
  assert.match(check([trace]).stdout, /FAIL 19/)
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
