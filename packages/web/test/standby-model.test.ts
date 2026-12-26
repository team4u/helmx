import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { CORE_CONVERSATION_GROUPS, type Profile } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  admitStandbyFiles, clearStandbyDraft, detachAnchoredStandbyDraft, getStandbyDraft,
  isAnchoredConversationProgressed, mergeStandbyDraftAppendText, reconcileAnchoredStandbyDrafts,
  releaseStandbyAnchor, resetEnvStandbyDraft, resetStandbyDrafts, setStandbyDraftInputMeta,
  standbyDirtyDraftKeys, standbyDraftKey, subscribeDirtyStandbyDrafts, transferStandbyDraftOnProfileSwitch,
  updateStandbyDraft, type StandbyCoordinate,
} from '../src/conversation/agent-standby/standby-drafts.js'
import {
  buildStandbyCreateInit, buildStandbyProfileOptions, filterStandbyProfileOptions,
  formatStandbyProfileMeta, inheritedEnvOf, initialStandbyProfileActiveIndex, resolveStandbyDefaultEnv,
  resolveStandbyModelDefaultEnv, resolveStandbyModelReadiness, standbyEnvError, standbyManageAction,
  stepStandbyProfileIndex,
} from '../src/conversation/agent-standby/standby-model.js'
import {
  clearStandbyFocusRequest, getStandbyFocusRequest, requestStandbyFocus, shouldAutoFocusStandbyTextarea,
} from '../src/conversation/standby-focus.js'
import {
  executeStandbySend, type StandbySendDeps, type StandbySendResult,
} from '../src/conversation/agent-standby/standby-send.js'
import { makeConversation } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const makeFile = (name: string, text = 'x') => new File([text], name, { type: 'text/plain' })

const assistant = { panel: 'primary', profileId: 'assistant' } as const
const key = standbyDraftKey(assistant)
const meta = { [CORE_CONVERSATION_GROUPS]: { scopeId: null } }
const files = (...names: string[]) => admitStandbyFiles(getStandbyDraft(key), names.map(name => makeFile(name)), enT).draft

function scenario(coordinate: StandbyCoordinate = assistant) {
  let nextId = 9
  let artifact = 0
  const deps = {
    assertIndependent: vi.fn<StandbySendDeps['assertIndependent']>(async () => {}),
    isProviderActive: vi.fn(() => true),
    isScopeAvailable: vi.fn(() => true),
    create: vi.fn<StandbySendDeps['create']>(async init => makeConversation(nextId++, { profileId: init.profileId })),
    patchThinkingLevel: vi.fn<StandbySendDeps['patchThinkingLevel']>(async () => {}),
    upload: vi.fn<StandbySendDeps['upload']>(async (conversationId, file) => ({
      id: `art-${++artifact}`, conversationId, kind: 'upload', name: file.name,
      path: `artifacts/${conversationId}/${file.name}`, mimeType: file.type, size: file.size, createdAt: 0,
    })),
    submit: vi.fn<StandbySendDeps['submit']>(async () => {}),
    notifyError: vi.fn<StandbySendDeps['notifyError']>(),
    notifySentInBackground: vi.fn(), navigateToConversation: vi.fn(), onCreated: vi.fn(),
    isStillViewing: vi.fn(() => true),
  }
  const send = (result: StandbySendResult, known = false) => executeStandbySend(coordinate, deps, enT, undefined, { known })
    .then(actual => assert.equal(actual, result))
  return { ...deps, send, draft: () => getStandbyDraft(standbyDraftKey(coordinate)), submits: deps.submit.mock.calls, creates: deps.create.mock.calls }
}

