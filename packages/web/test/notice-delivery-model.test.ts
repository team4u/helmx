import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { NotificationEvent } from '@helmx/protocol/browser'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  isNoticeTargetCurrentlyViewed,
  planNotificationEventDelivery,
  resolvedTargetMatches,
} from '../src/lib/notice-delivery-model.js'
import { EMPTY_RIGHT_STAGE, type RightStageState } from '../src/lib/right-stage-model.js'
import type { ResolvedTarget } from '../src/lib/types.js'

const WF_TARGET: ResolvedTarget = {
  kind: 'screen',
  pluginId: 'builtin:workflow',
  screenId: 'library',
  params: { run: 'wf_123' },
}

const WF_EVENT: NotificationEvent = {
  type: 'notification',
  level: 'info',
  title: { en: 'Workflow completed: deploy', 'zh-CN': '工作流已完成：deploy' },
  body: { en: 'Released v2.1.0 · 1.4s', 'zh-CN': '已发布 v2.1.0 · 1.4s' },
  view: 'screen:builtin:workflow/library?run=wf_123',
  tag: 'helmx-wf-run-wf_123',
  browser: true,
  suppressWhenViewing: true,
}

const planDelivery = (
  overrides: Partial<Parameters<typeof planNotificationEventDelivery>[0]> = {},
) =>
  planNotificationEventDelivery({
    event: WF_EVENT,
    locale: 'en',
    conversations: [],
    primaryTarget: { kind: 'overview' },
    rightStage: EMPTY_RIGHT_STAGE,
    rightCollapsed: false,
    authenticated: true,
    quietNotifyEnabled: true,
    permission: 'granted',
    sseConnected: true,
    pageActive: false,
    ...overrides,
  })

describe('notice-delivery-model', () => {
  it.each<[Record<string, string>, boolean]>([
    [{ run: 'wf_123' }, true],
    [{ tab: 'runs', run: 'wf_123' }, true],
    [{ tab: 'runs' }, false],
    [{ run: 'wf_other' }, false],
  ])('matches screen targets by subset of required params %j -> %s', (params, expected) => {
    assert.equal(
      resolvedTargetMatches({ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params }, WF_TARGET),
      expected,
    )
  })

  it('respects open vs collapsed right stage when checking whether target is viewed', () => {
    const rightStage: RightStageState = {
      tabs: [WF_TARGET],
      activeKey: 'views:builtin:workflow/library',
      mru: ['views:builtin:workflow/library'],
    }
    const primary: ResolvedTarget = { kind: 'conversation', conversationId: 1 }
    assert.equal(isNoticeTargetCurrentlyViewed(WF_TARGET, primary, rightStage, false), true)
    assert.equal(isNoticeTargetCurrentlyViewed(WF_TARGET, primary, rightStage, true), false)
    assert.equal(isNoticeTargetCurrentlyViewed(WF_TARGET, primary, EMPTY_RIGHT_STAGE, false), false)
  })

  it('resolves LocalizedText per locale, emits in-page toast when viewing elsewhere, and skips browser when pageActive', () => {
    const plan = planDelivery({
      locale: 'zh-CN',
      primaryTarget: { kind: 'conversation', conversationId: 5 },
      pageActive: true,
    })
    assert.deepEqual(plan.toast, {
      type: 'notification',
      level: 'info',
      title: '工作流已完成：deploy',
      body: '已发布 v2.1.0 · 1.4s',
      view: 'screen:builtin:workflow/library?run=wf_123',
      tag: 'helmx-wf-run-wf_123',
    })
    assert.equal(plan.browserNotification, null)
  })

  it('suppresses in-page toast while viewing the target drawer, but still delivers OS notification when page is backgrounded', () => {
    const plan = planDelivery({
      primaryTarget: { ...WF_TARGET, params: { tab: 'runs', run: 'wf_123' } },
      pageActive: false,
    })
    assert.equal(plan.toast, null)
    assert.deepEqual(plan.browserNotification, {
      title: 'Workflow completed: deploy',
      body: 'Released v2.1.0 · 1.4s',
      tag: 'helmx-wf-run-wf_123',
      url: '/#/views/builtin:workflow/library?sp.run=wf_123',
      target: WF_TARGET,
    })
  })

  it('gates browser notification on quietNotifyEnabled and permission', () => {
    const disabled = planDelivery({ quietNotifyEnabled: false })
    assert.ok(disabled.toast !== null)
    assert.equal(disabled.browserNotification, null)
  })

  it('replaces a workflow notification through approval and settlement without affecting another run', () => {
    const store = new HelmxExternalStore(
      { primaryTarget: { kind: 'overview' }, rightFrame: null, activeModal: null },
      { infoNoticeDurationMs: 60_000 },
    )
    const pushEvent = (event: NotificationEvent) => {
      const plan = planDelivery({ event, pageActive: true })
      assert.ok(plan.toast)
      store.pushNotice({ ...plan.toast, source: 'event' })
    }
    const start: NotificationEvent = { ...WF_EVENT, title: 'Workflow started: deploy', body: 'Run wf_123', browser: false }
    try {
      pushEvent(start)
      pushEvent({ ...start, body: 'Run wf_456', view: 'screen:builtin:workflow/library?run=wf_456', tag: 'helmx-wf-run-wf_456' })
      pushEvent({ ...WF_EVENT, level: 'warning', title: 'Workflow awaiting approval: deploy' })
      assert.deepEqual(store.getNotices().map(({ title }) => title), ['Workflow started: deploy', 'Workflow awaiting approval: deploy'])
      pushEvent(WF_EVENT)
      assert.deepEqual(store.getNotices().map(({ title, body }) => [title, body]), [
        ['Workflow started: deploy', 'Run wf_456'], ['Workflow completed: deploy', 'Released v2.1.0 · 1.4s'],
      ])
    } finally {
      store.dispose()
    }
  })

  it('keeps distinct actions and destinations while coalescing exact repeated feedback', () => {
    const store = new HelmxExternalStore({ primaryTarget: { kind: 'overview' }, rightFrame: null, activeModal: null })
    try {
      const feedback = { type: 'notification', level: 'info', title: 'Copied' } as const
      store.pushNotice(feedback)
      store.pushNotice(feedback)
      store.pushNotice({ ...feedback, source: 'event' })
      for (const entryId of [1, 2]) {
        store.pushNotice({ ...feedback, title: 'View entry', tag: 'entry', target: { kind: 'conversation', conversationId: 10, entryId } })
      }
      assert.equal(store.getNotices().length, 4)
      assert.deepEqual(store.getNotices().map((notice) => notice.target), [undefined, undefined,
        { kind: 'conversation', conversationId: 10, entryId: 1 }, { kind: 'conversation', conversationId: 10, entryId: 2 }])
    } finally {
      store.dispose()
    }
  })
})
