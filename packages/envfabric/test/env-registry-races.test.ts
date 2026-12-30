import { NODE_RPC_OFFER } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { WebSocket } from 'ws'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import type { EnvExecInput, EnvWatchOpen } from '@helmx/protocol'
import { RemoteExecutionEnv, type HubConnectionLocal } from '../src/index.js'
import { testRegistryOf } from '../src/testing.js'
import { createTestFabric, createTestRegistry, FakeSocket, registerFakeNode, type FabricOpts } from './helpers/envfabric-fixtures.js'

async function runNodeEnv(
  t: CleanupRegistrar,
  fabricOpts: FabricOpts,
  target: { conversationId?: number },
  expr: string,
  callEnv?: Record<string, string>,
): Promise<string> {
  const fabric = createTestFabric(t, fabricOpts)
  const env = fabric.execution.envForTarget({ nodeId: 'local', cwd: process.cwd(), ...target })
  let text = ''
  const result = await env.exec(
    [process.execPath, '-e', `process.stdout.write(${expr})`],
    { ...(callEnv ? { env: callEnv } : {}), onOutput: (chunk) => { text += chunk } },
    BACKGROUND_CONTEXT,
  )
  assert.equal(result.ok, true)
  return text
}

test('local ScopedEnv env isolation: strips host HELMX_* vars, blocks forged/case-variant overrides, honors composer bindings', async (t) => {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(process.env)) {
    if (/^helmx_/i.test(key)) { saved[key] = process.env[key]; delete process.env[key] }
  }
  t.onTestFinished(() => {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
  })

  // 1. Without composer: fail-closed strips all 8 managed HELMX_* keys (including case variants).
  for (const [k, v] of [
    ['HELMX_TOKEN', 'host-token'], ['helmx_token', 'host-token-variant'], ['HELMX_CONVERSATION_ID', '999'],
    ['HELMX_CWD', '/wrong'], ['HELMX_ENV', '1'], ['HELMX_DATA_DIR', '/host/data'],
    ['HELMX_HUB_URL', 'http://wrong:1'], ['HELMX_NODE_ID', 'wrong-node'], ['HELMX_EXECUTION_SCOPE', 'helmx-stale'],
  ] as const) {
    if (!(k in saved)) saved[k] = process.env[k]
    process.env[k] = v
  }
  const stripped = await runNodeEnv(t, {}, {}, 'JSON.stringify(Object.keys(process.env).filter((k) => /^helmx_/i.test(k)))')
  assert.deepEqual(JSON.parse(stripped), [])

  // 2. Host + per-call forged HELMX_TOKEN never leaks when composer omits it.
  process.env.HELMX_TOKEN = 'host-private-credential'
  const scenarios: { id: number; options: FabricOpts; expr: string; env?: Record<string, string>; expected: string | Record<string, string> }[] = [
    { id: 8, options: { envOptions: () => ({ HELMX_CONVERSATION_ID: '8' }) },
      expr: 'process.env.HELMX_TOKEN ?? "absent"', env: { HELMX_TOKEN: 'spoofed-credential' }, expected: 'absent' },
    // 3. Composer-supplied managed variables take effect. Caller case variants cannot override them.
    { id: 5, options: { envOptions: ({ conversationId, cwd }) => ({ HELMX_CONVERSATION_ID: String(conversationId ?? 0), HELMX_CWD: cwd, HELMX_ENV: '1' }) },
      expr: 'process.env.HELMX_CONVERSATION_ID + "|" + process.env.HELMX_ENV', expected: '5|1' },
    { id: 7, options: { envOptions: () => ({ HELMX_TOKEN: 'managed', HELMX_CONVERSATION_ID: '7' }) },
      expr: 'JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^helmx_(token|conversation_id|hub_url)$/i.test(k))))',
      env: { helmx_token: 'spoof', Helmx_Conversation_Id: '900', helmx_hub_url: 'http://spoof' }, expected: { HELMX_TOKEN: 'managed', HELMX_CONVERSATION_ID: '7' } },
  ]
  for (const { options, id, expr, env, expected } of scenarios) {
    const value = await runNodeEnv(t, options, { conversationId: id }, expr, env)
    assert.deepEqual(typeof expected === 'string' ? value : JSON.parse(value), expected)
  }
})

