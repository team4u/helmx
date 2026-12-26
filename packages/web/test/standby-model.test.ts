import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { CORE_CONVERSATION_GROUPS, type ArtifactMetadata, type ConversationInit, type ConversationSummary, type Profile } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  admitStandbyFiles,
  buildStandbyCreateInit,
  buildStandbyProfileOptions,
  clearStandbyDraft,
  clearStandbyFocusRequest,
  detachAnchoredStandbyDraft,
  executeStandbySend,
  filterStandbyProfileOptions,
  formatStandbyProfileMeta,
  getStandbyDraft,
  getStandbyFocusRequest,
  inheritedEnvOf,
  initialStandbyProfileActiveIndex,
  isAnchoredConversationProgressed,
  mergeStandbyDraftAppendText,
  reconcileAnchoredStandbyDrafts,
  releaseStandbyAnchor,
  requestStandbyFocus,
  resetEnvStandbyDraft,
  resetStandbyDrafts,
  resolveStandbyDefaultEnv,
  resolveStandbyModelDefaultEnv,
  resolveStandbyModelReadiness,
  setStandbyDraftInputMeta,
  shouldAutoFocusStandbyTextarea,
  standbyDirtyDraftKeys,
  standbyDraftKey,
  standbyEnvError,
  standbyManageAction,
  stepStandbyProfileIndex,
  subscribeStandbyDrafts,
  transferStandbyDraftOnProfileSwitch,
  updateStandbyDraft,
  type StandbySendDeps,
} from '../src/conversation/conversation-stores.js'
import { makeConversation } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const makeFile = (name: string, text = 'x') => new File([text], name, { type: 'text/plain' })

interface DepLog {
  creates: ConversationInit[]
  patches: Array<{ id: number; thinkingLevel: string }>
  uploads: Array<{ id: number; name: string }>
  submits: Array<{ id: number; payload: { text: string; model?: string; thinkingLevel?: string; attachments?: string[]; references?: unknown[]; meta?: Record<string, unknown> } }>
  errors: Array<{ title: string; conversationId?: number }>
  backgroundNotices: number[]
  navigations: number[]
  failures: { create?: Error; patch?: Error; uploadNames?: string[]; submit?: Error }
  viewing: boolean
}

const makeLog = (): DepLog => ({ creates: [], patches: [], uploads: [], submits: [], errors: [], backgroundNotices: [], navigations: [], failures: {}, viewing: true })

function makeDeps(log: DepLog, nextId = { value: 9 }): StandbySendDeps {
  return {
    assertIndependent: async () => {},
    isProviderActive: () => true,
    isScopeAvailable: () => true,
    create: async (init) => {
      log.creates.push(init)
      if (log.failures.create) { const err = log.failures.create; log.failures.create = undefined; throw err }
      return makeConversation(nextId.value++, { title: '', profileId: String(init.profileId ?? ''), cwd: '', model: '', thinkingLevel: '', stateChangeSeq: 1, completionSeq: 0, createdAt: 0, updatedAt: 0 })
    },
    patchThinkingLevel: async (id, thinkingLevel) => {
      log.patches.push({ id, thinkingLevel })
      if (log.failures.patch) throw log.failures.patch
    },
    upload: async (id, file) => {
      if (log.failures.uploadNames?.includes(file.name)) throw new Error(`upload failed: ${file.name}`)
      log.uploads.push({ id, name: file.name })
      return { id: `art-${log.uploads.length}`, conversationId: id, kind: 'upload', name: file.name, path: `artifacts/${id}/${file.name}`, mimeType: file.type, size: file.size, createdAt: 0 } satisfies ArtifactMetadata
    },
    submit: async (id, payload) => {
      log.submits.push({ id, payload: payload as DepLog['submits'][number]['payload'] })
      if (log.failures.submit) { const err = log.failures.submit; log.failures.submit = undefined; throw err }
    },
    notifyError: (title, _err, conversationId) => { log.errors.push({ title, conversationId }) },
    notifySentInBackground: (id) => { log.backgroundNotices.push(id) },
    navigateToConversation: (id) => { log.navigations.push(id) },
    isStillViewing: () => log.viewing,
  }
}

const assistant = { panel: 'primary', profileId: 'assistant' } as const
const run = (coordinate: Parameters<typeof executeStandbySend>[0], deps: StandbySendDeps) => executeStandbySend(coordinate, deps, enT)

