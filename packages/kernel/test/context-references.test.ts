/**
 * Unified `@` Context References unit & KernelRuntime integration tests.
 *
 * Covers:
 * 1. Pure helpers: `#L<start>(-L?<end>)?` parsing, UTF-8 codepoint-safe truncation (CJK + emoji),
 *    deduplication, and SecretStash redaction.
 * 2. Real KernelRuntime + faux provider:
 *    - `core:workspace` file resolution + 1-based line slicing + lightweight `helmx.input` persistence;
 *    - Empty text submission with `references` + `applyFirstInputTitle` fallback to `references[0].label`;
 *    - `/skill:<id>` ordering (`<skill>` first, then `<referenced_context>`, then user remainder);
 *    - Security & honesty boundaries: `403 path_outside_workspace` (.. & symlink), `409 node_offline`,
 *      `415 unsupported_media_type` (binary files), `404 reference_provider_unavailable` (missing/disabled plugin);
 *    - Active plugin `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID` resolution, 24 KiB per-item & 64 KiB total
 *      budgets, `truncated="true"` + `readMoreHint` comment (both per-item cap and 0-remaining budget);
 *    - SecretStash redaction across reference metadata, resolved content, hints, title, and SQLite;
 *    - Queued `pi.inbox` (`QueuedConversationInput.references`) and `turn_settled` reconstruction.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import {
  CONTEXT_REF_MAX_SINGLE_BYTES,
  CONTEXT_REF_MAX_TOTAL_BYTES,
  CORE_WORKSPACE_REF_PROVIDER,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  type ContextReference,
  type ConversationInput,
  type PluginContextResolver,
} from '@helmx/protocol'
import {
  CONTEXT_REF_MAX_HINT_BYTES,
  dedupeContextReferences,
  parseWorkspaceReferenceId,
  resolveContextReferencesBlock,
  truncateUtf8Safe,
} from '../src/runtime/context-references.js'
import { deriveConversationLive, type InboxItemLike } from '../src/runtime/entries.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor } from './helpers.js'

function lastUserPromptText(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) {
      return (msg.content as Array<{ type?: string; text?: string }>)
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('\n')
    }
  }
  return ''
}

describe('context-references pure helpers', { timeout: 60_000 }, () => {
  it('parseWorkspaceReferenceId handles plain paths, #L<n>, #L<n>-L<m>, #L<n>-<m>, and rejects invalid ranges', { timeout: 60_000 }, () => {
    assert.deepEqual(parseWorkspaceReferenceId('src/index.ts'), { path: 'src/index.ts' })
    assert.deepEqual(parseWorkspaceReferenceId('notes/c#.md'), { path: 'notes/c#.md' })
    assert.deepEqual(parseWorkspaceReferenceId('src/app.ts#L12'), {
      path: 'src/app.ts',
      startLine: 12,
      endLine: 12,
    })
    assert.deepEqual(parseWorkspaceReferenceId('src/app.ts#L5-L10'), {
      path: 'src/app.ts',
      startLine: 5,
      endLine: 10,
    })
    assert.deepEqual(parseWorkspaceReferenceId('src/app.ts#L5-10'), {
      path: 'src/app.ts',
      startLine: 5,
      endLine: 10,
    })

    for (const bad of ['#L1-L2', '   #L1', 'src/a.ts#L0', 'src/a.ts#L10-L5']) {
      assert.throws(
        () => parseWorkspaceReferenceId(bad),
        (err: unknown) => err instanceof HelmxError && err.status === 400,
        `expected invalid workspace reference id '${bad}' to reject with 400`,
      )
    }
  })

  it('truncateUtf8Safe never splits multi-byte CJK characters or 4-byte emoji surrogate pairs', { timeout: 60_000 }, () => {
    // '你' = 3 bytes, '🚀' = 4 bytes (UTF-16 surrogate pair)
    const text = 'A你🚀B'
    assert.equal(truncateUtf8Safe(text, 0), '')
    assert.equal(truncateUtf8Safe(text, 1), 'A')
    assert.equal(truncateUtf8Safe(text, 3), 'A') // 1 + 3 = 4 > 3
    assert.equal(truncateUtf8Safe(text, 4), 'A你')
    assert.equal(truncateUtf8Safe(text, 7), 'A你') // 4 + 4 = 8 > 7
    assert.equal(truncateUtf8Safe(text, 8), 'A你🚀')
    assert.equal(truncateUtf8Safe(text, 9), 'A你🚀B')
    assert.ok(Buffer.byteLength(truncateUtf8Safe('🚀'.repeat(100), 15), 'utf8') <= 15)
    assert.equal(truncateUtf8Safe('🚀'.repeat(100), 15), '🚀'.repeat(3))
  })

  it('dedupeContextReferences preserves first-seen order keyed by provider + id', { timeout: 60_000 }, () => {
    const refs: ContextReference[] = [
      { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'a.ts', label: 'A1' },
      { provider: 'builtin:notes', id: 'a.ts', label: 'Note A' },
      { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'a.ts', label: 'A2 duplicate' },
      { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'b.ts', label: 'B' },
    ]
    assert.deepEqual(
      dedupeContextReferences(refs).map((r) => `${r.provider}:${r.id}:${r.label}`),
      ['core:workspace:a.ts:A1', 'builtin:notes:a.ts:Note A', 'core:workspace:b.ts:B'],
    )
  })

  it('deriveConversationLive reconstructs valid references on queuedInputs and drops malformed entries', { timeout: 60_000 }, () => {
    const inbox: InboxItemLike[] = [
      {
        id: 5,
        mode: 'steer',
        entry: {
          kind: 'helmx.input',
          data: {
            id: 'q-ref-1',
            text: '',
            origin: 'human',
            createdAt: 100,
            references: [
              { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'src/a.ts', label: 'a.ts', hint: 'src' },
              { provider: '', id: 'bad', label: 'bad' },
            ],
          },
        },
      },
      {
        id: 6,
        mode: 'followUp',
        entry: {
          kind: 'helmx.input',
          data: {
            id: 'q-ref-empty',
            text: 'hi',
            origin: 'human',
            createdAt: 101,
            references: [],
          },
        },
      },
    ]
    const live = deriveConversationLive(1, undefined, 200, inbox)
    assert.deepEqual(live.queuedInputs?.[0]?.references, [
      { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'src/a.ts', label: 'a.ts', hint: 'src' },
    ])
    assert.equal(live.queuedInputs?.[1]?.references, undefined)
  })
})

describe('KernelRuntime unified @ Context References', { timeout: 60_000 }, () => {
  let root = ''

  before(async () => {
    root = await makeTempDir('helmx-ctx-refs-')
  }, { timeout: 60_000 })

  after(async () => {
    await cleanupDir(root)
  }, { timeout: 60_000 })

  it('resolves core:workspace files with line ranges, deduplicates, handles empty text + fallback title, and keeps helmx.input lightweight', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'ws-basic-data')
    const workDir = join(root, 'ws-basic-work')
    await mkdir(join(workDir, 'src'), { recursive: true })
    await writeFile(
      join(workDir, 'src', 'demo.ts'),
      ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'),
      'utf8',
    )

    const { models, faux } = makeFauxModels()
    const capturedPrompts: string[] = []
    faux.setResponses([
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('ok 1')
      },
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('ok 2')
      },
    ])

    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: workDir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ cwd: workDir })
      const ref: ContextReference = {
        provider: CORE_WORKSPACE_REF_PROVIDER,
        id: 'src/demo.ts#L2-L4',
        label: 'Demo Slice',
        hint: 'src',
        icon: 'file-code',
      }
      // Empty text + duplicate reference -> succeeds, deduplicates, auto-titles from references[0].label
      await kernel.conversations.submitInput(conv.id, '', {
        references: [ref, { ...ref, label: 'Duplicate Ignored' }],
      })
      await kernel.conversations.waitForIdle(conv.id)

      assert.equal(capturedPrompts.length, 1)
      assert.equal(
        capturedPrompts[0],
        [
          '<referenced_context>',
          '<context_reference provider="core:workspace" id="src/demo.ts#L2-L4" label="Demo Slice" truncated="false">',
          'line 2',
          'line 3',
          'line 4',
          '</context_reference>',
          '</referenced_context>',
        ].join('\n'),
      )

      // Auto-title falls back to first reference label when text & attachments are empty
      const summary = kernel.conversations.getConversation(conv.id)
      assert.equal(summary.title, 'Demo Slice')

      // Persisted helmx.input stores lightweight metadata only (no file body!)
      const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
      const inputEntry = detail.entries.find((e) => e.kind === 'helmx.input')
      assert.ok(inputEntry)
      const data = inputEntry!.data as { text?: string; references?: ContextReference[] }
      assert.equal(data.text, '')
      assert.deepEqual(data.references, [ref])
      assert.equal(JSON.stringify(data).includes('line 2'), false, 'helmx.input must not embed resolved file content')

      // Second turn: with non-empty user text, <referenced_context> is prepended ahead of user text
      await kernel.conversations.submitInput(conv.id, 'Summarize lines 2 to 4', {
        references: [ref],
      })
      await kernel.conversations.waitForIdle(conv.id)
      assert.ok(capturedPrompts[1]!.endsWith('</referenced_context>\n\nSummarize lines 2 to 4'))
    } finally {
      await kernel.close()
    }
  })

  it('orders /skill:<id> before <referenced_context> and user remainder', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'skill-order-data')
    const workDir = join(root, 'skill-order-work')
    await mkdir(join(dataDir, 'skills', 'code-check'), { recursive: true })
    await writeFile(
      join(dataDir, 'skills', 'code-check', 'SKILL.md'),
      '---\nname: code-check\ndescription: check code\n---\nAlways inspect thoroughly.\n',
      'utf8',
    )
    await mkdir(workDir, { recursive: true })
    await writeFile(join(workDir, 'main.ts'), 'export const x = 42\n', 'utf8')

    const { models, faux } = makeFauxModels()
    const capturedPrompts: string[] = []
    faux.setResponses([
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('checked')
      },
    ])

    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: workDir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'skill+ref', cwd: workDir })
      await kernel.conversations.submitInput(conv.id, '/skill:code-check Review x', {
        references: [{ provider: CORE_WORKSPACE_REF_PROVIDER, id: 'main.ts', label: 'main.ts' }],
      })
      await kernel.conversations.waitForIdle(conv.id)

      const prompt = capturedPrompts[0]!
      const skillIdx = prompt.indexOf('<skill id="code-check">')
      const refIdx = prompt.indexOf('<referenced_context>')
      const bodyIdx = prompt.indexOf('Review x')
      assert.ok(skillIdx === 0, 'skill block must start at index 0')
      assert.ok(refIdx > skillIdx, '<referenced_context> must follow <skill>')
      assert.ok(bodyIdx > refIdx, 'user remainder must follow <referenced_context>')
    } finally {
      await kernel.close()
    }
  })

  it('enforces honest errors: 403 path_outside_workspace (.. & symlink), 415 binary, 409 node_offline, and 404 disabled/missing provider', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'errors-data')
    const workDir = join(root, 'errors-work')
    const outsideDir = join(root, 'errors-outside')
    await mkdir(workDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'secret.txt'), 'outside secret', 'utf8')
    await symlink(join(outsideDir, 'secret.txt'), join(workDir, 'escape-link.txt'))
    await writeFile(join(workDir, 'pic.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    await writeFile(join(workDir, 'nul.txt'), new Uint8Array([0x61, 0x00, 0x62]))

    const { models } = makeFauxModels()
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: workDir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'errors', cwd: workDir })

      // 1. Lexical '..' escape -> 403 path_outside_workspace
      await assert.rejects(
        () =>
          kernel.conversations.submitInput(conv.id, 'read outside', {
            references: [{ provider: CORE_WORKSPACE_REF_PROVIDER, id: '../errors-outside/secret.txt', label: 'secret' }],
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
      )

      // 2. Symlink escape -> 403 path_outside_workspace
      await assert.rejects(
        () =>
          kernel.conversations.submitInput(conv.id, 'read link', {
            references: [{ provider: CORE_WORKSPACE_REF_PROVIDER, id: 'escape-link.txt', label: 'link' }],
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
      )

      // 3. Binary .png and NUL-byte file -> 415 unsupported_media_type
      for (const binFile of ['pic.png', 'nul.txt']) {
        await assert.rejects(
          () =>
            kernel.conversations.submitInput(conv.id, 'read bin', {
              references: [{ provider: CORE_WORKSPACE_REF_PROVIDER, id: binFile, label: binFile }],
            }),
          (err: unknown) => err instanceof HelmxError && err.code === 'unsupported_media_type' && err.status === 415,
          `expected 415 for binary file ${binFile}`,
        )
      }

      // 4. Offline remote node -> 409 node_offline (never falls back to local)
      const remoteConv = await kernel.conversations.createConversation({
        title: 'remote-offline',
        nodeId: 'remote-missing',
        cwd: '/remote/work',
      })
      await assert.rejects(
        () =>
          kernel.conversations.submitInput(remoteConv.id, 'read remote', {
            references: [{ provider: CORE_WORKSPACE_REF_PROVIDER, id: 'README.md', label: 'README' }],
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
      )

      // 5. Missing plugin provider -> 404 reference_provider_unavailable
      await assert.rejects(
        () =>
          kernel.conversations.submitInput(conv.id, 'read note', {
            references: [{ provider: 'ext:missing-notes', id: 'doc/1', label: 'Doc 1' }],
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'reference_provider_unavailable' && err.status === 404,
      )
    } finally {
      await kernel.close()
    }
  })

  it('resolves plugin HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, enforces 24 KiB / 64 KiB budgets, redacts secrets, and rejects once plugin is disabled', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'plugin-resolver-data')
    const workDir = join(root, 'plugin-resolver-work')
    await mkdir(workDir, { recursive: true })

    const { models, faux } = makeFauxModels()
    const capturedPrompts: string[] = []
    faux.setResponses([
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('resolved')
      },
    ])

    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: workDir,
      model: 'faux/faux-1',
      models,
    })
    try {
      kernel.stash.addRedaction('sk-top-secret-token-xyz')

      const resolverCalls: Array<{ id: string; maxBytes: number }> = []
      const resolver: PluginContextResolver = {
        async resolve({ reference, maxBytes }) {
          resolverCalls.push({ id: reference.id, maxBytes })
          if (reference.id === 'secret-doc') {
            return {
              content: 'hello sk-top-secret-token-xyz world',
              totalBytes: 35,
            }
          }
          // Return 30 KiB to test 24 KiB single cap + 64 KiB total cap across 4 refs
          return {
            content: 'x'.repeat(30 * 1024),
            totalBytes: 30 * 1024,
            readMoreHint: `Use ext_read("${reference.id}") for sk-top-secret-token-xyz remainder`,
          }
        },
      }
      await kernel.plugins.register({
        id: 'ext:notes-demo',
        definePlugin(ctx) {
          ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, resolver)
        },
      })

      const conv = await kernel.conversations.createConversation({ title: 'budget-test', cwd: workDir })
      // 3 large items (24 KiB + 24 KiB + 16 KiB = 64 KiB) + 4th item at 0 remaining budget + secret item first
      const refs: ContextReference[] = [
        {
          provider: 'ext:notes-demo',
          id: 'big-1',
          label: 'Big 1',
        },
        {
          provider: 'ext:notes-demo',
          id: 'big-2',
          label: 'Big 2',
        },
        {
          provider: 'ext:notes-demo',
          id: 'big-3',
          label: 'Big 3',
        },
        {
          provider: 'ext:notes-demo',
          id: 'big-4-overflow',
          label: 'Overflow sk-top-secret-token-xyz',
          hint: 'hint sk-top-secret-token-xyz',
          target: 'screen:ext:notes-demo/main?k=sk-top-secret-token-xyz',
        },
      ]

      await kernel.conversations.submitInput(conv.id, 'analyze all', { references: refs })
      await kernel.conversations.waitForIdle(conv.id)

      // Verify exact per-item maxBytes progression: 24 KiB -> 24 KiB -> 16 KiB -> 4th skipped at 0 remaining!
      assert.deepEqual(resolverCalls, [
        { id: 'big-1', maxBytes: CONTEXT_REF_MAX_SINGLE_BYTES },
        { id: 'big-2', maxBytes: CONTEXT_REF_MAX_SINGLE_BYTES },
        { id: 'big-3', maxBytes: CONTEXT_REF_MAX_TOTAL_BYTES - 2 * CONTEXT_REF_MAX_SINGLE_BYTES },
      ])

      const prompt = capturedPrompts[0]!
      assert.ok(!prompt.includes('sk-top-secret-token-xyz'), 'resolved prompt must redact all secrets in labels/content/hints')
      assert.ok(prompt.includes('id="big-1" label="Big 1" truncated="true"'))
      assert.ok(prompt.includes('id="big-2" label="Big 2" truncated="true"'))
      assert.ok(prompt.includes('id="big-3" label="Big 3" truncated="true"'))
      assert.ok(prompt.includes('id="big-4-overflow" label="Overflow [REDACTED]" truncated="true"'))
      assert.ok(prompt.includes('budget (65536 bytes) exhausted'), '0-remaining item must emit budget-exhausted readMoreHint')
      assert.ok(prompt.includes('Use ext_read("big-1") for [REDACTED] remainder'), 'plugin readMoreHint must be redacted and emitted')

      // Persisted helmx.input must also have redacted reference metadata
      const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
      const inputEntry = detail.entries.find((e) => e.kind === 'helmx.input')
      assert.ok(!JSON.stringify(inputEntry).includes('sk-top-secret-token-xyz'))

      // Disabling the plugin immediately rejects subsequent references with 404 reference_provider_unavailable
      await kernel.plugins.disable('ext:notes-demo')
      await assert.rejects(
        () =>
          kernel.conversations.submitInput(conv.id, 'after disable', {
            references: [{ provider: 'ext:notes-demo', id: 'big-1', label: 'Big 1' }],
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'reference_provider_unavailable' && err.status === 404,
      )
    } finally {
      await kernel.close()
    }
  })

  it('preserves references across queued pi.inbox live snapshots and turn_settled reconstruction', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'queued-refs-data')
    const workDir = join(root, 'queued-refs-work')
    await mkdir(workDir, { recursive: true })
    await writeFile(join(workDir, 'queued.md'), '# Queued Note\n', 'utf8')

    const { models, faux } = makeFauxModels()
    let entered!: () => void
    let release!: (msg: ReturnType<typeof fauxAssistantMessage>) => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { release = resolve })
    faux.setResponses([
      async () => {
        entered()
        return held
      },
      fauxAssistantMessage('follow-up done'),
    ])

    const settledInputs: ConversationInput[] = []
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: workDir,
      model: 'faux/faux-1',
      models,
    })
    try {
      await kernel.plugins.register({
        id: 'ext:settled-refs-spy',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((payload) => {
            settledInputs.push(...payload.inputs)
          })
        },
      })
      const conv = await kernel.conversations.createConversation({ title: 'queued-refs', cwd: workDir })
      const firstSubmit = kernel.conversations.submitInput(conv.id, 'first turn')
      await started

      const queuedRef: ContextReference = {
        provider: CORE_WORKSPACE_REF_PROVIDER,
        id: 'queued.md',
        label: 'queued.md',
        icon: 'file-text',
      }
      await kernel.conversations.submitInput(conv.id, '', {
        whenBusy: 'followUp',
        references: [queuedRef],
      })

      await waitFor(() => {
        const live = (kernel.events.currentSnapshot().conversationLives ?? []).find(
          (l) => l.conversationId === conv.id,
        )
        return (live?.queuedInputs?.length ?? 0) === 1
      }, 5_000)

      const live = (kernel.events.currentSnapshot().conversationLives ?? []).find(
        (l) => l.conversationId === conv.id,
      )!
      assert.deepEqual(live.queuedInputs![0]!.references, [queuedRef])

      release(fauxAssistantMessage('first done'))
      await firstSubmit
      await kernel.conversations.waitForIdle(conv.id)

      const settledWithRef = settledInputs.find((i) => (i.references?.length ?? 0) > 0)
      assert.ok(settledWithRef, 'turn_settled must carry reconstructed references')
      assert.deepEqual(settledWithRef!.references, [queuedRef])
    } finally {
      await kernel.close()
    }
  })

  it('validates and renders contextHint when non-truncated, redacts secrets, and enforces 1024-byte comment cap', { timeout: 60_000 }, async () => {
    const convSummary: Parameters<typeof resolveContextReferencesBlock>[0]['conversation'] = {
      id: 1,
      title: 'hint-test',
      profileId: 'default',
      tags: [],
      ownedBy: 'human',
      nodeId: 'local',
      cwd: root,
      model: 'faux/faux-1',
      thinkingLevel: '',
      status: 'idle',
      stateChangeSeq: 1,
      completionSeq: 1,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    const redact = (s: string): string => s.replaceAll('sk-hint-secret', '[REDACTED]')

    // 1. Non-string contextHint fails loudly with 500 invalid_context_reference_result
    await assert.rejects(
      () =>
        resolveContextReferencesBlock({
          references: [{ provider: 'ext:bad-hint', id: 'doc-1', label: 'Doc 1' }],
          conversation: convSummary,
          readWorkspaceFile: async () => {
            throw new Error('unused')
          },
          resolvePluginContextResolver: () => ({
            async resolve() {
              return { content: 'ok', contextHint: 123 as unknown as string }
            },
          }),
          redact,
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_context_reference_result' && err.status === 500,
    )

    // 2. Non-truncated reference emits sanitized & redacted contextHint while keeping truncated="false"
    const blockOk = await resolveContextReferencesBlock({
      references: [
        { provider: 'ext:hints', id: 'excerpt', label: 'Excerpt' },
        { provider: 'ext:hints', id: 'plain', label: 'Plain' },
        { provider: 'ext:hints', id: 'huge-context', label: 'Huge Context' },
        { provider: 'ext:hints', id: 'huge-readmore', label: 'Huge ReadMore' },
      ],
      conversation: convSummary,
      readWorkspaceFile: async () => {
        throw new Error('unused')
      },
      resolvePluginContextResolver: () => ({
        async resolve({ reference }) {
          if (reference.id === 'excerpt') {
            return {
              content: 'line 10\nline 11',
              totalBytes: Buffer.byteLength('line 10\nline 11', 'utf8'),
              readMoreHint: 'SHOULD_NOT_APPEAR_WHEN_NOT_TRUNCATED',
              contextHint: 'Excerpt L10--L11\nsecret sk-hint-secret',
            }
          }
          if (reference.id === 'plain') {
            return {
              content: 'short body',
              totalBytes: Buffer.byteLength('short body', 'utf8'),
              readMoreHint: 'FALLBACK_ONLY',
            }
          }
          if (reference.id === 'huge-context') {
            return {
              content: 'small',
              totalBytes: 5,
              contextHint: '中'.repeat(600),
            }
          }
          return {
            content: 'partial',
            totalBytes: 9999,
            readMoreHint: '🚀'.repeat(400),
            contextHint: 'SHOULD_NOT_APPEAR_WHEN_TRUNCATED',
          }
        },
      }),
      redact,
    })

    assert.ok(blockOk !== undefined)
    // Excerpt keeps truncated="false", emits sanitized+redacted contextHint, suppresses readMoreHint
    assert.ok(blockOk.includes('id="excerpt" label="Excerpt" truncated="false"'))
    assert.ok(blockOk.includes('<!-- Excerpt L10- -L11 secret [REDACTED] -->'))
    assert.ok(!blockOk.includes('SHOULD_NOT_APPEAR_WHEN_NOT_TRUNCATED'))
    assert.ok(!blockOk.includes('sk-hint-secret'))

    // Plain short reference emits NO XML comment at all
    const plainMatch = blockOk.match(/<context_reference[^>]*id="plain"[^>]*>([\s\S]*?)<\/context_reference>/)
    assert.ok(plainMatch !== null)
    assert.ok(!plainMatch[1]!.includes('<!--'), 'short reference without contextHint must emit no comment')

    // Huge contextHint capped <= 1024 UTF-8 bytes without splitting multibyte chars
    const hugeCtxMatch = blockOk.match(/<context_reference[^>]*id="huge-context"[^>]*truncated="false">[\s\S]*?<!-- ([\s\S]*?) -->/)
    assert.ok(hugeCtxMatch !== null)
    const hugeCtxBytes = Buffer.byteLength(hugeCtxMatch[1]!, 'utf8')
    assert.ok(hugeCtxBytes > 0 && hugeCtxBytes <= CONTEXT_REF_MAX_HINT_BYTES, `expected <= 1024B, got ${hugeCtxBytes}`)
    assert.ok(!hugeCtxMatch[1]!.includes('\uFFFD'))

    // Huge readMoreHint emitted when truncated="true", suppresses contextHint, capped <= 1024 UTF-8 bytes
    const hugeRmMatch = blockOk.match(/<context_reference[^>]*id="huge-readmore"[^>]*truncated="true">[\s\S]*?<!-- ([\s\S]*?) -->/)
    assert.ok(hugeRmMatch !== null)
    const hugeRmBytes = Buffer.byteLength(hugeRmMatch[1]!, 'utf8')
    assert.ok(hugeRmBytes > 0 && hugeRmBytes <= CONTEXT_REF_MAX_HINT_BYTES, `expected <= 1024B, got ${hugeRmBytes}`)
    assert.ok(!blockOk.includes('SHOULD_NOT_APPEAR_WHEN_TRUNCATED'))
    assert.ok(!hugeRmMatch[1]!.includes('\uFFFD'))
  })
})
