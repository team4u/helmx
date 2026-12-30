import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { CoreRpcError, selectionReference } from '@helmx/protocol/browser'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { conversationsApi } from '../src/lib/api.js'
import {
  admitStandbyFiles, clearStandbyDraft, detachAnchoredStandbyDraft, getStandbyDraft, reconcileAnchoredStandbyDrafts,
  releaseStandbyAnchor, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft, type StandbyCoordinate,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { newStandbyRequestId, parseStandbyPendingRequest } from '../src/conversation/agent-standby/standby-request.js'
import { executeStandbySend, standbyRequestOptions, type StandbySendDeps } from '../src/conversation/agent-standby/standby-send.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'

const t = createWebTranslator('en')
const ref = { provider: 'docs', kind: 'document', id: 'a', label: 'A' }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function scenario(coord: StandbyCoordinate = { panel: 'primary', profileId: 'assistant' }) {
  const key = standbyDraftKey(coord)
  const draft = () => getStandbyDraft(key)
  const patch = (change: Parameters<typeof updateStandbyDraft>[1]) => updateStandbyDraft(key, change)
  const files = (...names: string[]) => admitStandbyFiles(draft(), names.map(name => new File(['x'], name)), t).draft
  const deps = {
    defaultScope: { pluginId: 'team', id: 'personal' },
    assertTarget: vi.fn<NonNullable<StandbySendDeps['assertTarget']>>(),
    isProviderActive: vi.fn(() => true), isScopeAvailable: vi.fn(() => true),
    create: vi.fn<StandbySendDeps['create']>(async init => makeConversation(7, { profileId: init.profileId })),
    upload: vi.fn<StandbySendDeps['upload']>(async (conversationId, file) => ({
      id: `art-${file.name}`, conversationId, kind: 'upload', name: file.name, createdAt: 1, size: 1, mimeType: 'text/plain',
    })),
    patchThinkingLevel: vi.fn<StandbySendDeps['patchThinkingLevel']>(async () => {}),
    verify: vi.fn<StandbySendDeps['verify']>(async () => { throw new CoreRpcError('request_id_missing', 'missing', 404) }),
    submit: vi.fn<StandbySendDeps['submit']>(async () => {}),
    onSubmitted: vi.fn(), notifyError: vi.fn(), notifySentInBackground: vi.fn(), settleTopic: vi.fn(() => true),
    navigateToConversation: vi.fn(), isStillViewing: vi.fn(() => true),
  }
  return { key, draft, patch, files, deps, send: () => executeStandbySend(coord, deps, t) }
}

afterEach(resetStandbyDrafts)

test('lost create and submit responses survive reload and retry with exactly the original HTTP requests', async () => {
  const { key, draft, patch, files, deps, send } = scenario()
  deps.create.mockImplementation(init => conversationsApi.create(init, standbyRequestOptions(key, init)))
  deps.submit.mockImplementation((id, body) => conversationsApi.submitInput(id, body, standbyRequestOptions(key, body)))
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const restore = () => {
    const { text, references, conversationId, uploaded, pendingRequest } = draft()
    const saved = parseStandbyPendingRequest(JSON.parse(JSON.stringify(pendingRequest)), conversationId)
    assert.ok(saved)
    clearStandbyDraft(key)
    patch({ text, references, conversationId, uploaded, pendingRequest: saved })
  }
  await withFetchStub(async (url, options) => {
    const body = JSON.parse(String(options?.body))
    requests.push({ url: String(url), body })
    assert.equal(body.requestId, draft().pendingRequest?.requestId)
    assert.match(body.requestId, uuid)
    assert.ok(options?.signal)
    if (requests.length === 1) throw new TypeError('offline')
    if (requests.length === 2) return jsonOk({ id: 7, profileId: 'assistant' })
    if (requests.length === 3) return jsonOk({})
    return jsonOk({ status: 'accepted', submissionId: 13 })
  }, async () => {
    patch({ text: ' original ', references: [ref] })
    assert.equal(await send(), 'failed')
    assert.equal(draft().pendingRequest?.kind, 'create')
    restore()
    patch(files('one'))
    assert.equal(await send(), 'failed')
    assert.equal(draft().pendingRequest?.kind, 'submit')
    assert.equal(detachAnchoredStandbyDraft(7), false)
    assert.equal(reconcileAnchoredStandbyDrafts([]), false)
    patch({ text: 'new input', references: [{ ...ref, label: 'Edited' }] })
    restore()
    patch(files('two'))
    assert.equal(await send(), 'sent')
    assert.deepEqual(requests[0], requests[1])
    assert.deepEqual(requests[2], requests[3])
    assert.notEqual(requests[0]!.body.requestId, requests[2]!.body.requestId)
    assert.equal(requests.length, 4)
    assert.deepEqual(requests[3]!.body, {
      text: 'original', references: [ref], attachments: ['art-one'], requestId: requests[2]!.body.requestId,
      meta: { team: { scopeId: 'personal' } },
    })
    assert.deepEqual(deps.onSubmitted.mock.calls, [[{ conversationId: 7, text: 'original', references: [ref] }]])
    assert.equal(deps.upload.mock.calls.length, 1)
    assert.equal(deps.settleTopic.mock.calls.length, 0)
    assert.deepEqual(deps.notifySentInBackground.mock.calls, [[7]])
    assert.equal(draft().text, 'new input')
    assert.deepEqual(draft().references, [{ ...ref, label: 'Edited' }])
    assert.deepEqual(draft().localFiles.map(f => f.name), ['two'])
    assert.equal(draft().conversationId, undefined)
    assert.equal(draft().pendingRequest, undefined)
  })
})

test('receipt lookup precedes provider checks and only an absent reservation can authorize submission', async () => {
  const { patch, send, draft, deps } = scenario({ panel: 'primary', profileId: 'coder', draftScope: { pluginId: 'team', id: 'a' } })
  patch({ text: 'message' })
  deps.submit.mockRejectedValueOnce(new TypeError('offline'))
  assert.equal(await send(), 'failed')
  const request = draft().pendingRequest
  deps.verify.mockRejectedValueOnce(new CoreRpcError('request_id_uncertain', 'unconfirmed', 409))
  assert.equal(await send(), 'failed')
  assert.ok(request && draft().pendingRequest === request)
  deps.isScopeAvailable.mockReturnValue(false)
  deps.verify.mockResolvedValueOnce({ status: 'accepted', submissionId: 19 })
  assert.equal(await send(), 'sent')
  assert.equal(deps.submit.mock.calls.length, 1)
  assert.equal(deps.verify.mock.calls.length, 2)
  assert.equal(draft().pendingRequest, undefined)
})

test('workspace selection survives a lost create response and excludes preview coordinates', async () => {
  const scope = { pluginId: 'team', id: 'docs' }
  const { patch, send, draft, deps } = scenario({ panel: 'primary', profileId: 'coder', draftScope: scope, workspaceId: 'repo', nodeId: 'build', cwd: '/code' })
  patch({ text: 'review' })
  deps.create.mockRejectedValueOnce(new TypeError('offline'))
  assert.equal(await send(), 'failed')
  const pending = draft().pendingRequest
  assert.ok(pending?.kind === 'create')
  assert.deepEqual(pending.init, { profileId: 'coder', scope, workspaceId: 'repo' })
  assert.deepEqual(parseStandbyPendingRequest(pending), pending)
  for (const extra of [{ nodeId: 'build' }, { cwd: '/code' }, { scope: undefined }, { workspaceId: '' }, { workspaceId: 'bad/id' }]) {
    assert.equal(parseStandbyPendingRequest({ ...pending, init: { ...pending.init, ...extra } }), undefined)
  }
  assert.equal(await send(), 'sent')
  assert.deepEqual(deps.create.mock.calls[0], deps.create.mock.calls[1])
  assert.deepEqual(deps.submit.mock.calls[0]?.[1].meta, { team: { scopeId: 'docs' } })
})

test.each(['project_not_found', 'project_archived', 'project_deleting', 'project_conflict'])('%s releases the create request and preserves the draft for reselection', async code => {
  const { patch, send, draft, deps } = scenario()
  patch({ text: 'keep me' })
  deps.create.mockRejectedValueOnce(new CoreRpcError(code, 'project changed', code === 'project_not_found' ? 404 : 409))
  assert.equal(await send(), 'failed')
  assert.equal(draft().pendingRequest, undefined)
  assert.equal(draft().text, 'keep me')
  assert.equal(deps.submit.mock.calls.length, 0)
})

test('two copies of an interrupted creation share the subsequent submission key', async () => {
  const first = scenario()
  first.patch({ text: 'copied' })
  first.deps.create.mockRejectedValueOnce(new TypeError('offline'))
  assert.equal(await first.send(), 'failed')
  const copy = JSON.stringify(first.draft().pendingRequest)
  const keys: string[] = []
  for (let i = 0; i < 2; i++) {
    resetStandbyDrafts()
    const { patch, send, draft, deps } = scenario()
    const pendingRequest = parseStandbyPendingRequest(JSON.parse(copy))
    assert.ok(pendingRequest?.kind === 'create')
    patch({ text: 'copied', pendingRequest })
    deps.submit.mockImplementation(async () => { keys.push(draft().pendingRequest!.requestId) })
    assert.equal(await send(), 'sent')
    assert.equal(keys[i], pendingRequest.submitRequestId)
  }
  assert.equal(keys[0], keys[1])
})

test('deletion invalidates even an unconfirmed send, leaving later edits available', async () => {
  const { patch, send, draft, deps } = scenario()
  deps.submit.mockRejectedValueOnce(new TypeError('offline'))
  patch({ text: 'old' })
  await send()
  patch({ text: 'new' })
  assert.ok(detachAnchoredStandbyDraft(7, true))
  assert.deepEqual([draft().conversationId, draft().pendingRequest, draft().submitRequestId, draft().text], [undefined, undefined, undefined, 'new'])
})

test.each(['request_id_uncertain', 'request_id_conflict', 'http_404', 'http_409'])('%s does not authorize a fresh write', async code => {
  const { draft, patch, deps, send } = scenario()
  deps.submit.mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new CoreRpcError(code, 'check original', code === 'http_404' ? 404 : 409))
  patch({ text: 'first' })
  assert.equal(await send(), 'failed')
  const original = draft().pendingRequest
  patch({ text: 'second' })
  assert.equal(await send(), 'failed')
  assert.ok(original && draft().pendingRequest === original)
  assert.equal(await send(), 'sent')
  assert.deepEqual(deps.submit.mock.calls.map(([, payload]) => payload.text), ['first', 'first', 'first'])
  assert.equal(draft().text, 'second')
})

