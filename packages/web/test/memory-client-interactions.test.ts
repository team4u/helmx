import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act } from 'react'
import type { PluginClientContext as ClientContext, ProfileDetailSlotProps } from '@helmx/protocol'
import * as HelmxPluginClient from '@helmx/plugin-client'
import { actClick, actType, buttonByText, ensureHappyDom, mountDomRoot, mustQuery, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makeSpyHost } from './helpers/fixtures.js'
import { importCompiledPluginClient, mountPluginNamespaceGlobals } from './helpers/plugin-namespace.js'

ensureHappyDom()
const e = React.createElement
let MemorySection: React.ComponentType<ProfileDetailSlotProps>

interface MemoryResult { profileId: string; enabled: boolean; content: string; initialized: boolean }
interface ActionCall { action: string; profileId: string; input: Record<string, unknown> }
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
  fn: (ui: { host: HTMLElement; render: (profileId: string, nextCtx?: ClientContext) => Promise<void>; notifications: Array<{ message: string; tone?: string }> }) => Promise<T> | T,
  locale: ClientContext['locale'] = 'en',
): Promise<T> {
  const spy = makeCtx(callAction, locale)
  let activeCtx: ClientContext = spy
  const wrap = (profileId: string, ctx = activeCtx) =>
    e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, e(MemorySection, { profileId, isNew: false, disabled: false }))
  return withMountedRoot(wrap('a'), ({ host, rerender }) =>
    fn({ host, notifications: spy.notifyCalls, render: (id, nextCtx = activeCtx) => { activeCtx = nextCtx; return rerender(wrap(id, nextCtx)) } }),
  )
}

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

