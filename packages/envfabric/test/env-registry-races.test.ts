import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { WebSocket } from 'ws'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import type { HubConnectionLocal } from '../src/index.js'
import { createTestFabric, createTestRegistry, FakeSocket, type FabricOpts } from './helpers/envfabric-fixtures.js'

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
  const absent = await runNodeEnv(
    t,
    { envOptions: () => ({ HELMX_CONVERSATION_ID: '8' }) },
    { conversationId: 8 },
    'process.env.HELMX_TOKEN ?? "absent"',
    { HELMX_TOKEN: 'spoofed-credential' },
  )
  assert.equal(absent, 'absent')

  // 3. Composer-supplied managed variables take effect; caller case variants cannot override them.
  const bound = await runNodeEnv(
    t,
    { envOptions: ({ conversationId, cwd }) => ({ HELMX_CONVERSATION_ID: String(conversationId ?? 0), HELMX_CWD: cwd, HELMX_ENV: '1' }) },
    { conversationId: 5 },
    'process.env.HELMX_CONVERSATION_ID + "|" + process.env.HELMX_ENV',
  )
  assert.equal(bound, '5|1')

  const guarded = await runNodeEnv(
    t,
    { envOptions: () => ({ HELMX_TOKEN: 'managed', HELMX_CONVERSATION_ID: '7' }) },
    { conversationId: 7 },
    'JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^helmx_(token|conversation_id|hub_url)$/i.test(k))))',
    { helmx_token: 'spoof', Helmx_Conversation_Id: '900', helmx_hub_url: 'http://spoof' },
  )
  assert.deepEqual(JSON.parse(guarded), { HELMX_TOKEN: 'managed', HELMX_CONVERSATION_ID: '7' })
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
      { nodeId: 'box', token: 'box:test', hostname: 'test', platform: 'linux' },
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