test('confirmed rejection allows an edited request and keeps the original conversation and uploads', async () => {
  const { draft, patch, files, deps, send } = scenario()
  const ids: string[] = []
  deps.submit.mockImplementation(async () => {
    ids.push(draft().pendingRequest!.requestId)
    if (ids.length === 1) throw new CoreRpcError('validation_error', 'invalid', 400)
  })
  patch({ text: 'old', ...files('a'), thinkingLevel: 'high' })
  assert.equal(await send(), 'failed')
  assert.equal(draft().pendingRequest, undefined)
  patch({ text: 'new' })
  assert.equal(await send(), 'sent')
  assert.notEqual(ids[0], ids[1])
  assert.equal(deps.create.mock.calls.length, 1)
  assert.equal(deps.patchThinkingLevel.mock.calls.length, 1)
  assert.equal(deps.upload.mock.calls.length, 1)
  assert.equal(deps.submit.mock.calls[1]![1].text, 'new')
  assert.deepEqual(deps.settleTopic.mock.calls, [[7]])
  assert.equal(deps.notifySentInBackground.mock.calls.length, 0)
})

test('a lost submission uses the old metadata and providers even after edits, until explicitly released', async () => {
  const { patch, deps, send, draft, key } = scenario()
  const meta = { 'builtin:plan': { mode: 'planning' } }
  patch({ text: 'first', references: [ref], inputMeta: meta })
  deps.submit.mockRejectedValueOnce(new TypeError('lost'))
  assert.equal(await send(), 'failed')
  const pending = draft().pendingRequest
  meta['builtin:plan'].mode = 'changed'
  patch({ text: 'second', references: [], inputMeta: undefined })
  deps.isProviderActive.mockReturnValue(false)
  assert.equal(await send(), 'failed')
  assert.equal(deps.submit.mock.calls.length, 1)
  assert.ok(draft().pendingRequest === pending)
  assert.ok(pending?.kind === 'submit')
  assert.deepEqual(pending.payload.meta?.['builtin:plan'], { mode: 'planning' })
  assert.ok(releaseStandbyAnchor(key))
  assert.equal(draft().pendingRequest, undefined)
  assert.equal(draft().text, 'second')
})