test('two fabrics sharing a target descriptor isolate cwd, exec bindings, caches and node disposal', async t => {
  const target = { nodeId: 'box', cwd: '/work', conversationId: 42 }
  async function open(name: string) {
    const fabric = createTestFabric(t, {
      authenticate: () => true,
      envOptions: ({ cwd }) => ({ HELMX_CWD: cwd, INSTANCE: name }),
    })
    const calls: EnvExecInput[] = []
    const socket = await registerFakeNode(testRegistryOf(fabric), target.nodeId, { hostname: name, rpc: {
      envExec: async (input: EnvExecInput) => {
        calls.push(input)
        return { ok: true, value: { exitCode: 0 } }
      },
    } })
    return { fabric, socket, calls, env: fabric.execution.envForTarget(target) }
  }
  const [a, b] = await Promise.all([open('a'), open('b')])
  const shared = a.fabric.execution.envForTarget(target)
  a.env.cwd = '/other'
  async function check(instance: typeof a, name: string, cwd: string, env = instance.env) {
    assert.equal(env.cwd, cwd)
    assert.equal(env.target.cwd, cwd)
    assert.ok((await env.exec('pwd', {}, BACKGROUND_CONTEXT)).ok)
    const call = instance.calls.at(-1)!
    assert.deepEqual([call.cwd, call.env?.HELMX_CWD, call.env?.INSTANCE], [cwd, cwd, name])
  }
  await Promise.all([check(a, 'a', '/other'), check(b, 'b', '/work')])
  assert.equal(target.cwd, '/work')
  await check(a, 'a', '/work', shared)
  await check(a, 'a', '/work', a.fabric.execution.envForTarget(target))

  a.fabric.execution.evictConversation(target.conversationId)
  shared.cwd = '/evicted'
  assert.deepEqual([a.fabric.debugBaseCount(), b.fabric.debugBaseCount()], [0, 1])
  const active = a.fabric.execution.envForTarget(target)
  const waiting = a.fabric.execution.waitForOnline('absent', BACKGROUND_CONTEXT)
  await a.fabric.dispose()
  active.cwd = '/disposed'
  assert.equal(await waiting, false)
  assert.deepEqual([a.socket.readyState, b.socket.readyState], [a.socket.CLOSED, b.socket.OPEN])
  assert.deepEqual([a.fabric.debugBaseCount(), b.fabric.debugBaseCount()], [0, 1])
  assert.equal(b.fabric.control.get('box')?.hostname, 'b')
  await check(b, 'b', '/work')
  assert.equal(b.calls.length, 2)
})

test.for(['/a', '/b'])('cleanup owns watches and command output across cwd changes from %s to /b', async (cwd, t) => {
  const fabric = createTestFabric(t, { authenticate: () => true })
  const nodeId = 'box'
  const watches = new Map<string, string>()
  const started = deferred()
  const finish = deferred()
  const commands: EnvExecInput[] = []
  let events!: HubConnectionLocal
  const registration = await testRegistryOf(fabric).register(new FakeSocket() as unknown as WebSocket, {
    ...NODE_RPC_OFFER, nodeId, token: 'box:test', hostname: 'box', platform: 'linux',
    capabilities: { ...NODE_RPC_OFFER.capabilities, upgrades: false },
  }, local => {
    events = local
    return {
      $close() {},
      async envWatchOpen(input: EnvWatchOpen) {
        watches.set(input.watchId, input.cwd)
        return { ok: true, value: { mode: 'native' } }
      },
      async envWatchStop({ watchId }: { watchId: string }) {
        watches.delete(watchId)
        return { ok: true, value: null }
      },
      async envExec(input: EnvExecInput) {
        commands.push(input)
        if (commands.length === 3) started.resolve()
        await finish.promise
        return { ok: true, value: { exitCode: 0 } }
      },
    } as never
  })
  assert.ok(registration.accepted)
  const scope = (cwd: string) => fabric.execution.envForTarget({ nodeId, cwd, conversationId: 42 })
  const a = scope(cwd), b = scope('/b')
  assert.ok(a instanceof RemoteExecutionEnv && b instanceof RemoteExecutionEnv)
  const changes: string[] = [], output: string[] = []
  const watch = async (env: typeof a, name: string) => {
    const result = await env.watch([{ path: '.' }], () => changes.push(name), BACKGROUND_CONTEXT)
    assert.ok(result.ok)
  }
  const run = (env: typeof a, name: string) => env.exec(name, { onOutput: text => { output.push(text) } }, BACKGROUND_CONTEXT)
  await watch(a, 'a')
  await watch(b, 'b')
  const first = run(a, 'before')
  a.cwd = '/b'
  await watch(a, 'moved')
  const pending = [first, run(a, 'after'), run(b, 'peer')]
  try {
    await started.promise
    assert.equal(watches.size, cwd === '/b' ? 1 : 2)
    assert.equal(commands.find(c => c.command === 'before')?.cwd, cwd)
    assert.equal(commands.find(c => c.command === 'after')?.cwd, '/b')
    assert.deepEqual([a.outputHub.size, b.outputHub.size], [2, 1])
    await a.cleanup(BACKGROUND_CONTEXT)
    assert.deepEqual([a.outputHub.size, b.outputHub.size], [0, 1])
    assert.deepEqual([...watches.values()], ['/b'])
    for (const watchId of watches.keys()) events.onEnvWatchEvent({ watchId, change: { kind: 'overflow' } })
    for (const command of commands) events.onEnvExecOutput({ execId: command.execId, stream: 'stdout', text: String(command.command) })
    assert.deepEqual(changes, ['b'])
    assert.deepEqual(output, ['peer'])
    await b.cleanup(BACKGROUND_CONTEXT)
    assert.equal(watches.size, 0)
    assert.equal(fabric.control.hasActiveOutputSinks(nodeId), false)
  } finally {
    finish.resolve()
    await Promise.all(pending)
  }
})