describe('standby-model', () => {
  afterEach(() => resetStandbyDrafts())

  test('typing into an already dirty draft keeps the navigation snapshot stable', () => {
    const notify = vi.fn()
    const unsubscribe = subscribeDirtyStandbyDrafts(notify)
    updateStandbyDraft(key, { text: 'a' })
    const dirty = standbyDirtyDraftKeys()
    for (let i = 1; i <= 100; i++) updateStandbyDraft(key, { text: 'a'.repeat(i + 1) })
    unsubscribe()
    assert.equal(notify.mock.calls.length, 1)
    assert.equal(standbyDirtyDraftKeys(), dirty)
    assert.equal(getStandbyDraft(key).text.length, 101)
    clearStandbyDraft(key)
    assert.deepEqual(standbyDirtyDraftKeys(), [])
  })

  test('a draft action settles only the text, files and references submitted by that attempt', async () => {
    const s = scenario()
    const gate = deferred<number>()
    const ref = { provider: 'core:workspace', id: 'work.md', label: 'Work' }
    const extra = { ...ref, id: 'next.md' }
    updateStandbyDraft(key, { text: 'first', references: [ref], ...files('first.md') })
    const submit = vi.fn(() => gate.promise)
    const pending = executeStandbySend(assistant, { ...s, action: { sourceConversationId: 1, label: 'Post', submit } }, enT)
    updateStandbyDraft(key, { text: 'second', references: [ref, extra], ...files('next.md') })
    gate.resolve(9)
    assert.equal(await pending, 'sent')
    const draft = s.draft()
    assert.deepEqual([draft.text, draft.references, draft.localFiles.map(f => f.name), draft.sending], ['second', [extra], ['next.md'], false])
    assert.deepEqual(s.notifySentInBackground.mock.calls, [[9]])
    assert.equal(s.navigateToConversation.mock.calls.length, 0)
  })

  test('personal draft checks every upload and final submission, retaining both attachment kinds on rejection', async () => {
    const target = assistant
    const id = standbyDraftKey(target)
    const s = scenario(target)
    const { draft } = admitStandbyFiles(getStandbyDraft(id), [makeFile('a.txt'), makeFile('b.txt')], enT)
    updateStandbyDraft(id, { ...draft, text: 'private', inputMeta: { other: { enabled: true } } })
    for (const expected of [1, 2]) {
      s.assertIndependent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('membership changed'))
      await s.send('failed')
      assert.equal(s.upload.mock.calls.length, expected)
      assert.equal(s.submits.length, 0)
      const retained = s.draft()
      assert.equal(retained.error, 'membership changed')
      assert.equal(retained.text, 'private')
      assert.equal(retained.uploaded.length, expected)
      assert.equal(retained.localFiles.length, 2 - expected)
    }
    s.submit.mockRejectedValueOnce(new Error('joined during submit'))
    await s.send('failed')
    assert.equal(s.draft().uploaded.length, 2)
    await s.send('sent')
    assert.deepEqual(s.submits.map(([, payload]) => payload.meta), Array(2).fill({ other: { enabled: true }, [CORE_CONVERSATION_GROUPS]: { scopeId: null } }))
    assert.equal(s.creates.length, 1)
    assert.equal(s.upload.mock.calls.length, 2)
  })

  test('首发失败重试成功后，迟到的模型配置更新不会留下已发送的正文', async () => {
    const s = scenario()
    s.submit.mockRejectedValueOnce(new Error('offline'))
    updateStandbyDraft(key, { text: 'send once' })
    await s.send('failed')
    assert.equal(s.draft().conversationId, 9)
    s.submit.mockImplementationOnce(async () => {
      updateStandbyDraft(key, { model: 'new/model', thinkingLevelSynced: true, error: null })
    })
    await s.send('sent')
    assert.equal(s.draft().text, '')
    await s.send('invalid')
    assert.equal(s.creates.length, 1)
    assert.deepEqual(s.navigateToConversation.mock.calls, [[9]])
  })

  test.each([false, true])('重试提交后，迟到的产物不会随草稿转给另一会话（另有本地附件 %s）', async added => {
    const s = scenario()
    s.submit.mockRejectedValueOnce(new Error('offline'))
    const sent = { provider: 'plugin:workflow', id: 'sent', label: 'Old' }
    const fresh = { ...sent, id: 'fresh', label: 'New' }
    updateStandbyDraft(key, { text: 'sent once', references: [sent] })
    await s.send('failed')
    const validated = deferred<void>(), submitted = deferred<void>()
    const drop = validated.promise.then(() => {
      assert.equal(s.draft().conversationId, 9)
      updateStandbyDraft(key, { uploaded: [{ artifactId: 'only-9', name: 'old.txt', size: 1, mimeType: 'text/plain' }] })
    })
    const started = deferred<void>()
    s.submit.mockImplementationOnce(() => { started.resolve(); return submitted.promise })
    const retry = s.send('sent')
    await started.promise
    assert.deepEqual(s.submits[1], [9, { meta, text: 'sent once', references: [sent] }])
    validated.resolve()
    await drop
    if (added) updateStandbyDraft(key, { localFiles: files('new.txt').localFiles, references: [sent, fresh] })
    submitted.resolve()
    await retry
    assert.deepEqual([s.draft().text, s.draft().uploaded, s.draft().conversationId], ['', [], undefined])
    if (added) {
      await s.send('sent')
      assert.deepEqual(s.submits[2], [10, { meta, text: '', attachments: ['art-1'], references: [fresh] }])
    } else {
      await s.send('invalid')
      assert.deepEqual(s.navigateToConversation.mock.calls, [[9]])
    }
  })

  test('首发去重，按创建、思考档位、上传、提交顺序完成并清空', async () => {
    const s = scenario()
    const gate = deferred<void>()
    s.create.mockImplementationOnce(async () => { await gate.promise; return makeConversation(9, { profileId: 'assistant' }) })
    updateStandbyDraft(key, { text: 'hello' })
    const first = s.send('sent')
    await s.send('busy')
    gate.resolve()
    await first
    assert.deepEqual([s.creates.length, s.submits.length], [1, 1])

    const full = scenario()
    updateStandbyDraft(key, { ...files('a.txt', 'b.txt'), text: '带附件', thinkingLevel: 'high', model: 'faux/glm-4.6' })
    await full.send('sent')
    assert.deepEqual(full.patchThinkingLevel.mock.calls, [[9, 'high']])
    assert.deepEqual(full.upload.mock.calls.map(([id, file]) => [id, file.name]), [[9, 'a.txt'], [9, 'b.txt']])
    assert.deepEqual(full.submits, [[9, { meta, text: '带附件', attachments: ['art-1', 'art-2'] }]])
    assert.deepEqual(full.navigateToConversation.mock.calls, [[9]])
    const order = [full.create, full.patchThinkingLevel, full.upload, full.submit].flatMap(fn => fn.mock.invocationCallOrder)
    assert.deepEqual(order, [...order].sort((a, b) => a - b))
    assert.equal(full.creates.length, 1)
    assert.deepEqual(full.draft(), {
      text: '', references: [], localFiles: [], uploaded: [], model: undefined, thinkingLevel: undefined,
      nextTurnModel: undefined, nextTurnThinkingLevel: undefined, inputMeta: undefined,
      envCustomized: false, envNodeId: undefined, envCwd: undefined, conversationId: undefined, sending: false, error: null,
    })
  })

  test.each([
    ['默认配置', 'primary', true], ['后台完成', 'primary', false], ['仍在查看', 'split', true],
  ] as const)('%s 按可见性导航或发送后台通知', async (text, panel, viewing) => {
    const coordinate = { ...assistant, panel }
    const s = scenario(coordinate)
    s.isStillViewing.mockReturnValue(viewing)
    updateStandbyDraft(standbyDraftKey(coordinate), { text })
    await s.send('sent')
    assert.deepEqual(s.creates, [[{ profileId: 'assistant', nodeId: 'local' }]])
    assert.deepEqual(s.patchThinkingLevel.mock.calls, [])
    assert.deepEqual(s.submits, [[9, { meta, text }]])
    assert.deepEqual(s.navigateToConversation.mock.calls, viewing ? [[9]] : [])
    assert.deepEqual(s.notifySentInBackground.mock.calls, viewing ? [] : [[9]])
  })

  test('单轮模型仅随首条消息提交', async () => {
    const s = scenario()
    updateStandbyDraft(key, { text: '单轮覆盖首发', model: 'faux/glm-4.6', thinkingLevel: 'low', nextTurnModel: 'anthropic/claude-opus-4-6', nextTurnThinkingLevel: 'max' })
    await s.send('sent')
    assert.deepEqual(s.creates, [[{ profileId: 'assistant', model: 'faux/glm-4.6', nodeId: 'local' }]])
    assert.deepEqual(s.patchThinkingLevel.mock.calls, [[9, 'low']])
    assert.deepEqual(s.submits, [[9, { meta, text: '单轮覆盖首发', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max' }]])
  })

  test('scoped send resolves manual edits before route and model defaults, then rechecks metadata after creation', async () => {
    const coord = { ...assistant, nodeId: 'remote', cwd: '/project', draftScope: { pluginId: 'team', id: 'alpha' } }
    const key = standbyDraftKey(coord)
    assert.equal(standbyDraftKey({ ...coord, panel: 'split' }), key)
    for (const alternative of [{ nodeId: 'local' }, { cwd: '/another' }, { profileId: 'coder' },
      { draftScope: { pluginId: 'another', id: 'alpha' } }, { draftScope: { pluginId: 'team', id: 'beta' } }]) {
      assert.notEqual(standbyDraftKey({ ...coord, ...alternative }), key)
    }
    const deps = scenario(coord)
    const send = () => executeStandbySend(coord, deps, enT, { nodeId: 'model', cwd: '/model' }, undefined, { nodeId: 'profile', cwd: '/profile' })
    updateStandbyDraft(key, { text: 'manual', envCustomized: true, envNodeId: 'custom', envCwd: '/edited' })
    assert.equal(await send(), 'sent')
    assert.deepEqual(deps.creates[0]?.[0], { profileId: 'assistant', nodeId: 'custom', cwd: '/edited' })
    const plan = { mode: 'planning' }
    updateStandbyDraft(key, { text: 'route', inputMeta: { 'builtin:plan': plan } })
    const pending = send()
    setStandbyDraftInputMeta(key, 'team', { other: true })
    assert.equal(await pending, 'failed')
    assert.deepEqual(deps.creates[1]?.[0], { profileId: 'assistant', nodeId: 'remote', cwd: '/project' })
    assert.equal(deps.submits.length, 1)
    assert.deepEqual(getStandbyDraft(key).inputMeta, { 'builtin:plan': plan, team: { other: true } })
    setStandbyDraftInputMeta(key, 'team', undefined)
    assert.equal(await send(), 'sent')
    assert.equal(deps.creates.length, 2)
    assert.deepEqual(deps.submits[1]?.[1].meta, { 'builtin:plan': plan, team: { scopeId: 'alpha' } })
  })

  test.each([
    ['create', 2, 0, 1], ['patchThinkingLevel', 1, 2, 1], ['submit', 1, 1, 2],
  ] as const)('%s 失败后重试只执行未完成步骤', async (step, creates, patches, submits) => {
    const s = scenario()
    s[step].mockRejectedValueOnce(new Error('boom'))
    updateStandbyDraft(key, { text: '第一条', ...(step !== 'create' && { model: 'faux/glm-4.6', thinkingLevel: 'high' }) })
    await s.send('failed')
    const anchor = step === 'create' ? undefined : 9
    const { text, sending, conversationId, error, thinkingLevelSynced } = s.draft()
    assert.deepEqual([text, sending, conversationId, error, s.notifyError.mock.calls[0]?.[2]], ['第一条', false, anchor, 'boom', anchor])
    assert.deepEqual(s.onCreated.mock.calls, anchor ? [['assistant']] : [])
    if (step === 'submit') assert.deepEqual([thinkingLevelSynced, s.patchThinkingLevel.mock.calls.length], [true, 1])
    await s.send('sent')
    assert.deepEqual(s.onCreated.mock.calls, [['assistant']])
    assert.deepEqual([s.creates.length, s.patchThinkingLevel.mock.calls.length, s.submits.length], [creates, patches, submits])
  })

  test('部分上传失败后重试，停用提供方阻断提交，恢复后复用成功项', async () => {
    const s = scenario()
    const reference = { provider: 'plugin:workflow', id: 'example', label: 'Example' }
    const upload = s.upload.getMockImplementation()!
    s.upload.mockImplementationOnce(upload).mockRejectedValueOnce(new Error('upload failed: b.txt'))
    updateStandbyDraft(key, { ...files('a.txt', 'b.txt'), text: '部分上传失败', references: [reference] })
    await s.send('failed')
    const { conversationId, localFiles, uploaded } = s.draft()
    assert.deepEqual([conversationId, localFiles.map(f => f.name), uploaded.map(u => u.name)], [9, ['b.txt'], ['a.txt']])
    s.isProviderActive.mockReturnValue(false)
    await s.send('failed')
    assert.equal(s.upload.mock.calls.length, 2)
    s.isProviderActive.mockReturnValueOnce(true)
    await s.send('failed')
    assert.deepEqual([s.submits.length, s.draft().references, s.draft().text], [0, [reference], '部分上传失败'])
    assert.match(s.draft().error!, /plugin:workflow/)
    s.isProviderActive.mockReturnValue(true)
    await s.send('sent')
    assert.deepEqual(s.upload.mock.calls.map(([, file]) => file.name), ['a.txt', 'b.txt', 'b.txt'])
    assert.equal(s.creates.length, 1)
    assert.deepEqual(s.submits, [[9, { meta, text: '部分上传失败', attachments: ['art-1', 'art-2'], references: [reference] }]])
  })

  test('已加载目录缺失默认模型时首发被阻止，单轮覆盖后可发', async () => {
    const s = scenario()
    updateStandbyDraft(key, { text: '未配默认模型首发' })
    await s.send('failed', true)
    assert.deepEqual([s.creates.length, s.draft().conversationId, s.notifyError.mock.calls.length], [0, undefined, 1])
    assert.notEqual(s.draft().error, null)
    updateStandbyDraft(key, { nextTurnModel: 'faux/glm-4.6' })
    await s.send('sent', true)
    assert.deepEqual([s.creates.length, s.submits.length], [1, 1])
  })

  test.each(['create', 'upload'] as const)('%s 在重置后返回不写回', async step => {
    const s = scenario()
    const started = deferred<void>()
    const gate = deferred<void>()
    const pause = async () => { started.resolve(); await gate.promise }
    if (step === 'create') s.create.mockImplementationOnce(async () => { await pause(); return makeConversation(9) })
    else {
      const upload = s.upload.getMockImplementation()!
      s.upload.mockImplementationOnce(async (...args) => { await pause(); return upload(...args) })
    }
    updateStandbyDraft(key, { text: '会被释放的草稿', ...(step === 'upload' && files('wait.txt')) })
    const pending = s.send('stale')
    await started.promise
    resetStandbyDrafts()
    gate.resolve()
    await pending
    const { text, conversationId, uploaded } = s.draft()
    assert.deepEqual([text, conversationId, uploaded, s.submits, s.notifyError.mock.calls, s.navigateToConversation.mock.calls], ['', undefined, [], [], [], []])
    if (step === 'create') assert.deepEqual(s.onCreated.mock.calls, [])
    updateStandbyDraft(key, { text: '新世代草稿' })
    assert.equal(s.draft().sending, false)
  })

  test('pure helpers: createInit, envError, admitFiles (size & fake-File), inheritedEnv, manageAction, draftKey, resetEnv, appendText', () => {
    assert.deepEqual(buildStandbyCreateInit('p', { envCustomized: false, envNodeId: undefined, envCwd: undefined, model: undefined }), { profileId: 'p', nodeId: 'local' })
    assert.deepEqual(buildStandbyCreateInit('p', { envCustomized: true, envNodeId: 'remote', envCwd: ' /w ', model: '' }), { profileId: 'p', nodeId: 'remote', cwd: '/w' })
    assert.deepEqual(buildStandbyCreateInit('p', { envCustomized: true, envNodeId: undefined, envCwd: '/abs', model: 'faux/m' }), { profileId: 'p', nodeId: 'local', cwd: '/abs', model: 'faux/m' })

    // Standby tag and create init share resolveStandbyDefaultEnv (no leaking last conversation node).
    const draftOff = { envCustomized: false, envNodeId: undefined, envCwd: undefined, model: undefined }
    assert.deepEqual(resolveStandbyDefaultEnv(draftOff, { nodeId: 'local' }), { nodeId: 'local' })
    assert.deepEqual(resolveStandbyDefaultEnv(draftOff, { nodeId: 'code', cwd: '/root/code' }), { nodeId: 'code', cwd: '/root/code' })
    assert.deepEqual(resolveStandbyDefaultEnv(draftOff, { nodeId: 'code' }, { nodeId: 'gpu-1', cwd: '/srv/repo' }), { nodeId: 'gpu-1', cwd: '/srv/repo' })
    assert.deepEqual(resolveStandbyDefaultEnv(draftOff, { nodeId: 'code', cwd: '/root/code' }, { cwd: '/srv/repo' }), { nodeId: 'code', cwd: '/srv/repo' })
    assert.deepEqual(resolveStandbyDefaultEnv({ envCustomized: true, envNodeId: 'gpu-2', envCwd: ' /repo ' }, { nodeId: 'code' }, { nodeId: 'gpu-1' }), { nodeId: 'gpu-2', cwd: '/repo' })
    assert.deepEqual(buildStandbyCreateInit('assistant', draftOff, undefined, { nodeId: 'code' }), { profileId: 'assistant', nodeId: 'code' })

    assert.equal(standbyEnvError({ envCustomized: false, envNodeId: undefined, envCwd: undefined }, enT), null)
    assert.equal(standbyEnvError({ envCustomized: true, envNodeId: 'r', envCwd: '' }, enT), 'Enter the working directory on the target node (absolute path)')
    assert.equal(standbyEnvError({ envCustomized: true, envNodeId: 'r', envCwd: 'relative/path' }, enT), 'Working directory must be an absolute path (POSIX / or Windows drive letter)')
    assert.equal(standbyEnvError({ envCustomized: true, envNodeId: 'r', envCwd: '/abs' }, enT), null)

    const big = makeFile('big.bin')
    Object.defineProperty(big, 'size', { value: 16 * 1024 * 1024 })
    const sz = admitStandbyFiles(getStandbyDraft('x'), [big, makeFile('small.txt')], enT)
    assert.deepEqual([sz.accepted.map((f) => f.name), sz.rejected.map((r) => r.file.name), sz.draft.localFiles.length], [['small.txt'], ['big.bin'], 1])
    assert.ok(sz.rejected[0]!.reason.includes('15 MiB'))

    const fake = { name: 'fake.txt', size: 10, type: 'text/plain' } as unknown as File
    const readableNotBlob = { name: 'fake-readable.txt', size: 10, type: 'text/plain', arrayBuffer: async () => new ArrayBuffer(0) } as unknown as File
    const realBlobLike = Object.assign(new Blob(['blob']), { name: 'blob-named.txt' }) as unknown as File
    const fRes = admitStandbyFiles(getStandbyDraft('x'), [fake, readableNotBlob, makeFile('real.txt'), realBlobLike], enT)
    assert.deepEqual(fRes.accepted.map((f) => f.name), ['real.txt', 'blob-named.txt'])
    assert.deepEqual([fRes.rejected.length, fRes.rejected[0]!.file, fRes.rejected[1]!.file, fRes.draft.localFiles.length], [2, fake, readableNotBlob, 2])
    assert.ok(fRes.rejected[0]!.reason.includes('Unsupported attachment source'))

    assert.deepEqual(inheritedEnvOf({}), {})
    assert.deepEqual(inheritedEnvOf({ nodeId: 'remote', cwd: '/w' }), { nodeId: 'remote', cwd: '/w' })
    assert.deepEqual(inheritedEnvOf({ nodeId: '', cwd: '' }), {})

    clearStandbyDraft('missing:key')
    assert.equal(getStandbyDraft('missing:key').text, '')

    for (const [input, expected] of [
      ['/new', { kind: 'clear-draft' }],
      ['  /new  ', { kind: 'clear-draft' }],
      ['/clear', { kind: 'needs-conversation', command: '/clear' }],
      ['/compact', { kind: 'needs-conversation', command: '/compact' }],
      ['/compact 保留架构决策', { kind: 'needs-conversation', command: '/compact' }],
      ['/definitely-not-registered', null],
      ['请帮我执行 /new', null],
    ] as const) {
      assert.deepEqual(standbyManageAction(input), expected)
    }

    const plain = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const r1 = standbyDraftKey({ panel: 'primary', profileId: 'assistant', nodeId: 'r1', cwd: '/a' })
    const r2 = standbyDraftKey({ panel: 'primary', profileId: 'assistant', nodeId: 'r2', cwd: '/b' })
    assert.ok(plain !== r1 && r1 !== r2)
    assert.equal(standbyDraftKey({ panel: 'primary', profileId: 'p', nodeId: '', cwd: '' }), plain.replace('assistant', 'p'))
    assert.notEqual(standbyDraftKey({ panel: 'split', profileId: 'assistant', nodeId: 'r1', cwd: '/a' }), r1)
    assert.notEqual(standbyDraftKey({ panel: 'primary', profileId: 'qa-helper', nodeId: 'node', cwd: '/a' }), standbyDraftKey({ panel: 'primary', profileId: 'qa', nodeId: 'helper-node', cwd: '/a' }))

    // resetEnvStandbyDraft
    const from = standbyDraftKey({ panel: 'primary', profileId: 'p', nodeId: 'r1', cwd: '/a' })
    const to = standbyDraftKey({ panel: 'primary', profileId: 'p' })
    updateStandbyDraft(from, { text: '跟随正文', envCustomized: true, envNodeId: 'r1', envCwd: '/a' })
    assert.equal(resetEnvStandbyDraft(from, to), true)
    assert.deepEqual([getStandbyDraft(to).text, getStandbyDraft(to).envCustomized, getStandbyDraft(to).envNodeId, getStandbyDraft(from).text], ['跟随正文', false, undefined, ''])
    const from2 = standbyDraftKey({ panel: 'split', profileId: 'p', nodeId: 'r1', cwd: '/a' })
    const to2 = standbyDraftKey({ panel: 'split', profileId: 'p' })
    updateStandbyDraft(from2, { text: '分屏草稿' })
    updateStandbyDraft(to2, { text: '已有默认草稿' })
    assert.equal(resetEnvStandbyDraft(from2, to2), false)
    assert.deepEqual([getStandbyDraft(to2).text, getStandbyDraft(from2).text], ['已有默认草稿', '分屏草稿'])

    // mergeStandbyDraftAppendText
    const ov = '[Overview](topics/overview.md)\n'
    assert.deepEqual(mergeStandbyDraftAppendText('existing', '   '), { text: 'existing', changed: false })
    assert.deepEqual(mergeStandbyDraftAppendText('', ov, '(topics/overview.md)'), { text: ov, changed: true })
    assert.deepEqual(mergeStandbyDraftAppendText('   \n  ', ov, '(topics/overview.md)'), { text: ov, changed: true })
    assert.deepEqual(mergeStandbyDraftAppendText('Compare these:', ov, '(topics/overview.md)'), { text: `Compare these:\n${ov}`, changed: true })
    const afterSecond = mergeStandbyDraftAppendText(ov, '[Linked Guide](topics/linked.md)\n', '(topics/linked.md)')
    assert.deepEqual(afterSecond, { text: `${ov}[Linked Guide](topics/linked.md)\n`, changed: true })
    assert.deepEqual(mergeStandbyDraftAppendText(afterSecond.text, '[Renamed Overview](topics/overview.md)\n', '(topics/overview.md)'), { text: afterSecond.text, changed: false })
    assert.deepEqual(mergeStandbyDraftAppendText('Look at [A](a.md)\n', '[A](a.md)\n'), { text: 'Look at [A](a.md)\n', changed: false })
  })

  test('inputMeta, references, and transferStandbyDraftOnProfileSwitch', async () => {
    const pKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const sKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    setStandbyDraftInputMeta(pKey, 'builtin:plan', { mode: 'planning' })
    assert.deepEqual(getStandbyDraft(pKey).inputMeta, { 'builtin:plan': { mode: 'planning' } })
    assert.deepEqual([getStandbyDraft(sKey).inputMeta, standbyDirtyDraftKeys()], [undefined, []])
    for (const bad of ['', '__proto__', 'constructor', 'prototype']) setStandbyDraftInputMeta(pKey, bad, { polluted: true })
    assert.deepEqual(Object.keys(getStandbyDraft(pKey).inputMeta ?? {}), ['builtin:plan'])
    setStandbyDraftInputMeta(pKey, 'builtin:plan', undefined)
    assert.equal(getStandbyDraft(pKey).inputMeta, undefined)

    setStandbyDraftInputMeta(pKey, 'builtin:plan', { mode: 'planning' })
    updateStandbyDraft(pKey, { text: 'plan first turn' })
    assert.deepEqual(standbyDirtyDraftKeys(), [pKey])
    const mLog = scenario(assistant)
    await mLog.send('sent')
    assert.deepEqual(mLog.submits[0]?.[1].meta, { ...meta, 'builtin:plan': { mode: 'planning' } })
    assert.equal(getStandbyDraft(pKey).inputMeta, undefined)

    // transferStandbyDraftOnProfileSwitch: none cases
    const a = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const b = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    assert.deepEqual([transferStandbyDraftOnProfileSwitch(a, a), transferStandbyDraftOnProfileSwitch(a, b)], ['none', 'none'])
    updateStandbyDraft(a, { text: '   \n\t  ', model: 'faux/m' })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')
    updateStandbyDraft(a, { text: 'in flight', sending: true })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')
    updateStandbyDraft(a, { text: 'anchored retry', sending: false, conversationId: 42 })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')

    // transferStandbyDraftOnProfileSwitch: moves text/localFiles/inputMeta only & notifies once
    resetStandbyDrafts()
    const from = standbyDraftKey({ panel: 'primary', profileId: 'assistant', nodeId: 'remote-1', cwd: '/work' })
    const { draft } = admitStandbyFiles(getStandbyDraft(from), [makeFile('spec.md', 'hello')], enT)
    updateStandbyDraft(from, {
      ...draft, text: 'draft prompt', inputMeta: { 'builtin:plan': { mode: 'planning' } },
      model: 'openai/gpt-5', thinkingLevel: 'high', envCustomized: true, envNodeId: 'remote-1', envCwd: '/work', error: 'previous error',
    })
    let notified = 0
    const off = subscribeDirtyStandbyDrafts(() => { notified += 1 })
    try { assert.equal(transferStandbyDraftOnProfileSwitch(from, b), 'moved') } finally { off() }
    assert.deepEqual([notified, getStandbyDraft(from).text, getStandbyDraft(from).localFiles.length], [1, '', 0])
    const moved = getStandbyDraft(b)
    assert.deepEqual([moved.text, moved.localFiles.map((f) => f.name), moved.inputMeta, moved.model, moved.thinkingLevel, moved.envCustomized, moved.envNodeId, moved.envCwd, moved.conversationId, moved.uploaded, moved.error],
      ['draft prompt', ['spec.md'], { 'builtin:plan': { mode: 'planning' } }, undefined, undefined, false, undefined, undefined, undefined, [], null])

    const c = standbyDraftKey({ panel: 'primary', profileId: 'reviewer' })
    resetStandbyDrafts()
    setStandbyDraftInputMeta(b, 'builtin:plan', { mode: 'planning' })
    assert.equal(transferStandbyDraftOnProfileSwitch(b, c), 'moved')
    assert.deepEqual([getStandbyDraft(c).inputMeta, getStandbyDraft(b).inputMeta], [{ 'builtin:plan': { mode: 'planning' } }, undefined])

    // occupied targets block overwrite; idle model-only target does not
    const occupied: Array<Partial<ReturnType<typeof getStandbyDraft>>> = [
      { text: 'existing target text' },
      { localFiles: admitStandbyFiles(getStandbyDraft('tmp'), [makeFile('t.txt')], enT).draft.localFiles },
      { uploaded: [{ artifactId: 'a1', name: 'up.txt', size: 3, mimeType: 'text/plain' }] },
      { sending: true },
      { conversationId: 77 },
    ]
    for (const patch of occupied) {
      resetStandbyDrafts()
      updateStandbyDraft(a, { text: 'source draft' })
      updateStandbyDraft(b, patch)
      assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'target-occupied')
      assert.deepEqual([getStandbyDraft(a).text, getStandbyDraft(b).text], ['source draft', patch.text ?? ''])
    }
    resetStandbyDrafts()
    updateStandbyDraft(a, { text: 'move over idle target' })
    updateStandbyDraft(b, { model: 'faux/m' })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'moved')
    assert.deepEqual([getStandbyDraft(b).text, getStandbyDraft(b).model], ['move over idle target', undefined])

    // references: dirty, transfer, submit with/without prose
    resetStandbyDrafts()
    const keyA = standbyDraftKey({ panel: 'split', profileId: 'notes' })
    const keyB = standbyDraftKey({ panel: 'split', profileId: 'coder' })
    const overviewRef = { provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview', hint: 'topics/overview.md', icon: 'file-text' }
    const otherRef = { provider: 'core:workspace', id: 'topics/other.md', label: 'Other' }
    const linkedRef = { provider: 'plugin:docs', id: 'topics/linked.md', label: 'Linked', hint: 'Docs · topics/linked.md', icon: 'book-open', target: 'screen:plugin:docs/view?path=topics%2Flinked.md' }
    updateStandbyDraft(keyA, { references: [overviewRef] })
    assert.deepEqual(standbyDirtyDraftKeys(), [keyA])
    updateStandbyDraft(keyB, { references: [otherRef] })
    assert.equal(transferStandbyDraftOnProfileSwitch(keyA, keyB), 'target-occupied')
    clearStandbyDraft(keyB)
    assert.equal(transferStandbyDraftOnProfileSwitch(keyA, keyB), 'moved')
    assert.deepEqual([getStandbyDraft(keyB).references, getStandbyDraft(keyA).references], [[overviewRef], []])

    const log1 = scenario({ panel: 'split', profileId: 'coder' })
    await log1.send('sent')
    assert.deepEqual([log1.submits[0]?.[1].text, log1.submits[0]?.[1].references, getStandbyDraft(keyB).references], ['', [overviewRef], []])

    updateStandbyDraft(keyA, { text: '/skill:notes-tidy 请汇总重点', references: [overviewRef, linkedRef] })
    const log2 = scenario({ panel: 'split', profileId: 'notes' })
    await log2.send('sent')
    assert.deepEqual([log2.submits[0]?.[1].text, log2.submits[0]?.[1].references], ['/skill:notes-tidy 请汇总重点', [overviewRef, linkedRef]])
  })

  test('shouldAutoFocusStandbyTextarea: enforces all 4 guards', () => {
    const mkEl = (tagName: string, extra: Record<string, unknown> = {}) =>
      ({ tagName, isConnected: true, parentElement: null, disabled: false, readOnly: false, getAttribute: () => null, closest: () => null, ...extra }) as unknown as Element
    const ownTextarea = mkEl('TEXTAREA')
    const inPaneInput = mkEl('INPUT', { type: 'text', getAttribute: (n: string) => (n === 'type' ? 'text' : null) })
    const inPaneContentEditable = mkEl('DIV', { isContentEditable: true, getAttribute: (n: string) => (n === 'contenteditable' ? 'true' : null) })
    const externalSearchInput = mkEl('INPUT', { type: 'text', getAttribute: (n: string) => (n === 'type' ? 'text' : null) })
    const hiddenActivityTextarea = mkEl('TEXTAREA', { parentElement: { hidden: false, style: { display: 'none' }, parentElement: null } })
    const oppositeSplitInput = mkEl('INPUT', { type: 'text', getAttribute: (n: string) => (n === 'type' ? 'text' : null), closest: (s: string) => (s === '[data-helmx-panel]' ? { getAttribute: () => 'split' } : null) })
    const buttonEl = mkEl('BUTTON')
    const paneEl = { contains: (t: Element) => t === inPaneInput || t === inPaneContentEditable || t === ownTextarea } as unknown as Element
    const coarseMatchMedia = (q: string) => ({ matches: q === '(hover: none) and (pointer: coarse)' })

    const base: Parameters<typeof shouldAutoFocusStandbyTextarea>[0] = {
      panel: 'primary', focusedPanel: 'primary', rightOpen: false, rightMaximized: false, rightOverlayOpen: false,
      activeModal: null, isMobile: false, textarea: ownTextarea, paneEl, hasOpenDialog: false,
      activeElement: null, matchMedia: (_q: string) => ({ matches: false }), explicitFocus: undefined,
    }
    const cases: Array<[Partial<typeof base>, boolean]> = [
      [{}, true],
      [{ panel: 'split', focusedPanel: 'primary', rightOpen: true }, false],
      [{ panel: 'split', focusedPanel: 'split', rightOpen: true }, true],
      [{ panel: 'primary', focusedPanel: 'split', rightOpen: true }, false],
      [{ panel: 'split', focusedPanel: 'split', rightOpen: false }, false],
      [{ panel: 'primary', focusedPanel: 'primary', rightOpen: true, rightMaximized: true }, false],
      [{ panel: 'split', focusedPanel: 'primary', rightOpen: true, rightMaximized: true }, true],
      [{ activeModal: { kind: 'command-palette' } }, false],
      [{ rightOpen: true, rightOverlayOpen: true }, false],
      [{ panel: 'split', focusedPanel: 'split', rightOpen: true, rightOverlayOpen: true }, true],
      [{ hasOpenDialog: true }, false],
      [{ isMobile: true }, false],
      [{ matchMedia: coarseMatchMedia }, false],
      [{ isMobile: true, explicitFocus: true }, true],
      [{ matchMedia: coarseMatchMedia, explicitFocus: true }, true],
      [{ isMobile: true, explicitFocus: true, activeModal: { kind: 'command-palette' } }, false],
      [{ isMobile: true, explicitFocus: true, activeElement: inPaneInput }, false],
      [{ activeElement: inPaneInput }, false],
      [{ activeElement: inPaneContentEditable }, false],
      [{ rightOpen: true, activeElement: oppositeSplitInput }, false],
      [{ rightOpen: true, explicitFocus: true, activeElement: oppositeSplitInput }, true],
      [{ activeElement: externalSearchInput }, true],
      [{ activeElement: hiddenActivityTextarea }, true],
      [{ activeElement: ownTextarea }, true],
      [{ activeElement: buttonEl }, true],
    ]
    for (const [override, expected] of cases) assert.equal(shouldAutoFocusStandbyTextarea({ ...base, ...override }), expected)
  })

  test('profile picker, focus tickets, model default env/readiness, and anchor lifecycle', () => {
    for (const [raw, short] of [[undefined, undefined], ['   ', undefined], ['tier/fast', 'tier/fast'], ['openai/gpt-5', 'gpt-5'], ['magpie/auto/deepseek', 'deepseek'], ['bare-model', 'bare-model']] as const) {
      assert.equal(buildStandbyProfileOptions([{ profileId: 'p', label: 'P' }], [{ id: 'p', model: raw }])[0]?.boundModelShort, short)
    }

    const profiles: Profile[] = [
      { id: 'assistant', name: 'Assistant' },
      { id: 'coder', name: '代码助手', nodeId: 'remote-1', cwd: ' /repo/app ', model: 'openai/gpt-5', tags: ['code', 'rust'] },
      { id: 'writer', name: 'Writer', nodeId: 'local', model: 'tier/quality' },
    ]
    const options = buildStandbyProfileOptions([
      { profileId: 'assistant', label: 'Assistant' },
      { profileId: 'coder', label: '代码助手' },
      { profileId: 'writer', label: 'Writer' },
    ], profiles)
    assert.deepEqual(options[0], { profileId: 'assistant', label: 'Assistant', remoteNodeId: null, tags: [] })
    assert.deepEqual(options[1], { profileId: 'coder', label: '代码助手', remoteNodeId: 'remote-1', cwd: '/repo/app', boundModel: 'openai/gpt-5', boundModelShort: 'gpt-5', tags: ['code', 'rust'] })
    assert.deepEqual([options[2]?.remoteNodeId, options[2]?.boundModelShort], [null, 'tier/quality'])
    assert.deepEqual(options.map((o) => formatStandbyProfileMeta(o)), ['', 'coder · /repo/app · gpt-5', 'tier/quality'])

    assert.equal(filterStandbyProfileOptions(options, '   ').length, 3)
    for (const [q, id] of [['RUST', 'coder'], ['remote-1', 'coder'], ['/REPO/APP', 'coder'], ['tier/quality', 'writer']] as const) {
      assert.deepEqual(filterStandbyProfileOptions(options, q).map((o) => o.profileId), [id])
    }
    assert.deepEqual(filterStandbyProfileOptions(options, 'remote-fallback'), [])
    assert.deepEqual([stepStandbyProfileIndex(0, 0, 1), stepStandbyProfileIndex(-1, 3, 1), stepStandbyProfileIndex(-1, 3, -1), stepStandbyProfileIndex(2, 3, 1), stepStandbyProfileIndex(0, 3, -1)], [-1, 0, 2, 0, 2])
    assert.deepEqual([initialStandbyProfileActiveIndex([], 'coder', ''), initialStandbyProfileActiveIndex(options, 'coder', ''), initialStandbyProfileActiveIndex(options, 'missing', ''), initialStandbyProfileActiveIndex(options, 'coder', 'wri')], [-1, 1, 0, 0])

    // focus tickets
    assert.equal(getStandbyFocusRequest(), null)
    const seq1 = requestStandbyFocus({ panel: 'primary', profileId: 'assistant' })
    const seq2 = requestStandbyFocus({ panel: 'split', profileId: 'coder', explicit: true, caret: 'end' })
    assert.ok(seq2 > seq1)
    assert.deepEqual(getStandbyFocusRequest(), { seq: seq2, panel: 'split', profileId: 'coder', explicit: true, caret: 'end' })
    clearStandbyFocusRequest(seq1)
    assert.equal(getStandbyFocusRequest()?.seq, seq2)
    clearStandbyFocusRequest(seq2)
    assert.equal(getStandbyFocusRequest(), null)
    requestStandbyFocus({ panel: 'primary', profileId: 'coder' })
    resetStandbyDrafts()
    assert.equal(getStandbyFocusRequest(), null)

    // model default env & readiness
    const catalog = {
      models: [
        { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] },
        { id: 'acp/remote-codex/o3', provider: 'acp', modelId: 'remote-codex/o3', available: true, executionMode: 'agent_turn' as const, defaultNodeId: 'gpu-1', defaultCwd: '/srv/repo', thinkingLevels: ['off', 'high'] },
      ],
      modelTiers: [{ id: 'coding', model: 'acp/remote-codex/o3', available: true, executionMode: 'agent_turn' as const, defaultNodeId: 'gpu-1', defaultCwd: '/srv/repo' }],
    }
    assert.equal(resolveStandbyModelDefaultEnv('openai/gpt-5', catalog), undefined)
    assert.deepEqual(resolveStandbyModelDefaultEnv('acp/remote-codex/o3', catalog), { nodeId: 'gpu-1', cwd: '/srv/repo' })
    assert.deepEqual(resolveStandbyModelDefaultEnv('tier/coding', catalog), { nodeId: 'gpu-1', cwd: '/srv/repo' })
    assert.deepEqual(buildStandbyCreateInit('assistant', { envCustomized: false, envNodeId: undefined, envCwd: undefined, model: 'acp/remote-codex/o3' }, { nodeId: 'gpu-1', cwd: '/srv/repo' }),
      { profileId: 'assistant', nodeId: 'gpu-1', cwd: '/srv/repo', model: 'acp/remote-codex/o3' })
    assert.deepEqual(buildStandbyCreateInit('assistant', { envCustomized: true, envNodeId: 'local', envCwd: '/work/custom', model: 'acp/remote-codex/o3' }, { nodeId: 'gpu-1', cwd: '/srv/repo' }),
      { profileId: 'assistant', nodeId: 'local', cwd: '/work/custom', model: 'acp/remote-codex/o3' })

    for (const [arg, expected] of [
      [{ catalogLoaded: false, hasUsableModel: false, effectiveModel: undefined, nextTurnModel: undefined }, 'ready'],
      [{ catalogLoaded: true, hasUsableModel: false, effectiveModel: undefined, nextTurnModel: undefined }, 'no-usable-models'],
      [{ catalogLoaded: true, hasUsableModel: true, effectiveModel: undefined, nextTurnModel: undefined }, 'no-default-model'],
      [{ catalogLoaded: true, hasUsableModel: true, effectiveModel: 'magpie/auto/glm-5.4', nextTurnModel: undefined }, 'ready'],
      [{ catalogLoaded: true, hasUsableModel: true, effectiveModel: undefined, nextTurnModel: 'magpie/auto/glm-5.4' }, 'ready'],
    ] as const) {
      assert.equal(resolveStandbyModelReadiness(arg), expected)
    }

    // anchor lifecycle
    const emptyKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const textKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    const sendingKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    updateStandbyDraft(emptyKey, { conversationId: 7, error: 'no model configured' })
    updateStandbyDraft(textKey, { conversationId: 7, text: 'keep my draft', uploaded: [{ artifactId: 'art-7', name: 'a.txt', size: 1, mimeType: 'text/plain' }], error: 'no model configured' })
    updateStandbyDraft(sendingKey, { conversationId: 7, text: 'in flight', sending: true })
    assert.deepEqual([
      isAnchoredConversationProgressed({ completionSeq: 0, status: 'idle', pendingAskCount: 0 }),
      isAnchoredConversationProgressed({ completionSeq: 1, status: 'idle', pendingAskCount: 0 }),
      isAnchoredConversationProgressed({ completionSeq: 0, status: 'working', pendingAskCount: 0 }),
    ], [false, true, true])
    assert.equal(detachAnchoredStandbyDraft(7), true)
    assert.deepEqual([getStandbyDraft(emptyKey).conversationId, getStandbyDraft(emptyKey).error], [undefined, null])
    assert.deepEqual([getStandbyDraft(textKey).conversationId, getStandbyDraft(textKey).text, getStandbyDraft(textKey).uploaded, getStandbyDraft(textKey).error], [undefined, 'keep my draft', [], null])
    assert.equal(getStandbyDraft(sendingKey).conversationId, 7)

    updateStandbyDraft(textKey, { conversationId: 12, text: 'manual reset', error: 'err' })
    assert.equal(releaseStandbyAnchor(textKey), true)
    assert.deepEqual([getStandbyDraft(textKey).conversationId, getStandbyDraft(textKey).text, getStandbyDraft(textKey).error], [undefined, 'manual reset', null])

    const idleKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const goneKey = standbyDraftKey({ panel: 'split', profileId: 'coder' })
    updateStandbyDraft(idleKey, { conversationId: 20, text: 'still empty shell' })
    updateStandbyDraft(goneKey, { conversationId: 21, error: 'deleted while offline' })
    updateStandbyDraft(textKey, { conversationId: 22, text: 'progressed elsewhere' })
    assert.equal(reconcileAnchoredStandbyDrafts([
      { id: 20, completionSeq: 0, status: 'idle', pendingAskCount: 0 },
      { id: 22, completionSeq: 1, status: 'idle', pendingAskCount: 0 },
    ]), true)
    assert.deepEqual([getStandbyDraft(idleKey).conversationId, getStandbyDraft(goneKey).conversationId, getStandbyDraft(goneKey).error, getStandbyDraft(textKey).conversationId, getStandbyDraft(textKey).text],
      [20, undefined, null, undefined, 'progressed elsewhere'])
  })
})

test.each(['create', 'submit'] as const)('%s 返回时同坐标已有新草稿，不清理新编辑', async step => {
  const s = scenario()
  const gate = deferred<void>()
  const started = deferred<void>()
  s.submit.mockImplementation(async () => { started.resolve(); await gate.promise })
  updateStandbyDraft(key, { text: 'first' })
  const pending = executeStandbySend(assistant, s, enT)
  if (step === 'create') clearStandbyDraft(key)
  else await started.promise
  updateStandbyDraft(key, { text: 'new' })
  gate.resolve()
  try {
    await pending
    assert.deepEqual([s.draft().text, s.draft().sending, s.draft().conversationId], ['new', false, undefined])
    assert.deepEqual(s.submits, step === 'create' ? [] : [[9, { meta, text: 'first' }]])
    assert.deepEqual(s.navigateToConversation.mock.calls, [])
  } finally { resetStandbyDrafts() }
})