test('edits during upload stop further writes and preserve the completed upload', async () => {
  const { draft, patch, files, deps, send } = scenario()
  const upload = deps.upload.getMockImplementation()!
  deps.upload.mockImplementationOnce(async (...args) => {
    patch({ text: 'changed' })
    return upload(...args)
  })
  patch({ text: 'first', ...files('one', 'two') })
  assert.equal(await send(), 'stale')
  assert.deepEqual(draft().uploaded.map(f => f.name), ['one'])
  assert.deepEqual(draft().localFiles.map(f => f.name), ['two'])
  assert.equal(draft().text, 'changed')
  assert.equal(draft().sending, false)
  assert.equal(deps.submit.mock.calls.length, 0)
  deps.settleTopic.mockReturnValue(false)
  assert.equal(await send(), 'sent')
  assert.equal(deps.create.mock.calls.length, 1)
  assert.equal(deps.upload.mock.calls.length, 2)
  assert.deepEqual(deps.notifySentInBackground.mock.calls, [[7]])
  assert.equal(deps.navigateToConversation.mock.calls.length, 0)
})

test('plugin handled input allows a fresh purpose submission without replacing the topic', async () => {
  const { draft, patch, deps, send } = scenario({ panel: 'primary', profileId: 'coder', purpose: 'question' })
  deps.submit.mockResolvedValueOnce({ status: 'handled' })
  patch({ text: 'handled' })
  assert.equal(await send(), 'failed')
  assert.equal(draft().conversationId, 7)
  assert.equal(draft().pendingRequest, undefined)
  patch({ text: 'follow up' })
  assert.equal(await send(), 'sent')
  assert.equal(deps.submit.mock.calls[1]![1].text, 'follow up')
  assert.deepEqual(deps.navigateToConversation.mock.calls, [[7]])
})

