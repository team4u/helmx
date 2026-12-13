/**
 * Pure-logic tests for standby draft storage and the first-send pipeline (standby-model.ts):
 * covers synchronous dedupe, step order (create -> patch -> upload -> submit), failure-anchor
 * retention, retry reuse (no duplicate create / no duplicate upload), environment and create
 * input assembly, and the attachment size cap.
 */
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'vitest'
import type { ArtifactMetadata, ConversationInit, ConversationSummary, Profile } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  STANDBY_PROFILE_SEARCH_THRESHOLD,
  standbyManageAction,
  admitStandbyFiles,
  buildStandbyCreateInit,
  buildStandbyProfileOptions,
  clearStandbyDraft,
  clearStandbyFocusRequest,
  detachAnchoredStandbyDraft,
  executeStandbySend,
  filterStandbyProfileOptions,
  formatStandbyBoundModelShort,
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
  resolveStandbyModelDefaultEnv,
  resolveStandbyModelReadiness,
  setStandbyDraftInputMeta,
  shouldAutoFocusStandbyTextarea,
  standbyDirtyDraftKeys,
  standbyDraftKey,
  standbyEnvError,
  stepStandbyProfileIndex,
  subscribeStandbyDrafts,
  transferStandbyDraftOnProfileSwitch,
  updateStandbyDraft,
  type StandbySendDeps,
  type StandbySendResult,
} from '../src/conversation/standby-model.js'
const enT = createWebTranslator('en')
describe("standby-model", () => {

  afterEach(() => resetStandbyDrafts())

  function makeFile(name: string, text = 'x'): File {
    return new File([text], name, { type: 'text/plain' })
  }

  interface DepLog {
    creates: Array<ConversationInit>
    patches: Array<{ id: number; thinkingLevel: string }>
    uploads: Array<{ id: number; name: string }>
    submits: Array<{ id: number; payload: { text: string; model?: string; thinkingLevel?: string; attachments?: string[]; references?: unknown[]; meta?: Record<string, unknown> } }>
    errors: Array<{ title: string; conversationId?: number }>
    backgroundNotices: number[]
    navigations: number[]
    failures: { create?: Error; patch?: Error; uploadNames?: string[]; submit?: Error }
    viewing: boolean
  }

  function makeDeps(log: DepLog, nextId = { value: 9 }): StandbySendDeps {
    return {
      create: async (init) => {
        log.creates.push(init)
        if (log.failures.create !== undefined) {
          const err = log.failures.create
          log.failures.create = undefined
          throw err
        }
        const summary = {
          id: nextId.value++,
          title: '',
          profileId: String(init.profileId ?? ''),
          tags: [],
          cwd: '',
          model: '',
          thinkingLevel: '',
          status: 'idle',
          stateChangeSeq: 1,
          completionSeq: 0,
          unread: false,
          pinned: false,
          pendingAskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        } satisfies ConversationSummary
        return summary
      },
      patchThinkingLevel: async (id, thinkingLevel) => {
        log.patches.push({ id, thinkingLevel })
        if (log.failures.patch !== undefined) throw log.failures.patch
      },
      upload: async (id, file) => {
        if (log.failures.uploadNames?.includes(file.name)) throw new Error(`upload failed: ${file.name}`)
        log.uploads.push({ id, name: file.name })
        const meta: ArtifactMetadata = { id: `art-${log.uploads.length}`, conversationId: id, kind: 'upload', name: file.name, path: `artifacts/${id}/${file.name}`, mimeType: file.type, size: file.size, createdAt: 0 }
        return meta
      },
      submit: async (id, payload) => {
        log.submits.push({ id, payload: payload as { text: string; attachments?: string[]; meta?: Record<string, unknown> } })
        if (log.failures.submit !== undefined) {
          const err = log.failures.submit
          log.failures.submit = undefined
          throw err
        }
      },
      notifyError: (title, err, conversationId) => {
        log.errors.push({ title, conversationId })
        void err
      },
      notifySentInBackground: (conversationId) => { log.backgroundNotices.push(conversationId) },
      navigateToConversation: (conversationId) => { log.navigations.push(conversationId) },
      isStillViewing: () => log.viewing,
    }
  }

  function makeLog(): DepLog {
    return {
      creates: [], patches: [], uploads: [], submits: [], errors: [], backgroundNotices: [], navigations: [],
      failures: {}, viewing: true,
    }
  }

  async function run(key: string, profileId: string, deps: StandbySendDeps): Promise<StandbySendResult> {
    return executeStandbySend(key, profileId, deps, enT)
  }

  test('synchronous dedupe: a second call after the sending flag is claimed returns busy with no duplicate create', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    let releaseCreate!: () => void
    const gate = new Promise<void>((r) => { releaseCreate = r })
    const deps = makeDeps(log)
    deps.create = async (init) => {
      log.creates.push(init)
      await gate
      return { id: 9, profileId: 'assistant' } as ConversationSummary
    }
    updateStandbyDraft(key, { text: 'hello' })
    const first = run(key, 'assistant', deps)
    const second = await run(key, 'assistant', deps)
    assert.equal(second, 'busy', 'the in-flight second call is rejected synchronously')
    releaseCreate()
    // The first call's remaining steps (submit) still run
    await first
    assert.equal(log.creates.length, 1)
    assert.equal(log.submits.length, 1)
  })

  test('step order: create -> patch thinkingLevel -> per-file upload -> submit carries attachments', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    const { draft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('a.txt'), makeFile('b.txt')], enT)
    updateStandbyDraft(key, { ...draft, text: '带附件', thinkingLevel: 'high', model: 'faux/glm-4.6' })
    const result = await run(key, 'assistant', makeDeps(log))
    assert.equal(result, 'sent')
    assert.equal(log.creates.length, 1)
    assert.deepEqual(log.patches, [{ id: 9, thinkingLevel: 'high' }])
    assert.deepEqual(log.uploads.map((u) => u.name), ['a.txt', 'b.txt'])
    assert.equal(log.submits.length, 1)
    assert.deepEqual(log.submits[0]!.payload.attachments, ['art-1', 'art-2'])
    assert.deepEqual(log.navigations, [9])
    assert.equal(getStandbyDraft(key).text, '', 'the draft clears on success')
  })

  test('no thinkingLevel patch when unset; no environment fields when not customized', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    updateStandbyDraft(key, { text: '默认配置' })
    await run(key, 'assistant', makeDeps(log))
    assert.deepEqual(log.creates, [{ profileId: 'assistant' }])
    assert.equal(log.patches.length, 0)
    assert.equal(log.submits[0]!.payload.attachments, undefined)
  })

  test('create failure: failed, no anchor, draft preserved; retry re-creates', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    log.failures.create = new Error('boom')
    updateStandbyDraft(key, { text: '第一条' })
    const first = await run(key, 'assistant', makeDeps(log))
    assert.equal(first, 'failed')
    assert.equal(log.errors[0]?.conversationId, undefined)
    const draft = getStandbyDraft(key)
    assert.equal(draft.text, '第一条', 'the draft is preserved')
    assert.equal(draft.conversationId, undefined, 'no anchor without a successful create')
    assert.equal(draft.sending, false, 'sending resets after failure')
    const second = await run(key, 'assistant', makeDeps(log))
    assert.equal(second, 'sent')
    assert.equal(log.creates.length, 2)
  })

  test('submit failure after create: the real id is kept; retry never re-creates', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    log.failures.submit = new Error('submit boom')
    updateStandbyDraft(key, { text: '会创建但失败' })
    assert.equal(await run(key, 'assistant', makeDeps(log)), 'failed')
    assert.equal(getStandbyDraft(key).conversationId, 9, 'the real conversation id is kept')
    assert.notEqual(getStandbyDraft(key).error, null)
    assert.equal(await run(key, 'assistant', makeDeps(log)), 'sent')
    assert.equal(log.creates.length, 1, 'retry reuses the conversation without re-creating')
    assert.equal(log.submits.length, 2)
  })

  test('partial upload failure: uploaded files are finalized; retry uploads only the missing files', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    log.failures.uploadNames = ['b.txt']
    const { draft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('a.txt'), makeFile('b.txt')], enT)
    updateStandbyDraft(key, { ...draft, text: '部分上传失败' })
    assert.equal(await run(key, 'assistant', makeDeps(log)), 'failed')
    assert.equal(getStandbyDraft(key).conversationId, 9)
    const afterFail = getStandbyDraft(key)
    assert.deepEqual(afterFail.localFiles.map((f) => f.name), ['b.txt'], 'the failed file stays in local staging')
    assert.deepEqual(afterFail.uploaded.map((u) => u.name), ['a.txt'], 'the successful file is finalized')
    log.failures.uploadNames = undefined
    assert.equal(await run(key, 'assistant', makeDeps(log)), 'sent')
    assert.deepEqual(log.uploads.map((u) => u.name), ['a.txt', 'b.txt'], 'retry uploads only b.txt')
    assert.equal(log.submits.length, 1, 'the failed first attempt never reached submit')
    assert.deepEqual(log.submits[0]!.payload.attachments, ['art-1', 'art-2'])
  })

  test('user switched away: no navigation, a background notice instead; replace-navigation only while still viewing', async () => {
    const awayKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const awayLog = makeLog()
    awayLog.viewing = false
    updateStandbyDraft(awayKey, { text: '后台完成' })
    await run(awayKey, 'assistant', makeDeps(awayLog))
    assert.deepEqual(awayLog.navigations, [], 'never hijacks navigation')
    assert.deepEqual(awayLog.backgroundNotices, [9], 'a background notice goes out')

    const hereKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    const hereLog = makeLog()
    updateStandbyDraft(hereKey, { text: '仍在查看' })
    await run(hereKey, 'assistant', makeDeps(hereLog))
    assert.deepEqual(hereLog.navigations, [9])
    assert.deepEqual(hereLog.backgroundNotices, [])
  })

  test('after a successful clear, finally never revives the empty record', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    updateStandbyDraft(key, { text: '清理校验' })
    await run(key, 'assistant', makeDeps(log))
    assert.deepEqual(getStandbyDraft(key), {
      text: '', references: [], localFiles: [], uploaded: [], model: undefined, thinkingLevel: undefined,
      nextTurnModel: undefined, nextTurnThinkingLevel: undefined, inputMeta: undefined,
      envCustomized: false, envNodeId: undefined, envCwd: undefined,
      conversationId: undefined, sending: false, error: null,
    })
  })

  test('executeStandbySend forwards nextTurnModel/nextTurnThinkingLevel only on submit while create/patch keep baseline', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    updateStandbyDraft(key, {
      text: '单轮覆盖首发',
      model: 'faux/glm-4.6',
      thinkingLevel: 'low',
      nextTurnModel: 'anthropic/claude-opus-4-6',
      nextTurnThinkingLevel: 'max',
    })
    const res = await run(key, 'assistant', makeDeps(log))
    assert.equal(res, 'sent')
    assert.deepEqual(log.creates, [{ profileId: 'assistant', model: 'faux/glm-4.6' }])
    assert.deepEqual(log.patches, [{ id: 9, thinkingLevel: 'low' }])
    assert.deepEqual(log.submits, [{
      id: 9,
      payload: {
        text: '单轮覆盖首发',
        origin: 'human',
        model: 'anthropic/claude-opus-4-6',
        thinkingLevel: 'max',
      } as DepLog['submits'][number]['payload'],
    }])
  })

  test('buildStandbyCreateInit: environment/model ride along only when explicitly set', () => {
    assert.deepEqual(buildStandbyCreateInit('p', { envCustomized: false, envNodeId: undefined, envCwd: undefined, model: undefined }), { profileId: 'p' })
    assert.deepEqual(
      buildStandbyCreateInit('p', { envCustomized: true, envNodeId: 'remote', envCwd: ' /w ', model: '' }),
      { profileId: 'p', nodeId: 'remote', cwd: '/w' },
    )
    assert.deepEqual(
      buildStandbyCreateInit('p', { envCustomized: true, envNodeId: undefined, envCwd: '/abs', model: 'faux/m' }),
      { profileId: 'p', nodeId: 'local', cwd: '/abs', model: 'faux/m' },
    )
  })

  test('standbyEnvError: always passes when not customized; applies the absolute-path validation once customized', () => {
    assert.equal(standbyEnvError({ envCustomized: false, envNodeId: undefined, envCwd: undefined }, enT), null)
    assert.equal(standbyEnvError({ envCustomized: true, envNodeId: 'r', envCwd: '' }, enT), 'Enter the working directory on the target node (absolute path)')
    assert.equal(standbyEnvError({ envCustomized: true, envNodeId: 'r', envCwd: 'relative/path' }, enT), 'Working directory must be an absolute path (POSIX / or Windows drive letter)')
    assert.equal(standbyEnvError({ envCustomized: true, envNodeId: 'r', envCwd: '/abs' }, enT), null)
  })

  test('admitStandbyFiles: rejects above the 15 MiB cap and keeps accepted items', () => {
    const big = makeFile('big.bin')
    Object.defineProperty(big, 'size', { value: 16 * 1024 * 1024 })
    const small = makeFile('small.txt')
    const { draft, accepted, rejected } = admitStandbyFiles(getStandbyDraft('x'), [big, small], enT)
    assert.deepEqual(accepted.map((f) => f.name), ['small.txt'])
    assert.deepEqual(rejected.map((r) => r.file.name), ['big.bin'])
    assert.equal(rejected[0]!.reason.includes('15 MiB'), true)
    assert.equal(draft.localFiles.length, 1)
  })

  test('inheritedEnvOf: empty values are not inherited; the local node default is the caller decision', () => {
    assert.deepEqual(inheritedEnvOf({}), {})
    assert.deepEqual(inheritedEnvOf({ nodeId: 'remote', cwd: '/w' }), { nodeId: 'remote', cwd: '/w' })
    assert.deepEqual(inheritedEnvOf({ nodeId: '', cwd: '' }), {})
  })

  test('clearStandbyDraft: clearing an absent key broadcasts no error', () => {
    clearStandbyDraft('missing:key')
    assert.equal(getStandbyDraft('missing:key').text, '')
  })

  test('standbyManageAction: /new clears the draft; /clear and /compact need an existing conversation; the rest is plain input', () => {
    assert.deepEqual(standbyManageAction('/new'), { kind: 'clear-draft' })
    assert.deepEqual(standbyManageAction('  /new  '), { kind: 'clear-draft' })
    assert.deepEqual(standbyManageAction('/clear'), { kind: 'needs-conversation', command: '/clear' })
    assert.deepEqual(standbyManageAction('/compact'), { kind: 'needs-conversation', command: '/compact' })
    assert.deepEqual(standbyManageAction('/compact 保留架构决策'), { kind: 'needs-conversation', command: '/compact' })
    assert.equal(standbyManageAction('/definitely-not-registered'), null)
    assert.equal(standbyManageAction('请帮我执行 /new'), null, 'non-exact hits are not intercepted')
  })

  test('standbyDraftKey: unambiguous full entry coordinate, empty values normalized', () => {
    const plain = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const r1 = standbyDraftKey({ panel: 'primary', profileId: 'assistant', nodeId: 'r1', cwd: '/a' })
    const r2 = standbyDraftKey({ panel: 'primary', profileId: 'assistant', nodeId: 'r2', cwd: '/b' })
    assert.notEqual(plain, r1)
    assert.notEqual(r1, r2)
    // Empty strings equal unset; primary/split same coordinates yield different keys
    assert.equal(standbyDraftKey({ panel: 'primary', profileId: 'p', nodeId: '', cwd: '' }), plain.replace('assistant', 'p'))
    assert.notEqual(standbyDraftKey({ panel: 'split', profileId: 'assistant', nodeId: 'r1', cwd: '/a' }), r1)
    assert.notEqual(
      standbyDraftKey({ panel: 'primary', profileId: 'qa-helper', nodeId: 'node', cwd: '/a' }),
      standbyDraftKey({ panel: 'primary', profileId: 'qa', nodeId: 'helper-node', cwd: '/a' }),
      'React instances and drafts must share the unambiguous coordinate key, not hyphen-joined fields',
    )
  })

  test('resetEnvStandbyDraft: clears the environment and moves the text; never overwrites an existing target draft', () => {
    const from = standbyDraftKey({ panel: 'primary', profileId: 'p', nodeId: 'r1', cwd: '/a' })
    const to = standbyDraftKey({ panel: 'primary', profileId: 'p' })
    updateStandbyDraft(from, { text: '跟随正文', envCustomized: true, envNodeId: 'r1', envCwd: '/a' })
    assert.equal(resetEnvStandbyDraft(from, to), true)
    const moved = getStandbyDraft(to)
    assert.equal(moved.text, '跟随正文')
    assert.equal(moved.envCustomized, false)
    assert.equal(moved.envNodeId, undefined)
    assert.equal(getStandbyDraft(from).text, '', 'the old-coordinate record is removed by the move')

    // Target already holds a draft: no overwrite, returns false, the source draft is preserved
    const from2 = standbyDraftKey({ panel: 'split', profileId: 'p', nodeId: 'r1', cwd: '/a' })
    updateStandbyDraft(from2, { text: '分屏草稿' })
    updateStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'p' }), { text: '已有默认草稿' })
    assert.equal(resetEnvStandbyDraft(from2, standbyDraftKey({ panel: 'split', profileId: 'p' })), false)
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'p' })).text, '已有默认草稿')
    assert.equal(getStandbyDraft(from2).text, '分屏草稿')
  })

  test('epoch voiding: after a reset, in-flight responses return stale — no anchor write, no submit, no notice', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    let releaseCreate!: () => void
    const gate = new Promise<void>((r) => { releaseCreate = r })
    const deps = makeDeps(log)
    deps.create = async (init) => {
      log.creates.push(init)
      await gate
      return { id: 9, profileId: 'assistant' } as import('@helmx/protocol').ConversationSummary
    }
    updateStandbyDraft(key, { text: '会被释放的草稿' })
    const task = run(key, 'assistant', deps)
    resetStandbyDrafts()
    releaseCreate()
    assert.equal(await task, 'stale')
    assert.equal(getStandbyDraft(key).text, '', 'the response must not revive the text')
    assert.equal(getStandbyDraft(key).conversationId, undefined, 'no anchor write')
    assert.equal(log.submits.length, 0)
    assert.equal(log.errors.length, 0, 'no notices sent')
    assert.deepEqual(log.navigations, [], 'no navigation')

    // A new-epoch draft under the same key: the old task's cleanup must not overwrite its sending state
    updateStandbyDraft(key, { text: '新世代草稿' })
    assert.equal(getStandbyDraft(key).sending, false)
  })

  test('epoch voiding: a reset during the upload wait stops the submit; finalized uploads are voided', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    let releaseUpload!: () => void
    const gate = new Promise<void>((r) => { releaseUpload = r })
    const deps = makeDeps(log)
    deps.upload = async (id, file) => {
      await gate
      log.uploads.push({ id, name: file.name })
      return { id: 'art-1', conversationId: id, kind: 'upload', name: file.name, path: '', mimeType: file.type, size: file.size, createdAt: 0 }
    }
    const { draft } = admitStandbyFiles(getStandbyDraft(key), [makeFile('wait.txt')], enT)
    updateStandbyDraft(key, { ...draft, text: '上传中释放' })
    const task = run(key, 'assistant', deps)
    await new Promise((r) => setTimeout(r, 5))
    resetStandbyDrafts()
    releaseUpload()
    assert.equal(await task, 'stale')
    assert.equal(log.submits.length, 0, 'no further submit')
    assert.equal(getStandbyDraft(key).uploaded.length, 0, 'the response must not revive attachments')
  })

  test('admitStandbyFiles: fake-File plain objects are rejected at admission; real Files stage normally', () => {
    // Plain objects riding synthetic events (name/size fields only, no arrayBuffer): they once sneaked
    // into drafts and threw synchronously at file.arrayBuffer() during the first send's uploadArtifact,
    // cutting the anchored chain in half (verified in a browser).
    const fake = { name: 'fake.txt', size: 10, type: 'text/plain' } as unknown as File
    const readableButNotBlob = {
      name: 'fake-readable.txt', size: 10, type: 'text/plain',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as File
    const real = makeFile('real.txt')
    const realBlobLike = Object.assign(new Blob(['blob']), { name: 'blob-named.txt' }) as unknown as File
    const { draft, accepted, rejected } = admitStandbyFiles(getStandbyDraft('x'), [fake, readableButNotBlob, real, realBlobLike], enT)
    assert.deepEqual(accepted.map((f) => f.name), ['real.txt', 'blob-named.txt'], 'real Blobs/Files both stage')
    assert.equal(rejected.length, 2)
    assert.equal(rejected[0]!.file, fake)
    assert.equal(rejected[1]!.file, readableButNotBlob, 'faking only the arrayBuffer method is still not a Blob')
    assert.ok(rejected[0]!.reason.includes('Unsupported attachment source'), 'a user-readable reason is given explicitly')
    assert.equal(draft.localFiles.length, 2, 'fake objects never enter localFiles')
  })

  test('setStandbyDraftInputMeta: isolates keys, rejects empty/prototype keys, stays non-dirty, and forwards meta on first send', async () => {
    const primaryKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const splitKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })

    // Setting meta does NOT mark empty standby drafts dirty (safe for beforeunload/unconditional reset)
    setStandbyDraftInputMeta(primaryKey, 'builtin:plan', { mode: 'planning' })
    assert.deepEqual(getStandbyDraft(primaryKey).inputMeta, { 'builtin:plan': { mode: 'planning' } })
    assert.equal(getStandbyDraft(splitKey).inputMeta, undefined, 'split pane must have isolated inputMeta')
    assert.deepEqual(standbyDirtyDraftKeys(), [], 'inputMeta alone must not mark standby drafts dirty')

    // Prototype / empty keys are ignored cleanly
    setStandbyDraftInputMeta(primaryKey, '', { mode: 'planning' })
    setStandbyDraftInputMeta(primaryKey, '__proto__', { polluted: true })
    setStandbyDraftInputMeta(primaryKey, 'constructor', { polluted: true })
    setStandbyDraftInputMeta(primaryKey, 'prototype', { polluted: true })
    assert.deepEqual(Object.keys(getStandbyDraft(primaryKey).inputMeta ?? {}), ['builtin:plan'])

    // Clearing removes key cleanly
    setStandbyDraftInputMeta(primaryKey, 'builtin:plan', undefined)
    assert.equal(getStandbyDraft(primaryKey).inputMeta, undefined)

    // Re-arm and send text -> forwards shallow-copied meta in first submit, then clears on success
    setStandbyDraftInputMeta(primaryKey, 'builtin:plan', { mode: 'planning' })
    updateStandbyDraft(primaryKey, { text: 'plan first turn' })
    assert.deepEqual(standbyDirtyDraftKeys(), [primaryKey])

    const log = makeLog()
    assert.equal(await run(primaryKey, 'assistant', makeDeps(log)), 'sent')
    assert.equal(log.submits.length, 1)
    assert.deepEqual(log.submits[0]?.payload.meta, { 'builtin:plan': { mode: 'planning' } })
    assert.equal(getStandbyDraft(primaryKey).inputMeta, undefined, 'cleared draft resets inputMeta after successful send')
  })

  test('transferStandbyDraftOnProfileSwitch: none cases (same key, missing, empty, sending, anchored)', () => {
    const a = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const b = standbyDraftKey({ panel: 'primary', profileId: 'coder' })

    // Missing source or same key
    assert.equal(transferStandbyDraftOnProfileSwitch(a, a), 'none')
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')

    // Whitespace-only text with no files/meta is non-transferable
    updateStandbyDraft(a, { text: '   \n\t  ', model: 'faux/m' })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')
    assert.equal(getStandbyDraft(b).text, '')

    // Locked: sending in flight
    updateStandbyDraft(a, { text: 'in flight', sending: true })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')
    assert.equal(getStandbyDraft(a).text, 'in flight')
    assert.equal(getStandbyDraft(b).text, '')

    // Locked: conversation-anchored after create succeeded
    updateStandbyDraft(a, { text: 'anchored retry', sending: false, conversationId: 42 })
    assert.equal(transferStandbyDraftOnProfileSwitch(a, b), 'none')
    assert.equal(getStandbyDraft(a).text, 'anchored retry')
    assert.equal(getStandbyDraft(b).text, '')
  })

  test('transferStandbyDraftOnProfileSwitch: migrates text, localFiles, inputMeta only and notifies listeners', () => {
    const from = standbyDraftKey({ panel: 'primary', profileId: 'assistant', nodeId: 'remote-1', cwd: '/work' })
    const to = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    const { draft } = admitStandbyFiles(getStandbyDraft(from), [makeFile('spec.md', 'hello')], enT)
    updateStandbyDraft(from, {
      ...draft,
      text: 'draft prompt',
      inputMeta: { 'builtin:plan': { mode: 'planning' } },
      model: 'openai/gpt-5',
      thinkingLevel: 'high',
      envCustomized: true,
      envNodeId: 'remote-1',
      envCwd: '/work',
      error: 'previous error',
    })

    let notified = 0
    const off = subscribeStandbyDrafts(() => { notified += 1 })
    try {
      assert.equal(transferStandbyDraftOnProfileSwitch(from, to), 'moved')
    } finally {
      off()
    }
    assert.equal(notified, 1, 'notifies draft subscribers once on move')
    assert.equal(getStandbyDraft(from).text, '', 'source draft is removed after move')
    assert.equal(getStandbyDraft(from).localFiles.length, 0)

    const moved = getStandbyDraft(to)
    assert.equal(moved.text, 'draft prompt')
    assert.deepEqual(moved.localFiles.map((f) => f.name), ['spec.md'])
    assert.deepEqual(moved.inputMeta, { 'builtin:plan': { mode: 'planning' } })
    assert.equal(moved.model, undefined, 'model does not leak across profiles')
    assert.equal(moved.thinkingLevel, undefined, 'thinkingLevel does not leak across profiles')
    assert.equal(moved.envCustomized, false, 'custom env does not leak across profiles')
    assert.equal(moved.envNodeId, undefined)
    assert.equal(moved.envCwd, undefined)
    assert.equal(moved.conversationId, undefined)
    assert.deepEqual(moved.uploaded, [])
    assert.equal(moved.error, null, 'error does not leak across profiles')

    // Meta-only draft also transfers cleanly
    const c = standbyDraftKey({ panel: 'primary', profileId: 'reviewer' })
    resetStandbyDrafts()
    setStandbyDraftInputMeta(to, 'builtin:plan', { mode: 'planning' })
    assert.equal(transferStandbyDraftOnProfileSwitch(to, c), 'moved')
    assert.deepEqual(getStandbyDraft(c).inputMeta, { 'builtin:plan': { mode: 'planning' } })
    assert.equal(getStandbyDraft(to).inputMeta, undefined)
  })

  test('transferStandbyDraftOnProfileSwitch: never overwrites an occupied target (text, files, uploaded, sending, anchored)', () => {
    const from = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const to = standbyDraftKey({ panel: 'primary', profileId: 'coder' })

    const occupiedTargets: Array<Partial<ReturnType<typeof getStandbyDraft>>> = [
      { text: 'existing target text' },
      { localFiles: admitStandbyFiles(getStandbyDraft('tmp'), [makeFile('t.txt')], enT).draft.localFiles },
      { uploaded: [{ artifactId: 'a1', name: 'up.txt', size: 3, mimeType: 'text/plain' }] },
      { sending: true },
      { conversationId: 77 },
    ]

    for (const targetPatch of occupiedTargets) {
      resetStandbyDrafts()
      updateStandbyDraft(from, { text: 'source draft' })
      updateStandbyDraft(to, targetPatch)
      assert.equal(transferStandbyDraftOnProfileSwitch(from, to), 'target-occupied')
      assert.equal(getStandbyDraft(from).text, 'source draft', 'source draft stays preserved')
      assert.equal(getStandbyDraft(to).text, targetPatch.text ?? '', 'occupied target is untouched')
    }

    // Target holding only an idle model preference (no unsent content/lock) is NOT considered occupied
    resetStandbyDrafts()
    updateStandbyDraft(from, { text: 'move over idle target' })
    updateStandbyDraft(to, { model: 'faux/m' })
    assert.equal(transferStandbyDraftOnProfileSwitch(from, to), 'moved')
    assert.equal(getStandbyDraft(to).text, 'move over idle target')
    assert.equal(getStandbyDraft(to).model, undefined)
  })

  test('shouldAutoFocusStandbyTextarea: enforces all 4 guards', () => {
    const desktopMatchMedia = () => ({ matches: false })
    const coarseMatchMedia = (q: string) => ({ matches: q === '(hover: none) and (pointer: coarse)' })
    const ownTextarea = {
      tagName: 'TEXTAREA',
      isConnected: true,
      parentElement: null,
      disabled: false,
      readOnly: false,
      getAttribute: () => null,
      closest: () => null,
    } as unknown as Element
    const inPaneInput = {
      tagName: 'INPUT',
      type: 'text',
      isConnected: true,
      parentElement: null,
      disabled: false,
      readOnly: false,
      getAttribute: (name: string) => (name === 'type' ? 'text' : null),
      closest: () => null,
    } as unknown as Element
    const inPaneContentEditable = {
      tagName: 'DIV',
      isConnected: true,
      parentElement: null,
      isContentEditable: true,
      getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
      closest: () => null,
    } as unknown as Element
    const externalSearchInput = {
      tagName: 'INPUT',
      type: 'text',
      isConnected: true,
      parentElement: null,
      disabled: false,
      readOnly: false,
      getAttribute: (name: string) => (name === 'type' ? 'text' : null),
      closest: () => null,
    } as unknown as Element
    const hiddenActivityParent = {
      hidden: false,
      style: { display: 'none' },
      parentElement: null,
    }
    const hiddenActivityTextarea = {
      tagName: 'TEXTAREA',
      isConnected: true,
      parentElement: hiddenActivityParent,
      disabled: false,
      readOnly: false,
      getAttribute: () => null,
      closest: () => null,
    } as unknown as Element
    const oppositeSplitInput = {
      tagName: 'INPUT',
      type: 'text',
      isConnected: true,
      parentElement: null,
      disabled: false,
      readOnly: false,
      getAttribute: (name: string) => (name === 'type' ? 'text' : null),
      closest: (selector: string) =>
        selector === '[data-helmx-panel]' ? { getAttribute: () => 'split' } : null,
    } as unknown as Element
    const paneEl = {
      contains: (target: Element) => target === inPaneInput || target === inPaneContentEditable || target === ownTextarea,
    } as unknown as Element
    const buttonEl = {
      tagName: 'BUTTON',
      isConnected: true,
      parentElement: null,
      getAttribute: () => null,
      closest: () => null,
    } as unknown as Element

    const base = {
      panel: 'primary' as const,
      focusedPanel: 'primary' as const,
      rightOpen: false,
      rightMaximized: false,
      rightOverlayOpen: false,
      activeModal: null,
      isMobile: false,
      textarea: ownTextarea,
      paneEl,
      hasOpenDialog: false,
      activeElement: null,
      matchMedia: desktopMatchMedia,
    }

    assert.equal(shouldAutoFocusStandbyTextarea(base), true, 'passes when all 4 guards hold')

    // Guard 1: focused panel in right-stage mode (including maximized right stage)
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, panel: 'split', focusedPanel: 'primary', rightOpen: true }),
      false,
      'blocks unfocused split pane',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, panel: 'split', focusedPanel: 'split', rightOpen: true }),
      true,
      'allows focused split pane',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, panel: 'primary', focusedPanel: 'split', rightOpen: true }),
      false,
      'blocks unfocused primary pane when split is focused',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, panel: 'split', focusedPanel: 'split', rightOpen: false }),
      false,
      'resolveFocusedPanel falls back to primary when rightOpen is false',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, panel: 'primary', focusedPanel: 'primary', rightOpen: true, rightMaximized: true }),
      false,
      'blocks primary pane while right stage is maximized',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, panel: 'split', focusedPanel: 'primary', rightOpen: true, rightMaximized: true }),
      true,
      'allows split pane while right stage is maximized',
    )

    // Guard 2: modals, right overlay, DOM dialogs
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeModal: { kind: 'command-palette' } }),
      false,
      'blocks when activeModal is open',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, rightOpen: true, rightOverlayOpen: true }),
      false,
      'blocks primary pane when narrow-viewport right overlay is open',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({
        ...base,
        panel: 'split',
        focusedPanel: 'split',
        rightOpen: true,
        rightOverlayOpen: true,
      }),
      true,
      'allows split pane hosted inside the narrow-viewport right overlay',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, hasOpenDialog: true }),
      false,
      'blocks when a DOM dialog/alertdialog is open',
    )

    // Guard 3: mobile / coarse touch pointer (passive blocked; explicit user tap allowed while keeping Guards 1/2/4)
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, isMobile: true }),
      false,
      'blocks passive focus on mobile viewport',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, matchMedia: coarseMatchMedia }),
      false,
      'blocks passive focus on coarse-only touch device',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, isMobile: true, explicitFocus: true }),
      true,
      'explicit New Topic gesture overrides mobile viewport guard',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, matchMedia: coarseMatchMedia, explicitFocus: true }),
      true,
      'explicit New Topic gesture overrides coarse-touch guard',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, isMobile: true, explicitFocus: true, activeModal: { kind: 'command-palette' } }),
      false,
      'explicit focus still respects open modal Guard #2',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, isMobile: true, explicitFocus: true, activeElement: inPaneInput }),
      false,
      'explicit focus still respects in-pane input Guard #4',
    )

    // Guard 4: scoped visible editable checks (own pane & opposite split block; hidden Activity & external search allow)
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeElement: inPaneInput }),
      false,
      'blocks when an editable input inside this standby pane (e.g. cwd) holds focus',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeElement: inPaneContentEditable }),
      false,
      'blocks when a contenteditable element inside this standby pane holds focus',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, rightOpen: true, activeElement: oppositeSplitInput }),
      false,
      'blocks passive focus when a visible editable input in the opposite right panel holds focus',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({
        ...base,
        rightOpen: true,
        explicitFocus: true,
        activeElement: oppositeSplitInput,
      }),
      true,
      'allows explicit focus even when an input in the opposite panel still holds activeElement',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeElement: externalSearchInput }),
      true,
      'allows focusing standby textarea over external sidebar/overview search input',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeElement: hiddenActivityTextarea }),
      true,
      'allows focusing standby textarea when old hidden <Activity> textarea still holds activeElement',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeElement: ownTextarea }),
      true,
      'allows when activeElement is already this textarea',
    )
    assert.equal(
      shouldAutoFocusStandbyTextarea({ ...base, activeElement: buttonEl }),
      true,
      'allows when activeElement is a non-editable button',
    )
  })

  test('standby profile picker helpers: options, meta formatting, query filter, and active-index stepping', () => {
    assert.equal(STANDBY_PROFILE_SEARCH_THRESHOLD, 5)
    assert.equal(formatStandbyBoundModelShort(undefined), undefined)
    assert.equal(formatStandbyBoundModelShort('   '), undefined)
    assert.equal(formatStandbyBoundModelShort('tier/fast'), 'tier/fast')
    assert.equal(formatStandbyBoundModelShort('openai/gpt-5'), 'gpt-5')
    assert.equal(formatStandbyBoundModelShort('magpie/auto/deepseek'), 'deepseek')
    assert.equal(formatStandbyBoundModelShort('bare-model'), 'bare-model')

    const profiles: Profile[] = [
      { id: 'assistant', name: 'Assistant' },
      {
        id: 'coder',
        name: '代码助手',
        nodeId: 'remote-1',
        cwd: ' /repo/app ',
        model: 'openai/gpt-5',
        tags: ['code', 'rust'],
      },
      { id: 'writer', name: 'Writer', nodeId: 'local', model: 'tier/quality' },
    ]
    const options = buildStandbyProfileOptions(
      [
        { profileId: 'assistant', label: 'Assistant', primaryConversation: null },
        { profileId: 'coder', label: '代码助手', primaryConversation: null },
        {
          profileId: 'writer',
          label: 'Writer',
          primaryConversation: { nodeId: 'remote-fallback' },
        },
      ],
      profiles,
    )

    assert.deepEqual(options[0], {
      profileId: 'assistant',
      label: 'Assistant',
      remoteNodeId: null,
      tags: [],
    })
    assert.deepEqual(options[1], {
      profileId: 'coder',
      label: '代码助手',
      remoteNodeId: 'remote-1',
      cwd: '/repo/app',
      boundModel: 'openai/gpt-5',
      boundModelShort: 'gpt-5',
      tags: ['code', 'rust'],
    })
    assert.equal(options[2]?.remoteNodeId, 'remote-fallback', 'falls back to primaryConversation remote node when profile is local')
    assert.equal(options[2]?.boundModelShort, 'tier/quality')

    assert.equal(formatStandbyProfileMeta(options[0]!), '', 'omits redundant profileId when case-insensitively equal to label')
    assert.equal(formatStandbyProfileMeta(options[1]!), 'coder · /repo/app · gpt-5')
    assert.equal(formatStandbyProfileMeta(options[2]!), 'tier/quality')

    assert.equal(filterStandbyProfileOptions(options, '   ').length, 3)
    assert.deepEqual(filterStandbyProfileOptions(options, 'RUST').map((o) => o.profileId), ['coder'])
    assert.deepEqual(filterStandbyProfileOptions(options, 'remote-fallback').map((o) => o.profileId), ['writer'])
    assert.deepEqual(filterStandbyProfileOptions(options, '/REPO/APP').map((o) => o.profileId), ['coder'])
    assert.deepEqual(filterStandbyProfileOptions(options, 'tier/quality').map((o) => o.profileId), ['writer'])

    assert.equal(stepStandbyProfileIndex(0, 0, 1), -1)
    assert.equal(stepStandbyProfileIndex(-1, 3, 1), 0)
    assert.equal(stepStandbyProfileIndex(-1, 3, -1), 2)
    assert.equal(stepStandbyProfileIndex(2, 3, 1), 0)
    assert.equal(stepStandbyProfileIndex(0, 3, -1), 2)

    assert.equal(initialStandbyProfileActiveIndex([], 'coder', ''), -1)
    assert.equal(initialStandbyProfileActiveIndex(options, 'coder', ''), 1)
    assert.equal(initialStandbyProfileActiveIndex(options, 'missing', ''), 0)
    assert.equal(initialStandbyProfileActiveIndex(options, 'coder', 'wri'), 0)
  })

  test('requestStandbyFocus: monotonic tickets, targeted clear, and resetStandbyDrafts cleanup', () => {
    assert.equal(getStandbyFocusRequest(), null)
    const seq1 = requestStandbyFocus({ panel: 'primary', profileId: 'assistant' })
    const seq2 = requestStandbyFocus({ panel: 'split', profileId: 'coder', explicit: true, caret: 'end' })
    assert.ok(seq2 > seq1)
    assert.deepEqual(getStandbyFocusRequest(), {
      seq: seq2,
      panel: 'split',
      profileId: 'coder',
      explicit: true,
      caret: 'end',
    })

    // Mismatched seq clear is a no-op
    clearStandbyFocusRequest(seq1)
    assert.equal(getStandbyFocusRequest()?.seq, seq2)

    // Matching seq clears
    clearStandbyFocusRequest(seq2)
    assert.equal(getStandbyFocusRequest(), null)

    // Full reset clears pending ticket
    requestStandbyFocus({ panel: 'primary', profileId: 'coder' })
    resetStandbyDrafts()
    assert.equal(getStandbyFocusRequest(), null)
  })

  test('mergeStandbyDraftAppendText: stages into empty draft, appends sequentially, and deduplicates by token', () => {
    // Blank appendText is a no-op
    assert.deepEqual(mergeStandbyDraftAppendText('existing', '   '), {
      text: 'existing',
      changed: false,
    })

    // Empty / whitespace-only draft receives appendText directly
    assert.deepEqual(
      mergeStandbyDraftAppendText('', '[Overview](topics/overview.md)\n', '(topics/overview.md)'),
      { text: '[Overview](topics/overview.md)\n', changed: true },
    )
    assert.deepEqual(
      mergeStandbyDraftAppendText('   \n  ', '[Overview](topics/overview.md)\n', '(topics/overview.md)'),
      { text: '[Overview](topics/overview.md)\n', changed: true },
    )

    // Non-empty draft without trailing newline inserts newline before appending
    assert.deepEqual(
      mergeStandbyDraftAppendText('Compare these:', '[Overview](topics/overview.md)\n', '(topics/overview.md)'),
      { text: 'Compare these:\n[Overview](topics/overview.md)\n', changed: true },
    )

    // Sequential multi-note append preserves existing newline separator
    const afterFirst = '[Overview](topics/overview.md)\n'
    const afterSecond = mergeStandbyDraftAppendText(
      afterFirst,
      '[Linked Guide](topics/linked.md)\n',
      '(topics/linked.md)',
    )
    assert.deepEqual(afterSecond, {
      text: '[Overview](topics/overview.md)\n[Linked Guide](topics/linked.md)\n',
      changed: true,
    })

    // Repeated call with matching dedupeToken is idempotent
    assert.deepEqual(
      mergeStandbyDraftAppendText(
        afterSecond.text,
        '[Renamed Overview](topics/overview.md)\n',
        '(topics/overview.md)',
      ),
      { text: afterSecond.text, changed: false },
    )

    // Without explicit dedupeToken, falls back to appendText.trim()
    assert.deepEqual(
      mergeStandbyDraftAppendText('Look at [A](a.md)\n', '[A](a.md)\n'),
      { text: 'Look at [A](a.md)\n', changed: false },
    )
  })

  test('references: marks draft dirty, transfers on profile switch, and submits directly on first send', async () => {
    const keyA = standbyDraftKey({ panel: 'split', profileId: 'notes' })
    const keyB = standbyDraftKey({ panel: 'split', profileId: 'coder' })
    const overviewRef = {
      provider: 'core:workspace',
      id: 'topics/overview.md',
      label: 'Vault Overview',
      hint: 'topics/overview.md',
      icon: 'file-text',
    }
    const otherRef = {
      provider: 'core:workspace',
      id: 'topics/other.md',
      label: 'Other',
    }
    const linkedRef = {
      provider: 'plugin:docs',
      id: 'topics/linked.md',
      label: 'Linked',
      hint: 'Docs · topics/linked.md',
      icon: 'book-open',
      target: 'screen:plugin:docs/view?path=topics%2Flinked.md',
    }

    updateStandbyDraft(keyA, {
      references: [overviewRef],
    })
    assert.deepEqual(standbyDirtyDraftKeys(), [keyA], 'references alone mark standby draft dirty')

    // Occupied target with only references blocks overwrite
    updateStandbyDraft(keyB, {
      references: [otherRef],
    })
    assert.equal(transferStandbyDraftOnProfileSwitch(keyA, keyB), 'target-occupied')

    // Clear target and transfer cleanly
    clearStandbyDraft(keyB)
    assert.equal(transferStandbyDraftOnProfileSwitch(keyA, keyB), 'moved')
    assert.deepEqual(getStandbyDraft(keyB).references, [overviewRef])
    assert.deepEqual(getStandbyDraft(keyA).references, [])

    // 1. Send with references only (empty body text)
    const log1 = makeLog()
    assert.equal(await run(keyB, 'coder', makeDeps(log1)), 'sent')
    assert.equal(log1.submits[0]?.payload.text, '')
    assert.deepEqual(log1.submits[0]?.payload.references, [overviewRef])
    assert.deepEqual(getStandbyDraft(keyB).references, [])

    // 2. Send with /skill:<id> + prose + multiple references keeps text verbatim and submits structured references
    updateStandbyDraft(keyA, {
      text: '/skill:notes-tidy 请汇总重点',
      references: [overviewRef, linkedRef],
    })
    const log2 = makeLog()
    assert.equal(await run(keyA, 'notes', makeDeps(log2)), 'sent')
    assert.equal(log2.submits[0]?.payload.text, '/skill:notes-tidy 请汇总重点')
    assert.deepEqual(log2.submits[0]?.payload.references, [overviewRef, linkedRef])
  })

  test('resolveStandbyModelDefaultEnv + buildStandbyCreateInit: adopts model/tier defaultNodeId & defaultCwd unless user customized env', () => {
    const catalog = {
      models: [
        {
          id: 'openai/gpt-5',
          provider: 'openai',
          modelId: 'gpt-5',
          available: true,
          thinkingLevels: ['off'],
        },
        {
          id: 'acp/remote-codex/o3',
          provider: 'acp',
          modelId: 'remote-codex/o3',
          available: true,
          executionMode: 'agent_turn' as const,
          defaultNodeId: 'gpu-1',
          defaultCwd: '/srv/repo',
          thinkingLevels: ['off', 'high'],
        },
      ],
      modelTiers: [
        {
          id: 'coding',
          model: 'acp/remote-codex/o3',
          available: true,
          executionMode: 'agent_turn' as const,
          defaultNodeId: 'gpu-1',
          defaultCwd: '/srv/repo',
        },
      ],
    }

    assert.equal(resolveStandbyModelDefaultEnv('openai/gpt-5', catalog), undefined)
    assert.deepEqual(resolveStandbyModelDefaultEnv('acp/remote-codex/o3', catalog), {
      nodeId: 'gpu-1',
      cwd: '/srv/repo',
    })
    assert.deepEqual(resolveStandbyModelDefaultEnv('tier/coding', catalog), {
      nodeId: 'gpu-1',
      cwd: '/srv/repo',
    })

    // Uncustomized draft initializes from modelDefaultEnv
    const initFromModel = buildStandbyCreateInit(
      'assistant',
      { envCustomized: false, envNodeId: undefined, envCwd: undefined, model: 'acp/remote-codex/o3' },
      { nodeId: 'gpu-1', cwd: '/srv/repo' },
    )
    assert.deepEqual(initFromModel, {
      profileId: 'assistant',
      nodeId: 'gpu-1',
      cwd: '/srv/repo',
      model: 'acp/remote-codex/o3',
    })

    // Manual override always wins over modelDefaultEnv
    const initCustomized = buildStandbyCreateInit(
      'assistant',
      { envCustomized: true, envNodeId: 'local', envCwd: '/work/custom', model: 'acp/remote-codex/o3' },
      { nodeId: 'gpu-1', cwd: '/srv/repo' },
    )
    assert.deepEqual(initCustomized, {
      profileId: 'assistant',
      nodeId: 'local',
      cwd: '/work/custom',
      model: 'acp/remote-codex/o3',
    })
  })

  test('resolveStandbyModelReadiness distinguishes unknown catalog, no usable models, no default model, and ready', () => {
    assert.equal(
      resolveStandbyModelReadiness({
        catalogLoaded: false,
        hasUsableModel: false,
        effectiveModel: undefined,
        nextTurnModel: undefined,
      }),
      'ready',
    )
    assert.equal(
      resolveStandbyModelReadiness({
        catalogLoaded: true,
        hasUsableModel: false,
        effectiveModel: undefined,
        nextTurnModel: undefined,
      }),
      'no-usable-models',
    )
    assert.equal(
      resolveStandbyModelReadiness({
        catalogLoaded: true,
        hasUsableModel: true,
        effectiveModel: undefined,
        nextTurnModel: undefined,
      }),
      'no-default-model',
    )
    assert.equal(
      resolveStandbyModelReadiness({
        catalogLoaded: true,
        hasUsableModel: true,
        effectiveModel: 'magpie/auto/glm-5.4',
        nextTurnModel: undefined,
      }),
      'ready',
    )
    assert.equal(
      resolveStandbyModelReadiness({
        catalogLoaded: true,
        hasUsableModel: true,
        effectiveModel: undefined,
        nextTurnModel: 'magpie/auto/glm-5.4',
      }),
      'ready',
    )
  })

  test('executeStandbySend preflight blocks before create when catalog is known and no baseline or next-turn model is configured', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    updateStandbyDraft(key, { text: '未配默认模型首发' })
    const res = await executeStandbySend(key, 'assistant', makeDeps(log), enT, undefined, { known: true })
    assert.equal(res, 'failed')
    assert.equal(log.creates.length, 0, 'never creates an empty zombie conversation when unconfigured')
    assert.equal(getStandbyDraft(key).conversationId, undefined)
    assert.ok(getStandbyDraft(key).error !== null)
    assert.equal(log.errors.length, 1)

    // Providing a one-turn model override satisfies preflight without a global default
    updateStandbyDraft(key, { nextTurnModel: 'faux/glm-4.6' })
    const ok = await executeStandbySend(key, 'assistant', makeDeps(log), enT, undefined, { known: true })
    assert.equal(ok, 'sent')
    assert.equal(log.creates.length, 1)
    assert.equal(log.submits.length, 1)
  })

  test('thinkingLevelSynced avoids redundant patchThinkingLevel on retry after patch already succeeded', async () => {
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const log = makeLog()
    log.failures.submit = new Error('transient submit error')
    updateStandbyDraft(key, { text: '带思考档位', model: 'faux/glm-4.6', thinkingLevel: 'high' })
    assert.equal(await run(key, 'assistant', makeDeps(log)), 'failed')
    assert.equal(log.patches.length, 1)
    assert.equal(getStandbyDraft(key).thinkingLevelSynced, true)

    assert.equal(await run(key, 'assistant', makeDeps(log)), 'sent')
    assert.equal(log.patches.length, 1, 'retry skips already-synced thinkingLevel patch')
    assert.equal(log.submits.length, 2)
  })

  test('anchor lifecycle helpers: releaseStandbyAnchor, detachAnchoredStandbyDraft, and reconcileAnchoredStandbyDrafts', () => {
    const emptyKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const textKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    const sendingKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })

    updateStandbyDraft(emptyKey, { conversationId: 7, error: 'no model configured' })
    updateStandbyDraft(textKey, {
      conversationId: 7,
      text: 'keep my draft',
      uploaded: [{ artifactId: 'art-7', name: 'a.txt', size: 1, mimeType: 'text/plain' }],
      error: 'no model configured',
    })
    updateStandbyDraft(sendingKey, { conversationId: 7, text: 'in flight', sending: true })

    assert.equal(isAnchoredConversationProgressed({ completionSeq: 0, status: 'idle', pendingAskCount: 0 }), false)
    assert.equal(isAnchoredConversationProgressed({ completionSeq: 1, status: 'idle', pendingAskCount: 0 }), true)
    assert.equal(isAnchoredConversationProgressed({ completionSeq: 0, status: 'working', pendingAskCount: 0 }), true)

    assert.equal(detachAnchoredStandbyDraft(7), true)
    assert.equal(getStandbyDraft(emptyKey).conversationId, undefined)
    assert.equal(getStandbyDraft(emptyKey).error, null)
    assert.equal(getStandbyDraft(textKey).conversationId, undefined)
    assert.equal(getStandbyDraft(textKey).text, 'keep my draft', 'preserves authored text on detach')
    assert.deepEqual(getStandbyDraft(textKey).uploaded, [], 'clears artifacts bound to detached conversation')
    assert.equal(getStandbyDraft(textKey).error, null)
    assert.equal(getStandbyDraft(sendingKey).conversationId, 7, 'never detaches an in-flight sending draft')

    // Manual Start over via releaseStandbyAnchor
    updateStandbyDraft(textKey, { conversationId: 12, text: 'manual reset', error: 'err' })
    assert.equal(releaseStandbyAnchor(textKey), true)
    assert.equal(getStandbyDraft(textKey).conversationId, undefined)
    assert.equal(getStandbyDraft(textKey).text, 'manual reset')
    assert.equal(getStandbyDraft(textKey).error, null)

    // Snapshot reconciliation detaches both deleted and progressed anchors while keeping idle empty shells
    const idleKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const goneKey = standbyDraftKey({ panel: 'split', profileId: 'coder' })
    updateStandbyDraft(idleKey, { conversationId: 20, text: 'still empty shell' })
    updateStandbyDraft(goneKey, { conversationId: 21, error: 'deleted while offline' })
    updateStandbyDraft(textKey, { conversationId: 22, text: 'progressed elsewhere' })
    assert.equal(
      reconcileAnchoredStandbyDrafts([
        { id: 20, completionSeq: 0, status: 'idle', pendingAskCount: 0 },
        { id: 22, completionSeq: 1, status: 'idle', pendingAskCount: 0 },
      ]),
      true,
    )
    assert.equal(getStandbyDraft(idleKey).conversationId, 20, 'idle empty shell stays anchored')
    assert.equal(getStandbyDraft(goneKey).conversationId, undefined, 'deleted conversation anchor clears')
    assert.equal(getStandbyDraft(goneKey).error, null)
    assert.equal(getStandbyDraft(textKey).conversationId, undefined, 'progressed conversation anchor detaches')
    assert.equal(getStandbyDraft(textKey).text, 'progressed elsewhere')
  })
})
