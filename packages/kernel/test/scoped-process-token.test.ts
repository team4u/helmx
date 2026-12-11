/**
 * Unit tests for `hxr~` scoped process tokens (`ProcessTokenAuthority`, `ctx.host.issueScopedProcessToken`,
 * lifecycle auto-revocation, `SecretStash` redaction, and host-stamped `PluginActionContext.callerPrincipal`).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  HelmxError,
  type PluginActionContext,
  type PluginDefinition,
  type ScopedProcessTokenHandle,
} from '@helmx/protocol'
import { PluginHost } from '../src/plugins/index.js'
import { MAX_SCOPED_ALLOW_ACTIONS, ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { SecretStash } from '../src/services/index.js'
import { createPluginHostBackendFixture, MemoryDocStore } from '../src/testing.js'
import { cleanupDir, makeTempDir } from './helpers.js'

const EMPTY_OBJ = { type: 'object', properties: {}, additionalProperties: false } as const
const ANY_OBJ = { type: 'object', additionalProperties: true } as const

test('ProcessTokenAuthority: hxr~ issuance, constant-time verification, tamper rejection, and dispose()', async () => {
  const dirA = await makeTempDir('helmx-scoped-tok-a-')
  const dirB = await makeTempDir('helmx-scoped-tok-b-')
  try {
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

    // Cross-instance verification for the same dataDir succeeds and deduplicates allowActions.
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

    // Different dataDir authority rejects as invalid (never falls back to not_process).
    assert.deepEqual(authB.verify(handle.token), { kind: 'invalid' })

    // Tampered MAC / tokenId / malformed hxr~ rejects as invalid without fallback.
    const tamperedMac = `${parts[0]}~${parts[1]}~${parts[2]!.slice(0, -1)}${parts[2]!.endsWith('0') ? '1' : '0'}`
    assert.deepEqual(authA.verify(tamperedMac), { kind: 'invalid' })
    assert.deepEqual(authA.verify('hxr~not-hex~also-bad'), { kind: 'invalid' })
    assert.deepEqual(authA.verify('hxr~only-two'), { kind: 'invalid' })

    // Unrelated token formats still classify as not_process so AccountPort can handle user tokens.
    assert.deepEqual(authA.verify('some-regular-account-token'), { kind: 'not_process' })

    // dispose() is idempotent and revokes immediately.
    handle.dispose()
    handle.dispose()
    assert.deepEqual(authA.verify(handle.token), { kind: 'invalid' })
  } finally {
    await cleanupDir(dirA)
    await cleanupDir(dirB)
  }
})

test('ProcessTokenAuthority: rejects invalid inputs, wildcards, and permanently forbidden actions', async () => {
  const dir = await makeTempDir('helmx-scoped-tok-val-')
  try {
    const auth = new ProcessTokenAuthority(dir)

    assert.throws(
      () =>
        auth.createScopedProcessToken({
          nodeId: 'bad/node',
          principal: 'plugin:ext:1',
          allowActions: ['ext.ping'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
    assert.throws(
      () =>
        auth.createScopedProcessToken({
          nodeId: 'local',
          principal: 'plugin:ext:bad~tilde',
          allowActions: ['ext.ping'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
    assert.throws(
      () =>
        auth.createScopedProcessToken({
          nodeId: 'local',
          principal: 'plugin:ext:1',
          allowActions: [],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
    assert.throws(
      () =>
        auth.createScopedProcessToken({
          nodeId: 'local',
          principal: 'plugin:ext:1',
          allowActions: ['ext.*'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )

    // MAX_SCOPED_ALLOW_ACTIONS ceiling is 512 (covers full top-level MCP action set).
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

    assert.throws(
      () =>
        auth.createScopedProcessToken({
          nodeId: 'local',
          principal: 'plugin:builtin:bulk:over',
          allowActions: [...maxActions, 'ext:bulk.act_overflow'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )

    for (const forbidden of [
      'core:credentials.list',
      'core:auth.login',
      'core:asks.answer',
      'core:asks.cancel',
    ]) {
      assert.throws(
        () =>
          auth.createScopedProcessToken({
            nodeId: 'local',
            principal: 'plugin:builtin:acp:w1',
            allowActions: [forbidden],
          }),
        (e: unknown) => e instanceof HelmxError && e.code === 'forbidden' && e.status === 403,
      )
    }
  } finally {
    await cleanupDir(dir)
  }
})

test('PluginHost: issueScopedProcessToken enforces plugin boundaries, redacts via SecretStash, and auto-revokes on disable', async () => {
  const dataDir = await makeTempDir('helmx-scoped-host-')
  const authority = new ProcessTokenAuthority(dataDir)
  const stash = new SecretStash()

  const host = new PluginHost({
    dataDir,
    docs: new MemoryDocStore(),
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      redact: (t) => stash.redact(t),
      issueScopedProcessToken: (scope) => {
        const handle = authority.createScopedProcessToken(scope)
        const releaseRedaction = stash.addRedaction(handle.token)
        return {
          token: handle.token,
          principal: handle.principal,
          dispose: () => {
            handle.dispose()
            releaseRedaction()
          },
        }
      },
    },
  })

  let extIssue: ((scope: Parameters<ScopedProcessTokenHandle['dispose']> extends never ? never : { nodeId: string; principal?: string; allowActions?: readonly string[] }) => ScopedProcessTokenHandle) | undefined
  let builtinIssue: ((scope: { nodeId: string; principal?: string; allowActions?: readonly string[] }) => ScopedProcessTokenHandle) | undefined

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
    definePlugin(ctx) {
      builtinIssue = (scope) => ctx.host.issueScopedProcessToken(scope)
    },
  }

  try {
    await host.register(extPlugin, { enabled: true })
    await host.register(otherPlugin, { enabled: true })
    await host.register(builtinPlugin, { enabled: true })

    // 1. Non-builtin plugin auto-prefixes bare subject and authorizes its own public action.
    const extHandle = extIssue!({
      nodeId: 'local',
      principal: 'term-1',
      allowActions: ['ext:alpha.ping'],
    })
    assert.equal(extHandle.principal, 'plugin:ext:alpha:term-1')
    assert.ok(!stash.redact(`Authorization: Bearer ${extHandle.token}`).includes(extHandle.token))
    assert.equal(authority.verify(extHandle.token).kind, 'process')

    // 2. Non-builtin plugin cannot spoof foreign principal, foreign plugin action, or ui action.
    assert.throws(
      () =>
        extIssue!({
          nodeId: 'local',
          principal: 'plugin:ext:beta:hijack',
          allowActions: ['ext:alpha.ping'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'forbidden' && e.status === 403,
    )
    assert.throws(
      () =>
        extIssue!({
          nodeId: 'local',
          principal: 'term-2',
          allowActions: ['ext:beta.read'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'forbidden' && e.status === 403,
    )
    assert.throws(
      () =>
        extIssue!({
          nodeId: 'local',
          principal: 'term-2',
          allowActions: ['ext:alpha.ui_only'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'forbidden' && e.status === 403,
    )

    // 3. Builtin plugin may delegate cross-plugin principal and cross-plugin public actions,
    //    but still cannot grant ui actions or permanently forbidden core actions.
    const builtinHandle = builtinIssue!({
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
    assert.throws(
      () =>
        builtinIssue!({
          nodeId: 'local',
          principal: 'plugin:builtin:swarm:grp-42:coder',
          allowActions: ['ext:alpha.ui_only'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'forbidden' && e.status === 403,
    )
    assert.throws(
      () =>
        builtinIssue!({
          nodeId: 'local',
          principal: 'plugin:builtin:swarm:grp-42:coder',
          allowActions: ['core:asks.answer'],
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'forbidden' && e.status === 403,
    )

    // 4. Disabling the issuing plugin automatically disposes its scoped tokens and clears redaction.
    await host.disable('ext:alpha')
    assert.deepEqual(authority.verify(extHandle.token), { kind: 'invalid' })
    // Builtin plugin's token remains active until disposed or builtin plugin disabled.
    assert.equal(authority.verify(builtinHandle.token).kind, 'process')
    builtinHandle.dispose()
    assert.deepEqual(authority.verify(builtinHandle.token), { kind: 'invalid' })
  } finally {
    await host.dispose().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('PluginHost.invokeAction: stamps verified callerPrincipal and always ignores caller-supplied callerPrincipal', async () => {
  const dataDir = await makeTempDir('helmx-caller-principal-')
  const seenContexts: PluginActionContext[] = []
  const host = new PluginHost({
    dataDir,
    docs: new MemoryDocStore(),
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
    },
  })

  try {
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

    // Caller-supplied callerPrincipal in context is ALWAYS stripped when caller identity has none.
    const spoofAttempt = await host.invokeAction(
      'ext:board',
      'post',
      {},
      { callerPrincipal: 'plugin:builtin:swarm:grp-1:spoofed' },
      { surface: 'http', authKind: 'user' },
    )
    assert.deepEqual(spoofAttempt, { callerPrincipal: null })
    assert.equal(seenContexts[0]?.callerPrincipal, undefined)

    // Host-verified caller.callerPrincipal overrides any caller-supplied value.
    const verifiedCall = await host.invokeAction(
      'ext:board',
      'post',
      {},
      { callerPrincipal: 'plugin:builtin:swarm:grp-1:spoofed' },
      {
        surface: 'http',
        authKind: 'process',
        callerPrincipal: 'plugin:builtin:swarm:grp-1:real-worker',
      },
    )
    assert.deepEqual(verifiedCall, {
      callerPrincipal: 'plugin:builtin:swarm:grp-1:real-worker',
    })
    assert.equal(seenContexts[1]?.callerPrincipal, 'plugin:builtin:swarm:grp-1:real-worker')
  } finally {
    await host.dispose().catch(() => {})
    await cleanupDir(dataDir)
  }
})