describe('standby-model', () => {
  afterEach(() => resetStandbyDrafts())

  test('personal draft checks each upload and the final submission, preserving both kinds of attachment on rejection', async () => {
    const target = { ...assistant, purpose: 'personal' }
    const key = standbyDraftKey(target)
    const log = makeLog()
    const deps = makeDeps(log)
    const { draft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('a.txt'), makeFile('b.txt')], enT)
    updateStandbyDraft(key, { ...draft, text: 'private', inputMeta: { other: { enabled: true } } })
    let grouped = false
    const upload = deps.upload
    deps.assertIndependent = async () => { if (grouped) throw new Error('membership changed') }
    deps.upload = async (id, file) => {
      grouped = true
      return upload(id, file)
    }
    for (const expected of [1, 2]) {
      grouped = false
      assert.equal(await run(target, deps), 'failed')
      assert.equal(log.uploads.length, expected)
      assert.equal(log.submits.length, 0)
      const retained = getStandbyDraft(key)
      assert.equal(retained.error, 'membership changed')
      assert.equal(retained.text, 'private')
      assert.equal(retained.uploaded.length, expected)
      assert.equal(retained.localFiles.length, 2 - expected)
    }
    grouped = false
    log.failures.submit = new Error('joined during submit')
    assert.equal(await run(target, deps), 'failed')
    assert.equal(getStandbyDraft(key).uploaded.length, 2)
    assert.equal(await run(target, deps), 'sent')
    assert.deepEqual(log.submits.map(s => s.payload.meta), Array(2).fill({ other: { enabled: true }, [CORE_CONVERSATION_GROUPS]: { scopeId: null } }))
    assert.equal(log.creates.length, 1)
    assert.equal(log.uploads.length, 2)
  })

  test('executeStandbySend: dedupe, step order, defaults, nextTurn override, background notice, and post-clear state', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    const gate = deferred<void>()
    const deps = makeDeps(log)
    deps.create = async (init) => { log.creates.push(init); await gate.promise; return { id: 9, profileId: 'assistant' } as ConversationSummary }
    updateStandbyDraft(key, { text: 'hello' })
    const first = run(assistant, deps)
    assert.equal(await run(assistant, deps), 'busy')
    gate.resolve()
    await first
    assert.deepEqual([log.creates.length, log.submits.length], [1, 1])

    // Full step order + post-clear check
    const log2 = makeLog()
    const { draft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('a.txt'), makeFile('b.txt')], enT)
    updateStandbyDraft(key, { ...draft, text: '带附件', thinkingLevel: 'high', model: 'faux/glm-4.6' })
    assert.equal(await run(assistant, makeDeps(log2)), 'sent')
    assert.equal(log2.creates.length, 1)
    assert.deepEqual(log2.patches, [{ id: 9, thinkingLevel: 'high' }])
    assert.deepEqual(log2.uploads.map((u) => u.name), ['a.txt', 'b.txt'])
    assert.deepEqual(log2.submits[0]!.payload.attachments, ['art-1', 'art-2'])
    assert.deepEqual(log2.navigations, [9])
    assert.deepEqual(getStandbyDraft(key), {
      text: '', references: [], localFiles: [], uploaded: [], model: undefined, thinkingLevel: undefined,
      nextTurnModel: undefined, nextTurnThinkingLevel: undefined, inputMeta: undefined,
      envCustomized: false, envNodeId: undefined, envCwd: undefined, conversationId: undefined, sending: false, error: null,
    })

    // Defaults (no patch / no env / no attachments) & background vs still-viewing
    const defLog = makeLog()
    updateStandbyDraft(key, { text: '默认配置' })
    await run(assistant, makeDeps(defLog))
    assert.deepEqual(defLog.creates, [{ profileId: 'assistant', nodeId: 'local' }])
    assert.deepEqual([defLog.patches.length, defLog.submits[0]!.payload.attachments], [0, undefined])

    const awayLog = makeLog()
    awayLog.viewing = false
    updateStandbyDraft(key, { text: '后台完成' })
    await run(assistant, makeDeps(awayLog))
    assert.deepEqual([awayLog.navigations, awayLog.backgroundNotices], [[], [9]])

    const splitKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    const hereLog = makeLog()
    updateStandbyDraft(splitKey, { text: '仍在查看' })
    await run({ ...assistant, panel: 'split' }, makeDeps(hereLog))
    assert.deepEqual([hereLog.navigations, hereLog.backgroundNotices], [[9], []])

    // nextTurnModel / nextTurnThinkingLevel forwarded only on submit
    const ovLog = makeLog()
    updateStandbyDraft(key, { text: '单轮覆盖首发', model: 'faux/glm-4.6', thinkingLevel: 'low', nextTurnModel: 'anthropic/claude-opus-4-6', nextTurnThinkingLevel: 'max' })
    assert.equal(await run(assistant, makeDeps(ovLog)), 'sent')
    assert.deepEqual(ovLog.creates, [{ profileId: 'assistant', model: 'faux/glm-4.6', nodeId: 'local' }])
    assert.deepEqual(ovLog.patches, [{ id: 9, thinkingLevel: 'low' }])
    assert.deepEqual(ovLog.submits, [{ id: 9, payload: { text: '单轮覆盖首发', model: 'anthropic/claude-opus-4-6', thinkingLevel: 'max' } as DepLog['submits'][number]['payload'] }])
  })

  test('scoped send resolves manual edits before route and model defaults, then rechecks metadata after creation', async () => {
    const coord = { ...assistant, nodeId: 'remote', cwd: '/project', draftScope: { pluginId: 'team', id: 'alpha' } }
    const key = standbyDraftKey(coord)
    assert.equal(standbyDraftKey({ ...coord, panel: 'split' }), key)
    for (const alternative of [{ nodeId: 'local' }, { cwd: '/another' }, { profileId: 'coder' },
      { draftScope: { pluginId: 'another', id: 'alpha' } }, { draftScope: { pluginId: 'team', id: 'beta' } }]) {
      assert.notEqual(standbyDraftKey({ ...coord, ...alternative }), key)
    }
    const log = makeLog()
    const deps = makeDeps(log)
    const send = () => executeStandbySend(coord, deps, enT, { nodeId: 'model', cwd: '/model' }, undefined, { nodeId: 'profile', cwd: '/profile' })
    updateStandbyDraft(key, { text: 'manual', envCustomized: true, envNodeId: 'custom', envCwd: '/edited' })
    assert.equal(await send(), 'sent')
    assert.deepEqual(log.creates[0], { profileId: 'assistant', nodeId: 'custom', cwd: '/edited' })
    const plan = { mode: 'planning' }
    updateStandbyDraft(key, { text: 'route', inputMeta: { 'builtin:plan': plan } })
    const pending = send()
    setStandbyDraftInputMeta(key, 'team', { other: true })
    assert.equal(await pending, 'failed')
    assert.deepEqual(log.creates[1], { profileId: 'assistant', nodeId: 'remote', cwd: '/project' })
    assert.equal(log.submits.length, 1)
    assert.deepEqual(getStandbyDraft(key).inputMeta, { 'builtin:plan': plan, team: { other: true } })
    setStandbyDraftInputMeta(key, 'team', undefined)
    assert.equal(await send(), 'sent')
    assert.equal(log.creates.length, 2)
    assert.deepEqual(log.submits[1]?.payload.meta, { 'builtin:plan': plan, team: { scopeId: 'alpha' } })
  })

  test('failure recovery, retry reuse, thinkingLevelSynced, preflight block, and epoch voiding', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })

    // Create failure: no anchor, draft preserved, retry re-creates
    const cLog = makeLog()
    cLog.failures.create = new Error('boom')
    updateStandbyDraft(key, { text: '第一条' })
    assert.equal(await run(assistant, makeDeps(cLog)), 'failed')
    assert.deepEqual([cLog.errors[0]?.conversationId, getStandbyDraft(key).text, getStandbyDraft(key).conversationId, getStandbyDraft(key).sending], [undefined, '第一条', undefined, false])
    assert.equal(await run(assistant, makeDeps(cLog)), 'sent')
    assert.equal(cLog.creates.length, 2)

    // Submit failure + thinkingLevelSynced: reuses conversation id and skips redundant patch on retry
    const sLog = makeLog()
    const createdProfiles: string[] = []
    const submitDeps = { ...makeDeps(sLog), onCreated: (profileId: string) => createdProfiles.push(profileId) }
    sLog.failures.submit = new Error('submit boom')
    updateStandbyDraft(key, { text: '带思考档位', model: 'faux/glm-4.6', thinkingLevel: 'high' })
    assert.equal(await run(assistant, submitDeps), 'failed')
    assert.deepEqual(createdProfiles, ['assistant'])
    assert.deepEqual([getStandbyDraft(key).conversationId, getStandbyDraft(key).thinkingLevelSynced, sLog.patches.length], [9, true, 1])
    assert.notEqual(getStandbyDraft(key).error, null)
    assert.equal(await run(assistant, submitDeps), 'sent')
    assert.deepEqual(createdProfiles, ['assistant'])
    assert.deepEqual([sLog.creates.length, sLog.patches.length, sLog.submits.length], [1, 1, 2])

    // Partial upload failure: retry uploads only missing files
    const uLog = makeLog()
    uLog.failures.uploadNames = ['b.txt']
    const { draft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('a.txt'), makeFile('b.txt')], enT)
    updateStandbyDraft(key, { ...draft, text: '部分上传失败' })
    assert.equal(await run(assistant, makeDeps(uLog)), 'failed')
    assert.deepEqual([getStandbyDraft(key).conversationId, getStandbyDraft(key).localFiles.map((f) => f.name), getStandbyDraft(key).uploaded.map((u) => u.name)], [9, ['b.txt'], ['a.txt']])
    uLog.failures.uploadNames = undefined
    assert.equal(await run(assistant, makeDeps(uLog)), 'sent')
    assert.deepEqual([uLog.uploads.map((u) => u.name), uLog.submits.length, uLog.submits[0]!.payload.attachments], [['a.txt', 'b.txt'], 1, ['art-1', 'art-2']])

    // Preflight blocks before create when catalog is known and unconfigured; nextTurnModel satisfies preflight
    const pLog = makeLog()
    updateStandbyDraft(key, { text: '未配默认模型首发' })
    assert.equal(await executeStandbySend(assistant, makeDeps(pLog), enT, undefined, { known: true }), 'failed')
    assert.deepEqual([pLog.creates.length, getStandbyDraft(key).conversationId, pLog.errors.length], [0, undefined, 1])
    assert.ok(getStandbyDraft(key).error !== null)
    updateStandbyDraft(key, { nextTurnModel: 'faux/glm-4.6' })
    assert.equal(await executeStandbySend(assistant, makeDeps(pLog), enT, undefined, { known: true }), 'sent')
    assert.deepEqual([pLog.creates.length, pLog.submits.length], [1, 1])

    // Epoch voiding during create and during upload
    const evLog = makeLog()
    const cGate = deferred<void>()
    const evDeps = { ...makeDeps(evLog), onCreated: () => assert.fail('stale creation must not be recorded') }
    evDeps.create = async (init) => { evLog.creates.push(init); await cGate.promise; return { id: 9, profileId: 'assistant' } as ConversationSummary }
    updateStandbyDraft(key, { text: '会被释放的草稿' })
    const tCreate = run(assistant, evDeps)
    resetStandbyDrafts()
    cGate.resolve()
    assert.equal(await tCreate, 'stale')
    assert.deepEqual([getStandbyDraft(key).text, getStandbyDraft(key).conversationId, evLog.submits.length, evLog.errors.length, evLog.navigations], ['', undefined, 0, 0, []])
    updateStandbyDraft(key, { text: '新世代草稿' })
    assert.equal(getStandbyDraft(key).sending, false)

    const uvLog = makeLog()
    const uGate = deferred<void>()
    const uStarted = deferred<void>()
    const uvDeps = makeDeps(uvLog)
    uvDeps.upload = async (id, file) => {
      uStarted.resolve()
      await uGate.promise
      uvLog.uploads.push({ id, name: file.name })
      return { id: 'art-1', conversationId: id, kind: 'upload', name: file.name, path: '', mimeType: file.type, size: file.size, createdAt: 0 }
    }
    const { draft: uDraft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('wait.txt')], enT)
    updateStandbyDraft(key, { ...uDraft, text: '上传中释放' })
    const tUpload = run(assistant, uvDeps)
    await uStarted.promise
    resetStandbyDrafts()
    uGate.resolve()
    assert.equal(await tUpload, 'stale')
    assert.deepEqual([uvLog.submits.length, getStandbyDraft(key).uploaded.length], [0, 0])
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
    const mLog = makeLog()
    assert.equal(await run(assistant, makeDeps(mLog)), 'sent')
    assert.deepEqual(mLog.submits[0]?.payload.meta, { 'builtin:plan': { mode: 'planning' } })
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
    const off = subscribeStandbyDrafts(() => { notified += 1 })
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

    const log1 = makeLog()
    assert.equal(await run({ panel: 'split', profileId: 'coder' }, makeDeps(log1)), 'sent')
    assert.deepEqual([log1.submits[0]?.payload.text, log1.submits[0]?.payload.references, getStandbyDraft(keyB).references], ['', [overviewRef], []])

    updateStandbyDraft(keyA, { text: '/skill:notes-tidy 请汇总重点', references: [overviewRef, linkedRef] })
    const log2 = makeLog()
    assert.equal(await run({ panel: 'split', profileId: 'notes' }, makeDeps(log2)), 'sent')
    assert.deepEqual([log2.submits[0]?.payload.text, log2.submits[0]?.payload.references], ['/skill:notes-tidy 请汇总重点', [overviewRef, linkedRef]])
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
