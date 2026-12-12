/**
 * Unit tests for `hxr~` scoped process tokens (`ProcessTokenAuthority`, `ctx.host.issueScopedProcessToken`,
 * lifecycle auto-revocation, `SecretStash` redaction, and host-stamped `PluginActionContext.callerPrincipal`).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type {
  PluginActionContext,
  PluginDefinition,
  ScopedProcessTokenHandle,
} from '@helmx/protocol'
import { MAX_SCOPED_ALLOW_ACTIONS, ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { SecretStash } from '../src/services/index.js'
import { useTempDir } from './helpers.js'
import { createTestPluginHost, throwsCode } from './helpers/plugins-fixture.js'

const EMPTY_OBJ = { type: 'object', properties: {}, additionalProperties: false } as const
const ANY_OBJ = { type: 'object', additionalProperties: true } as const

test('ProcessTokenAuthority: hxr~ issuance, constant-time verification, tamper rejection, dispose()', async (t) => {
  const dirA = await useTempDir(t, 'helmx-scoped-tok-a-')
  const dirB = await useTempDir(t, 'helmx-scoped-tok-b-')
  const authA = new ProcessTokenAuthority(dirA)
  const authA2 = new ProcessTokenAuthority(dirA)
  const authB = new ProcessTokenAuthority(dirB)

  const handle = authA.createScopedProcessToken({
    nodeId: 'local',
    conversationId: 7,
    principal: 'plugin:builtin:swarm:grp-1:worker-a',
    allowActions: ['builtin:swarm.board_post', 'builtin:swarm.board_read', 'builtin:swarm.board_post'],
  })

  assert.ok(handle.token.startsWith('hxr~'))
  const parts = handle.token.split('~')
  assert.equal(parts.length, 3)
  assert.match(parts[1]!, /^[0-9a-f]{64}$/)
  assert.match(parts[2]!, /^[0-9a-f]{64}$/)
  assert.equal(handle.principal, 'plugin:builtin:swarm:grp-1:worker-a')

  const verified = authA2.verify(handle.token)
  assert.deepEqual(verified, {
    kind: 'process',
    scope: {
      nodeId: 'local',
      conversationId: 7,
      principal: 'plugin:builtin:swarm:grp-1:worker-a',
      allowActions: ['builtin:swarm.board_post', 'builtin:swarm.board_read'],
    },
  })

  // Defensive copy: mutating verified scope does not corrupt registry state.
  if (verified.kind === 'process' && verified.scope?.allowActions) {
    ;(verified.scope.allowActions as string[]).push('evil.action')
  }
  const verifiedAgain = authA.verify(handle.token)
  assert.deepEqual(
    verifiedAgain.kind === 'process' ? verifiedAgain.scope?.allowActions : undefined,
    ['builtin:swarm.board_post', 'builtin:swarm.board_read'],
  )

  // Different dataDir authority & tampered tokens reject as invalid.
  assert.deepEqual(authB.verify(handle.token), { kind: 'invalid' })
  const tamperedMac = `${parts[0]}~${parts[1]}~${parts[2]!.slice(0, -1)}${parts[2]!.endsWith('0') ? '1' : '0'}`
  for (const bad of [tamperedMac, 'hxr~not-hex~also-bad', 'hxr~only-two']) {
    assert.deepEqual(authA.verify(bad), { kind: 'invalid' })
  }
  assert.deepEqual(authA.verify('some-regular-account-token'), { kind: 'not_process' })

  handle.dispose()
  handle.dispose()
  assert.deepEqual(authA.verify(handle.token), { kind: 'invalid' })
})

test('ProcessTokenAuthority: rejects invalid inputs, wildcards, and forbidden actions', async (t) => {
  const dir = await useTempDir(t, 'helmx-scoped-tok-val-')
  const auth = new ProcessTokenAuthority(dir)

  for (const bad of [
    { nodeId: 'bad/node', principal: 'plugin:ext:1', allowActions: ['ext.ping'] },
    { nodeId: 'local', principal: 'plugin:ext:bad~tilde', allowActions: ['ext.ping'] },
    { nodeId: 'local', principal: 'plugin:ext:1', allowActions: [] },
    { nodeId: 'local', principal: 'plugin:ext:1', allowActions: ['ext.*'] },
  ]) {
    throwsCode(() => auth.createScopedProcessToken(bad), 'validation_error', 400)
  }

  // MAX_SCOPED_ALLOW_ACTIONS ceiling is 512.
  assert.equal(MAX_SCOPED_ALLOW_ACTIONS, 512)
  const maxActions = Array.from({ length: MAX_SCOPED_ALLOW_ACTIONS }, (_, i) => `ext:bulk.act_${i}`)
  const maxHandle = auth.createScopedProcessToken({
    nodeId: 'local',
    principal: 'plugin:builtin:bulk:top',
    allowActions: maxActions,
  })
  const maxVerified = auth.verify(maxHandle.token)
  assert.equal(maxVerified.kind, 'process')
  assert.equal(maxVerified.kind === 'process' ? maxVerified.scope?.allowActions?.length : 0, 512)
  maxHandle.dispose()

  throwsCode(
    () =>
      auth.createScopedProcessToken({
        nodeId: 'local',
        principal: 'plugin:builtin:bulk:over',
        allowActions: [...maxActions, 'ext:bulk.act_overflow'],
      }),
    'validation_error',
    400,
  )

  for (const forbidden of [
    'core:credentials.list',
    'core:auth.login',
    'core:asks.answer',
    'core:asks.cancel',
  ]) {
    throwsCode(
      () =>
        auth.createScopedProcessToken({
          nodeId: 'local',
          principal: 'plugin:builtin:acp:w1',
          allowActions: [forbidden],
        }),
      'forbidden',
      403,
    )
  }
})

test('PluginHost: issueScopedProcessToken enforces boundaries, redacts, and auto-revokes', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-scoped-host-')
  const authority = new ProcessTokenAuthority(dataDir)
  const stash = new SecretStash()

  const { host } = createTestPluginHost({
    dataDir,
    hostOverrides: {
      redact: (text) => stash.redact(text),
      issueScopedProcessToken: (scope) => {
        const handle = authority.createScopedProcessToken(scope)
        const releaseRedaction = stash.addRedaction(handle.token)
        return {
          token: handle.token,
          principal: handle.principal,
          dispose: () => { handle.dispose(); releaseRedaction() },
        }
      },
    },
  })
  t.onTestFinished(() => host.dispose().catch(() => {}))

  type IssueFn = (scope: {
    nodeId: string
    principal?: string
    allowActions?: readonly string[]
  }) => ScopedProcessTokenHandle
  let extIssue!: IssueFn
  let builtinIssue!: IssueFn

  const extPlugin: PluginDefinition = {
    id: 'ext:alpha',
    definePlugin(ctx) {
      ctx.action({
        id: 'ping',
        description: 'Public ping',
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
      ctx.action({
        id: 'ui_only',
        description: 'UI action',
        visibility: 'ui',
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
      extIssue = (scope) => ctx.host.issueScopedProcessToken(scope)
    },
  }
  const otherPlugin: PluginDefinition = {
    id: 'ext:beta',
    definePlugin(ctx) {
      ctx.action({
        id: 'read',
        description: 'Public beta read',
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
    },
  }
  const builtinPlugin: PluginDefinition = {
    id: 'builtin:acp-test',
    definePlugin(ctx) { builtinIssue = (scope) => ctx.host.issueScopedProcessToken(scope) },
  }

  await host.register(extPlugin, { enabled: true })
  await host.register(otherPlugin, { enabled: true })
  await host.register(builtinPlugin, { enabled: true })

  // 1. Non-builtin plugin auto-prefixes bare subject and authorizes its own public action.
  const extHandle = extIssue({ nodeId: 'local', principal: 'term-1', allowActions: ['ext:alpha.ping'] })
  assert.equal(extHandle.principal, 'plugin:ext:alpha:term-1')
  assert.ok(!stash.redact(`Authorization: Bearer ${extHandle.token}`).includes(extHandle.token))
  assert.equal(authority.verify(extHandle.token).kind, 'process')

  // 2. Non-builtin plugin cannot spoof foreign principal, foreign plugin action, or ui action.
  for (const scope of [
    { nodeId: 'local', principal: 'plugin:ext:beta:hijack', allowActions: ['ext:alpha.ping'] },
    { nodeId: 'local', principal: 'term-2', allowActions: ['ext:beta.read'] },
    { nodeId: 'local', principal: 'term-2', allowActions: ['ext:alpha.ui_only'] },
  ]) {
    throwsCode(() => extIssue(scope), 'forbidden', 403)
  }

  // 3. Builtin plugin delegates cross-plugin public actions, still blocked from ui/forbidden actions.
  const builtinHandle = builtinIssue({
    nodeId: 'local',
    principal: 'plugin:builtin:swarm:grp-42:coder',
    allowActions: ['ext:alpha.ping', 'ext:beta.read'],
  })
  assert.equal(builtinHandle.principal, 'plugin:builtin:swarm:grp-42:coder')
  const verifiedBuiltin = authority.verify(builtinHandle.token)
  assert.equal(verifiedBuiltin.kind, 'process')
  assert.deepEqual(
    verifiedBuiltin.kind === 'process' ? verifiedBuiltin.scope?.allowActions : undefined,
    ['ext:alpha.ping', 'ext:beta.read'],
  )
  for (const allowActions of [['ext:alpha.ui_only'], ['core:asks.answer']]) {
    throwsCode(
      () => builtinIssue({ nodeId: 'local', principal: 'plugin:builtin:swarm:grp-42:coder', allowActions }),
      'forbidden',
      403,
    )
  }

  // 4. Disabling the issuing plugin automatically disposes its scoped tokens.
  await host.disable('ext:alpha')
  assert.deepEqual(authority.verify(extHandle.token), { kind: 'invalid' })
  assert.equal(authority.verify(builtinHandle.token).kind, 'process')
  builtinHandle.dispose()
  assert.deepEqual(authority.verify(builtinHandle.token), { kind: 'invalid' })
})

test('PluginHost.invokeAction: stamps verified callerPrincipal and ignores spoofed value', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-caller-principal-')
  const seenContexts: PluginActionContext[] = []
  const { host } = createTestPluginHost({ dataDir })
  t.onTestFinished(() => host.dispose().catch(() => {}))

  await host.register(
    {
      id: 'ext:board',
      definePlugin(ctx) {
        ctx.action({
          id: 'post',
          description: 'Record caller context',
          inputSchema: EMPTY_OBJ,
          outputSchema: ANY_OBJ,
          handler: (_input, actionCtx) => {
            seenContexts.push({ ...actionCtx })
            return { callerPrincipal: actionCtx.callerPrincipal ?? null }
          },
        })
      },
    },
    { enabled: true },
  )

  const spoofAttempt = await host.invokeAction(
    'ext:board',
    'post',
    {},
    { callerPrincipal: 'plugin:builtin:swarm:grp-1:spoofed' },
    { surface: 'http', authKind: 'user' },
  )
  assert.deepEqual(spoofAttempt, { callerPrincipal: null })
  assert.equal(seenContexts[0]?.callerPrincipal, undefined)

  const verifiedCall = await host.invokeAction(
    'ext:board',
    'post',
    {},
    { callerPrincipal: 'plugin:builtin:swarm:grp-1:spoofed' },
    { surface: 'http', authKind: 'process', callerPrincipal: 'plugin:builtin:swarm:grp-1:real-worker' },
  )
  assert.deepEqual(verifiedCall, { callerPrincipal: 'plugin:builtin:swarm:grp-1:real-worker' })
  assert.equal(seenContexts[1]?.callerPrincipal, 'plugin:builtin:swarm:grp-1:real-worker')
})
