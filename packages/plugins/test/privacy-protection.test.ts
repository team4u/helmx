import assert from 'node:assert/strict'
import { test } from 'vitest'
import { contentReferences, type ContentUse } from '@helmx/protocol'
import { defaults, type PrivacyRecord } from '../src/privacy/contracts.js'
import { PrivacyProtection, bypassProvider, compilePolicy, endpointPin, preview, type StoredPrivacyValues } from '../src/privacy/protection.js'

const value = 'cobalt-needle-17264'
const target = { kind: 'file', path: '/project/config' } as const
const use: ContentUse = { conversationId: 1, nodeId: 'worker', target }
const identity = (x: string) => x
const access = { model: () => () => {}, use: () => ({ subject: 'agent:1', check() {} }) }
const policy = () => compilePolicy({ ...defaults(), words: [value] })

test('占位符归会话所有，预览、跨会话与已释放的引用均不能取得原值', async () => {
  let approvals = 0
  const guard = new PrivacyProtection({ access, redact: identity, record() {}, async approve() { approvals++; return true } })
  guard.configure(policy())
  const own = guard.capture(1, value)
  const other = guard.capture(2, value)
  assert.notEqual(own, other)
  assert.deepEqual(contentReferences(own), [own])
  assert.equal(guard.capture(1, `${own} ${value}`), `${own} ${own}`)
  for (const ref of [other, preview(policy(), value, identity).text, '{{HX_CUSTOM_fake}}']) {
    await assert.rejects(guard.authorize(use, [ref]), { code: 'privacy_reference_expired' })
  }
  assert.equal(approvals, 0)
  for (const nodeId of ['worker', 'worker', 'worker2']) {
    assert.equal((await guard.authorize({ ...use, nodeId }, [own])).values.get(own), value)
  }
  assert.equal(approvals, 2)
  guard.forget(1)
  await assert.rejects(guard.authorize(use, [own]), { code: 'privacy_reference_expired' })
  guard.stop()
  assert.throws(() => guard.capture(2, value), { code: 'privacy_unavailable' })
})

test('策略或受管凭据在授权时变化，不能交付旧值', async () => {
  let managed = false
  const guard = new PrivacyProtection({ access,
    redact: x => managed ? x.replaceAll(value, '[REDACTED]') : x, record() {},
    async approve() { managed = true; return true },
  })
  guard.configure(policy())
  const reference = guard.capture(1, value)
  await assert.rejects(guard.authorize(use, [reference]), { code: 'privacy_reference_expired' })
  assert.equal(guard.capture(1, value), '[REDACTED]')
  const request = guard.request({ conversationId: 1, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' })
  assert.equal(request.project(reference), '[REDACTED]')
  guard.configure(policy())
  assert.throws(() => request.finish(), { code: 'privacy_policy_changed' })
})

test('回环地址不代表本机推理，优先使用明确的供应商配置', () => {
  const local = { provider: 'ollama', baseUrl: 'http://localhost:11434/v1' }
  assert.equal(bypassProvider(defaults(), local), true)
  assert.equal(bypassProvider(defaults(), { ...local, baseUrl: 'https://example.org' }), false)
  assert.equal(bypassProvider(defaults(), { ...local, provider: 'magpie' }), false)
  assert.equal(bypassProvider({ ...defaults(), maskProviders: ['ollama'] }, local), false)
  assert.equal(bypassProvider({ ...defaults(), skipProviders: ['office'] }, { provider: 'office' }), true)
  assert.throws(() => compilePolicy({ ...defaults(), skipProviders: ['office'], maskProviders: ['office'] }), { code: 'privacy_config_invalid' })
})

test('拦截请求记录去重后的类型和数量，错误与记录不含明文', () => {
  const records: PrivacyRecord[] = []
  const guard = new PrivacyProtection({ access, redact: identity, record: (_, item) => records.push(item), async approve() { return false } })
  guard.configure(compilePolicy({ ...defaults(), words: [value], actions: { CUSTOM: 'block' } }))
  const request = guard.request({ conversationId: 1, taskId: 42, attempt: 2, provider: 'remote' })
  assert.ok(!request.project(`${value} ${value}`).includes(value))
  assert.throws(() => request.finish(), { code: 'privacy_blocked', message: /CUSTOM/ })
  assert.deepEqual(records[0]?.hits, [{ kind: 'CUSTOM', action: 'block', count: 1 }])
  assert.ok(!JSON.stringify(records).includes(value))
})

test('重置只保留新交接内容的映射，同时撤销旧会话投影及授权', async () => {
  let contextId = 0
  let stored: StoredPrivacyValues | null = null
  let staged: StoredPrivacyValues | null = null
  const guard = new PrivacyProtection({ access,
    redact: identity, record() {}, async approve() { return true },
    contextId: () => contextId, load: () => stored, save: (_id, data) => { stored = structuredClone(data) },
    stageReset: (_id, _handoff, data) => { staged = structuredClone(data) },
  })
  guard.configure(compilePolicy(defaults()))
  const old = guard.capture(1, value, 'password')
  const request = guard.request({ conversationId: 1, provider: 'remote' })
  const handoff = guard.prepareReset(1, value)
  assert.ok(handoff !== old && handoff !== value)
  assert.equal((await guard.authorize(use, [old])).values.get(old), value)
  stored = staged
  contextId++
  assert.throws(() => request.finish(), { code: 'privacy_reference_expired' })
  await assert.rejects(guard.authorize(use, [old]), { code: 'privacy_reference_expired' })
  assert.equal((await guard.authorize(use, [handoff])).values.get(handoff), value)
})

test('更改网关端点后，旧授权不能将原值发送到新地址', () => {
  const guard = new PrivacyProtection({ access, redact: identity, record() {}, async approve() { return true } })
  const baseUrl = 'https://test.invalid/v1'
  guard.configure(compilePolicy({ ...defaults(), words: [value], skipProviders: ['office'] }, { office: endpointPin(baseUrl) }))
  const request = guard.request({ conversationId: 1, provider: 'office', baseUrl })
  assert.equal(request.project(value), value)
  request.finish()
  assert.throws(() => guard.request({ conversationId: 1, provider: 'office', baseUrl: 'https://another.invalid/v1' }), { code: 'privacy_destination_changed' })
  assert.equal(bypassProvider(defaults(), { provider: 'ollama', baseUrl: 'http://127.0.0.1:3425/v1' }), false)
})

test('长值和嵌套前缀回显按最长原值替换，保留已有引用', () => {
  const guard = new PrivacyProtection({ access, redact: identity, record() {}, async approve() { return true } })
  guard.configure(policy())
  const prefix = 'synthetic-prefix'
  const long = prefix + 'fixture'.repeat(10_000)
  const first = guard.capture(1, prefix, 'password')
  const second = guard.capture(1, long, 'password')
  assert.ok(first !== second && second.startsWith('{{HX_PASSWORD_'))
  assert.equal(guard.capture(1, `${first} ${long} ${prefix}`), `${first} ${second} ${first}`)
})
