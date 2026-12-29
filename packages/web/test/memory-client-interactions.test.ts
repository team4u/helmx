import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginClientContext as ClientContext, ProfileDetailSlotProps, ToolDetailProps } from '@helmx/protocol'
import * as HelmxPluginClient from '@helmx/plugin-client'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mustQuery, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makePlugin, makeSpyHost } from './helpers/fixtures.js'
import { createBuiltinHostHarness, loadBuiltinExports } from './helpers/builtin-clients.js'

ensureHappyDom()
const e = React.createElement
const { ProfileMemorySection: MemorySection, ProjectMemorySection, MemoryUpdateDetail } = await loadBuiltinExports<{
  MemoryUpdateDetail: React.ComponentType<ToolDetailProps>
  ProfileMemorySection: React.ComponentType<ProfileDetailSlotProps>
  ProjectMemorySection: React.ComponentType<{ projectId: string; disabled?: boolean }>
}>('builtin:memory', { ProfileMemorySection: 'index.tsx', ProjectMemorySection: 'index.tsx', MemoryUpdateDetail: 'MemoryUpdateDetail.tsx' })

interface MemoryResult { profileId: string; enabled: boolean; content: string; initialized: boolean }
interface DreamStatus {
  config: { enabled: boolean; hour: number; timezone: string }
  nextRunAt?: number
  running: string[]
  profiles: Array<{ profileId: string; candidateCount: number; memoryChars: number | null; lastRun?: { lastRunAt?: number; ran: boolean; applied?: boolean; conflict?: boolean; reason?: string; error?: string } }>
}

const memory = (profileId: string, content: string, enabled = true): MemoryResult => ({ profileId, content, enabled, initialized: true })
const dreamStatus = (profileId: string, extra: Partial<DreamStatus> = {}): DreamStatus => ({
  config: { enabled: true, hour: 3, timezone: 'UTC' }, nextRunAt: 1_900_000_000_000, running: [],
  profiles: [{ profileId, candidateCount: 2, memoryChars: 20 }], ...extra,
})
const makeCtx = (callAction: ClientContext['callAction'], locale: ClientContext['locale'] = 'en') =>
  makeSpyHost({ pluginId: 'builtin:memory', theme: 'dark', locale, callAction })

async function withMemory<T>(
  callAction: ClientContext['callAction'],
  fn: (ui: { host: HTMLElement; calls: (action: string) => Record<string, unknown>[]; render: (id: string, nextCtx?: ClientContext) => Promise<void>; notifications: Array<{ message: string; tone?: string }> }) => Promise<T> | T,
  locale: ClientContext['locale'] = 'en',
  scope: 'profile' | 'project' = 'profile',
): Promise<T> {
  const spy = makeCtx(callAction, locale)
  let activeCtx: ClientContext = spy
  const wrap = (id: string, ctx = activeCtx) =>
    e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, scope === 'project'
      ? e(ProjectMemorySection, { projectId: id })
      : e(MemorySection, { profileId: id, isNew: false, disabled: false }))
  const calls = (action: string) => spy.actionCalls.filter(c => c.actionId === action).map(c => c.input as Record<string, unknown>)
  return withMountedRoot(wrap('a'), ({ host, rerender }) =>
    fn({ host, calls, notifications: spy.notifyCalls, render: (id, nextCtx = activeCtx) => { activeCtx = nextCtx; return rerender(wrap(id, nextCtx)) } }),
  )
}

function profileActions(handlers: Record<string, (profileId: string) => unknown>): ClientContext['callAction'] {
  return async (name, input) => {
    const id = String((input as { profileId: string }).profileId)
    const handler = handlers[name]
    if (handler) return handler(id)
    if (name === 'get') return memory(id, '原文')
    return name === 'dream_status' ? dreamStatus(id) : {}
  }
}

const dreamOk = (profileId: string) => ({ profileId, ran: true, applied: true, conflict: false, candidateCount: 2, consumed: 2 })

async function waitForWysiwyg(host: HTMLElement, label = 'Long-term memory'): Promise<HTMLElement> {
  await waitForCondition(() => host.querySelector(`.helmx-md-prosemirror[aria-label="${label}"]`) !== null)
  return mustQuery<HTMLElement>(host, `.helmx-md-prosemirror[aria-label="${label}"]`)
}

async function ensureSourceTextarea(host: HTMLElement, label = 'Long-term memory'): Promise<HTMLTextAreaElement> {
  const existing = host.querySelector<HTMLTextAreaElement>(`textarea.helmx-md-source-textarea[aria-label="${label}"]`)
  if (existing) return existing
  const roots = [...host.querySelectorAll<HTMLElement>('.helmx-md-root')]
  const targetRoot = roots.find((n) => n.querySelector(`[aria-label="${label}"]`) !== null) ?? (roots.length === 1 ? roots[0] : undefined)
  assert.ok(targetRoot, host.textContent ?? `应有记忆编辑器 (${label})`)
  const sourceBtn = buttonByText(mustQuery(targetRoot, '.helmx-md-toolbar-mode'), 'Source')
  await act(async () => { sourceBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); sourceBtn.click() })
  return mustQuery<HTMLTextAreaElement>(host, `textarea.helmx-md-source-textarea[aria-label="${label}"]`)
}

const editorValue = async (host: HTMLElement, label = 'Long-term memory') => (await ensureSourceTextarea(host, label)).value
const saveButton = (host: HTMLElement) => buttonByText(host, /Save memory|Saving…/)
const dreamRunButton = (host: HTMLElement) => buttonByText(host, /Organize now|Organizing…/)
const typeText = async (host: HTMLElement, value: string, label = 'Long-term memory') => actType(await ensureSourceTextarea(host, label), value)
const save = async (host: HTMLElement) => { assert.equal(saveButton(host).disabled, false); await actClick(saveButton(host)) }

async function selectTarget(host: HTMLElement, label: string) {
  await actClick(mustQuery(host, 'button[role="combobox"][aria-label="Memory target"]'))
  await actClick([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(label)))
}

const toggleProjectMemory = (host: HTMLElement) => actClick(mustQuery(host, '.memory-project button[aria-expanded]'))
const projectStatus = (projectId: string, autoEnabled = true, change?: { before: string; after: string; at: number; truncated?: boolean }, globalEnabled = true) => ({
  projectId, globalEnabled, config: { enabled: globalEnabled && autoEnabled, hour: 8, timezone: 'Asia/Shanghai' }, running: [],
  nextRunAt: globalEnabled && autoEnabled ? 1_900_000_000_000 : undefined,
  projects: [{ projectId, autoEnabled, candidateCount: 3, topicCount: 1, memoryChars: 7, lastChange: change && { truncated: false, ...change } }],
})
const projectMemory = (projectId: string, content: string, enabled = true) => ({ projectId, content, enabled, initialized: true, topics: [] })

