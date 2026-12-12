/**
 * End-to-end core CLI tests against an in-process HTTP mock Hub (real fetch boundary):
 * conversations CRUD, thinkingLevel, asks, skills, providers/credentials, artifacts, search, models & filter.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  makeCliEnv,
  makeConversationSummary,
  makePluginSummary,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

test('conversations list (protocol-driven): omits default params, --all/--parent/--top-level map to queryParams, rejects invalid combinations client-side', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const listBody: unknown[] = []
  // Query keys and their order come from the protocol `queryParams` declaration; booleans serialize as true/false.
  const hub = await startMockHub(
    {
      'GET /api/conversations': () => ({ body: listBody }),
      'GET /api/conversations?all=true': () => ({ body: listBody }),
      'GET /api/conversations?parent=3': () => ({ body: listBody }),
      'GET /api/conversations?profileId=worker&parent=3': () => ({ body: listBody }),
      'GET /api/conversations?ownedBy=helmx': () => ({ body: listBody }),
      'GET /api/conversations?ownedBy=human&all=true': () => ({ body: listBody }),
      'GET /api/conversations?topLevelOnly=true': () => ({ body: listBody }),
      'GET /api/conversations?topLevelOnly=false': () => ({ body: listBody }),
      'GET /api/conversations?parent=3&topLevelOnly=false': () => ({ body: listBody }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  // Default: sends no query params (server defaults to top-level conversations)
  const top = await runCliCaptured(['conversations', 'list', '--json'], env)
  assert.equal(top.code, 0, top.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations')
  // `--all=false` is the server default and is omitted rather than sent as noise
  const allFalse = await runCliCaptured(['conversations', 'list', '--all=false', '--json'], env)
  assert.equal(allFalse.code, 0, allFalse.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations')
  // --all: requests all conversations
  const all = await runCliCaptured(['conversations', 'list', '--all', '--json'], env)
  assert.equal(all.code, 0, all.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?all=true')
  // --parent: requests direct child conversations
  const parent = await runCliCaptured(['conversations', 'list', '--parent', '3', '--json'], env)
  assert.equal(parent.code, 0, parent.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?parent=3')
  // Composes with existing filters (query key order follows protocol queryParams: profileId before parent)
  const combo = await runCliCaptured(['conversations', 'list', '--parent', '3', '--profile', 'worker', '--json'], env)
  assert.equal(combo.code, 0, combo.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?profileId=worker&parent=3')
  // Invalid --parent: rejected client-side without sending requests
  for (const bad of ['abc', '0', '-1', '2.5']) {
    const res = await runCliCaptured(['conversations', 'list', '--parent', bad, '--json'], env)
    assert.equal(res.code, 1, `--parent ${bad} should fail`)
    assert.ok(res.err.includes('parent'), `error should mention parent: ${res.err}`)
  }
  assert.equal(hub.hits.filter((h) => h.path.includes('parent=')).length, 2, 'invalid --parent must not trigger a request')
  // --all and --parent are mutually exclusive: rejected client-side
  const conflict = await runCliCaptured(['conversations', 'list', '--all', '--parent', '3', '--json'], env)
  assert.equal(conflict.code, 1)
  assert.ok(conflict.err.includes('mutually exclusive'), `error should note mutual exclusivity: ${conflict.err}`)
  // --owned-by passes through and validates enum client-side
  const autoOnly = await runCliCaptured(['conversations', 'list', '--owned-by', 'helmx', '--json'], env)
  assert.equal(autoOnly.code, 0, autoOnly.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?ownedBy=helmx')
  const allHuman = await runCliCaptured(['conversations', 'list', '--all', '--owned-by', 'human', '--json'], env)
  assert.equal(allHuman.code, 0, allHuman.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?ownedBy=human&all=true')
  const badOwner = await runCliCaptured(['conversations', 'list', '--owned-by', 'bot', '--json'], env)
  assert.equal(badOwner.code, 1)
  assert.equal(parseCliError(badOwner).code, 'invalid_flag_value')
  assert.ok(badOwner.err.includes('owned-by'), `error should mention owned-by: ${badOwner.err}`)
  // --top-level passes topLevelOnly=true/false and rejects mutual exclusion with --all / --parent
  const topTrue = await runCliCaptured(['conversations', 'list', '--top-level', '--json'], env)
  assert.equal(topTrue.code, 0, topTrue.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?topLevelOnly=true')
  const topFalse = await runCliCaptured(['conversations', 'list', '--top-level=false', '--json'], env)
  assert.equal(topFalse.code, 0, topFalse.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?topLevelOnly=false')
  const topAllConflict = await runCliCaptured(['conversations', 'list', '--top-level', '--all', '--json'], env)
  assert.equal(topAllConflict.code, 1)
  assert.ok(topAllConflict.err.includes('mutually exclusive'))
  const topParentConflict = await runCliCaptured(['conversations', 'list', '--top-level', '--parent', '3', '--json'], env)
  assert.equal(topParentConflict.code, 1)
  assert.ok(topParentConflict.err.includes('mutually exclusive'))
  // Only an explicit `--top-level` (=true) conflicts with --parent; `--top-level=false` composes with it
  const topFalseParent = await runCliCaptured(['conversations', 'list', '--top-level=false', '--parent', '3', '--json'], env)
  assert.equal(topFalseParent.code, 0, topFalseParent.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?parent=3&topLevelOnly=false')
  // The generated command accepts no positionals
  const stray = await runCliCaptured(['conversations', 'list', 'extra', '--json'], env)
  assert.equal(stray.code, 1)
  assert.equal(parseCliError(stray).code, 'unexpected_positional')
})

test('thinkingLevel CLI passthrough: global default, current conversation override, and Profile merge', async (t) => {
  const dir = useTempDir(t, 'helmx-thinking-cli-')
  const hub = await startMockHub(
    {
      'PUT /api/models/default': (body) => ({ body }),
      'PATCH /api/conversations/7': (body) => ({ body }),
      'GET /api/profiles/worker': () => ({ body: { id: 'worker', model: 'faux/model', name: 'Worker' } }),
      'PUT /api/profiles/worker': (body) => ({ body }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' })

  const defaults = await runCliCaptured(['models', 'default', '--thinking', 'high', '--json'], env)
  assert.equal(defaults.code, 0, defaults.err)
  assert.deepEqual(JSON.parse(defaults.out), { thinkingLevel: 'high' })

  const compaction = await runCliCaptured(['models', 'default', '--compaction', 'faux/compact-model', '--compaction-thinking', 'low', '--json'], env)
  assert.equal(compaction.code, 0, compaction.err)
  assert.deepEqual(JSON.parse(compaction.out), { compactionModel: 'faux/compact-model', compactionThinkingLevel: 'low' })

  const clearCompaction = await runCliCaptured(['models', 'default', '--compaction=', '--compaction-thinking=', '--json'], env)
  assert.equal(clearCompaction.code, 0, clearCompaction.err)
  assert.deepEqual(JSON.parse(clearCompaction.out), { compactionModel: '', compactionThinkingLevel: '' })

  // Per-model thinking defaults: provider/model=level (modelId may itself contain slashes); empty level clears.
  const perModel = await runCliCaptured(['models', 'default', '--model-thinking', 'openrouter/vendor/nested-model=high', '--json'], env)
  assert.equal(perModel.code, 0, perModel.err)
  assert.deepEqual(JSON.parse(perModel.out), { modelThinking: 'openrouter/vendor/nested-model', modelThinkingLevel: 'high' })

  const perModelClear = await runCliCaptured(['models', 'default', '--model-thinking', 'openrouter/vendor/nested-model=', '--json'], env)
  assert.equal(perModelClear.code, 0, perModelClear.err)
  assert.deepEqual(JSON.parse(perModelClear.out), { modelThinking: 'openrouter/vendor/nested-model', modelThinkingLevel: '' })

  const perModelCombined = await runCliCaptured(['models', 'default', '--thinking', 'low', '--model-thinking', 'faux/faux-1=max', '--json'], env)
  assert.equal(perModelCombined.code, 0, perModelCombined.err)
  assert.deepEqual(JSON.parse(perModelCombined.out), { thinkingLevel: 'low', modelThinking: 'faux/faux-1', modelThinkingLevel: 'max' })

  // Missing '=' is rejected client-side without sending a request.
  const beforeHits = hub.hits.length
  const perModelBad = await runCliCaptured(['models', 'default', '--model-thinking', 'faux/faux-1', '--json'], env)
  assert.equal(perModelBad.code, 1)
  assert.ok(perModelBad.err.includes('model-thinking'), `error should mention model-thinking: ${perModelBad.err}`)
  assert.equal(hub.hits.length, beforeHits, 'invalid --model-thinking must not trigger a request')

  const conversation = await runCliCaptured(['conversations', 'update', '--current', '--thinking=', '--json'], env)
  assert.equal(conversation.code, 0, conversation.err)
  assert.deepEqual(JSON.parse(conversation.out), { thinkingLevel: '' })

  const profile = await runCliCaptured(['profiles', 'update', 'worker', '--thinking', 'high', '--json'], env)
  assert.equal(profile.code, 0, profile.err)
  assert.deepEqual(JSON.parse(profile.out), { id: 'worker', model: 'faux/model', name: 'Worker', thinkingLevel: 'high' })
})

test('conversations create/send/abort/update/delete paths, bodies, and --current', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'POST /api/conversations': (body) => ({ body: { id: 7, ...(body as object) } }),
      'POST /api/conversations/7/input': (body) => ({ body: { ok: true, echo: body } }),
      'POST /api/conversations/7/abort': () => ({ body: { ok: true } }),
      'PATCH /api/conversations/7': (body) => ({ body: { id: 7, ...(body as object) } }),
      'POST /api/conversations/bulk-delete': (body) => {
        const ids = (body as { ids: number[] }).ids
        const blocked = new Set([1])
        return {
          body: {
            deleted: ids.filter((id) => !blocked.has(id)),
            failures: ids
              .filter((id) => blocked.has(id))
              .map((id) => ({ id, code: 'conversation_managed_by_plugin', message: 'conversation is managed by an enabled plugin and cannot be deleted' })),
          },
        }
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const created = await runCliCaptured(['conversations', 'create', '--title', 'task', '--tags', 'a,b', '--model', 'openai/gpt', '--json'], env)
  assert.equal(created.code, 0, created.err)
  assert.equal(JSON.parse(created.out).id, 7)
  const createHit = hub.recorded.hits.find((h) => h.path === '/api/conversations')!
  assert.deepEqual(createHit.body, { title: 'task', tags: ['a', 'b'], model: 'openai/gpt' })

  // --parent-conversation-id forwards parentConversationId and rejects invalid values client-side
  const createdChild = await runCliCaptured(
    ['conversations', 'create', '--title', 'child', '--parent-conversation-id', '7', '--json'],
    env,
  )
  assert.equal(createdChild.code, 0, createdChild.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { title: 'child', parentConversationId: 7 })
  const createHitsBeforeBadParent = hub.recorded.hits.length
  for (const badParent of ['0', '-1', '1.5', 'abc', '9007199254740992']) {
    const bad = await runCliCaptured(['conversations', 'create', '--parent-conversation-id', badParent, '--json'], env)
    assert.equal(bad.code, 1, `expected rejection for --parent-conversation-id ${badParent}`)
    assert.equal(parseCliError(bad).code, 'invalid_flag_value')
  }
  assert.equal(hub.recorded.hits.length, createHitsBeforeBadParent, 'invalid --parent-conversation-id must not hit Hub')

  const sent = await runCliCaptured(['send', '7', '你好 世界', '--when-busy', 'followUp', '--origin', 'agent', '--json'], env)
  assert.equal(sent.code, 0, sent.err)
  const sendHit = hub.recorded.hits.find((h) => h.path === '/api/conversations/7/input')!
  assert.deepEqual(sendHit.body, { text: '你好 世界', whenBusy: 'followUp', origin: 'agent' })

  const sentWithModel = await runCliCaptured(
    ['send', '7', 'think once', '--model', 'tier/deep', '--thinking', 'high', '--json'],
    env,
  )
  assert.equal(sentWithModel.code, 0, sentWithModel.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, {
    text: 'think once',
    model: 'tier/deep',
    thinkingLevel: 'high',
  })

  const sentWithSessionScope = await runCliCaptured(
    ['send', '7', 'switch session', '--model', 'tier/deep', '--model-scope', 'session', '--json'],
    env,
  )
  assert.equal(sentWithSessionScope.code, 0, sentWithSessionScope.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, {
    text: 'switch session',
    model: 'tier/deep',
    modelScope: 'session',
  })

  const badSendModelScopeNoModel = await runCliCaptured(['send', '7', 'x', '--model-scope', 'session', '--json'], env)
  assert.equal(badSendModelScopeNoModel.code, 1)
  assert.equal(parseCliError(badSendModelScopeNoModel).code, 'invalid_flag_value')

  const badSendModelScopeValue = await runCliCaptured(['send', '7', 'x', '--model', 'tier/deep', '--model-scope', 'forever', '--json'], env)
  assert.equal(badSendModelScopeValue.code, 1)
  assert.equal(parseCliError(badSendModelScopeValue).code, 'invalid_flag_value')

  const badSendModel = await runCliCaptured(['send', '7', 'x', '--model', 'noslash', '--json'], env)
  assert.equal(badSendModel.code, 1)
  assert.equal(parseCliError(badSendModel).code, 'invalid_flag_value')

  const badSendThinking = await runCliCaptured(['send', '7', 'x', '--thinking', 'ultra', '--json'], env)
  assert.equal(badSendThinking.code, 1)
  assert.equal(parseCliError(badSendThinking).code, 'invalid_flag_value')

  const sentCurrent = await runCliCaptured(['send', '--current', 'hi', '--json'], { ...env, HELMX_CONVERSATION_ID: '7' })
  assert.equal(sentCurrent.code, 0, sentCurrent.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/conversations/7/input')

  const aborted = await runCliCaptured(['abort', '--current', '--json'], { ...env, HELMX_CONVERSATION_ID: '7' })
  assert.equal(aborted.code, 0, aborted.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/conversations/7/abort')

  const updated = await runCliCaptured(['conversations', 'update', '7', '--pinned', '--unread=false', '--json'], env)
  assert.equal(updated.code, 0, updated.err)
  const patchHit = hub.recorded.hits.find((h) => h.method === 'PATCH')!
  assert.deepEqual(patchHit.body, { pinned: true, unread: false })

  // --clear-error acknowledges the latest turn failure (PATCH { clearError: true }); =false restores reporting
  const acknowledged = await runCliCaptured(['conversations', 'update', '7', '--clear-error', '--json'], env)
  assert.equal(acknowledged.code, 0, acknowledged.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { clearError: true })
  const unacknowledged = await runCliCaptured(['conversations', 'update', '7', '--clear-error=false', '--json'], env)
  assert.equal(unacknowledged.code, 0, unacknowledged.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { clearError: false })

  // --tags on conversations update supports comma-separated, JSON array, and empty-array clearing
  const tagged = await runCliCaptured(['conversations', 'update', '7', '--tags', 'archived, review', '--json'], env)
  assert.equal(tagged.code, 0, tagged.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { tags: ['archived', 'review'] })
  const clearedTags = await runCliCaptured(['conversations', 'update', '7', '--tags', '[]', '--json'], env)
  assert.equal(clearedTags.code, 0, clearedTags.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { tags: [] })

  // Empty --model clears model override (PATCH { model: '' }); CLI must support both forms
  const cleared = await runCliCaptured(['conversations', 'update', '7', '--model', '', '--json'], env)
  assert.equal(cleared.code, 0, cleared.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { model: '' })
  const clearedInline = await runCliCaptured(['conversations', 'update', '7', '--model=', '--json'], env)
  assert.equal(clearedInline.code, 0, clearedInline.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { model: '' })
  // Normal overrides pass through verbatim
  const overridden = await runCliCaptured(['conversations', 'update', '7', '--model', 'openai/gpt-4o', '--json'], env)
  assert.equal(overridden.code, 0, overridden.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { model: 'openai/gpt-4o' })

  // Single delete rides the same bulk endpoint with a one-element ids body
  const deleted = await runCliCaptured(['conversations', 'delete', '7', '--json'], env)
  assert.equal(deleted.code, 0, deleted.err)
  assert.deepEqual(JSON.parse(deleted.out), { deleted: [7], failures: [] })
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { ids: [7] })

  // Plugin-managed per-item failure: full partial-success result stays on stdout + exit 1
  const forbidden = await runCliCaptured(['conversations', 'delete', '1', '7', '--json'], env)
  assert.equal(forbidden.code, 1)
  const forbiddenResult = JSON.parse(forbidden.out)
  assert.deepEqual(forbiddenResult.deleted, [7])
  assert.equal(forbiddenResult.failures.length, 1)
  assert.equal(forbiddenResult.failures[0].code, 'conversation_managed_by_plugin')

  // Human mode: per-item lines + final aggregate; duplicates are collapsed client-side
  const human = await runCliCaptured(['conversations', 'delete', '7', '7'], env)
  assert.equal(human.code, 0, human.err)
  assert.ok(human.out.includes('#7 deleted'))
  assert.ok(human.out.includes('deleted 1, failed 0'))
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { ids: [7] })

  // Managed-turn self-delete guard (same fail-closed shape as self_watch_forbidden)
  const selfDelete = await runCliCaptured(['conversations', 'delete', '42', '7', '--json'], {
    ...env,
    HELMX_ENV: '1',
    HELMX_CONVERSATION_ID: '42',
  })
  assert.equal(selfDelete.code, 1)
  assert.equal(parseCliError(selfDelete).code, 'self_delete_forbidden')

  // --current + explicit ids stay mutually exclusive; a bare delete requires a target
  const conflict = await runCliCaptured(['conversations', 'delete', '7', '--current', '--json'], { ...env, HELMX_CONVERSATION_ID: '7' })
  assert.equal(conflict.code, 1)
  assert.equal(parseCliError(conflict).code, 'conflicting_flags')
  const bare = await runCliCaptured(['conversations', 'delete', '--json'], env)
  assert.equal(bare.code, 1)
  assert.equal(parseCliError(bare).code, 'missing_conversation_target')

  const deletedCurrent = await runCliCaptured(['conversations', 'delete', '--current', '--json'], { ...env, HELMX_CONVERSATION_ID: '7' })
  assert.equal(deletedCurrent.code, 0, deletedCurrent.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { ids: [7] })
})

test('--current missing/invalid and explicit missing IDs fail explicitly', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub({}, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir)

  const missing = await runCliCaptured(['send', '--current', 'x', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'current_conversation_missing')

  const bad = await runCliCaptured(['send', 'abc', 'x', '--json'], env)
  assert.equal(bad.code, 1)
  assert.equal(parseCliError(bad).code, 'invalid_id')

  const none = await runCliCaptured(['abort', '--json'], env)
  assert.equal(none.code, 1)
  assert.equal(parseCliError(none).code, 'missing_conversation_target')
})

test('asks answer sends answers JSON and expectedStateSeq', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'POST /api/asks/ask-1/answer': () => ({ body: { askId: 'ask-1', answers: {}, answeredAt: 1 } }),
      'GET /api/asks': () => ({ body: [] }),
    },
    { autoRegisterCleanup: t },
  )
  const r = await runCliCaptured(['asks', 'answer', 'ask-1', '--answers', '{"field":"value","tags":["a","b"]}', '--expected-state-seq', '10', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(r.code, 0, r.err)
  const hit = hub.recorded.hits.find((h) => h.path === '/api/asks/ask-1/answer')!
  assert.deepEqual(hit.body, { answers: { field: 'value', tags: ['a', 'b'] }, expectedStateSeq: 10 })
})

test('asks list supports --conversation, --current, and --status filters while keeping bare invocation unchanged', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-asks-filter-')
  const hub = await startMockHub(
    {
      'GET /api/asks': () => ({ body: [] }),
      'GET /api/asks?conversationId=21&status=pending': () => ({ body: [] }),
      'GET /api/asks?conversationId=7&status=answered': () => ({ body: [] }),
      'POST /api/conversations/1/input': () => ({ body: { submissionId: 'sub-1' }, status: 202 }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const bare = await runCliCaptured(['asks', 'list', '--json'], env)
  assert.equal(bare.code, 0, bare.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/asks')

  const filtered = await runCliCaptured(['asks', 'list', '--conversation', '21', '--status', 'pending', '--json'], env)
  assert.equal(filtered.code, 0, filtered.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/asks?conversationId=21&status=pending')

  const byCurrent = await runCliCaptured(['asks', 'list', '--current', '--status', 'answered', '--json'], {
    ...env,
    HELMX_CONVERSATION_ID: '7',
  })
  assert.equal(byCurrent.code, 0, byCurrent.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/asks?conversationId=7&status=answered')

  const conflict = await runCliCaptured(['asks', 'list', '--conversation', '1', '--current', '--json'], {
    ...env,
    HELMX_CONVERSATION_ID: '7',
  })
  assert.equal(conflict.code, 1)
  assert.equal(parseCliError(conflict).code, 'conflicting_flags')

  const badConv = await runCliCaptured(['asks', 'list', '--conversation', '0', '--json'], env)
  assert.equal(badConv.code, 1)
  assert.equal(parseCliError(badConv).code, 'invalid_flag_value')

  const badStatus = await runCliCaptured(['asks', 'list', '--status', 'done', '--json'], env)
  assert.equal(badStatus.code, 1)
  assert.equal(parseCliError(badStatus).code, 'invalid_flag_value')

  const sendRejectAsk = await runCliCaptured(['send', '1', 'hello', '--when-pending-ask', 'reject', '--json'], env)
  assert.equal(sendRejectAsk.code, 0, sendRejectAsk.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { text: 'hello', whenPendingAsk: 'reject' })

  const badPendingAsk = await runCliCaptured(['send', '1', 'hello', '--when-pending-ask', 'answer', '--json'], env)
  assert.equal(badPendingAsk.code, 1)
  assert.equal(parseCliError(badPendingAsk).code, 'invalid_flag_value')
})

test('skills read prints {text} directly as raw text in non-JSON mode', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/skills/demo': () => ({ body: { text: '# title\ncontent' } }),
      'GET /api/skills/demo?path=references%2Fguide.md': () => ({ body: { text: 'manual content' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const text = await runCliCaptured(['skills', 'read', 'demo'], env)
  assert.equal(text.code, 0, text.err)
  assert.ok(text.out.startsWith('# title'))

  const sub = await runCliCaptured(['skills', 'read', 'demo', '--path', 'references/guide.md', '--json'], env)
  assert.equal(sub.code, 0, sub.err)
  const hit = hub.recorded.hits.at(-1)!
  assert.equal(hit.path, '/api/skills/demo?path=references%2Fguide.md')
  assert.deepEqual(JSON.parse(sub.out), { text: 'manual content' })
})

test('providers set sends full array; credentials set/delete use REST paths', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/providers': () => ({ body: [] }),
      'PUT /api/providers': () => ({ body: [] }),
      'GET /api/credentials': () => ({ body: [{ id: 'openai', configured: true }] }),
      'PUT /api/credentials/openai': () => ({ body: { ok: true } }),
      'DELETE /api/credentials/openai': () => ({ status: 204 }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const providers = '[{"id":"gw","protocol":"openai","baseUrl":"https://x","models":["m"],"enabled":true}]'
  const set = await runCliCaptured(['providers', 'set', '--input', providers, '--json'], env)
  assert.equal(set.code, 0, set.err)
  const hit = hub.recorded.hits.find((h) => h.method === 'PUT' && h.path === '/api/providers')!
  assert.ok(hit.body !== null && typeof hit.body === 'object' && Array.isArray((hit.body as { providers?: unknown }).providers))

  const cred = await runCliCaptured(['credentials', 'set', 'openai', '--value', 'sk-1', '--json'], env)
  assert.equal(cred.code, 0, cred.err)
  assert.deepEqual(hub.recorded.hits.find((h) => h.path === '/api/credentials/openai')?.body, { value: 'sk-1' })

  const del = await runCliCaptured(['credentials', 'delete', 'openai', '--json'], env)
  assert.equal(del.code, 0, del.err)
})

test('artifacts: streams text directly, requires --output for binary, lists via conversation endpoint', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/3/artifacts': () => ({ body: [{ id: 'a1', conversationId: 3, kind: 'upload', name: 'out.txt', path: 'artifacts/3/out.txt', mimeType: 'text/plain', size: 3, createdAt: 0 }] }),
      'GET /api/artifacts/a1/content': (_body, req) => {
        const accept = req.headers['accept'] ?? ''
        void accept
        return { body: 'abc' }
      },
      'GET /api/artifacts/a2/content': () => ({ body: '' }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '3' })

  const list = await runCliCaptured(['artifacts', 'list', '--current', '--json'], env)
  assert.equal(list.code, 0, list.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/conversations/3/artifacts')
  assert.equal(JSON.parse(list.out)[0]?.id, 'a1')

  const text = await runCliCaptured(['artifacts', 'get', 'a1'], env)
  assert.equal(text.code, 0, text.err)
  assert.equal(text.out, 'abc\n')
})

test('search,models,plugins,actions list,status', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/search?q=hello+world': () => ({
        body: {
          hits: [
            {
              conversationId: 1,
              entryId: 2,
              title: 'Greeting',
              snippet: 'hello world snippet',
              highlights: [
                { start: 0, end: 5 },
                { start: 6, end: 11 },
              ],
            },
          ],
          hasMore: false,
        },
      }),
      'GET /api/search?q=hello+world&limit=10&profileId=worker&ownedBy=helmx&topLevelOnly=true': () => ({
        body: {
          hits: [
            {
              conversationId: 2,
              entryId: 5,
              title: 'Worker',
              snippet: 'hello world worker',
              highlights: [{ start: 0, end: 11 }],
            },
          ],
          hasMore: false,
        },
      }),
      'GET /api/search?q=hello+world&limit=10&maxPerConversation=3&profileId=worker&ownedBy=helmx&topLevelOnly=true': () => ({
        body: {
          hits: [
            {
              conversationId: 2,
              entryId: 5,
              title: 'Worker',
              snippet: 'hello world worker',
              highlights: [{ start: 0, end: 11 }],
            },
          ],
          hasMore: false,
        },
      }),
      'GET /api/search?q=hello&limit=5&ownedBy=human': () => ({
        body: { hits: [], hasMore: false },
      }),
      'GET /api/search?q=hello&maxPerConversation=20': () => ({
        body: { hits: [], hasMore: false },
      }),
      'GET /api/models': () => ({ body: { models: [{ provider: 'openai', modelId: 'gpt', available: true }, { provider: 'anthropic', modelId: 'sonnet', available: true }], thinkingLevels: {} } }),
      'GET /api/models/providers': () => ({ body: [{ id: 'deepseek', name: 'DeepSeek', modelCount: 2, authMethods: [{ type: 'api_key', label: 'API Key' }] }] }),
      'POST /api/models/refresh': (body) => {
        const payload = body as { provider?: string; providers?: string[]; force?: boolean }
        const providers =
          payload.providers !== undefined
            ? payload.providers
            : payload.provider !== undefined
              ? [payload.provider]
              : []
        return {
          body: {
            providers,
            aborted: false,
            errors: {},
            models: [{ provider: 'magpie', modelId: 'magpie-1', available: true }],
            providerCatalog: [],
          },
        }
      },
      'GET /api/plugins': () => ({ body: [makePluginSummary({ id: 'builtin:mentions', name: 'Role Mentions' })] }),
      'POST /api/plugins/builtin%3Aherdr/disable': () => ({ body: { ok: 1 } }),
      'GET /api/plugins/builtin%3Aherdr/config': () => ({ body: { values: { a: 1 }, schema: {} } }),
      'PUT /api/plugins/builtin%3Aherdr/config': (body) => {
        assert.deepEqual((body as { values: unknown }).values, { a: 2 })
        return { body: { values: { a: 2 }, schema: {} } }
      },
      'GET /api/auth/status': () => ({ body: { configured: true, authenticated: false } }),
      'GET /api/conversations/1': () => ({
        body: makeConversationSummary({ id: 1, title: 'assist', cwd: '/', model: 'm', completionSeq: 1, createdAt: 0, updatedAt: 0 }),
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const s = await runCliCaptured(['search', 'hello', 'world', '--json'], env)
  assert.equal(s.code, 0, s.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/search?q=hello+world')
  const parsedSearchJson = JSON.parse(s.out) as {
    hits: Array<{ entryId?: unknown; highlights?: unknown }>
    hasMore: boolean
  }
  assert.equal(parsedSearchJson.hasMore, false)
  assert.equal(parsedSearchJson.hits[0]?.entryId, 2)
  assert.deepEqual(parsedSearchJson.hits[0]?.highlights, [
    { start: 0, end: 5 },
    { start: 6, end: 11 },
  ])

  const sHuman = await runCliCaptured(['search', 'hello', 'world'], env)
  assert.equal(sHuman.code, 0, sHuman.err)
  assert.ok(sHuman.out.includes('Greeting') && sHuman.out.includes('hello world snippet'))
  assert.ok(!sHuman.out.includes('highlights'), 'human search table should omit raw UTF-16 offset arrays')

  const sFiltered = await runCliCaptured(
    ['search', 'hello', 'world', '--profile', 'worker', '--owned-by', 'helmx', '--top-level', '--limit', '10', '--json'],
    env,
  )
  assert.equal(sFiltered.code, 0, sFiltered.err)
  assert.equal(
    hub.recorded.hits.at(-1)?.path,
    '/api/search?q=hello+world&limit=10&profileId=worker&ownedBy=helmx&topLevelOnly=true',
  )
  assert.equal(JSON.parse(sFiltered.out).hits[0]?.conversationId, 2)

  const sHumanOwned = await runCliCaptured(['search', 'hello', '--owned-by', 'human', '--limit', '5', '--json'], env)
  assert.equal(sHumanOwned.code, 0, sHumanOwned.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/search?q=hello&limit=5&ownedBy=human')

  const sMaxPerConvCombo = await runCliCaptured(
    [
      'search',
      'hello',
      'world',
      '--profile',
      'worker',
      '--owned-by',
      'helmx',
      '--top-level',
      '--limit',
      '10',
      '--max-per-conversation',
      '3',
      '--json',
    ],
    env,
  )
  assert.equal(sMaxPerConvCombo.code, 0, sMaxPerConvCombo.err)
  assert.equal(
    hub.recorded.hits.at(-1)?.path,
    '/api/search?q=hello+world&limit=10&maxPerConversation=3&profileId=worker&ownedBy=helmx&topLevelOnly=true',
  )

  const sMaxPerConvInline = await runCliCaptured(['search', 'hello', '--max-per-conversation=20', '--json'], env)
  assert.equal(sMaxPerConvInline.code, 0, sMaxPerConvInline.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/search?q=hello&maxPerConversation=20')

  const searchHitsBeforeBad = hub.recorded.hits.length
  const badSearchCases: string[][] = [
    ['search', '--json'],
    ['search', '   ', '--json'],
    ['search', 'hello', '--profile', '', '--json'],
    ['search', 'hello', '--profile', '   ', '--json'],
    ['search', 'hello', '--owned-by', 'bot', '--json'],
    ['search', 'hello', '--limit', '0', '--json'],
    ['search', 'hello', '--limit', '-1', '--json'],
    ['search', 'hello', '--limit', '101', '--json'],
    ['search', 'hello', '--limit', '1.5', '--json'],
    ['search', 'hello', '--limit', 'abc', '--json'],
    ['search', 'hello', '--max-per-conversation', '0', '--json'],
    ['search', 'hello', '--max-per-conversation', '-1', '--json'],
    ['search', 'hello', '--max-per-conversation', '21', '--json'],
    ['search', 'hello', '--max-per-conversation', '1.5', '--json'],
    ['search', 'hello', '--max-per-conversation', 'abc', '--json'],
    ['search', 'hello', '--max-per-conversation=', '--json'],
    ['search', 'hello', '--updated-after', '200', '--updated-before', '100', '--json'],
  ]
  for (const argv of badSearchCases) {
    const bad = await runCliCaptured(argv, env)
    assert.equal(bad.code, 1, `expected failure for argv: ${argv.join(' ')}`)
  }
  const missingQuery = await runCliCaptured(['search', '   ', '--json'], env)
  assert.equal(parseCliError(missingQuery).code, 'missing_query')
  assert.equal(hub.recorded.hits.length, searchHitsBeforeBad, 'invalid search flags must reject client-side without hitting Hub')

  const m = await runCliCaptured(['models', 'list', '--json'], env)
  assert.equal(m.code, 0, m.err)
  assert.deepEqual(JSON.parse(m.out), { models: [{ provider: 'openai', modelId: 'gpt', available: true }, { provider: 'anthropic', modelId: 'sonnet', available: true }], thinkingLevels: {} })

  const providers = await runCliCaptured(['models', 'providers', '--json'], env)
  assert.equal(providers.code, 0, providers.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/models/providers')
  assert.equal(JSON.parse(providers.out)[0]?.id, 'deepseek')

  const refreshAll = await runCliCaptured(['models', 'refresh', '--json'], env)
  assert.equal(refreshAll.code, 0, refreshAll.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/models/refresh')
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, {})
  assert.deepEqual(JSON.parse(refreshAll.out).providers, [])

  const refreshOne = await runCliCaptured(['models', 'refresh', '--provider', 'magpie', '--json'], env)
  assert.equal(refreshOne.code, 0, refreshOne.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/models/refresh')
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { provider: 'magpie' })
  assert.deepEqual(JSON.parse(refreshOne.out).providers, ['magpie'])
  assert.deepEqual(JSON.parse(refreshOne.out).models, [{ provider: 'magpie', modelId: 'magpie-1', available: true }])

  const refreshManyCsv = await runCliCaptured(['models', 'refresh', '--providers', 'magpie, openrouter', '--force', '--json'], env)
  assert.equal(refreshManyCsv.code, 0, refreshManyCsv.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { providers: ['magpie', 'openrouter'], force: true })
  assert.deepEqual(JSON.parse(refreshManyCsv.out).providers, ['magpie', 'openrouter'])

  const refreshManyJson = await runCliCaptured(['models', 'refresh', '--providers', '["magpie", "deepseek"]', '--force=false', '--json'], env)
  assert.equal(refreshManyJson.code, 0, refreshManyJson.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { providers: ['magpie', 'deepseek'], force: false })

  const refreshForceOnly = await runCliCaptured(['models', 'refresh', '--force', '--json'], env)
  assert.equal(refreshForceOnly.code, 0, refreshForceOnly.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { force: true })

  const refreshHitsBeforeBad = hub.recorded.hits.length
  const badRefreshCases: Array<[string[], string]> = [
    [['models', 'refresh', '--provider', 'magpie', '--providers', 'magpie,openai', '--json'], 'conflicting_flags'],
    [['models', 'refresh', '--provider', '', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--provider', '   ', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '   ', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', 'magpie,,openai', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', 'magpie,', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '[]', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '[""]', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '["magpie", "  "]', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '[123]', '--json'], 'invalid_flag_value'],
    [['models', 'refresh', '--providers', '[invalid', '--json'], 'invalid_flag_value'],
  ]
  for (const [argv, expectedCode] of badRefreshCases) {
    const bad = await runCliCaptured(argv, env)
    assert.equal(bad.code, 1, `expected failure for argv: ${argv.join(' ')}`)
    assert.equal(parseCliError(bad).code, expectedCode, `unexpected error code for argv: ${argv.join(' ')}`)
  }
  assert.equal(hub.recorded.hits.length, refreshHitsBeforeBad, 'invalid models refresh flags must reject client-side without hitting Hub')

  const p = await runCliCaptured(['plugins', 'list', '--json'], env)
  assert.equal(p.code, 0, p.err)
  assert.equal(JSON.parse(p.out)[0]?.id, 'builtin:mentions')

  const d = await runCliCaptured(['plugins', 'disable', 'builtin:herdr', '--json'], env)
  assert.equal(d.code, 0, d.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/plugins/builtin%3Aherdr/disable')

  const cfg = await runCliCaptured(['plugins', 'config', 'builtin:herdr', '--input', '{"a":2}', '--json'], env)
  assert.equal(cfg.code, 0, cfg.err)
  assert.equal(hub.recorded.hits.at(-1)?.method, 'PUT')
  assert.deepEqual(JSON.parse(cfg.out), { values: { a: 2 }, schema: {} })

  const cfgGet = await runCliCaptured(['plugins', 'config', 'builtin:herdr', '--json'], env)
  assert.equal(cfgGet.code, 0, cfgGet.err)
  assert.deepEqual(JSON.parse(cfgGet.out), { values: { a: 1 }, schema: {} })

  const convGet = await runCliCaptured(['conversations', 'get', '1', '--json'], env)
  assert.equal(convGet.code, 0, convGet.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/conversations/1')

  const st = await runCliCaptured(['status', '--json'], env)
  assert.equal(st.code, 0, st.err)
  assert.equal(JSON.parse(st.out).configured, true)
  assert.equal(JSON.parse(st.out).authenticated, false)

  // Human-readable table output (non-JSON)
  const human = await runCliCaptured(['models', 'list'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /provider\s+modelId\s+available/)
  assert.match(human.out, /openai\s+gpt\s+true/)
})

test('models filter: lists disabled models / --disable full-replace / --clear resets (PUT /api/models/filter)', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const catalog = {
    models: [
      { provider: 'faux', modelId: 'faux-1', available: true },
      { provider: 'faux', modelId: 'faux-2', available: true, disabled: true },
    ],
    thinkingLevels: {},
  }
  const hub = await startMockHub(
    {
      'GET /api/models': () => ({ body: catalog }),
      'PUT /api/models/filter': () => ({ body: { ok: true, catalog } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // No arguments: shows currently disabled models (human-readable grouped formatting).
  const listHuman = await runCliCaptured(['models', 'filter'], env)
  assert.equal(listHuman.code, 0, listHuman.err)
  assert.match(listHuman.out, /faux\/faux-2/)

  // No arguments with --json: outputs full catalog.
  const listJson = await runCliCaptured(['models', 'filter', '--json'], env)
  assert.equal(listJson.code, 0, listJson.err)
  assert.deepEqual(JSON.parse(listJson.out), catalog)

  // --provider alone (no --disable/--clear): enters read mode filtered by provider (NEVER wipes disabled models via PUT).
  const multiProviderCatalog = {
    models: [
      { provider: 'faux', modelId: 'faux-1', available: true },
      { provider: 'faux', modelId: 'faux-2', available: true, disabled: true },
      { provider: 'other', modelId: 'other-1', available: true, disabled: true },
    ],
    thinkingLevels: {},
  }
  const readHub = await startMockHub(
    {
      'GET /api/models': () => ({ body: multiProviderCatalog }),
      'PUT /api/models/filter': () => {
        throw new Error('PUT /api/models/filter must not be called in read mode')
      },
    },
    { autoRegisterCleanup: t },
  )
  const readEnv = makeCliEnv(readHub.url, dir)
  const providerHuman = await runCliCaptured(['models', 'filter', '--provider', 'faux'], readEnv)
  assert.equal(providerHuman.code, 0, providerHuman.err)
  assert.match(providerHuman.out, /faux\/faux-2/)
  assert.doesNotMatch(providerHuman.out, /other\/other-1/)
  const providerJson = await runCliCaptured(['models', 'filter', '--provider', 'faux', '--json'], readEnv)
  assert.equal(providerJson.code, 0, providerJson.err)
  assert.deepEqual(JSON.parse(providerJson.out), {
    models: [
      { provider: 'faux', modelId: 'faux-1', available: true },
      { provider: 'faux', modelId: 'faux-2', available: true, disabled: true },
    ],
    thinkingLevels: {},
  })
  assert.equal(readHub.recorded.hits.every((h) => h.method === 'GET'), true)

  // --provider + --disable (repeatable): replaces disabled models for that provider.
  const disable = await runCliCaptured(
    ['models', 'filter', '--provider', 'faux', '--disable', 'faux-2', '--disable', 'faux-1', '--json'],
    env,
  )
  assert.equal(disable.code, 0, disable.err)
  const lastPut = hub.recorded.hits.at(-1)
  assert.equal(lastPut?.method, 'PUT')
  assert.equal(lastPut?.path, '/api/models/filter')
  assert.deepEqual(lastPut?.body, { provider: 'faux', disabledModels: ['faux-2', 'faux-1'] })

  // --provider + --clear: clears disabled models for that provider.
  const clear = await runCliCaptured(['models', 'filter', '--provider', 'faux', '--clear', '--json'], env)
  assert.equal(clear.code, 0, clear.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { provider: 'faux', disabledModels: [] })

  // Standalone --clear: clears all disabled models (omits provider key).
  const clearAll = await runCliCaptured(['models', 'filter', '--clear', '--json'], env)
  assert.equal(clearAll.code, 0, clearAll.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { disabledModels: [] })

  // --disable without --provider: explicitly rejected client-side (server also returns 400).
  const noProvider = await runCliCaptured(['models', 'filter', '--disable', 'faux-1'], env)
  assert.notEqual(noProvider.code, 0)

  // --clear and --disable are mutually exclusive.
  const mutex = await runCliCaptured(['models', 'filter', '--provider', 'faux', '--clear', '--disable', 'faux-1'], env)
  assert.notEqual(mutex.code, 0)
})

test('strict decimal numeric flags and command-aware --json/--help value preservation', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-flags-')
  const hub = await startMockHub(
    {
      'POST /api/conversations': (body) => ({ body: { id: 42, ...(body as Record<string, unknown>) } }),
      'GET /api/search?q=q&limit=25': () => ({ body: { hits: [], hasMore: false } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // Empty, hex, scientific, leading-zero numeric literals must fail at CLI boundary
  for (const rawLimit of ['', '   ', '0x10', ' 1e3 ', '010', '+5', 'Infinity']) {
    const bad = await runCliCaptured(['search', 'q', `--limit=${rawLimit}`, '--json'], env)
    assert.equal(bad.code, 1, `expected numeric flag rejection for "${rawLimit}"`)
    assert.equal(parseCliError(bad).code, 'invalid_flag_value')
  }
  const okLimit = await runCliCaptured(['search', 'q', '--limit', '25', '--json'], env)
  assert.equal(okLimit.code, 0, okLimit.err)

  // Non-boolean option values (-h / --help / --json) are not swallowed as global flags
  const titleShortHelp = await runCliCaptured(['conversations', 'create', '--title', '-h', '--json'], env)
  assert.equal(titleShortHelp.code, 0, titleShortHelp.err)
  assert.equal(JSON.parse(titleShortHelp.out).title, '-h')

  const titleLongHelp = await runCliCaptured(['conversations', 'create', '--title', '--help'], env)
  assert.equal(titleLongHelp.code, 1)
  assert.match(titleLongHelp.err, /--title is missing a value/)

  const titleJson = await runCliCaptured(['conversations', 'create', '--title', '--json', '--json'], env)
  assert.equal(titleJson.code, 1)
  assert.equal(parseCliError(titleJson).code, 'missing_value')
})