test('fabric disposal releases a running command after cache eviction and a sibling command finishing', async t => {
  const fabric = createTestFabric(t, { authenticate: () => true })
  const started = deferred<string>(), finish = deferred()
  const aborted: string[] = []
  await registerFakeNode(testRegistryOf(fabric), 'box', { rpc: {
    envExec: async ({ command, execId }: EnvExecInput) => {
      if (command === 'long') { started.resolve(execId); await finish.promise }
      return { ok: true, value: { exitCode: 0 } }
    },
    envAbortExec: async (id: string) => { aborted.push(id) },
  } })
  const env = fabric.execution.envForTarget({ nodeId: 'box', cwd: '/a', conversationId: 42 })
  assert.ok(env instanceof RemoteExecutionEnv)
  const pending = env.exec('long', { onOutput: () => {} }, BACKGROUND_CONTEXT)
  try {
    const id = await started.promise
    env.cwd = '/b'
    assert.ok((await env.exec('short', {}, BACKGROUND_CONTEXT)).ok)
    fabric.execution.evictConversation(42)
    assert.equal(env.outputHub.size, 1)
    await fabric.dispose()
    assert.equal(env.outputHub.size, 0)
    assert.deepEqual(aborted, [id])
  } finally {
    finish.resolve()
    await pending
  }
})

test('newer connection supersedes old connection without routing stale callbacks; aborted/closed offline wait never hangs', async (t) => {
  const registry = createTestRegistry(t)
  const sockets = [new FakeSocket(), new FakeSocket()]
  const bindings: HubConnectionLocal[] = []
  const outputs: string[] = []
  registry.addOutputSink('box', (event) => outputs.push(event.text))
  for (const socket of sockets) {
    const res = await registry.register(
      socket as unknown as WebSocket,
      { ...NODE_RPC_OFFER, nodeId: 'box', token: 'box:test', hostname: 'test', platform: 'linux' },
      (bound) => { bindings.push(bound); return { $close() {} } as never },
    )
    assert.equal(res.accepted, true)
  }
  bindings[0]!.onEnvExecOutput({ execId: 'same', stream: 'stdout', text: 'old' })
  bindings[1]!.onEnvExecOutput({ execId: 'same', stream: 'stdout', text: 'new' })
  assert.deepEqual(outputs, ['new'])
  assert.equal(sockets[0]!.readyState, 3)

  const closedReg = createTestRegistry(t, { authenticate: () => false })
  const cancel = new AbortController()
  cancel.abort()
  assert.equal(await closedReg.waitForNodeOnline('offline', withAbortSignal(cancel.signal, BACKGROUND_CONTEXT)), undefined)
  await closedReg.close()
  assert.equal(await closedReg.waitForNodeOnline('offline', BACKGROUND_CONTEXT), undefined)
})

