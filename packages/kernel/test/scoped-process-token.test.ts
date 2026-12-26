import { throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginActionContext, ScopedProcessTokenHandle } from '@helmx/protocol'
import { MAX_SCOPED_ALLOW_ACTIONS, ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { SecretStash } from '../src/services/index.js'
import { useTempDir } from './helpers.js'
import { makeTestPlugin, createTestPluginHost } from './helpers/plugin-fixture.js'

const EMPTY_OBJ = { type: 'object', properties: {}, additionalProperties: false } as const
const ANY_OBJ = { type: 'object', additionalProperties: true } as const

test('ProcessTokenAuthority: hxr~ issuance, constant-time verify, tamper/dispose, validation, 512 ceiling, and forbidden actions', (t) => {
  const dirA = useTempDir(t, 'helmx-scoped-tok-a-')
  const dirB = useTempDir(t, 'helmx-scoped-tok-b-')
  const authA = new ProcessTokenAuthority(dirA)
  const authA2 = new ProcessTokenAuthority(dirA)
  const authB = new ProcessTokenAuthority(dirB)

  const handle = authA.createScopedProcessToken({
    nodeId: 'local', conversationId: 7, principal: 'plugin:builtin:swarm:grp-1:worker-a',
    allowActions: ['builtin:swarm.board_post', 'builtin:swarm.board_read', 'builtin:swarm.board_post'],
  })
  const parts = handle.token.split('~')
  assert.ok(handle.token.startsWith('hxr~') && parts.length === 3)
  assert.match(parts[1]!, /^[0-9a-f]{64}$/)
  assert.match(parts[2]!, /^[0-9a-f]{64}$/)
  assert.equal(handle.principal, 'plugin:builtin:swarm:grp-1:worker-a')

  const verified = authA2.verify(handle.token)
  assert.deepEqual(verified, {
    kind: 'process',
    scope: { nodeId: 'local', conversationId: 7, principal: 'plugin:builtin:swarm:grp-1:worker-a', allowActions: ['builtin:swarm.board_post', 'builtin:swarm.board_read'] },
  })
  // Defensive copy
  if (verified.kind === 'process' && verified.scope?.allowActions) (verified.scope.allowActions as string[]).push('evil.action')
  const verifiedAgain = authA.verify(handle.token)
  assert.deepEqual(verifiedAgain.kind === 'process' ? verifiedAgain.scope?.allowActions : undefined, ['builtin:swarm.board_post', 'builtin:swarm.board_read'])

  assert.deepEqual(authB.verify(handle.token), { kind: 'invalid' })
  const tamperedMac = `${parts[0]}~${parts[1]}~${parts[2]!.slice(0, -1)}${parts[2]!.endsWith('0') ? '1' : '0'}`
  for (const bad of [tamperedMac, 'hxr~not-hex~also-bad', 'hxr~only-two']) assert.deepEqual(authA.verify(bad), { kind: 'invalid' })
  assert.deepEqual(authA.verify('some-regular-account-token'), { kind: 'not_process' })

  handle.dispose(); handle.dispose()
  assert.deepEqual(authA.verify(handle.token), { kind: 'invalid' })

  // Invalid inputs, MAX_SCOPED_ALLOW_ACTIONS (512), and forbidden actions
  for (const bad of [
    { nodeId: 'bad/node', principal: 'plugin:ext:1', allowActions: ['ext.ping'] },
    { nodeId: 'local', principal: 'plugin:ext:bad~tilde', allowActions: ['ext.ping'] },
    { nodeId: 'local', principal: 'plugin:ext:1', allowActions: [] },
    { nodeId: 'local', principal: 'plugin:ext:1', allowActions: ['ext.*'] },
  ]) {
    throwsCode(() => authA.createScopedProcessToken(bad), 'validation_error', 400)
  }

  assert.equal(MAX_SCOPED_ALLOW_ACTIONS, 512)
  const maxActions = Array.from({ length: MAX_SCOPED_ALLOW_ACTIONS }, (_, i) => `ext:bulk.act_${i}`)
  const maxHandle = authA.createScopedProcessToken({ nodeId: 'local', principal: 'plugin:builtin:bulk:top', allowActions: maxActions })
  const maxVer = authA.verify(maxHandle.token)
  assert.equal(maxVer.kind === 'process' ? maxVer.scope?.allowActions?.length : 0, 512)
  maxHandle.dispose()
  throwsCode(() => authA.createScopedProcessToken({ nodeId: 'local', principal: 'plugin:builtin:bulk:over', allowActions: [...maxActions, 'ext:bulk.act_overflow'] }), 'validation_error', 400)

  for (const forbidden of ['core:credentials.list', 'core:auth.login', 'core:asks.answer', 'core:asks.cancel']) {
    throwsCode(() => authA.createScopedProcessToken({ nodeId: 'local', principal: 'plugin:builtin:acp:w1', allowActions: [forbidden] }), 'forbidden', 403)
  }
})

test('PluginHost: issueScopedProcessToken boundaries/redaction/auto-revoke and invokeAction callerPrincipal anti-spoofing', async (t) => {
  const dataDir = useTempDir(t, 'helmx-scoped-host-')
  const authority = new ProcessTokenAuthority(dataDir)
  const stash = new SecretStash()
  const { host } = createTestPluginHost({
    dataDir,
    hostOverrides: {
      redact: (text) => stash.redact(text),
      issueScopedProcessToken: (scope) => {
        const handle = authority.createScopedProcessToken(scope)
        const releaseRedaction = stash.addRedaction(handle.token)
        return { token: handle.token, principal: handle.principal, dispose: () => { handle.dispose(); releaseRedaction() } }
      },
    },
  })
  t.onTestFinished(() => host.dispose().catch(() => {}))

  type IssueFn = (scope: { nodeId: string; principal?: string; allowActions?: readonly string[] }) => ScopedProcessTokenHandle
  let extIssue!: IssueFn
  let builtinIssue!: IssueFn
  const seenContexts: PluginActionContext[] = []

  await host.register(makeTestPlugin('ext:alpha', (ctx) => {
    ctx.action({ id: 'ping', description: 'Public ping', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: (_i, aCtx) => { seenContexts.push({ ...aCtx }); return { callerPrincipal: aCtx.callerPrincipal ?? null } } })
    ctx.action({ id: 'ui_only', description: 'UI action', visibility: 'ui', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ ok: true }) })
    extIssue = (scope) => ctx.host.issueScopedProcessToken(scope)
  }), { enabled: true })
  await host.register(makeTestPlugin('ext:beta', (ctx) => { ctx.action({ id: 'read', description: 'Public beta', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ ok: true }) }) }), { enabled: true })
  await host.register(makeTestPlugin('builtin:acp-test', (ctx) => { builtinIssue = (scope) => ctx.host.issueScopedProcessToken(scope) }), { enabled: true })

  // Non-builtin plugin auto-prefixes bare subject & cannot spoof foreign principal/action or ui action
  const extHandle = extIssue({ nodeId: 'local', principal: 'term-1', allowActions: ['ext:alpha.ping'] })
  assert.equal(extHandle.principal, 'plugin:ext:alpha:term-1')
  assert.ok(!stash.redact(`Authorization: Bearer ${extHandle.token}`).includes(extHandle.token))
  assert.equal(authority.verify(extHandle.token).kind, 'process')
  for (const scope of [
    { nodeId: 'local', principal: 'plugin:ext:beta:hijack', allowActions: ['ext:alpha.ping'] },
    { nodeId: 'local', principal: 'term-2', allowActions: ['ext:beta.read'] },
    { nodeId: 'local', principal: 'term-2', allowActions: ['ext:alpha.ui_only'] },
  ]) {
    throwsCode(() => extIssue(scope), 'forbidden', 403)
  }

  // Builtin delegates cross-plugin public actions; blocked from ui/forbidden actions
  const builtinHandle = builtinIssue({ nodeId: 'local', principal: 'plugin:builtin:swarm:grp-42:coder', allowActions: ['ext:alpha.ping', 'ext:beta.read'] })
  assert.equal(builtinHandle.principal, 'plugin:builtin:swarm:grp-42:coder')
  const verB = authority.verify(builtinHandle.token)
  assert.deepEqual(verB.kind === 'process' ? verB.scope?.allowActions : undefined, ['ext:alpha.ping', 'ext:beta.read'])
  for (const allowActions of [['ext:alpha.ui_only'], ['core:asks.answer']]) {
    throwsCode(() => builtinIssue({ nodeId: 'local', principal: 'plugin:builtin:swarm:grp-42:coder', allowActions }), 'forbidden', 403)
  }

  // invokeAction stamps verified callerPrincipal & ignores spoofed input context
  assert.deepEqual(await host.invokeAction('ext:alpha', 'ping', {}, { callerPrincipal: 'plugin:builtin:swarm:grp-1:spoofed' }, { surface: 'http', authKind: 'user' }), { callerPrincipal: null })
  assert.equal(seenContexts[0]?.callerPrincipal, undefined)
  assert.deepEqual(await host.invokeAction('ext:alpha', 'ping', {}, { callerPrincipal: 'plugin:builtin:swarm:grp-1:spoofed' }, { surface: 'http', authKind: 'process', callerPrincipal: 'plugin:builtin:swarm:grp-1:real-worker' }), { callerPrincipal: 'plugin:builtin:swarm:grp-1:real-worker' })
  assert.equal(seenContexts[1]?.callerPrincipal, 'plugin:builtin:swarm:grp-1:real-worker')

  // Disabling issuing plugin auto-revokes its tokens
  await host.disable('ext:alpha')
  assert.deepEqual(authority.verify(extHandle.token), { kind: 'invalid' })
  assert.equal(authority.verify(builtinHandle.token).kind, 'process')
  builtinHandle.dispose()
  assert.deepEqual(authority.verify(builtinHandle.token), { kind: 'invalid' })
})
