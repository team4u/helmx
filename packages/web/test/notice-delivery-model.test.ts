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

describe('notice-delivery-model', () => {
  it('matches screen targets by subset of required params (suppressing across tab variations)', () => {
    const target: ResolvedTarget = {
      kind: 'screen',
      pluginId: 'builtin:workflow',
      screenId: 'library',
      params: { run: 'wf_123' },
    }
    assert.equal(
      resolvedTargetMatches(
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { run: 'wf_123' } },
        target,
      ),
      true,
    )
    assert.equal(
      resolvedTargetMatches(
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'wf_123' } },
        target,
      ),
      true,
    )
    assert.equal(
      resolvedTargetMatches(
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs' } },
        target,
      ),
      false,
    )
    assert.equal(
      resolvedTargetMatches(
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { run: 'wf_other' } },
        target,
      ),
      false,
    )
  })

  it('respects open vs collapsed right stage when checking whether target is viewed', () => {
    const target: ResolvedTarget = {
      kind: 'screen',
      pluginId: 'builtin:workflow',
      screenId: 'library',
      params: { run: 'wf_123' },
    }
    const rightStage: RightStageState = {
      tabs: [target],
      activeKey: 'views:builtin:workflow/library',
      mru: ['views:builtin:workflow/library'],
    }
    const primary: ResolvedTarget = { kind: 'conversation', conversationId: 1 }

    assert.equal(isNoticeTargetCurrentlyViewed(target, primary, rightStage, false), true)
    assert.equal(isNoticeTargetCurrentlyViewed(target, primary, rightStage, true), false)
    assert.equal(isNoticeTargetCurrentlyViewed(target, primary, EMPTY_RIGHT_STAGE, false), false)
  })

  it('resolves LocalizedText per locale, emits in-page toast when viewing elsewhere, and skips browser when pageActive', () => {
    const plan = planNotificationEventDelivery({
      event: WF_EVENT,
      locale: 'zh-CN',
      conversations: [],
      primaryTarget: { kind: 'conversation', conversationId: 5 },
      rightStage: EMPTY_RIGHT_STAGE,
      rightCollapsed: false,
      authenticated: true,
      quietNotifyEnabled: true,
      permission: 'granted',
      sseConnected: true,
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
    const viewedPrimary: ResolvedTarget = {
      kind: 'screen',
      pluginId: 'builtin:workflow',
      screenId: 'library',
      params: { tab: 'runs', run: 'wf_123' },
    }
    const plan = planNotificationEventDelivery({
      event: WF_EVENT,
      locale: 'en',
      conversations: [],
      primaryTarget: viewedPrimary,
      rightStage: EMPTY_RIGHT_STAGE,
      rightCollapsed: false,
      authenticated: true,
      quietNotifyEnabled: true,
      permission: 'granted',
      sseConnected: true,
      pageActive: false,
    })

    assert.equal(plan.toast, null)
    assert.deepEqual(plan.browserNotification, {
      title: 'Workflow completed: deploy',
      body: 'Released v2.1.0 · 1.4s',
      tag: 'helmx-wf-run-wf_123',
      url: '/#/views/builtin:workflow/library?sp.run=wf_123',
      target: {
        kind: 'screen',
        pluginId: 'builtin:workflow',
        screenId: 'library',
        params: { run: 'wf_123' },
      },
    })
  })

  it('gates browser notification on quietNotifyEnabled and permission', () => {
    const disabled = planNotificationEventDelivery({
      event: WF_EVENT,
      locale: 'en',
      conversations: [],
      primaryTarget: { kind: 'overview' },
      rightStage: EMPTY_RIGHT_STAGE,
      rightCollapsed: false,
      authenticated: true,
      quietNotifyEnabled: false,
      permission: 'granted',
      sseConnected: true,
      pageActive: false,
    })
    assert.ok(disabled.toast !== null)
    assert.equal(disabled.browserNotification, null)
  })

  it('HelmxExternalStore.pushNotice deduplicates notices sharing the same tag', () => {
    const store = new HelmxExternalStore(
      { primaryTarget: { kind: 'overview' }, rightFrame: null, activeModal: null },
      { infoNoticeDurationMs: 60_000 },
    )
    try {
      store.pushNotice({
        type: 'notification',
        level: 'info',
        title: 'Started deploy',
        view: 'screen:builtin:workflow/library?run=wf_123',
        tag: 'helmx-wf-run-wf_123',
      })
      store.pushNotice({
        type: 'notification',
        level: 'info',
        title: 'Workflow completed: deploy',
        body: 'Released v2.1.0 · 1.4s',
        view: 'screen:builtin:workflow/library?run=wf_123',
        tag: 'helmx-wf-run-wf_123',
      })
      const notices = store.getNotices()
      assert.equal(notices.length, 1)
      assert.equal(notices[0]?.title, 'Workflow completed: deploy')
      assert.equal(notices[0]?.body, 'Released v2.1.0 · 1.4s')
    } finally {
      store.dispose()
    }
  })
})