test('typing the original text again during an interrupted send preserves the new revision', async () => {
  const { draft, patch, deps, send } = scenario()
  patch({ text: 'same' })
  deps.submit.mockImplementationOnce(async () => {
    patch({ text: '' })
    patch({ text: 'same' })
    throw new TypeError('offline')
  })
  assert.equal(await send(), 'failed')
  assert.equal(await send(), 'sent')
  assert.equal(draft().text, 'same')
  assert.equal(draft().pendingRequest, undefined)
  assert.equal(deps.settleTopic.mock.calls.length, 0)
})

test('old completion cannot write into a second attempt after the same draft is reset', async () => {
  const { key, draft, patch, deps, send } = scenario()
  const gate = deferred<void>(), started = deferred<void>()
  deps.submit.mockImplementationOnce(() => { started.resolve(); return gate.promise })
  patch({ text: 'first' })
  const first = send()
  await started.promise
  assert.equal(await send(), 'busy')
  clearStandbyDraft(key)
  patch({ text: 'second' })
  const creating = deferred<ReturnType<typeof makeConversation>>()
  deps.create.mockReturnValueOnce(creating.promise)
  const second = send()
  gate.resolve()
  assert.equal(await first, 'stale')
  assert.equal(draft().text, 'second')
  assert.equal(draft().sending, true)
  assert.equal(deps.onSubmitted.mock.calls.length, 0)
  creating.resolve(makeConversation(8))
  assert.equal(await second, 'sent')
  assert.deepEqual(deps.settleTopic.mock.calls, [[8]])
})

test('scope or environment becoming unavailable during creation blocks the next write', async () => {
  const { deps, patch, files, send, draft } = scenario({ panel: 'primary', profileId: 'coder', draftScope: { pluginId: 'team', id: 'a' } })
  patch({ text: 'first', ...files('one') })
  deps.isScopeAvailable.mockReturnValueOnce(true).mockReturnValue(false)
  assert.equal(await send(), 'failed')
  assert.equal(draft().conversationId, 7)
  deps.isScopeAvailable.mockReturnValue(true)
  deps.assertTarget.mockImplementation(() => { throw new Error('offline') })
  assert.equal(await send(), 'failed')
  assert.equal(deps.upload.mock.calls.length, 0)
  assert.equal(deps.submit.mock.calls.length, 0)
})

test('invalid references, byte limits, reserved metadata and disabled plugins fail before creation', async () => {
  const { deps, patch, send } = scenario()
  const quote = selectionReference('界'.repeat(8193), ref)
  for (const references of [[{ ...ref, id: '' }], [quote], [1, 2, 3].map(id => selectionReference('x'.repeat(24000), { ...ref, id: String(id) }))]) {
    patch({ text: 'do not drop references', references })
    assert.equal(await send(), 'failed')
  }
  deps.isProviderActive.mockReturnValue(false)
  for (const provider of ['builtin:plan']) {
    patch({ references: [], inputMeta: { [provider]: {} } })
    assert.equal(await send(), 'failed')
  }
  assert.equal(deps.create.mock.calls.length, 0)
})

test('request persistence rejects a different anchor, malformed payload, prototype keys and sensitive text, quotes or metadata', () => {
  const request = { kind: 'submit', requestId: newStandbyRequestId(), conversationId: 7, payload: { text: 'report' } }
  const secret = `sk-${'x'.repeat(24)}`
  assert.deepEqual(parseStandbyPendingRequest(request, 7), request)
  assert.equal(parseStandbyPendingRequest(request, 8), undefined)
  assert.equal(parseStandbyPendingRequest({ ...request, requestId: 'bad' }, 7), undefined)
  for (const extra of [{ text: `line\n${secret}` }, { wait: true }, { attachments: [42] }, { meta: { password: 'example-value' } },
    { references: [selectionReference(secret, ref)] }, { meta: JSON.parse('{"__proto__":{}}') }]) {
    assert.equal(parseStandbyPendingRequest({ ...request, payload: { ...request.payload, ...extra } }, 7), undefined)
  }
})
