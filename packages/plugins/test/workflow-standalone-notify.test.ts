import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import type { WorkflowPreset, WorkflowRunSummary } from '../src/contracts.js'
import { WorkflowService, type WorkflowKvStore, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import {
  buildStandaloneLaunchNotification,
  buildStandalonePendingAskNotification,
  buildStandaloneSettlementNotification,
  findActiveStandaloneRunForConversation,
  standaloneRunNoticeTag,
  standaloneRunViewTarget,
} from '../src/workflow/standalone-notify.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeKv<T>(): WorkflowKvStore<T> {
  const map = new Map<string, T>()
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value)
    },
    delete: (key) => map.delete(key),
    clear: () => {
      map.clear()
    },
    list: () => ({
      items: [...map.entries()].map(([key, value]) => ({ key, value, updatedAt: Date.now() })),
    }),
    flush: async () => {},
  }
}

function makeStubHost(): WorkflowServiceHost {
  return {
    spawnAgent: async () => {
      throw new Error('not used')
    },
    invokeAction: async () => {
      throw new Error('not used')
    },
    execEnv: async () => {
      throw new Error('not used')
    },
    listActions: () => [],
    getConversation: () => {
      throw new Error('not used')
    },
    abortConversationGuarded: async () => {},
    emitEvent: async () => {},
  }
}