test('registration validates offers and discards a stale probe before publishing the socket', async t => {
  const registry = createTestRegistry(t)
  const input = { ...NODE_RPC_OFFER, nodeId: 'probe', token: 'probe:secret', hostname: 'h', platform: 'linux' }
  for (const patch of [{ rpcRange: undefined }, { upgradeRange: { min: 3, max: 2 } }, { capabilities: undefined }]) {
    const result = await registry.register(new FakeSocket() as unknown as WebSocket, { ...input, ...patch } as never, () => assert.fail('invalid offer reached attach'))
    assert.ok(!result.accepted && /manually/.test(result.reason))
  }
  const entered = deferred<void>()
  const release = deferred<void>()
  const stale = registry.register(new FakeSocket() as unknown as WebSocket, input, () => ({
    async nodeProbeUpgrade(probe: unknown) { entered.resolve(); await release.promise; return probe },
  }) as never)
  await entered.promise
  assert.equal(registry.get('probe'), undefined)
  const live = await registerFakeNode(registry, 'probe')
  release.resolve()
  assert.equal((await stale).accepted, false)
  const failed = await registry.register(new FakeSocket() as unknown as WebSocket, {
    ...input, upgradeAttemptId: 'candidate', pendingActivation: true,
  }, () => ({ nodeProbeUpgrade: async () => { throw new Error('unavailable') } }) as never)
  assert.ok(!failed.accepted && /manually/.test(failed.reason))
  assert.equal(registry.noteHeartbeat('probe', live as unknown as WebSocket), true)
  assert.ok(registry.getNodeEnvRpc('probe'))
})

test('an incompatible registration wakes offline waiters without exporting a business transport or callbacks', async t => {
  const registry = createTestRegistry(t)
  const input = { ...NODE_RPC_OFFER, nodeId: 'peer', token: 'peer:secret', hostname: 'h', platform: 'linux', rpcRange: { min: 2, max: 2 } }
  const pending = registry.waitForNodeOnline(input.nodeId, BACKGROUND_CONTEXT)
  const events: string[] = []
  registry.addOutputSink(input.nodeId, event => events.push(event.text))
  let callbacks!: HubConnectionLocal
  const result = await registry.register(new FakeSocket() as unknown as WebSocket, input, local => {
    callbacks = local
    return { $close() {}, nodeProbeUpgrade: async (probe: unknown) => probe } as never
  })
  assert.ok(result.accepted && result.protocol.upgradeVersion === 1)
  assert.equal(await pending, undefined)
  assert.equal(registry.getNodeEnvRpc(input.nodeId), undefined)
  callbacks.onEnvExecOutput({ execId: 'stale', text: 'ignored', stream: 'stdout' })
  assert.deepEqual(events, [])
  const env = new RemoteExecutionEnv(registry, { nodeId: input.nodeId, cwd: '/' })
  assert.equal((await env.exec('echo denied', {}, BACKGROUND_CONTEXT)).ok, false)
  await assert.rejects(env.readTextFile('/file', BACKGROUND_CONTEXT), { code: 'node_offline' })
})

test('abort between RPC resolution and dispatch never starts a remote command', async t => {
  const registry = createTestRegistry(t)
  const calls: EnvExecInput[] = []
  await registerFakeNode(registry, 'race', { rpc: {
    envExec: async (input: EnvExecInput) => { calls.push(input); return { ok: true, value: { exitCode: 0 } } },
  } })
  const env = new RemoteExecutionEnv(registry, { nodeId: 'race', cwd: '/' })
  const cancel = new AbortController()
  const operation = env.exec('echo ignored', {}, withAbortSignal(cancel.signal, BACKGROUND_CONTEXT))
  cancel.abort()
  const result = await operation
  assert.ok(!result.ok && result.error.code === 'aborted')
  assert.deepEqual(calls, [])
})

test('late exec completion after cleanup cannot release a new output subscription', async t => {
  const registry = createTestRegistry(t)
  const commands = [deferred<void>(), deferred<void>()]
  const starts = [deferred<string>(), deferred<string>()]
  let sequence = 0
  await registerFakeNode(registry, 'box', { rpc: {
    envExec: async ({ execId }: EnvExecInput) => {
      const i = sequence++
      starts[i]!.resolve(execId)
      await commands[i]!.promise
      return { ok: true, value: { exitCode: 0 } }
    },
  } })
  const env = new RemoteExecutionEnv(registry, { nodeId: 'box', cwd: '/' })
  const output: string[] = []
  const run = () => env.exec('echo hello', { onOutput: text => { output.push(text) } }, BACKGROUND_CONTEXT)
  const first = run()
  const stale = await starts[0]!.promise
  await env.cleanup(BACKGROUND_CONTEXT)
  const second = run()
  const current = await starts[1]!.promise
  env.onEnvExecOutput({ execId: stale, stream: 'stdout', text: 'old' })
  commands[0]!.resolve()
  await first
  const subscribed = registry.hasActiveOutputSinks('box')
  env.onEnvExecOutput({ execId: current, stream: 'stdout', text: 'new' })
  commands[1]!.resolve()
  await second
  assert.deepEqual([subscribed, output, env.outputHub.size, registry.hasActiveOutputSinks('box')], [true, ['new'], 0, false])
})
