/**
 * Unified `@` Context References unit & KernelRuntime integration tests:
 * - Pure helpers: `#L<start>(-L?<end>)?` parsing, UTF-8 safe truncation, dedup, `deriveConversationLive`;
 * - Real KernelRuntime + faux: `core:workspace` line slicing, empty text + fallback title, `/skill:<id>` order;
 * - Honest errors: 403 `path_outside_workspace` (.. & symlink), 415 binary, 409 `node_offline`, 404 missing/disabled;
 * - Plugin `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`, 24/64 KiB budgets, SecretStash redaction, `pi.inbox`, `contextHint`.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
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
import {
  assertRejectsCode,
  deferred,
  makeConversationSummary,
  useTempDir,
  waitFor,
} from './helpers.js'
import { makeSkillFixtureDir, openTestRuntime } from './helpers/runtime-fixture.js'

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

describe('context-references pure helpers', () => {
  it('parseWorkspaceReferenceId handles plain paths and #L ranges; rejects invalid ranges', () => {
    assert.deepEqual(parseWorkspaceReferenceId('src/index.ts'), { path: 'src/index.ts' })
    assert.deepEqual(parseWorkspaceReferenceId('notes/c#.md'), { path: 'notes/c#.md' })
    assert.deepEqual(parseWorkspaceReferenceId('src/app.ts#L12'), { path: 'src/app.ts', startLine: 12, endLine: 12 })
    assert.deepEqual(parseWorkspaceReferenceId('src/app.ts#L5-L10'), { path: 'src/app.ts', startLine: 5, endLine: 10 })
    assert.deepEqual(parseWorkspaceReferenceId('src/app.ts#L5-10'), { path: 'src/app.ts', startLine: 5, endLine: 10 })

    for (const bad of ['#L1-L2', '   #L1', 'src/a.ts#L0', 'src/a.ts#L10-L5']) {
      assert.throws(
        () => parseWorkspaceReferenceId(bad),
        (err: unknown) => err instanceof HelmxError && err.status === 400,
        `expected invalid workspace reference id '${bad}' to reject with 400`,
      )
    }
  })

  it('truncateUtf8Safe never splits multi-byte CJK characters or 4-byte emoji surrogate pairs', () => {
    const text = 'A你🚀B'
    assert.equal(truncateUtf8Safe(text, 0), '')
    assert.equal(truncateUtf8Safe(text, 1), 'A')
    assert.equal(truncateUtf8Safe(text, 3), 'A')
    assert.equal(truncateUtf8Safe(text, 4), 'A你')
    assert.equal(truncateUtf8Safe(text, 7), 'A你')
    assert.equal(truncateUtf8Safe(text, 8), 'A你🚀')
    assert.equal(truncateUtf8Safe(text, 9), 'A你🚀B')
    assert.ok(Buffer.byteLength(truncateUtf8Safe('🚀'.repeat(100), 15), 'utf8') <= 15)
    assert.equal(truncateUtf8Safe('🚀'.repeat(100), 15), '🚀'.repeat(3))
  })

  it('dedupeContextReferences preserves first-seen order keyed by provider + id', () => {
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

  it('deriveConversationLive reconstructs valid references on queuedInputs and drops malformed', () => {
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
          data: { id: 'q-ref-empty', text: 'hi', origin: 'human', createdAt: 101, references: [] },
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

describe('KernelRuntime unified @ Context References', () => {
  it('resolves core:workspace line ranges, deduplicates, fallback title, lightweight helmx.input', async (t) => {
    const workDir = await useTempDir(t, 'helmx-ctx-refs-work-')
    await mkdir(join(workDir, 'src'), { recursive: true })
    await writeFile(
      join(workDir, 'src', 'demo.ts'),
      ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'),
      'utf8',
    )

    const kernel = await openTestRuntime(t, { cwd: workDir })
    const capturedPrompts: string[] = []
    kernel.__faux.setResponses([
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('ok 1')
      },
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('ok 2')
      },
    ])

    const conv = await kernel.conversations.createConversation({ cwd: workDir })
    const ref: ContextReference = {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'src/demo.ts#L2-L4',
      label: 'Demo Slice',
      hint: 'src',
      icon: 'file-code',
    }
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
    assert.equal(kernel.conversations.getConversation(conv.id).title, 'Demo Slice')

    const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    const inputEntry = detail.entries.find((e) => e.kind === 'helmx.input')
    assert.ok(inputEntry)
    const data = inputEntry!.data as { text?: string; references?: ContextReference[] }
    assert.equal(data.text, '')
    assert.deepEqual(data.references, [ref])
    assert.equal(JSON.stringify(data).includes('line 2'), false)

    await kernel.conversations.submitInput(conv.id, 'Summarize lines 2 to 4', { references: [ref] })
    await kernel.conversations.waitForIdle(conv.id)
    assert.ok(capturedPrompts[1]!.endsWith('</referenced_context>\n\nSummarize lines 2 to 4'))
  })

  it('orders /skill:<id> before <referenced_context> and user remainder', async (t) => {
    const dataDir = await useTempDir(t, 'helmx-ctx-skill-data-')
    const workDir = await useTempDir(t, 'helmx-ctx-skill-work-')
    makeSkillFixtureDir(
      join(dataDir, 'skills'),
      'code-check',
      '---\nname: code-check\ndescription: check code\n---\nAlways inspect thoroughly.\n',
    )
    await writeFile(join(workDir, 'main.ts'), 'export const x = 42\n', 'utf8')

    const kernel = await openTestRuntime(t, { dir: dataDir, cwd: workDir })
    const capturedPrompts: string[] = []
    kernel.__faux.setResponses([
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('checked')
      },
    ])

    const conv = await kernel.conversations.createConversation({ title: 'skill+ref', cwd: workDir })
    await kernel.conversations.submitInput(conv.id, '/skill:code-check Review x', {
      references: [{ provider: CORE_WORKSPACE_REF_PROVIDER, id: 'main.ts', label: 'main.ts' }],
    })
    await kernel.conversations.waitForIdle(conv.id)

    const prompt = capturedPrompts[0]!
    const skillIdx = prompt.indexOf('<skill id="code-check">')
    const refIdx = prompt.indexOf('<referenced_context>')
    const bodyIdx = prompt.indexOf('Review x')
    assert.equal(skillIdx, 0, 'skill block must start at index 0')
    assert.ok(refIdx > skillIdx, '<referenced_context> must follow <skill>')
    assert.ok(bodyIdx > refIdx, 'user remainder must follow <referenced_context>')
  })

  it('enforces honest errors: 403 path escape, 415 binary, 409 node_offline, 404 missing provider', async (t) => {
    const root = await useTempDir(t, 'helmx-ctx-err-')
    const workDir = join(root, 'errors-work')
    const outsideDir = join(root, 'errors-outside')
    await mkdir(workDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'secret.txt'), 'outside secret', 'utf8')
    await symlink(join(outsideDir, 'secret.txt'), join(workDir, 'escape-link.txt'))
    await writeFile(join(workDir, 'pic.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    await writeFile(join(workDir, 'nul.txt'), new Uint8Array([0x61, 0x00, 0x62]))

    const kernel = await openTestRuntime(t, { cwd: workDir })
    const conv = await kernel.conversations.createConversation({ title: 'errors', cwd: workDir })
    const remoteConv = await kernel.conversations.createConversation({
      title: 'remote-offline',
      nodeId: 'remote-missing',
      cwd: '/remote/work',
    })

    const wsRef = (id: string, label = id): ContextReference => ({ provider: CORE_WORKSPACE_REF_PROVIDER, id, label })
    const errorCases: Array<[number, ContextReference, string, number]> = [
      [conv.id, wsRef('../errors-outside/secret.txt', 's'), 'path_outside_workspace', 403],
      [conv.id, wsRef('escape-link.txt', 'link'), 'path_outside_workspace', 403],
      [conv.id, wsRef('pic.png'), 'unsupported_media_type', 415],
      [conv.id, wsRef('nul.txt'), 'unsupported_media_type', 415],
      [remoteConv.id, wsRef('README.md', 'README'), 'node_offline', 409],
      [conv.id, { provider: 'ext:missing-notes', id: 'doc/1', label: 'Doc 1' }, 'reference_provider_unavailable', 404],
    ]
    for (const [cid, ref, code, status] of errorCases) {
      await assertRejectsCode(() => kernel.conversations.submitInput(cid, 'read', { references: [ref] }), code, status)
    }
  })

  it('resolves plugin resolver, enforces 24/64 KiB budgets, redacts secrets, rejects after disable', async (t) => {
    const workDir = await useTempDir(t, 'helmx-ctx-plugin-work-')
    const kernel = await openTestRuntime(t, { cwd: workDir })
    const capturedPrompts: string[] = []
    kernel.__faux.setResponses([
      (ctx) => {
        capturedPrompts.push(lastUserPromptText(ctx.messages as Array<{ role?: string; content?: unknown }>))
        return fauxAssistantMessage('resolved')
      },
    ])
    kernel.stash.addRedaction('sk-top-secret-token-xyz')

    const resolverCalls: Array<{ id: string; maxBytes: number }> = []
    const resolver: PluginContextResolver = {
      async resolve({ reference, maxBytes }) {
        resolverCalls.push({ id: reference.id, maxBytes })
        if (reference.id === 'secret-doc') {
          return { content: 'hello sk-top-secret-token-xyz world', totalBytes: 35 }
        }
        return {
          content: 'x'.repeat(30 * 1024),
          totalBytes: 30 * 1024,
          readMoreHint: `Use ext_read("${reference.id}") for sk-top-secret-token-xyz remainder`,
        }
      },
    }
    await kernel.plugins.register({
      id: 'ext:notes-demo',
      definePlugin(ctx) { ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, resolver) },
    })

    const conv = await kernel.conversations.createConversation({ title: 'budget-test', cwd: workDir })
    const refs: ContextReference[] = [
      { provider: 'ext:notes-demo', id: 'big-1', label: 'Big 1' },
      { provider: 'ext:notes-demo', id: 'big-2', label: 'Big 2' },
      { provider: 'ext:notes-demo', id: 'big-3', label: 'Big 3' },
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

    assert.deepEqual(resolverCalls, [
      { id: 'big-1', maxBytes: CONTEXT_REF_MAX_SINGLE_BYTES },
      { id: 'big-2', maxBytes: CONTEXT_REF_MAX_SINGLE_BYTES },
      { id: 'big-3', maxBytes: CONTEXT_REF_MAX_TOTAL_BYTES - 2 * CONTEXT_REF_MAX_SINGLE_BYTES },
    ])

    const prompt = capturedPrompts[0]!
    assert.ok(!prompt.includes('sk-top-secret-token-xyz'))
    assert.ok(prompt.includes('id="big-1" label="Big 1" truncated="true"'))
    assert.ok(prompt.includes('id="big-2" label="Big 2" truncated="true"'))
    assert.ok(prompt.includes('id="big-3" label="Big 3" truncated="true"'))
    assert.ok(prompt.includes('id="big-4-overflow" label="Overflow [REDACTED]" truncated="true"'))
    assert.ok(prompt.includes('budget (65536 bytes) exhausted'))
    assert.ok(prompt.includes('Use ext_read("big-1") for [REDACTED] remainder'))

    const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    assert.ok(!JSON.stringify(detail.entries.find((e) => e.kind === 'helmx.input')).includes('sk-top-secret-token-xyz'))

    await kernel.plugins.disable('ext:notes-demo')
    await assertRejectsCode(
      () =>
        kernel.conversations.submitInput(conv.id, 'after disable', {
          references: [{ provider: 'ext:notes-demo', id: 'big-1', label: 'Big 1' }],
        }),
      'reference_provider_unavailable',
      404,
    )
  })

  it('preserves references across queued pi.inbox live snapshots and turn_settled reconstruction', async (t) => {
    const workDir = await useTempDir(t, 'helmx-ctx-queued-work-')
    await writeFile(join(workDir, 'queued.md'), '# Queued Note\n', 'utf8')

    const started = deferred<void>()
    const held = deferred<ReturnType<typeof fauxAssistantMessage>>()
    t.onTestFinished(() => held.resolve(fauxAssistantMessage('first done')))

    const kernel = await openTestRuntime(t, { cwd: workDir })
    kernel.__faux.setResponses([
      async () => { started.resolve(); return held.promise },
      fauxAssistantMessage('follow-up done'),
    ])

    const settledInputs: ConversationInput[] = []
    await kernel.plugins.register({
      id: 'ext:settled-refs-spy',
      definePlugin(ctx) { ctx.hook.onTurnSettled((payload) => { settledInputs.push(...payload.inputs) }) },
    })
    const conv = await kernel.conversations.createConversation({ title: 'queued-refs', cwd: workDir })
    const firstSubmit = kernel.conversations.submitInput(conv.id, 'first turn')
    await started.promise

    const queuedRef: ContextReference = {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'queued.md',
      label: 'queued.md',
      icon: 'file-text',
    }
    await kernel.conversations.submitInput(conv.id, '', { whenBusy: 'followUp', references: [queuedRef] })

    const findLive = () =>
      (kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conv.id)
    await waitFor(() => (findLive()?.queuedInputs?.length ?? 0) === 1, 5_000)
    assert.deepEqual(findLive()!.queuedInputs![0]!.references, [queuedRef])

    held.resolve(fauxAssistantMessage('first done'))
    await firstSubmit
    await kernel.conversations.waitForIdle(conv.id)

    const settledWithRef = settledInputs.find((i) => (i.references?.length ?? 0) > 0)
    assert.ok(settledWithRef, 'turn_settled must carry reconstructed references')
    assert.deepEqual(settledWithRef!.references, [queuedRef])
  })

  it('validates and renders contextHint, redacts secrets, and enforces 1024-byte comment cap', async (t) => {
    const root = await useTempDir(t, 'helmx-ctx-hint-')
    const convSummary = makeConversationSummary({ id: 1, title: 'hint-test', profileId: 'default', cwd: root })
    const redact = (s: string): string => s.replaceAll('sk-hint-secret', '[REDACTED]')
    const unusedRead = async (): Promise<never> => { throw new Error('unused') }

    await assertRejectsCode(
      () =>
        resolveContextReferencesBlock({
          references: [{ provider: 'ext:bad-hint', id: 'doc-1', label: 'Doc 1' }],
          conversation: convSummary,
          readWorkspaceFile: unusedRead,
          resolvePluginContextResolver: () => ({
            async resolve() { return { content: 'ok', contextHint: 123 as unknown as string } },
          }),
          redact,
        }),
      'invalid_context_reference_result',
      500,
    )

    const blockOk = await resolveContextReferencesBlock({
      references: [
        { provider: 'ext:hints', id: 'excerpt', label: 'Excerpt' },
        { provider: 'ext:hints', id: 'plain', label: 'Plain' },
        { provider: 'ext:hints', id: 'huge-context', label: 'Huge Context' },
        { provider: 'ext:hints', id: 'huge-readmore', label: 'Huge ReadMore' },
      ],
      conversation: convSummary,
      readWorkspaceFile: unusedRead,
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
            return { content: 'small', totalBytes: 5, contextHint: '中'.repeat(600) }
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
    assert.ok(blockOk.includes('id="excerpt" label="Excerpt" truncated="false"'))
    assert.ok(blockOk.includes('<!-- Excerpt L10- -L11 secret [REDACTED] -->'))
    assert.ok(!blockOk.includes('SHOULD_NOT_APPEAR_WHEN_NOT_TRUNCATED'))
    assert.ok(!blockOk.includes('sk-hint-secret'))

    const plainMatch = blockOk.match(/<context_reference[^>]*id="plain"[^>]*>([\s\S]*?)<\/context_reference>/)
    assert.ok(plainMatch !== null && !plainMatch[1]!.includes('<!--'))

    const hugeCtxMatch = blockOk.match(
      /<context_reference[^>]*id="huge-context"[^>]*truncated="false">[\s\S]*?<!-- ([\s\S]*?) -->/,
    )
    assert.ok(hugeCtxMatch !== null)
    const hugeCtxBytes = Buffer.byteLength(hugeCtxMatch[1]!, 'utf8')
    assert.ok(hugeCtxBytes > 0 && hugeCtxBytes <= CONTEXT_REF_MAX_HINT_BYTES)
    assert.ok(!hugeCtxMatch[1]!.includes('\uFFFD'))

    const hugeRmMatch = blockOk.match(
      /<context_reference[^>]*id="huge-readmore"[^>]*truncated="true">[\s\S]*?<!-- ([\s\S]*?) -->/,
    )
    assert.ok(hugeRmMatch !== null)
    const hugeRmBytes = Buffer.byteLength(hugeRmMatch[1]!, 'utf8')
    assert.ok(hugeRmBytes > 0 && hugeRmBytes <= CONTEXT_REF_MAX_HINT_BYTES)
    assert.ok(!blockOk.includes('SHOULD_NOT_APPEAR_WHEN_TRUNCATED'))
    assert.ok(!hugeRmMatch[1]!.includes('\uFFFD'))
  })
})
