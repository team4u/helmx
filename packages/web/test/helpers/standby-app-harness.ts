import * as React from 'react'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import { jsonResponse } from '@helmx/test-kit'
import type { ModelDescriptor } from '../../src/lib/api.js'
import { resetCompletionQueryDebounceMs } from '../../src/conversation/composer-completion-model.js'
import { resetStandbyDrafts, standbyDraftKey } from '../../src/conversation/conversation-stores.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { resetPluginClientCache } from '../../src/lib/plugin-client.js'
import type { ResolvedTarget } from '../../src/lib/types.js'
import { readComposerText, setComposerText, waitForComposerEditor } from './composer-editor-harness.js'
import { flushMicrotasks, mountDomRoot, resetHappyDom, typeIntoControl, waitForCondition, type MountedDomRoot } from './dom-harness.js'
import { stubFetch } from './fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame } from './fixtures.js'
import { hangingEventStream, type SseFrameSender } from './sse-stream.js'
import { makeTestStore, type TestStoreOverrides } from './store.js'

const e = React.createElement
const enc = new TextEncoder()

export interface Gate { promise: Promise<void>; resolve: () => void }
export const makeGate = (): Gate => deferred<void>()
export const summary = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'assistant', cwd: '/tmp', model: 'faux/model', thinkingLevel: '', stateChangeSeq: 1, completionSeq: 0, createdAt: id, updatedAt: id, ...overrides })

export const initialConversations = [summary(1), summary(3, { nodeId: 'remote-1', cwd: '/remote/work' })]
export const DEFAULT_STANDBY_PROFILES = [
  { id: 'assistant', name: '个人助理', starters: [{ label: '打个招呼', prompt: 'say hi' }] },
  { id: 'coder', name: '编码专员' },
  { id: 'singleton', name: '常驻单例', humanSelectable: false },
  { id: 'managed', name: '插件托管角色', managedByPlugin: 'builtin:gone' },
]
export const DEFAULT_MODEL_CATALOG = { models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }], thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'] }, defaultModel: 'faux/glm-4.6' }
const DEFAULT_NODES = [{ id: 'local', name: '本机', online: true }, { id: 'remote-1', name: '远端一', online: true }]

type ModelsCatalogOverride = { models: Array<{ provider: string; modelId: string; available: boolean }>; thinkingLevels: Record<string, string[]>; defaultModel?: string }

const initialState = () => ({
  conversations: [...initialConversations] as ConversationSummary[], nextId: 9,
  createCalls: [] as Array<Record<string, unknown>>, submitCalls: [] as Array<{ id: number; body: Record<string, unknown> }>,
  patchCalls: [] as Array<{ id: number; body: Record<string, unknown> }>, uploadCalls: [] as Array<{ id: number; name: string }>,
  uploadStarted: false, createGate: undefined as Gate | undefined, submitGate: undefined as Gate | undefined,
  uploadGate: undefined as Gate | undefined, assetsGate: undefined as Gate | undefined, actionGate: undefined as Gate | undefined,
  createFailures: 0, submitFailures: 0, inputHandled: false, uploadFailures: 0, profilesFail: false, resetCalls: [] as number[],
  profiles: undefined as Array<Record<string, unknown>> | undefined, skills: [] as Array<Record<string, unknown>>,
  plugins: [] as Array<Record<string, unknown>>, ui: [] as Array<Record<string, unknown>>, actions: [] as Array<Record<string, unknown>>,
  docs: {} as Record<string, unknown>, actionCalls: [] as Array<{ pluginId: string; actionId: string; body: Record<string, unknown> }>,
  actionResponse: undefined as ((p: string, a: string, body: Record<string, unknown>) => unknown) | undefined,
  actionError: undefined as string | undefined, modelsOverride: undefined as ModelsCatalogOverride | undefined,
})

export type StandbyHarnessState = ReturnType<typeof initialState>
export const standbyState: StandbyHarnessState = initialState()
export const eventFrame = (seq: number, event: unknown): Uint8Array => enc.encode(`event: message\ndata: ${JSON.stringify({ seq, event })}\n\n`)

