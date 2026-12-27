/**
 * Standalone workflow localized notifications & WorkflowPresetLastRun resultPreview tests.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { deferred } from '@helmx/test-kit'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService } from '../src/workflow/runs/index.js'
import {
  buildStandaloneLaunchNotification,
  buildStandalonePendingAskNotification,
  buildStandaloneSettlementNotification,
  findActiveStandaloneRunForConversation,
  standaloneRunNoticeTag,
  standaloneRunViewTarget,
} from '../src/workflow/standalone-notify.js'
import { useTempDir } from './helpers/plugin-test-env.js'
import { openTestService, runAndWait, makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'

const baseRun = (over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id: 'wf_1', name: 'sync-ledger', kind: 'workflow', notify: 'always', status: 'running', createdAt: 1_000, updatedAt: 1_000, ...over,
})

describe('standalone workflow notifications', () => {
  it('builds localized launch & settlement notifications and ignores conversation-bound/subagent/wrong-status runs', () => {
    assert.deepEqual(
      buildStandaloneLaunchNotification(baseRun({ id: 'wf_launch_1', presetId: 'preset_sync', presetName: '每日对账' })),
      {
        type: 'notification', level: 'info',
        title: { en: 'Workflow started: 每日对账', 'zh-CN': '工作流已启动：每日对账' },
        body: { en: 'Run wf_launch_1', 'zh-CN': '运行 ID：wf_launch_1' },
        view: standaloneRunViewTarget('wf_launch_1'), tag: standaloneRunNoticeTag('wf_launch_1'),
        browser: false, suppressWhenViewing: true,
      },
    )
    for (const ignored of [baseRun({ conversationId: 42 }), baseRun({ kind: 'subagent' }), baseRun({ status: 'completed' })]) {
      assert.equal(buildStandaloneLaunchNotification(ignored), null)
    }

    assert.deepEqual(
      buildStandaloneSettlementNotification(baseRun({
        presetId: 'preset_sync', presetName: '每日对账', status: 'completed', updatedAt: 2_400, settledAt: 2_400,
        resultPreview: '已同步 12 条账单\n详情见附件',
      })),
      {
        type: 'notification', level: 'info',
        title: { en: 'Workflow completed: 每日对账', 'zh-CN': '工作流已完成：每日对账' },
        body: '已同步 12 条账单 · 1.4s',
        view: standaloneRunViewTarget('wf_1'), tag: standaloneRunNoticeTag('wf_1'),
        browser: true, suppressWhenViewing: true,
      },
    )

    const failed = buildStandaloneSettlementNotification(baseRun({
      id: 'wf_2', name: 'deploy', status: 'failed', updatedAt: 3_000, settledAt: 3_000, error: 'SSH connection refused\nstack trace line 2',
    }))
    assert.deepEqual([failed?.level, failed?.title, failed?.body], ['error', { en: 'Workflow failed: deploy', 'zh-CN': '工作流执行失败：deploy' }, 'SSH connection refused'])

    const aborted = buildStandaloneSettlementNotification(baseRun({ id: 'wf_3', name: 'cleanup', status: 'aborted', updatedAt: 6_000, settledAt: 6_000 }))
    assert.deepEqual([aborted?.level, aborted?.body], ['warning', { en: 'Aborted after 5.0s', 'zh-CN': '运行已中止 · 耗时 5.0s' }])

    const trigger = { kind: 'cron', id: 'nightly', rev: 'rev-1', deliveryId: 'manual-tick' } as const
    assert.equal(buildStandaloneLaunchNotification(baseRun({ trigger })), null)
    for (const notify of ['auto', 'never'] as const) {
      assert.equal(buildStandaloneLaunchNotification(baseRun({ notify })), null)
      assert.equal(buildStandaloneSettlementNotification(baseRun({ notify, status: 'completed' })), null)
      for (const status of ['failed', 'aborted'] as const) {
        assert.equal(!!buildStandaloneSettlementNotification(baseRun({ notify, status })), notify === 'auto')
      }
      const result = { notify: true, message: 'Check the latest report' }
      assert.equal(buildStandaloneSettlementNotification(baseRun({ notify, status: 'completed', result }))?.body, notify === 'auto' ? result.message : undefined)
    }

    const settledBase = baseRun({ status: 'completed', updatedAt: 2_000, settledAt: 2_000 })
    for (const ignored of [{ ...settledBase, conversationId: 42 }, { ...settledBase, kind: 'subagent' as const }, { ...settledBase, status: 'running' as const }]) {
      assert.equal(buildStandaloneSettlementNotification(ignored), null)
    }
  })

  it('matches active standalone runs by carrier/node conversationId and composes pending-ask alerts', () => {
    const runs: WorkflowRunSummary[] = [
      baseRun({ id: 'wf_bound', name: 'bound', conversationId: 1, nodes: [{ id: 'n1', label: 'n1', kind: 'agent', status: 'running', conversationId: 10 }] }),
      baseRun({ id: 'wf_standalone', notify: 'never', name: 'deploy', presetName: '发版预检', carrierConversationId: 20, nodes: [{ id: 'n2', label: 'n2', kind: 'agent', status: 'running', conversationId: 21 }] }),
    ]
    assert.equal(findActiveStandaloneRunForConversation(runs, 10), undefined)
    assert.equal(findActiveStandaloneRunForConversation(runs, 20)?.id, 'wf_standalone')
    assert.equal(findActiveStandaloneRunForConversation(runs, 21)?.id, 'wf_standalone')

    assert.deepEqual(
      buildStandalonePendingAskNotification(runs[1]!, { id: 'ask_1', title: { en: 'Confirm production rollout?', 'zh-CN': '确认发布到生产环境？' } }),
      {
        type: 'notification', level: 'warning',
        title: { en: 'Workflow awaiting approval: 发版预检', 'zh-CN': '工作流等待审批：发版预检' },
        body: { en: 'Confirm production rollout?', 'zh-CN': '确认发布到生产环境？' },
        view: standaloneRunViewTarget('wf_standalone'), tag: standaloneRunNoticeTag('wf_standalone'),
        browser: true, suppressWhenViewing: true,
      },
    )
  })

  it('fires onRunStarted before onRunSettled and exposes resultPreview on WorkflowPresetLastRun', async (t) => {
    const lifecycleEvents: string[] = []
    const service = openTestService(t, {
      dataDir: useTempDir(t, 'helmx-wf-preset-preview-'),
      host: makeWorkflowServiceHost({
        onRunStarted: (s) => { lifecycleEvents.push(`started:${s.id}:${s.status}`) },
        onRunSettled: (s) => { lifecycleEvents.push(`settled:${s.id}:${s.status}`) },
      }),
    })

    await service.init()
    await service.save({ script: 'export const meta = { name: "quick-check", description: "Quick check" }\nreturn "Synced 7 items successfully"' })
    await service.savePreset({ id: 'preset_quick', name: 'Quick Check', workflowName: 'quick-check' })
    const started = await runAndWait(service, { preset: 'preset_quick' })

    const presets = service.listPresets()
    assert.equal(presets.length, 1)
    assert.deepEqual([presets[0]?.lastRun?.id, presets[0]?.lastRun?.status, presets[0]?.lastRun?.resultPreview], [started.id, 'completed', 'Synced 7 items successfully'])

    const replayed = await service.run({ resumeFromRunId: started.id })
    assert.equal(await service.wait(replayed.id), 'Synced 7 items successfully')
    assert.deepEqual(lifecycleEvents, [
      `started:${started.id}:running`, `settled:${started.id}:completed`,
      `started:${replayed.id}:running`, `settled:${replayed.id}:completed`,
    ])
  })

  it('snapshots preset and single-run policies for inspection, cloning, reruns and checkpoint replays', async (t) => {
    const service = openTestService(t)
    await service.save({ script: 'export const meta = { name: "daily", description: "Daily check" }\nreturn { count: 3 }' })
    const preset = { id: 'check', name: 'Daily', workflowName: 'daily', overwrite: true }
    await service.savePreset({ ...preset, notify: 'never' })
    const quiet = await runAndWait(service, { preset: preset.id })
    const once = await runAndWait(service, { preset: preset.id, notify: 'auto' })
    assert.equal(service.getPreset(preset.id).notify, 'never')
    await service.savePreset({ ...preset, notify: 'always' })
    assert.deepEqual([quiet.notify, once.notify, service.getRun(quiet.id).notify], ['never', 'auto', 'never'])
    assert.deepEqual(service.getRun(quiet.id).result, { count: 3 })
    assert.equal(service.listRuns().find(r => r.id === once.id)?.notify, 'auto')
    const copy = await service.savePreset({ fromRunId: quiet.id, name: 'Copy' })
    assert.equal(copy.preset.notify, 'never')
    assert.equal((await runAndWait(service, { rerunFromRunId: quiet.id })).notify, 'never')
    assert.equal((await runAndWait(service, { rerunFromRunId: quiet.id, notify: 'always' })).notify, 'always')
    assert.equal((await runAndWait(service, { resumeFromRunId: once.id })).notify, 'auto')
    assert.equal((await runAndWait(service, { name: 'daily' })).notify, 'always')
    await assert.rejects(service.run({ name: 'daily', conversationId: 1, notify: 'never' }), { code: 'validation_error' })
  })

  it('lets only one concurrent replay with an asynchronous source take over a run', async (t) => {
    const firstSource = deferred<string>()
    const secondSource = deferred<string>()
    const bothReading = deferred()
    const startedIds: string[] = []
    let reads = 0
    const script = 'export const meta = { name: "replay-check", description: "t" }\nreturn "done"'
    const service = new WorkflowService({
      dataDir: useTempDir(t, 'helmx-wf-concurrent-replay-'),
      kv: createMemoryKvStore(),
      host: makeWorkflowServiceHost({
        readSkillFile: () => {
          if (++reads === 1) return firstSource.promise
          bothReading.resolve()
          return secondSource.promise
        },
        onRunStarted: (run) => { startedIds.push(run.id) },
      }),
    })
    t.onTestFinished(async () => {
      firstSource.resolve(script)
      secondSource.resolve(script)
      await service.close()
    })

    const original = await runAndWait(service, { script })
    const request = { resumeFromRunId: original.id, skill: { skillId: 'example', path: 'replay.js' } }
    const first = service.run(request)
    const second = service.run(request)
    await bothReading.promise
    firstSource.resolve(script)
    const replayed = await first
    secondSource.resolve(script)
    await assert.rejects(second, { code: 'conflict', details: { runId: original.id, resumedByRunId: replayed.id } })
    await service.wait(replayed.id)
    assert.equal(service.getRun(original.id).resumedByRunId, replayed.id)
    assert.deepEqual(startedIds, [original.id, replayed.id])
  })
})
