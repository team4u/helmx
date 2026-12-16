/**
 * builtin:plan handoff client (`/handoff [@profile] <goal>`): compiled TSX interactive DOM tests covering the real
 * slash-command chain (`matchPluginSlash` → `dispatchPluginSlashCommand` → composer registry → `handoff_draft` →
 * confirmation dialog → `handoff`), the server-parsed direct path for goal-less plan/context handoffs, mandatory
 * confirmation for goals even with an existing plan, target pinning, late-response guards across conversation switches
 * and KeepAlive hide/wake, retry & cancel, duplicate-submit protection, input validation, and source plan-draft isolation.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { COMPOSER_TOOLBAR_SLOT, type CommandSpec, type ComposerToolbarSlotProps, type PluginClientContext as PluginClientContextType, type PluginUiContribution } from '@helmx/protocol'
import { CoreRpcError } from '@helmx/protocol/browser'
import type { PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { KeepAliveBoundary } from '@helmx/ui'
import {
  PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF_DRAFT, PLAN_COMMAND_ID, PLAN_HANDOFF_COMMAND_ID, PLAN_PLUGIN_ID,
  PLAN_SESSION_DOC, PLAN_HANDOFF_DRAFT_MAX_BYTES, PLAN_HANDOFF_TITLE_MAX_CHARS,
} from '../../plugins/src/plan/client/types.ts'
import { PLAN_COPY, planHandoffSourceLabel } from '../../plugins/src/plan/client/copy.ts'
import {
  errorMessage, parseHandoffDraft, utf8ByteLength, validateHandoffDraftInput,
} from '../../plugins/src/plan/client/models.ts'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mustQuery, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { findVisibleComposerEditor, readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { deferred, makeConversation, makeSpyHost, type SpyHostOverrides } from './helpers/fixtures.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { matchPluginSlash, type QualifiedCommand } from '../src/lib/commands-model.js'
import { dispatchPluginSlashCommand } from '../src/conversation/plugin-command-exec.js'
import { createWebTranslator } from '../src/i18n/catalog.js'

ensureHappyDom()
const HelmxPluginClient = await import('@helmx/plugin-client')
const { ComposerCommandContext, PluginClientContext, PluginClientHostContext, createComposerCommandRegistry } = HelmxPluginClient
const { mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

/** Mirrors the server-declared `/handoff` command (locked by plugins/test/plan-plugin.test.ts): client-implemented, bound to the read-only draft action, never falls back on its own. */
const HANDOFF_CMD: QualifiedCommand = {
  pluginId: PLAN_PLUGIN_ID,
  spec: {
    id: PLAN_HANDOFF_COMMAND_ID, title: { en: 'Handoff to profile', 'zh-CN': '交接给角色' }, slash: 'handoff',
    acceptsArgs: true, argField: 'args', actionId: PLAN_ACTION_HANDOFF_DRAFT, requiresClient: true, scope: { topLevelOnly: true }, surfaces: ['conversation'],
  } as CommandSpec,
}

const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(id, { title: `Conversation #${id}`, profileId: 'assistant', cwd: '/repo', model: 'openai/gpt-5', ...overrides })

const planDocEntry = (convId: number, value: unknown): Record<string, PluginSessionDocState> => ({
  [`${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${convId}`]: { hasValue: true, deleted: false, connected: true, value },
})