describe('standalone workflow notifications', () => {
  it('builds localized launch notifications for standalone running runs without desktop OS noise', () => {
    const started = buildStandaloneLaunchNotification({
      id: 'wf_launch_1',
      name: 'sync-ledger',
      presetId: 'preset_sync',
      presetName: '每日对账',
      kind: 'workflow',
      status: 'running',
      createdAt: 1_000,
      updatedAt: 1_000,
    })
    assert.deepEqual(started, {
      type: 'notification',
      level: 'info',
      title: { en: 'Workflow started: 每日对账', 'zh-CN': '工作流已启动：每日对账' },
      body: { en: 'Run wf_launch_1', 'zh-CN': '运行 ID：wf_launch_1' },
      view: standaloneRunViewTarget('wf_launch_1'),
      tag: standaloneRunNoticeTag('wf_launch_1'),
      browser: false,
      suppressWhenViewing: true,
    })
    assert.equal(
      buildStandaloneLaunchNotification({
        id: 'wf_launch_conv',
        name: 'audit',
        kind: 'workflow',
        conversationId: 42,
        status: 'running',
        createdAt: 1_000,
        updatedAt: 1_000,
      }),
      null,
    )
    assert.equal(
      buildStandaloneLaunchNotification({
        id: 'wf_launch_sub',
        name: 'audit',
        kind: 'subagent',
        status: 'running',
        createdAt: 1_000,
        updatedAt: 1_000,
      }),
      null,
    )
    assert.equal(
      buildStandaloneLaunchNotification({
        id: 'wf_launch_done',
        name: 'audit',
        kind: 'workflow',
        status: 'completed',
        createdAt: 1_000,
        updatedAt: 1_200,
      }),
      null,
    )
  })

  it('builds localized settlement notifications for standalone completed/failed/aborted runs', () => {
    const completed = buildStandaloneSettlementNotification({
      id: 'wf_1',
      name: 'sync-ledger',
      presetId: 'preset_sync',
      presetName: '每日对账',
      kind: 'workflow',
      status: 'completed',
      createdAt: 1_000,
      updatedAt: 2_400,
      settledAt: 2_400,
      resultPreview: '已同步 12 条账单\n详情见附件',
    })
    assert.deepEqual(completed, {
      type: 'notification',
      level: 'info',
      title: { en: 'Workflow completed: 每日对账', 'zh-CN': '工作流已完成：每日对账' },
      body: '已同步 12 条账单 · 1.4s',
      view: standaloneRunViewTarget('wf_1'),
      tag: standaloneRunNoticeTag('wf_1'),
      browser: true,
      suppressWhenViewing: true,
    })

    const failed = buildStandaloneSettlementNotification({
      id: 'wf_2',
      name: 'deploy',
      kind: 'workflow',
      status: 'failed',
      createdAt: 1_000,
      updatedAt: 3_000,
      settledAt: 3_000,
      error: 'SSH connection refused\nstack trace line 2',
    })
    assert.equal(failed?.level, 'error')
    assert.deepEqual(failed?.title, { en: 'Workflow failed: deploy', 'zh-CN': '工作流执行失败：deploy' })
    assert.equal(failed?.body, 'SSH connection refused')

    const aborted = buildStandaloneSettlementNotification({
      id: 'wf_3',
      name: 'cleanup',
      kind: 'workflow',
      status: 'aborted',
      createdAt: 1_000,
      updatedAt: 6_000,
      settledAt: 6_000,
    })
    assert.equal(aborted?.level, 'warning')
    assert.deepEqual(aborted?.body, { en: 'Aborted after 5.0s', 'zh-CN': '运行已中止 · 耗时 5.0s' })
  })

  it('ignores conversation-bound, subagent, and still-running runs', () => {
    const base: WorkflowRunSummary = {
      id: 'wf_conv',
      name: 'audit',
      kind: 'workflow',
      status: 'completed',
      createdAt: 1_000,
      updatedAt: 2_000,
      settledAt: 2_000,
    }
    assert.equal(buildStandaloneSettlementNotification({ ...base, conversationId: 42 }), null)
    assert.equal(buildStandaloneSettlementNotification({ ...base, kind: 'subagent' }), null)
    assert.equal(buildStandaloneSettlementNotification({ ...base, status: 'running' }), null)
  })

  it('matches active standalone runs by carrier or node conversationId and composes pending-ask alerts', () => {
    const runs: WorkflowRunSummary[] = [
      {
        id: 'wf_bound',
        name: 'bound',
        kind: 'workflow',
        conversationId: 1,
        status: 'running',
        createdAt: 100,
        updatedAt: 100,
        nodes: [{ id: 'n1', label: 'n1', kind: 'agent', status: 'running', conversationId: 10 }],
      },
      {
        id: 'wf_standalone',
        name: 'deploy',
        presetName: '发版预检',
        kind: 'workflow',
        status: 'running',
        carrierConversationId: 20,
        createdAt: 200,
        updatedAt: 200,
        nodes: [{ id: 'n2', label: 'n2', kind: 'agent', status: 'running', conversationId: 21 }],
      },
    ]

    assert.equal(findActiveStandaloneRunForConversation(runs, 10), undefined)
    assert.equal(findActiveStandaloneRunForConversation(runs, 20)?.id, 'wf_standalone')
    assert.equal(findActiveStandaloneRunForConversation(runs, 21)?.id, 'wf_standalone')

    const askNotice = buildStandalonePendingAskNotification(runs[1]!, {
      id: 'ask_1',
      title: { en: 'Confirm production rollout?', 'zh-CN': '确认发布到生产环境？' },
    })
    assert.deepEqual(askNotice, {
      type: 'notification',
      level: 'warning',
      title: { en: 'Workflow awaiting approval: 发版预检', 'zh-CN': '工作流等待审批：发版预检' },
      body: { en: 'Confirm production rollout?', 'zh-CN': '确认发布到生产环境？' },
      view: standaloneRunViewTarget('wf_standalone'),
      tag: standaloneRunNoticeTag('wf_standalone'),
      browser: true,
      suppressWhenViewing: true,
    })
  })

  it('fires onRunStarted before onRunSettled and exposes resultPreview on WorkflowPresetLastRun', async () => {
    const dataDir = makeTempDir('helmx-wf-preset-preview-')
    const lifecycleEvents: string[] = []
    const host: WorkflowServiceHost = {
      ...makeStubHost(),
      onRunStarted: (summary) => {
        lifecycleEvents.push(`started:${summary.id}:${summary.status}`)
      },
      onRunSettled: (summary) => {
        lifecycleEvents.push(`settled:${summary.id}:${summary.status}`)
      },
    }
    const service = new WorkflowService({
      dataDir,
      kv: makeKv(),
      presetsKv: makeKv<WorkflowPreset>(),
      host,
    })
    try {
      await service.init()
      await service.save({
        script: [
          'export const meta = { name: "quick-check", description: "Quick check" }',
          'return "Synced 7 items successfully"',
        ].join('\n'),
      })
      await service.savePreset({
        id: 'preset_quick',
        name: 'Quick Check',
        workflowName: 'quick-check',
      })
      const started = await service.run({ preset: 'preset_quick' })
      await service.wait(started.id)

      assert.deepEqual(lifecycleEvents, [
        `started:${started.id}:running`,
        `settled:${started.id}:completed`,
      ])
      const presets = service.listPresets()
      assert.equal(presets.length, 1)
      assert.equal(presets[0]?.lastRun?.id, started.id)
      assert.equal(presets[0]?.lastRun?.status, 'completed')
      assert.equal(presets[0]?.lastRun?.resultPreview, 'Synced 7 items successfully')
    } finally {
      await service.close()
    }
  })
})
