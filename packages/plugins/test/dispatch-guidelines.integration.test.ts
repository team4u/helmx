/**
 * 派工指引真实投影（真实内核 + faux provider，builtin:workflow / builtin:swarm / builtin:worktree 同时启用）：
 * 人类会话与自动化（`helmx` 归属）会话的 `prompt.tools.guidelines` 系统段都不再把「改动必须落在隔离 worktree / 分支」
 * 当作委派理由，而是把隔离工作树定性为工作区要求并指向当前会话自己的 attach 入口；
 * 各派工工具与 worktree 工具注册的 `promptGuidelines` 同样不得再把隔离当委派理由。
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { KernelRuntime } from '@helmx/kernel'
import { createSwarmPlugin } from '../src/swarm.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { makeTempDir, cleanupDir } from './helpers/plugin-test-env.js'
import { openMinimalRuntime } from './helpers/plugin-test-env.js'

const OLD_ISOLATION_DELEGATION_PHRASE = /must land in an isolated worktree or branch \(pass isolation: "worktree"\)/
const NEW_WORKSPACE_REQUIREMENT_PHRASE = /workspace requirement, not a delegation reason/

let kernel: KernelRuntime
let faux: Awaited<ReturnType<typeof openMinimalRuntime>>['faux']
let dataDir: string

beforeAll(async () => {
  dataDir = await makeTempDir('helmx-dispatch-guidelines-')
  const runtime = await openMinimalRuntime([createWorkflowPlugin(), createWorktreePlugin(), createSwarmPlugin()], {
    dataDir,
    cwd: dataDir,
  })
  kernel = runtime.kernel
  faux = runtime.faux
})

afterAll(async () => {
  await kernel?.close().catch(() => {})
  await cleanupDir(dataDir).catch(() => {})
})

function guidelinesOf(messages: unknown): { guidelines: string; toolNames: string[] } {
  let guidelines = ''
  const toolNames: string[] = []
  for (const m of messages as Array<Record<string, unknown>>) {
    if (m['role'] !== 'system') continue
    const raw = m['sections']
    if (raw !== null && typeof raw === 'object' && typeof (raw as Record<string, unknown>)['prompt.tools.guidelines'] === 'string') {
      guidelines = (raw as Record<string, string>)['prompt.tools.guidelines']!
    }
    for (const tool of (m['toolsAdded'] as Array<{ name?: unknown }> | undefined) ?? []) {
      if (typeof tool.name === 'string') toolNames.push(tool.name)
    }
  }
  return { guidelines, toolNames }
}

for (const ownedBy of ['human', 'helmx'] as const) {
  test(`派工指引真实投影（${ownedBy} 归属会话）：隔离工作树是工作区要求而非委派理由，并指向当前会话的 attach 入口`, async () => {
    const conv = await kernel.conversations.createConversation({ title: `guidelines-${ownedBy}`, profileId: 'assistant', cwd: dataDir, ownedBy })
    let captured = { guidelines: '', toolNames: [] as string[] }
    faux.setResponses([
      (ctx) => {
        captured = guidelinesOf(ctx.messages)
        return fauxAssistantMessage('ok')
      },
    ])
    await kernel.conversations.submitInput(conv.id, '帮我改一个功能')
    await kernel.conversations.waitForIdle(conv.id)

    assert.ok(captured.toolNames.includes('worktree_attach_current'), 'attach 工具必须在工具声明里')
    assert.ok(captured.toolNames.includes('worktree_detach_current'))
    assert.ok(captured.guidelines.length > 0, 'prompt.tools.guidelines 必须被投影')
    assert.ok(captured.guidelines.includes('Work directly in the current turn by default.'))
    assert.equal(OLD_ISOLATION_DELEGATION_PHRASE.test(captured.guidelines), false, '不得再把隔离 worktree 当作委派理由')
    assert.ok(NEW_WORKSPACE_REQUIREMENT_PHRASE.test(captured.guidelines), '必须说明隔离工作树是工作区要求而非委派理由')
    assert.ok(
      captured.guidelines.includes('- worktree_attach_current: ') && captured.guidelines.includes('instead of delegating'),
      'attach 工具自身指引必须指明不要为了拿工作树而委派',
    )
    if (captured.toolNames.includes('subagent')) {
      assert.ok(captured.guidelines.includes('- subagent: Work directly in the current turn by default.'))
    }
    if (captured.toolNames.includes('SubagentWorkflow')) {
      assert.ok(captured.guidelines.includes('- SubagentWorkflow: Work directly in the current turn by default.'))
    }
  })
}

test('各派工工具与 worktree 工具注册的 promptGuidelines 都不再把隔离当委派理由，且不点名可能已停用的其他插件工具', () => {
  const tools = kernel.plugins.listTools()
  const dispatchTools = tools.filter((t) => t.name === 'subagent' || t.name === 'SubagentWorkflow' || t.name === 'swarm_create_group' || t.name === 'worktree_attach_current' || t.name === 'worktree_detach_current')
  assert.equal(dispatchTools.length, 5, 'subagent / SubagentWorkflow / swarm_create_group / worktree_attach_current / worktree_detach_current 必须全部注册')
  for (const tool of dispatchTools) {
    const text = JSON.stringify(tool.promptGuidelines ?? [])
    assert.equal(OLD_ISOLATION_DELEGATION_PHRASE.test(text), false, `${tool.name}.promptGuidelines 不得再把隔离当委派理由`)
    assert.equal(/pass isolation: "worktree"\)/.test(text) && /Delegate only when/.test(text), false, `${tool.name}.promptGuidelines 的委派门槛里不得出现 isolation 参数`)
  }
  for (const toolName of ['subagent', 'SubagentWorkflow', 'swarm_create_group']) {
    const tool = tools.find((t) => t.name === toolName)!
    const text = JSON.stringify(tool.promptGuidelines ?? [])
    // 静态元数据不点名其他插件可能已停用的工具名（Swarm 指引在 workflow 停用时仍须自洽）。
    assert.equal(/worktree_attach_current/.test(text), false, `${toolName}.promptGuidelines 不得点名 worktree 插件的工具名（停用后会留下幻影推荐）`)
    assert.ok(NEW_WORKSPACE_REQUIREMENT_PHRASE.test(text), `${toolName}.promptGuidelines 必须说明隔离工作树是工作区要求`)
  }
})