function createSessionDocHarness(initial: Record<string, PluginSessionDocState>) {
  const base = createBuiltinHostHarness({ pluginId: PLAN_PLUGIN_ID })
  const states = new Map<string, PluginSessionDocState>(Object.entries(initial))
  const listeners = new Map<string, Set<() => void>>()
  const keyStr = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`
  const EMPTY: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  return {
    hostPort: {
      ...base.port,
      getAuthenticated: () => false,
      subscribeSessionDoc: (key: PluginSessionDocKey, listener: () => void) => {
        const k = keyStr(key)
        const set = listeners.get(k) ?? new Set<() => void>()
        set.add(listener)
        listeners.set(k, set)
        return () => void set.delete(listener)
      },
      getSessionDocState: (key: PluginSessionDocKey) => states.get(keyStr(key)) ?? EMPTY,
      retrySessionDoc: () => {},
    } as unknown as PluginClientHostPort,
  }
}

const GOAL_DRAFT = {
  sourceConversationId: 10, profileId: 'reviewer', profileName: 'Reviewer', nodeId: 'local', cwd: '/repo', kind: 'goal',
  goal: 'fix the login bug', title: 'Handoff: fix the login bug',
  draft: '# Briefing\n\nThe login redirect drops the session cookie.\n\nSource: conversation:10#5',
  sources: [{ entryId: 5, role: 'user' }, { entryId: 9, role: 'assistant' }],
}
const HANDOFF_RESULT = { conversationId: 99, profileId: 'reviewer', nodeId: 'local', cwd: '/repo', sourceConversationId: 10 }
/** Goal-less plan handoff: deterministic, submits directly with the resolved target pinned. */
const PLAN_DIRECT = { ...GOAL_DRAFT, kind: 'plan', goal: '', draft: '', sources: [] }
const PINNED_INPUT = { conversationId: 10, profileId: 'reviewer', expectedNodeId: 'local', expectedCwd: '/repo' }
/** Real host action failure shape (`CoreRpcError` from `coreRpc.invokeAction`). */
const TARGET_CHANGED_ERROR = new CoreRpcError(
  'handoff_target_changed',
  "Handoff target for profile 'reviewer' changed since the draft was prepared (expected local:/repo, now remote:/other); regenerate the draft before sending",
  409,
  { profileId: 'reviewer', expected: { nodeId: 'local', cwd: '/repo' }, actual: { nodeId: 'remote', cwd: '/other' } },
)
const NODE_OFFLINE_ERROR = new CoreRpcError('node_offline', "Target node 'remote' for profile 'reviewer' is offline; cannot hand off (refusing to fall back to local)", 409, { nodeId: 'remote' })

interface ActionCall { actionId: string; input: unknown; options?: unknown }
type ActionRouter = (actionId: string, input: Record<string, unknown>) => Promise<unknown>

function makeCtx(router: ActionRouter, overrides: SpyHostOverrides = {}) {
  return makeSpyHost({
    pluginId: PLAN_PLUGIN_ID, conversationId: 10, theme: 'dark', locale: 'en',
    callAction: (actionId, input) => router(actionId, (input ?? {}) as Record<string, unknown>),
    ...overrides,
  })
}

const dialogEl = (): HTMLElement | null => document.body.querySelector('.plan-handoff-dialog')

async function withPlanToolbar<T>(
  ctx: PluginClientContextType,
  registry: ReturnType<typeof createComposerCommandRegistry>,
  fn: (m: { host: HTMLElement; rerender: (next: React.ReactElement) => Promise<void>; conv: (id: number) => React.ReactElement }) => T | Promise<T>,
  convId = 10,
  opts: { strictMode?: boolean } = {},
) {
  const harness = createSessionDocHarness({ ...planDocEntry(convId, { mode: 'normal', awaitingApproval: false }), ...planDocEntry(11, { mode: 'normal', awaitingApproval: false }) })
  const conv = (id: number) => e(C.PlanToolbarButton, { conversation: makeConv(id) })
  const wrapInner = (el: React.ReactElement) =>
    e(PluginClientHostContext.Provider, { value: harness.hostPort }, e(PluginClientContext.Provider, { value: ctx }, e(ComposerCommandContext.Provider, { value: registry }, el)))
  // 真实入口 main.tsx 包在 StrictMode 里：开发态会 setup → cleanup → setup，生命周期守卫必须能从模拟卸载中恢复
  const wrap = (el: React.ReactElement) => (opts.strictMode ? e(React.StrictMode, null, wrapInner(el)) : wrapInner(el))
  return withMountedRoot(wrap(conv(convId)), ({ host, rerender }) => fn({ host, rerender: (next) => rerender(wrap(next)), conv }))
}

/** Drives the host-side slash chain exactly as Composer.executePluginCommand does (minus the textarea). */
async function runSlash(registry: ReturnType<typeof createComposerCommandRegistry>, text: string) {
  const matched = matchPluginSlash(text, [HANDOFF_CMD])
  assert.ok(matched, `slash not matched: ${text}`)
  let draft = text
  const notices: unknown[] = []
  await act(async () => {
    await dispatchPluginSlashCommand({
      cmd: matched.cmd, generation: 1, isCurrentGeneration: () => true, commandRegistry: registry, conversationId: 10,
      invokePluginAction: async () => { throw new Error('registry handler must consume /handoff') },
      pushNotice: (n) => notices.push(n), locale: 'en', t: createWebTranslator('en'),
      applyDraftUpdate: () => {}, restoreDraftIfUntouched: () => {}, setPending: () => {}, awaitLocalResult: true,
      invokeMeta: { args: matched.args, source: 'slash' },
      prefillTarget: { readDraft: () => draft, replaceDraft: (next) => { draft = next }, focusEnd: () => {} },
    })
  })
  return { composerDraft: draft, notices }
}

async function switchEditorToSourceAndType(dialog: HTMLElement, text: string): Promise<void> {
  const sourceBtn = buttonByText(mustQuery(dialog, '.plan-handoff-editor .helmx-md-toolbar-mode'), 'Source')
  await act(async () => { sourceBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); sourceBtn.click() })
  const area = mustQuery<HTMLTextAreaElement>(dialog, '.plan-handoff-editor textarea.helmx-md-source-textarea')
  await actType(area, text)
}

let rawModule: Record<string, unknown>
let C: { PlanToolbarButton: (p: ComposerToolbarSlotProps) => React.ReactElement | null }

describe('plan-handoff-client', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    rawModule = await importBuiltinClientModule(PLAN_PLUGIN_ID)
    C = rawModule as unknown as typeof C
  })

  test('pure: draft decoding (goal always needs an opening message), input bounds, and copy', () => {
    assert.deepEqual([PLAN_ACTION_HANDOFF_DRAFT, PLAN_HANDOFF_DRAFT_MAX_BYTES, PLAN_HANDOFF_TITLE_MAX_CHARS], ['handoff_draft', 131_072, 120])

    assert.equal(parseHandoffDraft(undefined), undefined)
    assert.equal(parseHandoffDraft({ ...GOAL_DRAFT, kind: 'bogus' }), undefined)
    assert.equal(parseHandoffDraft({ ...GOAL_DRAFT, draft: '' }), undefined, 'goal drafts must carry the opening message')
    assert.equal(parseHandoffDraft({ ...PLAN_DIRECT, goal: 'ship the plan' }), undefined, 'a plan handoff with a goal still needs a confirmed opening message')
    assert.equal(parseHandoffDraft({ ...GOAL_DRAFT, profileId: '' }), undefined)
    assert.deepEqual(parseHandoffDraft(GOAL_DRAFT), GOAL_DRAFT)
    const planDraft = parseHandoffDraft({ ...PLAN_DIRECT, profileName: undefined, sources: [{ entryId: 0, role: 'user' }, { entryId: 7, role: 'tool' }, 'junk'] })
    assert.deepEqual([planDraft?.kind, planDraft?.draft, planDraft?.sources, Object.hasOwn(planDraft ?? {}, 'profileName')], ['plan', '', [{ entryId: 7, role: 'tool' }], false])

    assert.deepEqual(
      [validateHandoffDraftInput('  ', 'body'), validateHandoffDraftInput('x'.repeat(121), 'body'), validateHandoffDraftInput('Title', '   '), validateHandoffDraftInput('Title', 'x'.repeat(PLAN_HANDOFF_DRAFT_MAX_BYTES)), validateHandoffDraftInput('Title', 'x'.repeat(PLAN_HANDOFF_DRAFT_MAX_BYTES + 1))],
      ['title', 'title', 'draft', undefined, 'draft'],
    )
    assert.equal(utf8ByteLength('计划'), 6)
    assert.equal(validateHandoffDraftInput('标题', '好'.repeat(Math.ceil(PLAN_HANDOFF_DRAFT_MAX_BYTES / 3) + 1)), 'draft')
    assert.deepEqual([errorMessage(new Error('boom')), errorMessage('plain')], ['boom', 'plain'])

    assert.deepEqual(
      [planHandoffSourceLabel(10, 0), planHandoffSourceLabel(10, 1), planHandoffSourceLabel(10, 3), planHandoffSourceLabel(10, 2, 'zh-CN')],
      ['Source: conversation #10', 'Source: conversation #10 · 1 source entry', 'Source: conversation #10 · 3 source entries', '来源：会话 #10 · 材料 2 条'],
    )
    for (const key of Object.keys(PLAN_COPY) as Array<keyof typeof PLAN_COPY>) {
      const entry = PLAN_COPY[key] as { en: string; 'zh-CN': string }
      assert.ok(entry.en.trim() && entry['zh-CN'].trim(), key)
      assert.ok(!EMOJI_RE.test(entry.en) && !EMOJI_RE.test(entry['zh-CN']) && !entry['zh-CN'].includes('规划'), key)
    }
    assert.equal(Object.keys(rawModule).filter((k) => k !== '__helmxClientCss').sort().includes('PlanHandoffDialog'), true)
    assert.match(rawModule['__helmxClientCss'] as string, /\.plan-handoff-goal/)
  })

  test('full chain: /handoff @profile <goal> → editable draft dialog → confirm → handoff → navigate (source plan untouched)', async () => {
    const draftReq = deferred<unknown>()
    const calls: ActionCall[] = []
    const spy = makeCtx(async (actionId, input) => {
      calls.push({ actionId, input, options: undefined })
      if (actionId === PLAN_ACTION_HANDOFF_DRAFT) return draftReq.promise
      if (actionId === PLAN_ACTION_HANDOFF) return HANDOFF_RESULT
      throw new Error(`unexpected action ${actionId}`)
    })
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async ({ host }) => {
      assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), true)
      assert.equal(dialogEl(), null)
      const run = runSlash(registry, '/handoff @reviewer fix the login bug')
      await waitForCondition(() => calls.length === 1)
      assert.deepEqual(calls[0], { actionId: PLAN_ACTION_HANDOFF_DRAFT, input: { conversationId: 10, args: '@reviewer fix the login bug' }, options: undefined })
      await run
      // 生成中：弹窗显示目标角色与进度，可取消；宿主不弹结果通知。
      let dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(dialog.getAttribute('role') ?? '', /dialog/)
      assert.match(dialog.querySelector('.helmx-modal-title')?.textContent ?? '', /Confirm handoff draft/)
      assert.match(dialog.textContent ?? '', /Generating handoff draft/)
      assert.match(dialog.textContent ?? '', /Cancel/)
      assert.equal([...dialog.querySelectorAll('button')].some((b) => /Confirm handoff/.test(b.textContent ?? '')), false)

      await act(async () => draftReq.resolve(GOAL_DRAFT))
      dialog = mustQuery(document.body, '.plan-handoff-dialog')
      const text = dialog.textContent ?? ''
      for (const re of [/@reviewer/, /Reviewer/, /fix the login bug/, /Source: conversation #10 · 2 source entries/, /Opening message/, /New conversation title/, /Working directory/]) assert.match(text, re)
      assert.equal(mustQuery(dialog, '.plan-handoff-cwd').textContent, '/repo', 'the bound working directory is visible before confirming')
      assert.equal(EMOJI_RE.test(text), false)
      const titleInput = mustQuery<HTMLInputElement>(dialog, '.plan-handoff-body input')
      assert.equal(titleInput.value, 'Handoff: fix the login bug')
      assert.ok(document.activeElement === titleInput, 'form readiness moves focus to the first field')
      await waitForCondition(() => (dialog.querySelector('.plan-handoff-editor .helmx-md-prosemirror')?.textContent ?? '').includes('login redirect'))

      await actType(titleInput, 'Login redirect fix')
      await switchEditorToSourceAndType(dialog, '# Edited by human\n\nKeep the cookie.')
      await actClick(buttonByText(dialog, 'Confirm handoff'))
      await waitForCondition(() => calls.length === 2)
      assert.deepEqual(calls[1], {
        actionId: PLAN_ACTION_HANDOFF,
        input: { ...PINNED_INPUT, draft: '# Edited by human\n\nKeep the cookie.', title: 'Login redirect fix' },
        options: undefined,
      })
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])
      await waitForCondition(() => dialogEl() === null)
      // 源会话计划草稿零污染：除 draft/handoff 外没有任何写动作，也没有通知。
      assert.deepEqual(calls.map((c) => c.actionId), [PLAN_ACTION_HANDOFF_DRAFT, PLAN_ACTION_HANDOFF])
      assert.deepEqual(spy.notifyCalls, [])
    })
    assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), false)
  })

  test('server-parsed direct path: goal-less handoff (plan/context) resolves the target first, submits it pinned, and navigates; cancel during resolution discards', async () => {
    const calls: ActionCall[] = []
    const draftReq = deferred<unknown>()
    let draftCalls = 0
    const spy = makeCtx(async (actionId, input) => {
      calls.push({ actionId, input, options: undefined })
      if (actionId === PLAN_ACTION_HANDOFF_DRAFT) { draftCalls += 1; return draftCalls === 1 ? PLAN_DIRECT : draftReq.promise }
      return HANDOFF_RESULT
    })
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      // 宿主只裁掉首尾空白，原始参数原样透传，由服务端单一真源解析
      await runSlash(registry, '/handoff  @reviewer   ')
      await waitForCondition(() => calls.length === 2)
      assert.deepEqual(calls[0], { actionId: PLAN_ACTION_HANDOFF_DRAFT, input: { conversationId: 10, args: '@reviewer' }, options: undefined })
      assert.deepEqual(calls[1], { actionId: PLAN_ACTION_HANDOFF, input: PINNED_INPUT, options: undefined })
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.notifyCalls, [])

      // 解析阶段可取消：迟到结果被丢弃，不会提交也不会跳转
      calls.length = 0
      await runSlash(registry, '/handoff @reviewer')
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(dialog.textContent ?? '', /Generating handoff draft/)
      await actClick(buttonByText(dialog, 'Cancel'))
      await waitForCondition(() => dialogEl() === null)
      await act(async () => draftReq.resolve(PLAN_DIRECT))
      assert.deepEqual(calls.map((c) => c.actionId), [PLAN_ACTION_HANDOFF_DRAFT])
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])

      // 无参：交回宿主预填 `/handoff `，不发请求
      calls.length = 0
      assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID, { args: '   ' }).handled, false)
      assert.deepEqual(await runSlash(registry, '/handoff'), { composerDraft: '/handoff ', notices: [] })
      assert.deepEqual(calls, [])
      assert.equal(dialogEl(), null)
    })
    assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), false)
  })

  test('an existing plan plus an explicit goal still requires confirmation (#12): the dialog opens with the goal-filtered draft', async () => {
    const spy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT
      ? { ...GOAL_DRAFT, kind: 'goal', goal: 'ship the plan', draft: '# Plan filtered by goal\n\nLater correction: drop step 2.', sources: [{ entryId: 3, role: 'assistant' }] }
      : HANDOFF_RESULT))
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      await runSlash(registry, '/handoff @reviewer ship the plan')
      await waitForCondition(() => document.body.querySelector('.plan-handoff-dialog .plan-handoff-body') !== null)
      assert.equal(spy.actionCalls.length, 1, 'nothing is created before confirmation')
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(dialog.textContent ?? '', /ship the plan/)
      await actClick(buttonByText(dialog, /Confirm handoff/))
      await waitForCondition(() => spy.actionCalls.length === 2)
      assert.deepEqual(spy.actionCalls[1]?.input, { ...PINNED_INPUT, draft: '# Plan filtered by goal\n\nLater correction: drop step 2.', title: GOAL_DRAFT.title })
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])
    })
  })

  test('goal without a profile defaults to the current profile and is shown as the target role', async () => {
    const spy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? { ...GOAL_DRAFT, profileId: 'assistant', profileName: undefined } : HANDOFF_RESULT))
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      await runSlash(registry, '/handoff fix login')
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(dialog.querySelector('.helmx-modal-title-row')?.textContent ?? '', /@assistant/)
      assert.doesNotMatch(dialog.textContent ?? '', /Reviewer|reviewer/)
      assert.equal(spy.openScreenCalls.length, 0)
      await actClick(buttonByText(dialog, 'Cancel'))
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.actionCalls.map((c) => c.actionId), [PLAN_ACTION_HANDOFF_DRAFT])
    })
  })

  test('late responses: conversation switch discards an in-flight draft; cancel during generation drops the result; unmount is silent', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    const spy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? (spy.actionCalls.length === 1 ? first.promise : second.promise) : HANDOFF_RESULT))
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async ({ rerender, conv }) => {
      const run = runSlash(registry, '/handoff @reviewer first goal')
      await waitForCondition(() => spy.actionCalls.length === 1)
      assert.ok(dialogEl() !== null)
      await rerender(conv(11))
      await waitForCondition(() => dialogEl() === null)
      await act(async () => first.resolve(GOAL_DRAFT))
      await run
      assert.equal(dialogEl(), null, 'stale draft for conversation #10 must not surface on #11')
      assert.deepEqual(spy.openScreenCalls, [])

      const run2 = runSlash(registry, '/handoff @reviewer second goal')
      await waitForCondition(() => spy.actionCalls.length === 2)
      assert.deepEqual(spy.actionCalls[1]?.input, { conversationId: 11, args: '@reviewer second goal' })
      await run2
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      await actClick(buttonByText(dialog, 'Cancel'))
      await waitForCondition(() => dialogEl() === null)
      await act(async () => second.resolve({ ...GOAL_DRAFT, sourceConversationId: 11 }))
      assert.equal(dialogEl(), null)
      assert.deepEqual(spy.openScreenCalls, [])
      assert.equal(spy.actionCalls.some((c) => c.actionId === PLAN_ACTION_HANDOFF), false)
    })

    const orphan = deferred<unknown>()
    const orphanSpy = makeCtx(async () => orphan.promise)
    const orphanReg = createComposerCommandRegistry()
    await withPlanToolbar(orphanSpy, orphanReg, async () => {
      const run = runSlash(orphanReg, '/handoff orphan goal')
      await waitForCondition(() => orphanSpy.actionCalls.length === 1)
      await run
      assert.ok(dialogEl() !== null)
    })
    await act(async () => orphan.resolve(GOAL_DRAFT))
    assert.equal(dialogEl(), null)
    assert.deepEqual(orphanSpy.openScreenCalls, [])
  })

  test('errors are retryable and cancellable: draft failure → Retry regenerates; submit failure keeps edits → Confirm again; duplicate submits collapse', async () => {
    const draftReq = deferred<unknown>()
    const submitReqs = [deferred<unknown>(), deferred<unknown>()]
    let draftAttempts = 0
    let submitAttempts = 0
    const spy = makeCtx(async (actionId) => {
      if (actionId === PLAN_ACTION_HANDOFF_DRAFT) { draftAttempts += 1; return draftAttempts === 1 ? Promise.reject(new CoreRpcError('model_unavailable', 'gateway down', 503)) : draftReq.promise }
      submitAttempts += 1
      return submitReqs[submitAttempts - 1]!.promise
    })
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      await runSlash(registry, '/handoff @reviewer fix login')
      let dialog = mustQuery(document.body, '.plan-handoff-dialog')
      for (const re of [/Handoff failed/, /gateway down/, /Retry/]) assert.match(dialog.textContent ?? '', re)
      assert.equal(dialog.querySelector('.plan-handoff-body') === null, true)
      assert.equal(spy.notifyCalls.length, 0, 'errors render inline inside the dialog')

      await actClick(buttonByText(dialog, 'Retry'))
      await waitForCondition(() => draftAttempts === 2)
      dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.doesNotMatch(dialog.textContent ?? '', /Handoff failed/)
      await act(async () => draftReq.resolve(GOAL_DRAFT))
      await waitForCondition(() => dialog.querySelector('.plan-handoff-body') !== null)
      await actType(mustQuery<HTMLInputElement>(dialog, '.plan-handoff-body input'), 'Edited title')

      const confirm = () => buttonByText(mustQuery(document.body, '.plan-handoff-dialog'), /Confirm handoff/)
      await actClick(confirm())
      await waitForCondition(() => submitAttempts === 1)
      // 提交中：确认按钮 pending/禁用、关闭按钮禁用；重复点击与再次触发命令都不会再发请求
      const pendingConfirm = confirm()
      assert.equal(pendingConfirm.disabled, true)
      await actClick(pendingConfirm)
      await runSlash(registry, '/handoff @reviewer another goal')
      assert.deepEqual([submitAttempts, draftAttempts], [1, 2])
      assert.equal(mustQuery<HTMLButtonElement>(document.body, '.helmx-modal-header-actions button').disabled, true)

      await act(async () => submitReqs[0]!.reject(NODE_OFFLINE_ERROR))
      await waitForCondition(() => /is offline; cannot hand off/.test(dialogEl()?.textContent ?? ''))
      dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.equal(mustQuery<HTMLInputElement>(dialog, '.plan-handoff-body input').value, 'Edited title', 'edits survive a failed submit')
      assert.equal(confirm().disabled, false, 'an ordinary send failure keeps the confirmed content retryable')
      assert.doesNotMatch(dialog.textContent ?? '', /Regenerate draft/)

      await actClick(confirm())
      await waitForCondition(() => submitAttempts === 2)
      await act(async () => submitReqs[1]!.resolve(HANDOFF_RESULT))
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])
      assert.deepEqual(spy.actionCalls.map((c) => c.actionId), [PLAN_ACTION_HANDOFF_DRAFT, PLAN_ACTION_HANDOFF_DRAFT, PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF])
    })
  })

  test('handoff_target_changed never resends stale anchors: the form locks, Mod+Enter is inert, Regenerate re-drafts with the new target and cwd for a fresh confirmation', async () => {
    let draftCalls = 0
    const spy = makeCtx(async (actionId) => {
      if (actionId === PLAN_ACTION_HANDOFF_DRAFT) {
        draftCalls += 1
        return draftCalls === 1 ? GOAL_DRAFT : { ...GOAL_DRAFT, nodeId: 'remote', cwd: '/other-workspace', draft: '# Regenerated briefing\n\nRe-based on the moved target.', title: 'Handoff: moved target' }
      }
      return draftCalls === 1 ? Promise.reject(TARGET_CHANGED_ERROR) : HANDOFF_RESULT
    })
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      await runSlash(registry, '/handoff @reviewer fix login')
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      await waitForCondition(() => dialog.querySelector('.plan-handoff-body') !== null)
      await actClick(buttonByText(dialog, /Confirm handoff/))
      await waitForCondition(() => /Handoff target for profile 'reviewer' changed/.test(dialogEl()?.textContent ?? ''))

      // 旧锚点不可重发：确认按钮消失、表单锁定、Mod+Enter 无效
      assert.equal([...dialog.querySelectorAll('button')].some((b) => /Confirm handoff/.test(b.textContent ?? '')), false)
      for (const re of [/Regenerate draft/, /Regenerate the draft, review it, then confirm again\./, /expected local:\/repo, now remote:\/other/]) assert.match(dialog.textContent ?? '', re)
      assert.equal(mustQuery<HTMLInputElement>(dialog, '.plan-handoff-body input').disabled, true)
      const editor = mustQuery<HTMLElement>(dialog, '.plan-handoff-editor .helmx-md-prosemirror')
      assert.equal(editor.getAttribute('contenteditable'), 'false', 'the locked draft cannot be edited')
      await act(async () => { editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })) })
      assert.deepEqual([draftCalls, spy.actionCalls.filter((c) => c.actionId === PLAN_ACTION_HANDOFF).length], [1, 1])

      // 重新生成：拿到新锚点与新目录，替换草稿后交人工确认
      await actClick(buttonByText(dialog, /Regenerate draft/))
      await waitForCondition(() => draftCalls === 2)
      await waitForCondition(() => document.body.querySelector('.plan-handoff-cwd')?.textContent === '/other-workspace')
      const regenerated = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(regenerated.textContent ?? '', /remote/)
      assert.doesNotMatch(regenerated.textContent ?? '', /Handoff target for profile/)
      assert.equal(mustQuery<HTMLInputElement>(regenerated, '.plan-handoff-body input').value, 'Handoff: moved target')
      assert.equal(mustQuery<HTMLInputElement>(regenerated, '.plan-handoff-body input').disabled, false)
      await waitForCondition(() => (regenerated.querySelector('.plan-handoff-editor .helmx-md-prosemirror')?.textContent ?? '').includes('Regenerated briefing'))

      await actClick(buttonByText(regenerated, /Confirm handoff/))
      await waitForCondition(() => spy.actionCalls.length === 4)
      assert.deepEqual(spy.actionCalls[3]?.input, {
        conversationId: 10, profileId: 'reviewer', expectedNodeId: 'remote', expectedCwd: '/other-workspace',
        draft: '# Regenerated briefing\n\nRe-based on the moved target.', title: 'Handoff: moved target',
      })
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])
    })
  })

  test('true unmount during the draft request discards a late direct handoff; KeepAlive hide still completes it without navigating', async () => {
    const orphan = deferred<unknown>()
    const orphanSpy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? orphan.promise : HANDOFF_RESULT))
    const orphanReg = createComposerCommandRegistry()
    await withPlanToolbar(orphanSpy, orphanReg, async () => {
      await runSlash(orphanReg, '/handoff @reviewer')
      await waitForCondition(() => orphanSpy.actionCalls.length === 1)
      assert.ok(dialogEl() !== null)
    })
    await act(async () => orphan.resolve({ ...GOAL_DRAFT, kind: 'context', goal: '', draft: '<upstream_context>recent</upstream_context>', sources: [] }))
    assert.deepEqual(orphanSpy.actionCalls.map((c) => c.actionId), [PLAN_ACTION_HANDOFF_DRAFT], 'an unmounted composer must not let a late direct handoff create a conversation')
    assert.deepEqual(orphanSpy.openScreenCalls, [])
    assert.equal(dialogEl(), null)

    const hiddenReq = deferred<unknown>()
    const hiddenSpy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? hiddenReq.promise : HANDOFF_RESULT))
    const registry = createComposerCommandRegistry()
    const harness = createSessionDocHarness(planDocEntry(10, { mode: 'normal', awaitingApproval: false }))
    let active = true
    const tree = () => e(KeepAliveBoundary, { active, children: e(C.PlanToolbarButton, { conversation: makeConv(10) }) })
    const wrap = (el: React.ReactElement) =>
      e(PluginClientHostContext.Provider, { value: harness.hostPort }, e(PluginClientContext.Provider, { value: hiddenSpy }, e(ComposerCommandContext.Provider, { value: registry }, el)))
    await withMountedRoot(wrap(tree()), async ({ rerender }) => {
      await runSlash(registry, '/handoff @reviewer')
      await waitForCondition(() => hiddenSpy.actionCalls.length === 1)
      active = false
      await rerender(wrap(tree()))
      // KeepAlive 隐藏不是卸载：用户已显式发起的无目标交接照常提交，只是不抢跳转
      await act(async () => hiddenReq.resolve({ ...GOAL_DRAFT, kind: 'plan', goal: '', sources: [] }))
      await waitForCondition(() => hiddenSpy.actionCalls.length === 2)
      assert.deepEqual(hiddenSpy.actionCalls[1]?.input, PINNED_INPUT)
      assert.deepEqual(hiddenSpy.openScreenCalls, [])
      active = true
      await rerender(wrap(tree()))
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(hiddenSpy.openScreenCalls, [])
    })

    // 隐藏期间被真正卸载（如关闭该会话窗口）：边界卸载时执行清理，迟到的直通结果同样不得创建会话
    const sweptReq = deferred<unknown>()
    const sweptSpy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? sweptReq.promise : HANDOFF_RESULT))
    const sweptReg = createComposerCommandRegistry()
    const sweptHarness = createSessionDocHarness(planDocEntry(10, { mode: 'normal', awaitingApproval: false }))
    let sweptActive = true
    const sweptTree = () => e(PluginClientHostContext.Provider, { value: sweptHarness.hostPort }, e(PluginClientContext.Provider, { value: sweptSpy }, e(ComposerCommandContext.Provider, { value: sweptReg }, e(KeepAliveBoundary, { active: sweptActive, children: e(C.PlanToolbarButton, { conversation: makeConv(10) }) }))))
    await withMountedRoot(sweptTree(), async ({ rerender }) => {
      await runSlash(sweptReg, '/handoff @reviewer')
      await waitForCondition(() => sweptSpy.actionCalls.length === 1)
      sweptActive = false
      await rerender(sweptTree())
    })
    await act(async () => sweptReq.resolve({ ...GOAL_DRAFT, kind: 'context', goal: '', draft: '<upstream_context>recent</upstream_context>', sources: [] }))
    assert.deepEqual(sweptSpy.actionCalls.map((c) => c.actionId), [PLAN_ACTION_HANDOFF_DRAFT])
    assert.deepEqual(sweptSpy.openScreenCalls, [])
  })

  test('StrictMode (dev entry in main.tsx): simulated setup → cleanup → setup must not strand drafts in loading; both goal and direct flows complete', async () => {
    const spy = makeCtx(async (actionId, input) => (actionId === PLAN_ACTION_HANDOFF_DRAFT
      ? ((input as { args?: string }).args === '@reviewer' ? { ...GOAL_DRAFT, kind: 'plan', goal: '', sources: [] } : GOAL_DRAFT)
      : HANDOFF_RESULT))
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      await runSlash(registry, '/handoff @reviewer fix login')
      await waitForCondition(() => document.body.querySelector('.plan-handoff-dialog .plan-handoff-body') !== null)
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(dialog.textContent ?? '', /Reviewer/)
      await actClick(buttonByText(dialog, /Confirm handoff/))
      await waitForCondition(() => spy.actionCalls.length === 2)
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99'])

      await runSlash(registry, '/handoff @reviewer')
      await waitForCondition(() => spy.actionCalls.length === 4)
      assert.deepEqual(spy.actionCalls[3]?.input, PINNED_INPUT)
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:99', 'conversation:99'])
    }, 10, { strictMode: true })
  })

  test('validation blocks empty title / oversized message before any request; Mod+Enter submits from the editor; Mod+S never submits', async () => {
    const spy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? GOAL_DRAFT : HANDOFF_RESULT))
    const registry = createComposerCommandRegistry()
    await withPlanToolbar(spy, registry, async () => {
      await runSlash(registry, '/handoff @reviewer fix login')
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      const confirm = buttonByText(dialog, /Confirm handoff/)
      const titleInput = mustQuery<HTMLInputElement>(dialog, '.plan-handoff-body input')

      await actType(titleInput, '   ')
      await actClick(confirm)
      assert.match(dialog.textContent ?? '', /Title must be 1-120 characters\./)
      await actType(titleInput, 'Valid title')
      await switchEditorToSourceAndType(dialog, '    ')
      await actClick(confirm)
      assert.match(dialog.textContent ?? '', /Opening message cannot be empty/)
      assert.doesNotMatch(dialog.textContent ?? '', /Title must be/)
      assert.equal(spy.actionCalls.length, 1)

      await switchEditorToSourceAndType(dialog, 'Valid opening message')
      const area = mustQuery<HTMLTextAreaElement>(dialog, '.plan-handoff-editor textarea.helmx-md-source-textarea')
      // Mod+S 是编辑器的「保存」习惯键，不得隐式建会话并发送
      await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true })) })
      assert.deepEqual([spy.actionCalls.length, dialogEl() !== null], [1, true])
      await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })) })
      await waitForCondition(() => spy.actionCalls.length === 2)
      assert.deepEqual(spy.actionCalls[1]?.input, { ...PINNED_INPUT, draft: 'Valid opening message', title: 'Valid title' })
    })
  })

  test('KeepAlive hide/wake: hidden conversation keeps the dialog out of view, late success does not steal navigation', async () => {
    const submitReq = deferred<unknown>()
    const spy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? GOAL_DRAFT : submitReq.promise))
    const registry = createComposerCommandRegistry()
    const harness = createSessionDocHarness(planDocEntry(10, { mode: 'normal', awaitingApproval: false }))
    let active = true
    const tree = () => e(KeepAliveBoundary, { active, children: e(C.PlanToolbarButton, { conversation: makeConv(10) }) })
    const wrap = (el: React.ReactElement) =>
      e(PluginClientHostContext.Provider, { value: harness.hostPort }, e(PluginClientContext.Provider, { value: spy }, e(ComposerCommandContext.Provider, { value: registry }, el)))
    await withMountedRoot(wrap(tree()), async ({ rerender }) => {
      await runSlash(registry, '/handoff @reviewer fix login')
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      await waitForCondition(() => dialog.querySelector('.plan-handoff-body') !== null)
      await actClick(buttonByText(dialog, /Confirm handoff/))
      await waitForCondition(() => spy.actionCalls.length === 2)

      active = false
      await rerender(wrap(tree()))
      const backdrop = document.body.querySelector('.helmx-modal-backdrop')
      assert.equal(backdrop === null || (backdrop as HTMLElement).style.display === 'none', true, 'hidden conversation hides the portalled dialog')
      await act(async () => submitReq.resolve(HANDOFF_RESULT))
      assert.deepEqual(spy.openScreenCalls, [], 'no navigation while the owning conversation is hidden')
      // 隐藏期间 Radix Presence 不卸载浮层；唤醒后按已关闭状态收尾，不会复活弹窗。
      active = true
      await rerender(wrap(tree()))
      await waitForCondition(() => dialogEl() === null)
      assert.deepEqual(spy.openScreenCalls, [])
    })
  })

  test('real Composer end-to-end: typing /handoff @profile <goal> + Enter opens the dialog; confirm navigates through the host', async () => {
    const { Composer } = await import('../src/conversation/Composer.js')
    const conv = makeConv(10, { status: 'idle' })
    const ui: PluginUiContribution[] = [
      { pluginId: PLAN_PLUGIN_ID, surface: 'commandPalette', spec: HANDOFF_CMD.spec },
      { pluginId: PLAN_PLUGIN_ID, surface: 'plugin.slot', spec: { id: 'plan-toolbar', target: COMPOSER_TOOLBAR_SLOT, client: { module: 'index.tsx', export: 'PlanToolbarButton' } } },
    ]
    const calls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
    const opened: unknown[] = []
    seedPluginClientModule(PLAN_PLUGIN_ID, 'index.tsx', rawModule)
    const store = makeTestStore({
      conversations: [conv], uiContributions: ui, primaryTarget: { kind: 'conversation', conversationId: 10 },
      actionOverrides: {
        invokePluginAction: async (pluginId, actionId, input, conversationId) => {
          calls.push({ pluginId, actionId, input, ...(conversationId !== undefined ? { conversationId } : {}) })
          if (actionId !== PLAN_ACTION_HANDOFF_DRAFT) return HANDOFF_RESULT
          return (input as { args?: string }).args === '@reviewer' ? PLAN_DIRECT : GOAL_DRAFT
        },
        openTarget: (target) => { opened.push(target) },
      },
    })
    await withFetchStub(async (input) => {
      const path = String(input)
      if (path.includes('/client.mjs')) return new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
      if (path.startsWith('/api/skills/scoped/catalog')) return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
      return jsonOk({ submissionId: 's1' }, 202)
    }, () => withStoreRoot(store, e(Composer, { conversation: conv, prefill: null }), async ({ host }) => {
      await waitForComposerEditor(host)
      const ta = findVisibleComposerEditor(host)!
      // 无参：宿主在输入框预填 `/handoff `，不发请求
      await act(async () => setComposerText(ta, '/handoff'))
      await actKey(ta, 'Enter')
      await waitForCondition(() => readComposerText(ta) === '/handoff ')
      assert.deepEqual([calls.length, opened.length], [0, 0])
      // 仅角色无目标：服务端判定为计划/上下文直通，钉住解析目标提交并跳转
      await act(async () => setComposerText(ta, '/handoff @reviewer'))
      await actKey(ta, 'Enter')
      await waitForCondition(() => opened.length === 1)
      assert.deepEqual(calls.map((c) => [c.actionId, c.input, c.conversationId]), [
        [PLAN_ACTION_HANDOFF_DRAFT, { conversationId: 10, args: '@reviewer' }, 10],
        [PLAN_ACTION_HANDOFF, PINNED_INPUT, 10],
      ])
      assert.equal(opened[0], 'conversation:99')
      await waitForCondition(() => dialogEl() === null)
      calls.length = 0
      opened.length = 0
      // 角色 + 目标：先生成草稿并弹确认窗
      await act(async () => setComposerText(ta, '/handoff @reviewer fix the login bug'))
      await actKey(ta, 'Enter')
      await waitForCondition(() => document.body.querySelector('.plan-handoff-dialog .plan-handoff-body') !== null)
      assert.deepEqual(calls, [{ pluginId: PLAN_PLUGIN_ID, actionId: PLAN_ACTION_HANDOFF_DRAFT, input: { conversationId: 10, args: '@reviewer fix the login bug' }, conversationId: 10 }])
      assert.equal(readComposerText(ta), '', 'the slash command is consumed from the draft, not sent as a message')
      assert.equal(opened.length, 0)
      const dialog = mustQuery(document.body, '.plan-handoff-dialog')
      assert.match(dialog.textContent ?? '', /Reviewer/)
      await actClick(buttonByText(dialog, /Confirm handoff/))
      await waitForCondition(() => opened.length === 1)
      assert.deepEqual(opened, ['conversation:99'])
      assert.deepEqual(calls[1], { pluginId: PLAN_PLUGIN_ID, actionId: PLAN_ACTION_HANDOFF, input: { ...PINNED_INPUT, draft: GOAL_DRAFT.draft, title: GOAL_DRAFT.title }, conversationId: 10 })
      await waitForCondition(() => dialogEl() === null)
      assert.equal(host.querySelector('.composer-command-banner') === null, true, 'the local handler resolves once the dialog is open, so no running-command banner lingers')
    }))
  })

  test('real Composer negative path: without the plugin client the `/handoff` command fails explicitly and never reaches the bound write action', async () => {
    const { Composer } = await import('../src/conversation/Composer.js')
    const conv = makeConv(10, { status: 'idle' })
    // 只有命令声明、没有任何插件槽位：客户端未加载 / 加载失败 / hasClientAssets=false 时本地处理器不存在
    const ui: PluginUiContribution[] = [{ pluginId: PLAN_PLUGIN_ID, surface: 'commandPalette', spec: HANDOFF_CMD.spec }]
    const calls: unknown[] = []
    const opened: unknown[] = []
    const store = makeTestStore({
      conversations: [conv], uiContributions: ui, primaryTarget: { kind: 'conversation', conversationId: 10 },
      actionOverrides: {
        invokePluginAction: async (...args) => { calls.push(args); return HANDOFF_RESULT },
        openTarget: (target) => { opened.push(target) },
      },
    })
    await withFetchStub(async (input) => {
      const path = String(input)
      if (path.includes('/client.mjs')) return new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
      if (path.startsWith('/api/skills/scoped/catalog')) return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
      return jsonOk({ submissionId: 's1' }, 202)
    }, () => withStoreRoot(store, e(Composer, { conversation: conv, prefill: null }), async ({ host }) => {
      await waitForComposerEditor(host)
      const ta = findVisibleComposerEditor(host)!
      // 显式目标 + 角色：绕过确认直接创建是最危险的路径，必须显式失败且草稿原样保留
      await act(async () => setComposerText(ta, '/handoff @reviewer fix the login bug'))
      await actKey(ta, 'Enter')
      await waitForCondition(() => store.getNotices().some((n) => n.level === 'error'))
      assert.deepEqual([calls.length, opened.length], [0, 0], 'neither handoff_draft nor handoff runs without the client')
      assert.equal(readComposerText(ta), '/handoff @reviewer fix the login bug')
      assert.equal(dialogEl(), null)
      assert.ok(host.querySelector('.composer-command-banner') === null)
      const notice = store.getNotices().find((n) => n.level === 'error')!
      assert.deepEqual([String(notice.title), String(notice.body)], [
        '/handoff is unavailable: the plugin interface is not loaded',
        'Nothing was run. Reload the page or re-enable the plugin, then run the command again.',
      ])
      assert.deepEqual(notice.target, { kind: 'conversation', conversationId: 10 })
      // 文本也不会被当作普通消息发出
      assert.equal(store.getNotices().some((n) => n.level !== 'error'), false)

      // 无参仍由宿主预填，不发请求
      await act(async () => setComposerText(ta, '/handoff'))
      await actKey(ta, 'Enter')
      await waitForCondition(() => readComposerText(ta) === '/handoff ')
      assert.equal(calls.length, 0)
    }))

    // 纵深防御：即使命令未声明 requiresClient，服务端也只把它绑到只读的 handoff_draft——回退最多准备草稿，绝不创建会话
    const fallbackCalls: Array<{ actionId: string; input: unknown }> = []
    const fallbackOpened: unknown[] = []
    const fallbackStore = makeTestStore({
      conversations: [conv], primaryTarget: { kind: 'conversation', conversationId: 10 },
      uiContributions: [{ pluginId: PLAN_PLUGIN_ID, surface: 'commandPalette', spec: { ...HANDOFF_CMD.spec, requiresClient: undefined } }],
      actionOverrides: {
        invokePluginAction: async (_pluginId, actionId, input) => { fallbackCalls.push({ actionId, input }); return GOAL_DRAFT },
        openTarget: (target) => { fallbackOpened.push(target) },
      },
    })
    await withFetchStub(async (input) => {
      const path = String(input)
      if (path.includes('/client.mjs')) return new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
      if (path.startsWith('/api/skills/scoped/catalog')) return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
      return jsonOk({ submissionId: 's1' }, 202)
    }, () => withStoreRoot(fallbackStore, e(Composer, { conversation: conv, prefill: null }), async ({ host }) => {
      await waitForComposerEditor(host)
      const ta = findVisibleComposerEditor(host)!
      await act(async () => setComposerText(ta, '/handoff @reviewer fix the login bug'))
      await actKey(ta, 'Enter')
      await waitForCondition(() => fallbackCalls.length === 1)
      assert.deepEqual(fallbackCalls, [{ actionId: PLAN_ACTION_HANDOFF_DRAFT, input: { args: '@reviewer fix the login bug' } }])
      // 仅那一次只读 draft 调用，没有任何写动作、跳转或弹窗
      assert.deepEqual([fallbackCalls.length, fallbackOpened.length, dialogEl() !== null], [1, 0, false])
      assert.ok(fallbackStore.getNotices().some((n) => n.level === 'info' && String(n.title) === 'Command executed'))
    }))
  })

  test('zh-CN copy renders fully on a mobile viewport; ineligible conversations register no handler', async () => {
    const origWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true })
    try {
      const spy = makeCtx(async (actionId) => (actionId === PLAN_ACTION_HANDOFF_DRAFT ? GOAL_DRAFT : HANDOFF_RESULT), { locale: 'zh-CN' })
      const registry = createComposerCommandRegistry()
      await withPlanToolbar(spy, registry, async ({ rerender, conv }) => {
        await runSlash(registry, '/handoff @reviewer fix login')
        const dialog = mustQuery(document.body, '.plan-handoff-dialog')
        await waitForCondition(() => dialog.querySelector('.plan-handoff-body') !== null)
        const text = dialog.textContent ?? ''
        for (const re of [/确认交接草稿/, /目标角色/, /Reviewer/, /目标/, /新会话标题/, /开场消息/, /来源：会话 #10 · 材料 2 条/, /确认交接/, /取消/]) assert.match(text, re)
        assert.equal(EMOJI_RE.test(text), false)
        assert.equal(buttonByText(dialog, '确认交接').disabled, false)
        assert.ok(dialog.querySelector('.plan-handoff-editor .helmx-md-source-textarea, .plan-handoff-editor .helmx-md-prosemirror') !== null)
        await actClick(buttonByText(dialog, '取消'))
        await waitForCondition(() => dialogEl() === null)

        await rerender(e(C.PlanToolbarButton, { conversation: makeConv(13, { parentConversationId: 10, ownedBy: 'helmx' }) }))
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), false, 'child conversations expose no handoff')
        await rerender(conv(11))
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), true)
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
      })
    } finally {
      if (origWidth) Object.defineProperty(window, 'innerWidth', origWidth)
    }
  })
})