describe('memory-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals(HelmxPluginClient)
    const compiled = await importCompiledPluginClient('builtin:memory', fileURLToPath(new URL('../../plugins/src/memory/client', import.meta.url)), 'index.tsx')
    MemorySection = compiled.ProfileMemorySection as React.ComponentType<ProfileDetailSlotProps>
  })

  test('A 保存的 set 未完成时切 B：旧成功不会再 get A，也不会把 A 草稿写 B', async () => {
    const setA = deferred<unknown>()
    const calls: ActionCall[] = []
    await withMemory(async (name, input) => {
      const value = input as Record<string, unknown>
      const id = String(value.profileId)
      calls.push({ action: name, profileId: id, input: value })
      if (name === 'set' && id === 'a') return setA.promise
      if (name === 'get') return memory(id, id === 'a' ? 'A 原文' : 'B 原文')
      return name === 'dream_status' ? dreamStatus(id) : {}
    }, async (ui) => {
      await typeText(ui.host, 'A 修改')
      await save(ui.host)
      await ui.render('b')
      await typeText(ui.host, 'B 修改')
      await act(async () => setA.resolve({ updated: true }))
      assert.equal(await editorValue(ui.host), 'B 修改')
      assert.ok(ui.host.querySelector('[role="alert"]') === null)
      assert.equal(calls.filter((c) => c.action === 'get' && c.profileId === 'a').length, 1)
      assert.deepEqual(ui.notifications, [])
      await save(ui.host)
      assert.equal(calls.find((c) => c.action === 'set' && c.profileId === 'b')?.input.text, 'B 修改')
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Long-term memory saved.')
      assert.deepEqual(ui.notifications, [])
    })
  })

  test('A 保存后 get A 在途时切 B：旧内容与 finally 不覆盖 B 的加载请求', async () => {
    const [refreshA, loadB] = [deferred<MemoryResult>(), deferred<MemoryResult>()]
    let getsA = 0
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (name === 'get' && id === 'a') return ++getsA === 1 ? memory('a', 'A 原文') : refreshA.promise
      if (name === 'get' && id === 'b') return loadB.promise
      return name === 'dream_status' ? dreamStatus(id) : {}
    }, async (ui) => {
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
    const calls: ActionCall[] = []
    await withMemory(async (name, input) => {
      const value = input as Record<string, unknown>
      const id = String(value.profileId)
      calls.push({ action: name, profileId: id, input: value })
      if (name === 'configure') return configureA.promise
      if (name === 'dream_status') return dreamStatus(id)
      return id === 'a' ? memory('a', 'A 原文') : loadB.promise
    }, async (ui) => {
      await actClick(mustQuery(ui.host, '[role="switch"]'))
      await ui.render('b')
      await act(async () => configureA.resolve({ profileId: 'a', enabled: false }))
      assert.ok(/Loading memory/.test(ui.host.textContent!) && calls.filter((c) => c.action === 'get' && c.profileId === 'a').length === 1)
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
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'dream_status' ? dreamStatus(id) : name === 'configure' ? configureA.promise : memory(id, `${id} 原文`)
    }, async (ui) => {
      await actClick(mustQuery(ui.host, '[role="switch"]'))
      await ui.render('b')
      await act(async () => configureA.reject(new Error('A toggle 晚失败')))
      assert.equal(await editorValue(ui.host), 'b 原文')
      assert.ok(!ui.host.querySelector('[role="alert"]') && !mustQuery<HTMLButtonElement>(ui.host, '[role="switch"]').disabled)
    })

    const setA = deferred<unknown>()
    const calls: string[] = []
    const saving = await mountDomRoot(e(HelmxPluginClient.PluginClientContext.Provider, {
      value: makeCtx(async (name) => { calls.push(name); return name === 'dream_status' ? dreamStatus('a') : name === 'set' ? setA.promise : memory('a', 'A 原文') }),
    }, e(MemorySection, { profileId: 'a', isNew: false, disabled: false })))
    await typeText(saving.host, 'A 提交')
    await save(saving.host)
    saving.unmount()
    await act(async () => setA.resolve({ updated: true }))
    assert.deepEqual(calls, ['get', 'dream_status', 'set'])

    const [saveA, loadB] = [deferred<unknown>(), deferred<MemoryResult>()]
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'set' ? saveA.promise : name === 'dream_status' ? dreamStatus(id) : id === 'a' ? memory('a', 'A 原文') : loadB.promise
    }, async (ui) => {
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
    const unmounted = await mountDomRoot(e(HelmxPluginClient.PluginClientContext.Provider, { value: makeCtx(async () => pending.promise) }, e(MemorySection, { profileId: 'a', isNew: false, disabled: false })))
    unmounted.unmount()
    await act(async () => pending.reject(new Error('卸载后的失败')))
    assert.equal(document.body.contains(unmounted.host), false)
  })

  test('保存期间续打保留 & 宿主 ctx 重建不重置草稿', async () => {
    const fresh = deferred<MemoryResult>()
    let gets = 0
    const submitted: unknown[] = []
    await withMemory(async (name, input) => {
      if (name === 'set') { submitted.push(input); return {} }
      if (name === 'get') return ++gets === 1 ? memory('a', '原文') : fresh.promise
      return name === 'dream_status' ? dreamStatus('a') : {}
    }, async (ui) => {
      await typeText(ui.host, '提交文本')
      await save(ui.host)
      await typeText(ui.host, '提交文本 + 后续输入')
      await act(async () => fresh.resolve(memory('a', '提交文本')))
      assert.equal((submitted[0] as { text: string }).text, '提交文本')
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
    let gets = 0
    let statusCalls = 0
    const dreamOk = (id: string) => ({ profileId: id, ran: true, applied: true, conflict: false, candidateCount: 2, consumed: 2 })
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (name === 'get') return memory(id, ++gets === 1 ? '原文' : '原文\n- 整理新增行')
      if (name === 'dream_status') { statusCalls += 1; return dreamStatus(id) }
      return name === 'dream' ? dreamOk(id) : {}
    }, async (ui) => {
      await actClick(dreamRunButton(ui.host))
      assert.equal(await editorValue(ui.host), '原文\n- 整理新增行')
      assert.ok(!ui.host.querySelector('.memory-dream-notice') && statusCalls >= 2 && saveButton(ui.host).disabled && !/Unsaved changes/.test(ui.host.textContent!))
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Dream applied (2 candidates merged).')
      assert.deepEqual(ui.notifications, [])
    })

    gets = 0
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (name === 'get') return memory(id, ++gets === 1 ? '原文' : '原文\n- 整理新增行')
      return name === 'dream_status' ? dreamStatus(id) : name === 'dream' ? dreamOk(id) : {}
    }, async (ui) => {
      await typeText(ui.host, '我的未保存修改')
      assert.match(ui.host.textContent!, /Unsaved changes/)
      await actClick(dreamRunButton(ui.host))
      assert.equal(await editorValue(ui.host), '我的未保存修改')
      assert.match(ui.host.querySelector('.callout-warn [role="status"]')?.textContent ?? '', /Dream applied \(2 candidates merged\).*Unsaved edits in the editor were kept/)
      assert.deepEqual(ui.notifications, [])
      assert.ok(/Unsaved changes/.test(ui.host.textContent!) && !saveButton(ui.host).disabled)
    })

    let statusFails = true
    gets = 0
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (name === 'get') return memory(id, ++gets === 1 ? '原文' : '原文\n- 整理新增行')
      if (name === 'dream_status') { if (statusFails) throw new Error('boom: dream_status 503'); return dreamStatus(id) }
      return name === 'dream' ? dreamOk(id) : {}
    }, async (ui) => {
      assert.ok(/Dream status unavailable; manual organizing still works/.test(ui.host.textContent!) && /boom: dream_status 503/.test(ui.host.textContent!) && !dreamRunButton(ui.host).disabled)
      statusFails = false
      await actClick(dreamRunButton(ui.host))
      assert.equal(ui.host.querySelector('.callout-ok [role="status"]')?.textContent, 'Dream applied (2 candidates merged).')
      assert.deepEqual(ui.notifications, [])
      assert.match(ui.host.textContent!, /daily 03:00/)
      assert.equal(await editorValue(ui.host), '原文\n- 整理新增行')
    })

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
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'get' ? memory(id, '原文') : name === 'dream_status'
        ? dreamStatus(id, { nextRunAt: 1_900_000_000_000, profiles: [{ profileId: id, candidateCount: 4, memoryChars: 20, lastRun: { lastRunAt, ran: true, applied: false, error: `dream_model_failed: ${'x'.repeat(300)}` } }] })
        : {}
    }, (ui) => {
      assert.ok(ui.host.textContent!.includes(new Date(lastRunAt).toLocaleString('en')) && ui.host.textContent!.includes(`next run ${new Date(1_900_000_000_000).toLocaleString('en')}`))
      assert.match(ui.host.textContent!, /last run .*: failed/)
      const diag = mustQuery(ui.host, '.memory-dream-diag').textContent ?? ''
      assert.ok(diag.startsWith('last error: dream_model_failed: xxx') && diag.length <= 'last error: '.length + 161)
    })

    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'get' ? memory(id, '原文') : name === 'dream_status' ? {} : name === 'dream' ? dreamOk(id) : {}
    }, async (ui) => {
      assert.equal(await editorValue(ui.host), '原文')
      assert.ok(/Dream status response is malformed/.test(ui.host.textContent!) && /Dream status unavailable; manual organizing still works/.test(ui.host.textContent!) && !dreamRunButton(ui.host).disabled && ui.host.querySelector('[role="switch"]'))
    })
  })

  test('dream 与 Save 双向互斥、整理后正文刷新失败重试、自动开关就地反馈', async () => {
    const dreamGate = deferred<unknown>()
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'get' ? memory(id, '原文') : name === 'dream_status' ? dreamStatus(id) : name === 'dream' ? dreamGate.promise : {}
    }, async (ui) => {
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
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'set' ? setGate.promise : name === 'get' ? memory(id, '原文') : name === 'dream_status' ? dreamStatus(id) : {}
    }, async (ui) => {
      await typeText(ui.host, '待保存草稿')
      await actClick(saveButton(ui.host))
      assert.equal(dreamRunButton(ui.host).disabled, true)
      await act(async () => setGate.resolve({ ok: true }))
      assert.equal(dreamRunButton(ui.host).disabled, false)
    })

    let gets = 0
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      if (name === 'get') { if (++gets === 2) throw new Error('刷新读取失败'); return memory(id, gets === 1 ? '原文' : '原文\n- 整理新增行') }
      return name === 'dream_status' ? dreamStatus(id) : name === 'dream' ? { profileId: id, ran: true, applied: true, conflict: false, candidateCount: 2, consumed: 2 } : {}
    }, async (ui) => {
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
      const selectTarget = async (label: string) => {
        await actClick(mustQuery(ui.host, 'button[role="combobox"][aria-label="Memory target"]'))
        await actClick([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes(label)))
      }
      assert.match((await waitForWysiwyg(ui.host, 'Long-term memory')).textContent ?? '', /Base/)
      await typeText(ui.host, '# Core\n- Unsaved core draft')
      assert.equal(await editorValue(ui.host), '# Core\n- Unsaved core draft')

      await selectTarget('memory/ports.md')
      assert.match((await waitForWysiwyg(ui.host, 'Topic memory')).textContent ?? '', /Hub 3202/)
      const topicTa = await ensureSourceTextarea(ui.host, 'Topic memory')
      assert.ok(topicTa.value === '# Ports\n- Hub 3202' && /\/ 8000 chars/.test(ui.host.textContent!))

      await actType(topicTa, '# Ports\n- Hub 3202\n- Web 3201')
      await selectTarget('MEMORY.md')
      assert.equal(await editorValue(ui.host), '# Core\n- Unsaved core draft')

      await actClick(buttonByText(ui.host, 'New topic'))
      await actType(mustQuery<HTMLInputElement>(ui.host, 'input[aria-label="Topic slug"]'), 'ci-rules')
      await actType(mustQuery<HTMLInputElement>(ui.host, 'input[aria-label="Summary (shown in topic index)"]'), 'CI commands')
      await actType(await ensureSourceTextarea(ui.host, 'Topic memory'), '# CI\n- Run pnpm verify')
      await actClick(buttonByText(ui.host, 'Create topic'))
      assert.ok(topicsStore.has('ci-rules') && await editorValue(ui.host, 'Topic memory') === '# CI\n- Run pnpm verify')

      await actClick(buttonByText(ui.host, 'Delete topic'))
      const dialog = mustQuery(document, '[role="alertdialog"]')
      await actClick(buttonByText(dialog, 'Delete topic'))
      assert.ok(!topicsStore.has('ci-rules') && await editorValue(ui.host) === '# Core\n- Unsaved core draft')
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
    await withMemory(async (name, input) => {
      const id = String((input as { profileId: string }).profileId)
      return name === 'get' ? memory(id, '原文') : name === 'dream_status' ? currentStatus : name === 'dream' ? dreamGate.promise : {}
    }, async (ui) => {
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
})