let [eventSeq, sendEvent, restoreFetch, activeMounted, activeStore]: [number, SseFrameSender | undefined, (() => void) | undefined, MountedDomRoot | undefined, HelmxExternalStore | undefined] = [1, undefined, undefined, undefined, undefined]
export const sendStandbySseEvent = (event: unknown): void => { sendEvent?.(eventFrame(++eventSeq, event)) }
const parseBody = (init?: RequestInit): Record<string, unknown> => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
const failJson = (code: string, message: string) => jsonResponse({ error: { code, message } }, 500)

export function installStandbyFetch(): void {
  restoreFetch?.()
  restoreFetch = stubFetch(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const m = (re: RegExp, req = 'POST') => (method === req ? re.exec(url) : null)
    let hit: RegExpExecArray | null
    if (url === '/api/auth/status') return jsonResponse({ configured: true, authenticated: true })
    if (url === '/api/events') {
      return new Response(hangingEventStream((send) => {
        sendEvent = send
        send(enc.encode(makeSnapshotFrame({ bootId: 'test-boot', seq: eventSeq, conversations: standbyState.conversations, plugins: standbyState.plugins as never[], ui: standbyState.ui as never[], nodes: DEFAULT_NODES as never[] })))
      }, { signal: init?.signal, onTeardown: () => { sendEvent = undefined } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (method === 'GET') {
      if (url === '/api/profiles') {
        if (standbyState.assetsGate) await standbyState.assetsGate.promise
        return standbyState.profilesFail ? failJson('internal_error', 'profiles down') : jsonResponse(standbyState.profiles ?? DEFAULT_STANDBY_PROFILES)
      }
      if (url === '/api/skills') return jsonResponse(standbyState.skills)
      if (url === '/api/actions') return jsonResponse(standbyState.actions)
      if (url === '/api/models') return jsonResponse(standbyState.modelsOverride ?? DEFAULT_MODEL_CATALOG)
      if (url === '/api/nodes') return jsonResponse(DEFAULT_NODES)
      if ((hit = m(/^\/api\/plugins\/([^/]+)\/docs\/([^/?]+)$/, 'GET'))) {
        const [pluginId, name] = [decodeURIComponent(hit[1]!), decodeURIComponent(hit[2]!)]
        return jsonResponse({ pluginId, name, value: standbyState.docs[`${pluginId}/${name}`] ?? null })
      }
      if ((hit = m(/^\/api\/conversations\/(\d+)/, 'GET'))) {
        const id = Number(hit[1])
        return jsonResponse({ ...(standbyState.conversations.find((c) => c.id === id) ?? summary(id)), entries: [] })
      }
      return jsonResponse([])
    }
    if ((hit = m(/^\/api\/actions\/([^/]+)\/([^/]+)$/))) {
      const [pluginId, actionId, body] = [decodeURIComponent(hit[1]!), decodeURIComponent(hit[2]!), parseBody(init)]
      standbyState.actionCalls.push({ pluginId, actionId, body })
      if (standbyState.actionGate) await standbyState.actionGate.promise
      if (standbyState.actionError !== undefined) return failJson('action_failed', standbyState.actionError)
      return jsonResponse(standbyState.actionResponse?.(pluginId, actionId, body) ?? { ok: true })
    }
    if (url === '/api/conversations' && method === 'POST') {
      const body = parseBody(init)
      standbyState.createCalls.push(body)
      if (standbyState.createGate) await standbyState.createGate.promise
      if (standbyState.createFailures > 0) { standbyState.createFailures--; return failJson('internal_error', 'create failed') }
      const created = summary(standbyState.nextId++, { profileId: String(body.profileId ?? 'assistant') })
      standbyState.conversations = [created, ...standbyState.conversations]
      sendStandbySseEvent({ type: 'conversation.upsert', conversation: created })
      return jsonResponse(created)
    }
    if ((hit = m(/^\/api\/conversations\/(\d+)\/input$/))) {
      const body = parseBody(init)
      if (standbyState.submitGate) await standbyState.submitGate.promise
      standbyState.submitCalls.push({ id: Number(hit[1]), body })
      if (standbyState.submitFailures > 0) { standbyState.submitFailures--; return failJson('internal_error', 'submit failed') }
      return jsonResponse(standbyState.inputHandled ? { status: 'handled' } : { status: 'accepted', submissionId: 1 })
    }
    if ((hit = m(/^\/api\/conversations\/(\d+)\/artifacts$/))) {
      const [id, name] = [Number(hit[1]), decodeURIComponent(new Headers(init?.headers).get('X-Artifact-Filename') ?? 'attachment.bin')]
      standbyState.uploadStarted = true
      if (standbyState.uploadGate) await standbyState.uploadGate.promise
      standbyState.uploadCalls.push({ id, name })
      if (standbyState.uploadFailures > 0) { standbyState.uploadFailures--; return failJson('internal_error', 'upload failed') }
      return jsonResponse({ id: `art-${standbyState.uploadCalls.length}`, conversationId: id, kind: 'upload', name, path: `artifacts/${id}/${name}`, size: 5, mimeType: 'text/plain', createdAt: 0 })
    }
    if ((hit = m(/^\/api\/conversations\/(\d+)\/reset$/))) {
      const id = Number(hit[1]); standbyState.resetCalls.push(id)
      return jsonResponse(standbyState.conversations.find((c) => c.id === id) ?? summary(1))
    }
    if ((hit = m(/^\/api\/conversations\/(\d+)$/, 'PATCH'))) {
      const [id, body] = [Number(hit[1]), parseBody(init)]
      standbyState.patchCalls.push({ id, body })
      const idx = standbyState.conversations.findIndex((c) => c.id === id)
      const cur = idx >= 0 ? standbyState.conversations[idx]! : summary(id)
      const defModel = standbyState.modelsOverride?.defaultModel ?? DEFAULT_MODEL_CATALOG.defaultModel ?? ''
      const next: ConversationSummary = {
        ...cur,
        ...(typeof body.model === 'string' ? { model: body.model || defModel, modelOverride: body.model || undefined } : {}),
        ...(typeof body.thinkingLevel === 'string' ? { thinkingLevel: body.thinkingLevel, thinkingLevelOverride: body.thinkingLevel || undefined } : {}),
      }
      if (idx >= 0) standbyState.conversations = standbyState.conversations.map((c, i) => (i === idx ? next : c))
      sendStandbySseEvent({ type: 'conversation.upsert', conversation: next })
      return jsonResponse(next)
    }
    return jsonResponse({})
  })
}

export const resetStandbyHarnessState = (): void => { Object.assign(standbyState, initialState()) }
export function resetStandbyHarness(clearPluginCache = false): void {
  activeMounted?.unmount(); activeMounted = undefined
  activeStore?.dispose(); activeStore = undefined
  document.body.innerHTML = ''; window.history.replaceState(null, '', '/')
  restoreFetch?.(); restoreFetch = undefined; sendEvent = undefined; eventSeq = 1
  resetStandbyHarnessState(); resetStandbyDrafts(); resetCompletionQueryDebounceMs()
  if (clearPluginCache) resetPluginClientCache()
  resetHappyDom()
}

const waitForEditors = async (host: HTMLElement) => { for (const el of host.querySelectorAll('.composer-editor-host')) await waitForComposerEditor(el) }

export async function mountStandbyApp(hash: string): Promise<void> {
  const { App } = await import('../../src/App.js')
  window.history.replaceState(null, '', hash)
  installStandbyFetch()
  activeMounted = await mountDomRoot(e(App))
  await waitForCondition(() => document.querySelector('.helmx-shell') !== null && document.querySelector('[data-notice="reconnecting"]') === null && (standbyState.profilesFail || !document.body.textContent?.includes('Loading profile info')))
  await flushMicrotasks()
  await waitForEditors(activeMounted.host)
}

const toModels = (c: ModelsCatalogOverride): ModelDescriptor[] =>
  c.models.map((m) => ({ id: `${m.provider}/${m.modelId}`, provider: m.provider, modelId: m.modelId, available: m.available, thinkingLevels: c.thinkingLevels[`${m.provider}/${m.modelId}`] ?? ['off'] }))

export async function mountStandbyPane(primaryTarget: ResolvedTarget = { kind: 'agent', profileId: 'assistant' }, overrides: TestStoreOverrides = {}): Promise<HelmxExternalStore> {
  const [{ AgentStandbyPane }, { HostStoreProviders }, { useLocationTargets }] = await Promise.all([
    import('../../src/conversation/AgentStandbyPane.js'), import('./host-store.js'), import('../../src/lib/store-context.js'),
  ])
  installStandbyFetch()
  const cat = standbyState.modelsOverride ?? DEFAULT_MODEL_CATALOG
  const store = (activeStore = makeTestStore({
    profiles: (standbyState.profiles ?? DEFAULT_STANDBY_PROFILES) as unknown as Profile[],
    models: toModels(cat), modelDefaults: cat.defaultModel !== undefined ? { defaultModel: cat.defaultModel } : {},
    skills: standbyState.skills as unknown as TestStoreOverrides['skills'], plugins: standbyState.plugins as unknown as TestStoreOverrides['plugins'],
    uiContributions: standbyState.ui as unknown as TestStoreOverrides['uiContributions'], actions: standbyState.actions as unknown as TestStoreOverrides['actions'],
    pluginDocs: { ...standbyState.docs }, nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'remote-1', kind: 'byom', online: true }],
    conversations: standbyState.conversations, primaryTarget, focusedPanel: 'primary', ...overrides,
  }))
  const Host = (): React.ReactNode => {
    const { primaryTarget: primary, rightTarget: right } = useLocationTargets()
    const pane = (t: ResolvedTarget | null, isSplit: boolean) =>
      t?.kind === 'agent'
        ? e('div', { className: isSplit ? 'helmx-right-pane' : undefined, 'data-helmx-panel': isSplit ? 'split' : 'primary' },
          e(AgentStandbyPane, { key: standbyDraftKey({ panel: isSplit ? 'split' : 'primary', ...t }), ...t, ...(isSplit ? { isSplit: true } : {}) }))
        : null
    return e('div', { className: 'helmx-shell' }, pane(primary, false), pane(right, true))
  }
  activeMounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Host)))
  await flushMicrotasks()
  await waitForEditors(activeMounted.host)
  return store
}

export const settle = (): Promise<void> => flushMicrotasks()
export const MAIN_LABEL = 'Type the first message to 个人助理'
export const typeInto = (el: HTMLElement, text: string): void => { if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) typeIntoControl(el, text); else setComposerText(el, text) }
export function textarea(label: string): HTMLTextAreaElement {
  const el = document.querySelector<HTMLTextAreaElement>(`textarea.composer-textarea[aria-label="${label}"]`)
  if (el !== null) return el
  throw new Error(`the input must exist: ${label}`)
}
export const readInputText = (el: HTMLElement): string => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : readComposerText(el))
export const pressEnter = (el: HTMLElement): void => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) }
export function dropFiles(el: HTMLElement, files: File[]): void {
  const ev = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'dataTransfer', { value: { files } })
  el.dispatchEvent(ev)
}
export function clickButton(selector: string, container: ParentNode = document): void {
  const btn = container.querySelector<HTMLButtonElement>(selector)
  if (!btn) throw new Error(`the button must exist: ${selector}`)
  React.act(() => { btn.click() })
}
export const hasNotice = (store: HelmxExternalStore, text: string): boolean => store.getNotices().some((n) => n.title.includes(text) || (n.body ?? '').includes(text))