describe('memory-client-interactions', () => {
  test('记忆详情展示本次写入的位置和结果，关闭详情后跳转到项目设置的记忆区', async () => {
    const h = createBuiltinHostHarness({
      pluginId: 'builtin:memory', locale: 'zh-CN', plugins: [makePlugin({ id: 'builtin:projects', enabled: true })],
    })
    let closed = false
    const props: ToolDetailProps = {
      conversationId: 1, callId: 'update', toolName: 'update_memory', status: 'done',
      presentationMeta: { projectId: 'p1', target: 'deploy', changed: true },
      input: { text: 'PRIVATE_BODY', description: 'PRIVATE_DESCRIPTION' }, result: 'PRIVATE_OUTPUT',
      onClose: () => { assert.deepEqual(h.logs.screens, []); closed = true },
    }
    await h.withMount(e(MemoryUpdateDetail, props), async ({ container, rerender }) => {
      const text = container.textContent ?? ''
      for (const part of ['项目', 'p1', 'memory/deploy.md', '已更新']) assert.ok(text.includes(part), part)
      assert.doesNotMatch(text, /PRIVATE/)
      await rerender(e(MemoryUpdateDetail, { ...props, status: 'error' }))
      assert.match(container.textContent ?? '', /更新失败/)
      assert.ok(!container.querySelector('button'))
      await rerender(e(MemoryUpdateDetail, { ...props, presentationMeta: { profileId: 'alice', target: 'MEMORY.md', changed: false } }))
      assert.match(container.textContent ?? '', /未变化.*角色.*alice.*MEMORY.md/)
      assert.ok(!container.querySelector('button'))
      await rerender(e(MemoryUpdateDetail, props))
      await actClick(buttonByText(container, '查看项目记忆'))
      assert.ok(closed)
      assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?projectId=p1&section=memory'])
    })
    const disabled = createBuiltinHostHarness({
      pluginId: 'builtin:memory', plugins: [makePlugin({ id: 'builtin:projects', enabled: false })],
    })
    await disabled.withMount(e(MemoryUpdateDetail, { ...props, input: { mode: 'delete' } }), ({ container }) => {
      assert.match(container.textContent ?? '', /Deleted.*Project.*p1/)
      assert.ok(!container.querySelector('button'))
    })
  })

  test('A 保存的 set 未完成时切 B：旧成功不会再 get A，也不会把 A 草稿写 B', async () => {
    const setA = deferred<unknown>()
    await withMemory(profileActions({
      set: id => id === 'a' ? setA.promise : {}, get: id => memory(id, id === 'a' ? 'A 原文' : 'B 原文'),
    }), async (ui) => {
      await typeText(ui.host, 'A 修改')
      await save(ui.host)
      await ui.render('b')
      await typeText(ui.host, 'B 修改')
      await act(async () => setA.resolve({ updated: true }))
      assert.equal(await editorValue(ui.host), 'B 修改')
      assert.ok(ui.host.querySelector('[role="alert"]') === null)
      assert.equal(ui.calls('get').filter(c => c.profileId === 'a').length, 1)
      assert.deepEqual(ui.notifications, [])
      await save(ui.host)
      assert.equal(ui.calls('set').find(c => c.profileId === 'b')?.text, 'B 修改')
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Long-term memory saved.')
      assert.deepEqual(ui.notifications, [])
    })
  })

  test('A 保存后 get A 在途时切 B：旧内容与 finally 不覆盖 B 的加载请求', async () => {
    const [refreshA, loadB] = [deferred<MemoryResult>(), deferred<MemoryResult>()]
    let getsA = 0
    await withMemory(profileActions({ get: id => id === 'b' ? loadB.promise : ++getsA === 1 ? memory('a', 'A 原文') : refreshA.promise }), async (ui) => {
      await typeText(ui.host, 'A 修改')
      await save(ui.host)
      await ui.render('b')
      assert.ok(/Loading memory/.test(ui.host.textContent!) && ui.host.querySelector('.loading-state[role="status"]'))
      await act(async () => refreshA.resolve(memory('a', 'A 保存结果')))
      assert.ok(/Loading memory/.test(ui.host.textContent!) && !ui.host.querySelector('textarea') && !ui.host.querySelector('.helmx-md-root'))
      await act(async () => loadB.resolve(memory('b', 'B 结果')))
      assert.equal(await editorValue(ui.host), 'B 结果')
      assert.equal(ui.host.querySelectorAll('.helmx-card.helmx-card-subtle').length, 2)
    })
  })

  test('A toggle 中切 B & configure 开启后 get 失败：不污染新 Profile、不伪装关闭', async () => {
    const [configureA, loadB] = [deferred<unknown>(), deferred<MemoryResult>()]
    await withMemory(profileActions({ configure: () => configureA.promise, get: id => id === 'a' ? memory(id, 'A 原文') : loadB.promise }), async (ui) => {
      await actClick(mustQuery(ui.host, '[role="switch"]'))
      await ui.render('b')
      await act(async () => configureA.resolve({ profileId: 'a', enabled: false }))
      assert.ok(/Loading memory/.test(ui.host.textContent!) && ui.calls('get').filter(c => c.profileId === 'a').length === 1)
      await act(async () => loadB.resolve(memory('b', 'B 原文')))
      assert.equal(await editorValue(ui.host), 'B 原文')
      assert.equal(ui.host.querySelector('[role="switch"]')?.getAttribute('aria-checked'), 'true')
    })

    let getCount = 0
    await withMemory(async (name) => {
      if (name === 'get') { if (++getCount === 1) return memory('a', 'A 原文', false); throw new Error('开启后读取失败') }
      return name === 'dream_status' ? dreamStatus('a') : { profileId: 'a', enabled: true }
    }, async (ui) => {
      assert.match(ui.host.textContent!, /Long-term memory is disabled for this profile/)
      await actClick(mustQuery(ui.host, '[role="switch"]'))
      assert.match(ui.host.textContent!, /开启后读取失败|Cannot read the memory state/)
      assert.doesNotMatch(ui.host.textContent!, /Long-term memory is disabled for this profile/)
      assert.ok(ui.host.querySelector('[role="switch"]') === null)
    })
  })

  test('晚失败、卸载失效与 get 失败未知态均不污染当前视图', async () => {
    const configureA = deferred<unknown>()
    await withMemory(profileActions({ configure: () => configureA.promise, get: id => memory(id, `${id} 原文`) }), async (ui) => {
      await actClick(mustQuery(ui.host, '[role="switch"]'))
      await ui.render('b')
      await act(async () => configureA.reject(new Error('A toggle 晚失败')))
      assert.equal(await editorValue(ui.host), 'b 原文')
      assert.ok(!ui.host.querySelector('[role="alert"]') && !mustQuery<HTMLButtonElement>(ui.host, '[role="switch"]').disabled)
    })

    const setA = deferred<unknown>()
    const calls: string[] = []
    await withMemory(async name => {
      calls.push(name)
      return name === 'dream_status' ? dreamStatus('a') : name === 'set' ? setA.promise : memory('a', 'A 原文')
    }, async ({ host }) => {
      await typeText(host, 'A 提交')
      await save(host)
    })
    await act(async () => setA.resolve({ updated: true }))
    assert.deepEqual(calls, ['get', 'dream_status', 'set'])

    const [saveA, loadB] = [deferred<unknown>(), deferred<MemoryResult>()]
    await withMemory(profileActions({ set: () => saveA.promise, get: id => id === 'a' ? memory(id, 'A 原文') : loadB.promise }), async (ui) => {
      await typeText(ui.host, 'A 修改')
      await save(ui.host)
      await ui.render('b')
      await act(async () => saveA.reject(new Error('A 晚到失败')))
      assert.match(ui.host.textContent!, /Loading memory/)
      assert.doesNotMatch(ui.host.textContent!, /A 晚到失败|Long-term memory is disabled for this profile/)
      await act(async () => loadB.reject(new Error('B 加载失败')))
      assert.match(ui.host.textContent!, /B 加载失败|Cannot read the memory state/)
      assert.ok(!/Long-term memory is disabled for this profile/.test(ui.host.textContent!) && !ui.host.querySelector('[role="switch"]'))
    })

    const pending = deferred<MemoryResult>()
    const unmounted = await withMemory(async () => pending.promise, ({ host }) => host)
    await act(async () => pending.reject(new Error('卸载后的失败')))
    assert.equal(document.body.contains(unmounted), false)
  })

  test('保存期间续打保留 & 宿主 ctx 重建不重置草稿', async () => {
    const fresh = deferred<MemoryResult>()
    let gets = 0
    await withMemory(profileActions({ get: () => ++gets === 1 ? memory('a', '原文') : fresh.promise }), async (ui) => {
      await typeText(ui.host, '提交文本')
      await save(ui.host)
      await typeText(ui.host, '提交文本 + 后续输入')
      await act(async () => fresh.resolve(memory('a', '提交文本')))
      assert.equal(ui.calls('set')[0]?.text, '提交文本')
      assert.equal(await editorValue(ui.host), '提交文本 + 后续输入')
      assert.equal(saveButton(ui.host).disabled, false)
    })

    const [firstCalls, nextCalls]: [string[], string[]] = [[], []]
    await withMemory(async (name) => {
      firstCalls.push(name)
      return name === 'dream_status' ? dreamStatus('a') : memory('a', 'A 原文')
    }, async (ui) => {
      await typeText(ui.host, '未保存草稿')
      await ui.render('a', makeCtx(async (name) => { nextCalls.push(name); return name === 'get' ? memory('a', '未保存草稿') : {} }))
      assert.equal(await editorValue(ui.host), '未保存草稿')
      assert.deepEqual([firstCalls, nextCalls], [['get', 'dream_status'], []])
      await save(ui.host)
      assert.deepEqual(nextCalls, ['set', 'get'])
    })
  })

  test('dream 整理：干净刷新、脏草稿保留警示、dream_status 失败恢复、Profile 切换防串台、诊断截断与畸形载荷', async () => {
    for (const scenario of ['clean', 'dirty', 'status error']) {
      let gets = 0
      let statusFails = scenario === 'status error'
      await withMemory(profileActions({
        get: id => memory(id, ++gets === 1 ? '原文' : '原文\n- 整理新增行'),
        dream: dreamOk,
        dream_status: id => {
          if (statusFails) throw new Error('boom: dream_status 503')
          return dreamStatus(id)
        },
      }), async ({ host, calls, notifications }) => {
        const dirty = scenario === 'dirty'
        if (dirty) {
          await typeText(host, '我的未保存修改')
          assert.match(host.textContent!, /Unsaved changes/)
        }
        if (statusFails) {
          assert.match(host.textContent!, /Dream status unavailable; manual organizing still works/)
          assert.match(host.textContent!, /boom: dream_status 503/)
          assert.ok(!dreamRunButton(host).disabled)
          statusFails = false
        }
        await actClick(dreamRunButton(host))
        assert.deepEqual(notifications, [])
        assert.equal(await editorValue(host), dirty ? '我的未保存修改' : '原文\n- 整理新增行', scenario)
        assert.equal(saveButton(host).disabled, !dirty)
        assert.equal(/Unsaved changes/.test(host.textContent!), dirty)
        if (dirty) {
          assert.match(host.querySelector('.callout-warn [role="status"]')?.textContent ?? '', /Dream applied \(2 candidates merged\).*Unsaved edits in the editor were kept/)
        } else {
          assert.ok(!host.querySelector('.memory-dream-notice') && calls('dream_status').length >= 2)
          assert.equal(host.querySelector('.callout-ok [role="status"]')?.textContent, 'Dream applied (2 candidates merged).')
          assert.match(host.textContent!, /daily 03:00/)
        }
      })
    }

    const [lateGet, lateStatus] = [deferred<unknown>(), deferred<unknown>()]
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (id === 'a') return name === 'get' ? lateGet.promise : lateStatus.promise
      return name === 'get' ? memory('b', 'B 原文') : dreamStatus('b', { config: { enabled: false, hour: 5, timezone: 'Asia/Shanghai' } })
    }, async (ui) => {
      await ui.render('b')
      assert.equal(await editorValue(ui.host), 'B 原文')
      assert.match(ui.host.textContent!, /paused/)
      await act(async () => { lateGet.resolve(memory('a', '迟到的 A 正文')); lateStatus.resolve(dreamStatus('a')) })
      assert.equal(await editorValue(ui.host), 'B 原文')
      assert.ok(/paused/.test(ui.host.textContent!) && !/daily 03:00/.test(ui.host.textContent!))
    })

    const lastRunAt = 1_899_999_000_000
    await withMemory(profileActions({
      dream_status: id => dreamStatus(id, { profiles: [{ profileId: id, candidateCount: 4, memoryChars: 20,
        lastRun: { lastRunAt, ran: true, applied: false, error: `dream_model_failed: ${'x'.repeat(300)}` },
      }] }),
    }), (ui) => {
      assert.ok(ui.host.textContent!.includes(new Date(lastRunAt).toLocaleString('en')) && ui.host.textContent!.includes(`next run ${new Date(1_900_000_000_000).toLocaleString('en')}`))
      assert.match(ui.host.textContent!, /last run .*: failed/)
      const diag = mustQuery(ui.host, '.memory-dream-diag').textContent ?? ''
      assert.ok(diag.startsWith('last error: dream_model_failed: xxx') && diag.length <= 'last error: '.length + 161)
    })

    await withMemory(profileActions({ dream_status: () => ({}), dream: dreamOk }), async (ui) => {
      assert.equal(await editorValue(ui.host), '原文')
      assert.ok(/Dream status response is malformed/.test(ui.host.textContent!) && /Dream status unavailable; manual organizing still works/.test(ui.host.textContent!) && !dreamRunButton(ui.host).disabled && ui.host.querySelector('[role="switch"]'))
    })
  })

  test('dream 与 Save 双向互斥、整理后正文刷新失败重试、自动开关就地反馈', async () => {
    const dreamGate = deferred<unknown>()
    await withMemory(profileActions({ dream: () => dreamGate.promise }), async (ui) => {
      await actClick(dreamRunButton(ui.host))
      assert.match(ui.host.textContent!, /Organizing…/)
      await typeText(ui.host, '运行期间的新草稿')
      const sw = mustQuery<HTMLButtonElement>(ui.host, '[role="switch"]')
      assert.ok(saveButton(ui.host).disabled && sw.disabled)
      await act(async () => dreamGate.resolve({ profileId: 'a', ran: true, applied: true, candidateCount: 2, consumed: 2 }))
      assert.equal(await editorValue(ui.host), '运行期间的新草稿')
      assert.ok(!saveButton(ui.host).disabled && !sw.disabled)
    })

    const setGate = deferred<unknown>()
    await withMemory(profileActions({ set: () => setGate.promise }), async (ui) => {
      await typeText(ui.host, '待保存草稿')
      await actClick(saveButton(ui.host))
      assert.equal(dreamRunButton(ui.host).disabled, true)
      await act(async () => setGate.resolve({ ok: true }))
      assert.equal(dreamRunButton(ui.host).disabled, false)
    })

    let gets = 0
    await withMemory(profileActions({
      dream: dreamOk,
      get: id => {
        if (++gets === 2) throw new Error('刷新读取失败')
        return memory(id, gets === 1 ? '原文' : '原文\n- 整理新增行')
      },
    }), async (ui) => {
      await actClick(dreamRunButton(ui.host))
      assert.equal(await editorValue(ui.host), '原文')
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Dream applied (2 candidates merged).')
      assert.deepEqual(ui.notifications, [])
      assert.ok(ui.host.querySelector('[role="alert"].memory-dream-refresh-error') && /failed to reload it; the editor still shows the previous version/.test(ui.host.textContent!))
      await actClick(buttonByText(ui.host, /^Retry$/))
      assert.equal(await editorValue(ui.host), '原文\n- 整理新增行')
      assert.ok(!ui.host.querySelector('[role="alert"].memory-dream-refresh-error') && /\/ 4000 chars/.test(ui.host.textContent!))
    })

    let autoEnabled = true
    await withMemory(async (name, input) => {
      const id = String((input as { profileId?: string }).profileId ?? 'a')
      if (name === 'get') return memory(id, '原文')
      if (name === 'dream_status') return dreamStatus(id, { config: { enabled: autoEnabled, hour: 3, timezone: 'UTC' } })
      if (name === 'dream_configure') { autoEnabled = Boolean((input as { enabled?: boolean }).enabled); return { enabled: autoEnabled } }
      return {}
    }, async (ui) => {
      await actClick(buttonByText(ui.host, /^Pause auto$/))
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Daily auto-organize paused.')
      await actClick(buttonByText(ui.host, /^Resume auto$/))
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Daily auto-organize resumed.')
      assert.deepEqual(ui.calls('dream_configure'), [{ enabled: false }, { enabled: true }])
      assert.deepEqual(ui.notifications, [])
    })
  })

  test('分层主题记忆：切换目标保持各自未保存草稿、新建主题与 ConfirmDialog 删除主题', async () => {
    const topicsStore = new Map<string, { description: string; content: string }>([['ports', { description: 'Service ports', content: '# Ports\n- Hub 3202' }]])
    let coreText = '# Core\n- Base'
    await withMemory(async (name, input) => {
      const p = input as { profileId: string; topic?: string; description?: string; text?: string }
      const topicList = [...topicsStore.entries()].map(([topic, v]) => ({ topic, description: v.description, chars: v.content.length, updatedAt: 1000 }))
      if (name === 'get') {
        if (p.topic) {
          const hit = topicsStore.get(p.topic)
          if (!hit) throw new Error(`missing topic ${p.topic}`)
          return { profileId: p.profileId, enabled: true, initialized: true, content: hit.content, topic: p.topic, description: hit.description, topics: topicList }
        }
        return { profileId: p.profileId, enabled: true, initialized: true, content: coreText, topics: topicList }
      }
      if (name === 'set') {
        if (p.topic) {
          topicsStore.set(p.topic, { description: p.description ?? topicsStore.get(p.topic)?.description ?? '', content: p.text ?? '' })
          return { profileId: p.profileId, updated: true, length: (p.text ?? '').length, topic: p.topic, description: p.description ?? '' }
        }
        coreText = p.text ?? ''
        return { profileId: p.profileId, updated: true, length: coreText.length }
      }
      if (name === 'delete' && p.topic) { topicsStore.delete(p.topic); return { profileId: p.profileId, deleted: true, topic: p.topic } }
      return name === 'dream_status' ? dreamStatus(p.profileId) : {}
    }, async (ui) => {
      assert.match((await waitForWysiwyg(ui.host, 'Long-term memory')).textContent ?? '', /Base/)
      await typeText(ui.host, '# Core\n- Unsaved core draft')
      assert.equal(await editorValue(ui.host), '# Core\n- Unsaved core draft')

      await selectTarget(ui.host, 'memory/ports.md')
      assert.match((await waitForWysiwyg(ui.host, 'Topic memory')).textContent ?? '', /Hub 3202/)
      const topicTa = await ensureSourceTextarea(ui.host, 'Topic memory')
      assert.ok(topicTa.value === '# Ports\n- Hub 3202' && /\/ 8000 chars/.test(ui.host.textContent!))

      const summary = mustQuery<HTMLInputElement>(ui.host, 'input[aria-label="Summary (shown in topic index)"]')
      await actType(summary, 'New summary')
      await actKey(summary, 'Enter', { ctrlKey: true })
      assert.equal(topicsStore.get('ports')?.description, 'New summary')
      await actType(topicTa, '# Ports\n- Hub 3202\n- Web 3201')
      await selectTarget(ui.host, 'MEMORY.md')
      assert.equal(await editorValue(ui.host), '# Core\n- Unsaved core draft')

      await actClick(buttonByText(ui.host, 'New topic'))
      await actType(mustQuery<HTMLInputElement>(ui.host, 'input[aria-label="Topic slug"]'), 'ci-rules')
      await actType(mustQuery<HTMLInputElement>(ui.host, 'input[aria-label="Summary (shown in topic index)"]'), 'CI commands')
      await actType(await ensureSourceTextarea(ui.host, 'Topic memory'), '# CI\n- Run pnpm verify')
      await actClick(buttonByText(ui.host, /^Create$/))
      assert.ok(topicsStore.has('ci-rules') && await editorValue(ui.host, 'Topic memory') === '# CI\n- Run pnpm verify')

      await actClick(buttonByText(ui.host, /^Delete$/))
      const dialog = mustQuery(document, '[role="alertdialog"]')
      await actClick(buttonByText(dialog, /^Delete$/))
      assert.ok(!topicsStore.has('ci-rules') && await editorValue(ui.host) === '# Core\n- Unsaved core draft')
      await actClick(buttonByText(ui.host, /^Cancel$/))
      await actClick(buttonByText(mustQuery(document, '[role="alertdialog"]'), /^Discard$/))
      assert.ok(saveButton(ui.host).disabled)
      assert.match(await editorValue(ui.host), /Base/)
      await selectTarget(ui.host, 'memory/ports.md')
      assert.match(await editorValue(ui.host, 'Topic memory'), /Web 3201/)
    })
  })

  test('dream agent_turn_model_unsupported 中英文提示、手动触发警告与显隐边界条件', async () => {
    const lastRunAt = 1_899_999_000_000
    const unsupportedAction: ClientContext['callAction'] = async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (name === 'get') return memory(id, '原文')
      if (name === 'dream_status') return dreamStatus(id, { profiles: [{ profileId: id, candidateCount: 3, memoryChars: 20, lastRun: { lastRunAt, ran: false, reason: 'agent_turn_model_unsupported' } }] })
      return name === 'dream' ? { profileId: id, ran: false, reason: 'agent_turn_model_unsupported' } : {}
    }

    for (const [locale, pats] of [
      ['en', [/Dream skipped: ACP model unsupported/, /external ACP \(agent_turn\) model/, /builtin:memory/, /dreamModel/, /last run .*: skipped \(external ACP model unsupported\)/]],
      ['zh-CN', [/已跳过自动整理：ACP 模型不支持/, /外部 ACP（agent_turn）模型/, /builtin:memory/, /dreamModel/, /上次整理 .*: 跳过 \(外部 ACP 模型不支持\)/]],
    ] as const) {
      await withMemory(unsupportedAction, async (ui) => {
        const notice = mustQuery(ui.host, '.callout.callout-warn .memory-dream-unsupported-notice[role="status"]')
        const fullText = `${notice.closest('.callout')?.textContent ?? ''}\n${ui.host.textContent ?? ''}`
        for (const re of pats) assert.match(fullText, re)
        if (locale === 'en') {
          assert.doesNotMatch(ui.host.textContent ?? '', /agent_turn_model_unsupported/)
          await actClick(dreamRunButton(ui.host))
          assert.match(ui.host.querySelector('.callout-warn [role="status"]')?.textContent ?? '', /builtin:memory.*dreamModel/)
          assert.deepEqual(ui.notifications, [])
        }
      }, locale)
    }

    const dreamGate = deferred<unknown>()
    let currentStatus: DreamStatus = dreamStatus('a', { profiles: [{ profileId: 'a', candidateCount: 1, memoryChars: 20 }] })
    await withMemory(profileActions({ dream_status: () => currentStatus, dream: () => dreamGate.promise }), async (ui) => {
      assert.ok(ui.host.querySelector('.memory-dream-unsupported-notice') === null)
      for (const [id, st] of [
        ['b', dreamStatus('b', { profiles: [{ profileId: 'b', candidateCount: 0, memoryChars: 20, lastRun: { lastRunAt, ran: true, applied: true } }] })],
        ['c', dreamStatus('c', { profiles: [{ profileId: 'c', candidateCount: 0, memoryChars: 20, lastRun: { lastRunAt, ran: false, reason: 'no_candidates' } }] })],
        ['d', dreamStatus('d', { running: ['d'], profiles: [{ profileId: 'd', candidateCount: 2, memoryChars: 20, lastRun: { lastRunAt, ran: false, reason: 'agent_turn_model_unsupported' } }] })],
      ] as const) {
        currentStatus = st
        await ui.render(id)
        assert.ok(ui.host.querySelector('.memory-dream-unsupported-notice') === null, id)
      }

      currentStatus = dreamStatus('e', { running: [], profiles: [{ profileId: 'e', candidateCount: 2, memoryChars: 20, lastRun: { lastRunAt, ran: false, reason: 'agent_turn_model_unsupported' } }] })
      await ui.render('e')
      assert.ok(ui.host.querySelector('.memory-dream-unsupported-notice') !== null)
      await actClick(dreamRunButton(ui.host))
      assert.ok(ui.host.querySelector('.memory-dream-unsupported-notice') === null)
      currentStatus = dreamStatus('e', { running: [], profiles: [{ profileId: 'e', candidateCount: 0, memoryChars: 20, lastRun: { lastRunAt: lastRunAt + 100_000, ran: true, applied: true } }] })
      await act(async () => dreamGate.resolve({ profileId: 'e', ran: true, applied: true, conflict: false, consumed: 2 }))
      assert.ok(ui.host.querySelector('.memory-dream-unsupported-notice') === null)
    })
  })

  test('Profile 刷新仅在新一轮 Dream 已写回时重读正文，未保存的编辑保留并提醒', async () => {
    let lastRunAt = 100
    let applied = true
    let gets = 0
    await withMemory(async (name) => {
      if (name === 'get') { gets++; return memory('a', `Disk ${lastRunAt}`) }
      return dreamStatus('a', { profiles: [{ profileId: 'a', candidateCount: 0, memoryChars: 8, lastRun: { lastRunAt, ran: true, applied } }] })
    }, async ({ host }) => {
      const refresh = () => actClick(mustQuery(host, 'button[aria-label="Refresh Dream status"]'))
      await refresh()
      assert.equal(gets, 1)
      lastRunAt++
      applied = false
      await refresh()
      assert.equal(gets, 1)
      assert.equal(await editorValue(host), 'Disk 100')
      lastRunAt++
      applied = true
      await refresh()
      assert.equal(await editorValue(host), 'Disk 102')
      await typeText(host, 'My draft')
      lastRunAt++
      await refresh()
      assert.equal(gets, 3)
      assert.equal(await editorValue(host), 'My draft')
      assert.match(host.textContent!, /Unsaved edits in the editor were kept/)
      assert.ok(!saveButton(host).disabled)
    })
  })

  test('记忆直达链接展开已挂载的分区，归档时只读', async () => {
    const ctx = makeCtx(async name => name === 'get' ? projectMemory('a', 'Project') : projectStatus('a'))
    const updates: unknown[] = []
    const render = (params: Record<string, string>) => e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx },
      e(HelmxPluginClient.ScreenParamsContext.Provider, { value: { params, isSplit: true, setParams: patch => updates.push(patch) } },
        e(ProjectMemorySection, { projectId: 'a', disabled: true })))
    await withMountedRoot(render({}), async ({ host, rerender }) => {
      const section = () => mustQuery(host, '.memory-project')
      assert.equal(section().getAttribute('data-open'), 'false')
      await rerender(render({ section: 'memory' }))
      assert.deepEqual(updates, [{ section: undefined }])
      await rerender(render({}))
      assert.equal(section().getAttribute('data-open'), 'true')
      assert.ok(mustQuery<HTMLButtonElement>(host, '[role="switch"]').disabled)
      await toggleProjectMemory(host)
      assert.equal(section().getAttribute('data-open'), 'false')
    })
  })

  test('全局暂停期间可独立暂停和恢复项目自动整理，不误报调度已恢复', async () => {
    let autoEnabled = true
    await withMemory(async (name, input) => {
      if (name === 'get') return projectMemory('a', 'Project')
      if (name === 'dream_configure') {
        autoEnabled = (input as { enabled: boolean }).enabled
        return { enabled: false }
      }
      return projectStatus('a', autoEnabled, undefined, false)
    }, async ({ host, calls }) => {
      await toggleProjectMemory(host)
      assert.match(host.textContent!, /global schedule resumes/)
      await actClick(buttonByText(host, 'Pause auto'))
      assert.match(host.textContent!, /paused both globally and for this project/)
      await actClick(buttonByText(host, 'Resume auto'))
      assert.match(host.textContent!, /global schedule resumes/)
      assert.doesNotMatch(host.textContent!, /next run|resumed/)
      assert.ok(!buttonByText(host, 'Pause auto').disabled)
      assert.deepEqual(calls('dream_configure'), [{ projectId: 'a', enabled: false }, { projectId: 'a', enabled: true }])
    }, 'en', 'project')
  })

  test('项目 Dream 标记服务端截断的对比，即使片段相同也不误报没有改动', async () => {
    await withMemory(async (name, input) => {
      const { projectId } = input as { projectId: string }
      if (name === 'get') return projectMemory(projectId, 'Project')
      return projectStatus(projectId, true, { before: '…old…', after: projectId === 'a' ? '…new…' : '…old…', at: 100, truncated: true })
    }, async ({ host, render }) => {
      for (const id of ['a', 'b']) {
        if (id === 'b') await render(id)
        await toggleProjectMemory(host)
        await actClick(buttonByText(host, 'Latest Dream changes'))
        const dialog = mustQuery(document, '[role="dialog"]')
        assert.match(dialog.textContent!, /Showing part/)
        assert.doesNotMatch(dialog.textContent!, /No text changes/)
        if (id === 'a') assert.match(dialog.textContent!, /old.*new/s)
      }
    }, 'en', 'project')
  })

  test('项目核心、专题、搜索和开关只携带 projectId，数量随增删变化，切换目标保留草稿', async () => {
    let enabled = true
    let core = 'Project rules'
    const topics = new Map([['build', { content: 'Use pnpm', description: 'Build rules' }]])
    const calls: Array<{ name: string; input: Record<string, unknown> }> = []
    await withMemory(async (name, input) => {
      const p = input as { projectId: string; topic?: string; text: string; description: string; enabled: boolean }
      calls.push({ name, input: p })
      if (name === 'dream_status') return projectStatus(p.projectId)
      if (name === 'configure') enabled = p.enabled
      if (name === 'search') return { projectId: p.projectId, results: [{ target: 'build', matches: [{ line: 1, preview: 'Use pnpm' }] }] }
      if (name === 'set') {
        if (p.topic) topics.set(p.topic, { content: p.text, description: p.description })
        else core = p.text
      }
      if (name === 'delete' && p.topic) topics.delete(p.topic)
      return {
        ...projectMemory(p.projectId, core, enabled), ...(p.topic ? { topic: p.topic, ...topics.get(p.topic) } : {}),
        topics: [...topics].map(([topic, entry]) => ({ topic, chars: entry.content.length, description: entry.description, updatedAt: 1 })),
      }
    }, async ({ host }) => {
      assert.match(host.textContent!, /1 topic/)
      assert.ok(!host.querySelector('.helmx-md-root, [role=combobox]'))
      assert.match(host.textContent!, /Dream · No runs yet/)
      assert.ok(host.querySelector('[role=switch][aria-checked=true]'))
      await toggleProjectMemory(host)
      assert.equal(await editorValue(host, 'Project memory'), 'Project rules')
      await typeText(host, 'Shared rules', 'Project memory')
      await save(host)
      assert.equal(core, 'Shared rules')
      await typeText(host, 'Unsaved core', 'Project memory')
      await actClick(mustQuery(host, 'button[aria-label="Search project memory"]'))
      await actType(mustQuery<HTMLInputElement>(host, 'input[aria-label="Search project memory"]'), 'pnpm')
      await actClick(buttonByText(host, /^Search$/))
      await actClick(buttonByText(host, /Use pnpm/))
      assert.equal(await editorValue(host, 'Topic memory'), 'Use pnpm')
      await actType(mustQuery<HTMLInputElement>(host, 'input[aria-label^="Summary"]'), 'Commands')
      await typeText(host, 'pnpm build', 'Topic memory')
      await toggleProjectMemory(host)
      assert.ok(!host.querySelector('.helmx-md-root'))
      assert.match(host.textContent!, /Unsaved changes/)
      await toggleProjectMemory(host)
      assert.equal(await editorValue(host, 'Topic memory'), 'pnpm build')
      await save(host)
      assert.deepEqual(topics.get('build'), { description: 'Commands', content: 'pnpm build' })
      await actClick(buttonByText(host, 'New topic'))
      const slug = mustQuery<HTMLInputElement>(host, 'input[aria-label="Topic slug"]')
      await actType(slug, 'build')
      assert.ok(buttonByText(host, /^Create$/).disabled)
      await actType(slug, 'tests')
      await actClick(buttonByText(host, /^Cancel$/))
      await actClick(buttonByText(mustQuery(document, '[role="alertdialog"]'), 'Keep editing'))
      assert.equal(slug.value, 'tests')
      await typeText(host, 'Testing rules', 'Topic memory')
      await toggleProjectMemory(host)
      await toggleProjectMemory(host)
      assert.equal(await editorValue(host, 'Topic memory'), 'Testing rules')
      await actClick(buttonByText(host, /^Create$/))
      assert.match(host.textContent!, /2 topics/)
      assert.equal(await editorValue(host, 'Topic memory'), 'Testing rules')
      await actClick(buttonByText(host, /^Delete$/))
      assert.ok(topics.has('tests'))
      await actClick(buttonByText(mustQuery(document, '[role="alertdialog"]'), /^Delete$/))
      assert.match(host.textContent!, /1 topic/)
      assert.equal(await editorValue(host, 'Project memory'), 'Unsaved core')
      await actClick(mustQuery(host, '[role="switch"]'))
      assert.match(host.textContent!, /Project memory is off/)
      assert.doesNotMatch(host.textContent!, /profile|Dream/i)
      await actClick(mustQuery(host, '[role="switch"]'))
      assert.equal(await editorValue(host, 'Project memory'), 'Unsaved core')
      assert.ok(calls.every(({ input }) => input.projectId === 'a' && !('profileId' in input)))
      assert.equal(calls.find(({ name }) => name === 'search')?.input.query, 'pnpm')
      assert.deepEqual(calls.filter(({ name }) => name === 'configure').map(({ input }) => input.enabled), [false, true])
      assert.deepEqual(calls.find(({ name }) => name === 'delete')?.input, { projectId: 'a', topic: 'tests' })
    }, 'en', 'project')
  })

  test('项目 Dream 暂停时仍能手动整理，保留脏稿并展示实际改动，恢复只影响本项目', async () => {
    const change = { before: 'Base\nBefore Dream', after: 'Base\nAfter Dream', at: 1_800_000_000_000 }
    const calls: Array<[string, unknown]> = []
    let enabled = true
    let applied = false
    await withMemory(async (name, input) => {
      calls.push([name, input])
      if (name === 'get') return projectMemory('a', applied ? 'Current disk version' : 'Initial version')
      if (name === 'dream_configure') { enabled = (input as { enabled: boolean }).enabled; return { enabled } }
      if (name === 'dream') { applied = true; return { projectId: 'a', ran: true, applied, consumed: 3 } }
      return projectStatus('a', enabled, applied ? change : undefined)
    }, async ({ host }) => {
      await toggleProjectMemory(host)
      assert.match(host.textContent!, /daily 08:00 · Asia\/Shanghai.*3 pending candidates/)
      assert.doesNotMatch(host.textContent!, /Latest Dream changes|all profiles/)
      await actClick(buttonByText(host, 'Pause auto'))
      assert.match(host.textContent!, /paused/)
      assert.doesNotMatch(host.textContent!, /next run/)
      await typeText(host, 'My draft', 'Project memory')
      await actClick(dreamRunButton(host))
      assert.equal(await editorValue(host, 'Project memory'), 'My draft')
      assert.match(host.textContent!, /Unsaved edits in the editor were kept/)
      await actClick(buttonByText(host, 'Resume auto'))
      assert.match(host.textContent!, /next run/)
      assert.deepEqual(calls.filter(([name]) => name === 'dream_configure' || name === 'dream'), [
        ['dream_configure', { projectId: 'a', enabled: false }], ['dream', { projectId: 'a' }], ['dream_configure', { projectId: 'a', enabled: true }],
      ])
      assert.ok(host.textContent!.includes(new Date(change.at).toLocaleString('en')))
      await actClick(buttonByText(host, 'Latest Dream changes'))
      const diff = mustQuery(document, '[role="region"][aria-label="Latest Dream changes"]')
      assert.match(mustQuery(diff, '[data-diff-kind="remove"]').textContent!, /Before Dream/)
      assert.match(mustQuery(diff, '[data-diff-kind="add"]').textContent!, /After Dream/)
      assert.doesNotMatch(diff.textContent!, /My draft|Current disk version/)
    }, 'en', 'project')
  })

  test('项目切换时隔离保存、状态与加载失败，重试后支持切语言而不丢稿', async () => {
    const pendingSave = deferred<unknown>()
    const pendingStatus = deferred<unknown>()
    const pendingLoad = deferred<unknown>()
    let getsA = 0
    let retry = false
    const action: ClientContext['callAction'] = async (name, input) => {
      const { projectId } = input as { projectId: string }
      if (projectId === 'a') {
        if (name === 'get') { getsA++; return projectMemory('a', 'Project A') }
        return name === 'set' ? pendingSave.promise : pendingStatus.promise
      }
      if (name === 'get') return retry ? projectMemory('b', 'Project B') : pendingLoad.promise
      return retry ? projectStatus('b', false) : projectStatus('a')
    }
    await withMemory(action, async ({ host, render }) => {
      assert.match(host.textContent!, /Loading dream status/)
      await toggleProjectMemory(host)
      await typeText(host, 'Draft A', 'Project memory')
      await save(host)
      await render('b')
      assert.match(host.textContent!, /Loading memory/)
      await act(async () => {
        pendingSave.resolve({ projectId: 'a', updated: true })
        pendingStatus.resolve(projectStatus('a'))
        pendingLoad.reject(new Error('project unavailable'))
      })
      assert.equal(getsA, 1)
      assert.match(host.textContent!, /project unavailable/)
      assert.ok(!host.querySelector('[role="switch"]'))
      retry = true
      await actClick(buttonByText(host, 'Retry'))
      await toggleProjectMemory(host)
      assert.equal(await editorValue(host, 'Project memory'), 'Project B')
      assert.match(host.textContent!, /Dream status response is malformed/)
      await actClick(mustQuery(host, 'button[aria-label="Refresh Dream status"]'))
      assert.match(host.textContent!, /Resume auto/)
      await typeText(host, 'Draft B', 'Project memory')
      await render('b', makeCtx(action, 'zh-CN'))
      assert.match(host.textContent!, /项目记忆.*有未保存的修改.*恢复自动/)
      assert.doesNotMatch(host.textContent!, /角色|Draft A/)
      assert.equal(await editorValue(host, '项目记忆'), 'Draft B')
    }, 'en', 'project')
  })

  test('项目整理使未选中的干净缓存失效，保留被删除专题的脏稿及摘要，刷新失败可重试', async () => {
    let applied = false
    let fail = true
    await withMemory(async (name, input) => {
      const { projectId, topic } = input as { projectId: string; topic?: string }
      if (name === 'dream_status') return projectStatus(projectId)
      if (name === 'dream') { applied = true; return { projectId, ran: true, applied } }
      if (applied && fail && topic === 'active') throw new Error('topic reload failed')
      const topics = (applied ? ['clean', 'active'] : ['clean', 'active', 'dirty']).map((topic) => ({ topic, chars: 6, description: '', updatedAt: 1 }))
      return { ...projectMemory(projectId, `${topic ?? 'core'} ${applied ? 'new' : 'old'}`), topic, topics, description: '' }
    }, async ({ host }) => {
      await toggleProjectMemory(host)
      await selectTarget(host, 'memory/clean.md')
      assert.equal(await editorValue(host, 'Topic memory'), 'clean old')
      await selectTarget(host, 'memory/dirty.md')
      await typeText(host, 'Private draft', 'Topic memory')
      await actType(mustQuery<HTMLInputElement>(host, 'input[aria-label^="Summary"]'), 'Draft summary')
      await selectTarget(host, 'memory/active.md')
      await actClick(dreamRunButton(host))
      assert.match(host.textContent!, /topic reload failed/)
      fail = false
      await actClick(buttonByText(host, 'Retry'))
      assert.equal(await editorValue(host, 'Topic memory'), 'active new')
      await selectTarget(host, 'memory/clean.md')
      assert.equal(await editorValue(host, 'Topic memory'), 'clean new')
      await selectTarget(host, 'memory/dirty.md')
      assert.equal(await editorValue(host, 'Topic memory'), 'Private draft')
      assert.equal(mustQuery<HTMLInputElement>(host, 'input[aria-label^="Summary"]').value, 'Draft summary')
      assert.match(host.textContent!, /recreate it/)
    }, 'en', 'project')
  })

  test('项目 Dream 生效状态、诊断与超长差异使用中文，切换项目关闭旧对比', async () => {
    const huge = { at: 1_800_000_000_000, before: '旧规则', after: `新规则\n${'X'.repeat(50_000)}超长尾部` }
    await withMemory(async (name, input) => {
      const { projectId } = input as { projectId: string }
      if (name === 'get') return projectMemory(projectId, '已保存')
      const status = projectStatus(projectId, false, projectId === 'a' ? huge : undefined)
      return { ...status, running: ['a'], projects: [{ ...status.projects[0], lastRun: { ran: true, error: '失败原因' } }] }
    }, async ({ host, render }) => {
      assert.match(host.textContent!, /Dream · 整理中/)
      await toggleProjectMemory(host)
      assert.match(host.textContent!, /已暂停.*3 条待整理候选.*上次整理.*失败/)
      assert.match(host.textContent!, /上次诊断.*失败原因/)
      assert.ok(buttonByText(host, '整理中…').disabled)
      await actClick(buttonByText(host, '最近一次整理改动'))
      const dialog = mustQuery(document, '[role="dialog"]')
      assert.match(dialog.textContent!, /仅展示部分.*旧规则.*新规则/s)
      assert.doesNotMatch(dialog.textContent!, /超长尾部/)
      await render('b')
      assert.ok(!document.querySelector('[role="dialog"]'))
      assert.doesNotMatch(host.textContent!, /最近一次整理改动/)
      assert.match(host.textContent!, /上次整理.*失败/)
      await toggleProjectMemory(host)
      assert.ok(!buttonByText(host, '立即整理').disabled)
    }, 'zh-CN', 'project')
  })

  test('项目自动整理以生效配置为准，手动刷新获取新快照并保留草稿，长前文不会遮住实际改动', async () => {
    const prefix = 'Shared context\n'.repeat(700)
    const change = { before: `${prefix}Use old command`, after: `${prefix}Use new command`, at: 1_800_000_000_000 }
    let updated = false
    let unavailable = true
    await withMemory(async (name) => {
      if (name === 'get') return projectMemory('a', updated ? change.after : 'Original')
      if (name === 'dream_configure') {
        if (unavailable) throw new Error('scheduler offline')
        return { projectId: 'a', enabled: true }
      }
      return projectStatus('a', false, updated ? change : undefined)
    }, async ({ host }) => {
      await toggleProjectMemory(host)
      await actClick(buttonByText(host, 'Resume auto'))
      assert.match(host.textContent!, /scheduler offline/)
      unavailable = false
      await actClick(buttonByText(host, 'Resume auto'))
      assert.match(host.textContent!, /still paused for this project/)
      assert.doesNotMatch(host.textContent!, /scheduler offline|resumed/)
      await typeText(host, 'Unpublished', 'Project memory')
      updated = true
      await actClick(mustQuery(host, 'button[aria-label="Refresh Dream status"]'))
      assert.equal(await editorValue(host, 'Project memory'), 'Unpublished')
      assert.match(host.textContent!, /Unsaved edits in the editor were kept/)
      await actClick(buttonByText(host, 'Latest Dream changes'))
      const dialog = mustQuery(document, '[role="dialog"]')
      assert.match(dialog.textContent!, /Showing part.*Use old command.*Use new command/s)
    }, 'en', 'project')
  })
})
