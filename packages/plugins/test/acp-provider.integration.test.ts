/**
 * Real-Hub integration tests for `builtin:acp` Phase 2A (first-class runtime model provider):
 * Covers Test Matrix T1, T2, T3, T4, T5, T6, T7, T12 plus strict location rule,
 * `priority: 250` model-inheritance target alignment, and `429 acp_nested_capacity_risk`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHelmx } from '../../hub/src/app.js'
import { createHubHandler, MCP_META_TOOL_NAME } from '@helmx/hub-http'
import { buildTimelineItems, type AssistantTurn } from '../../web/src/conversation/timeline-model.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type AgentSpawnRequest,
  type NotificationEvent,
  type PluginDefinition,
} from '@helmx/protocol'
import {
  ACP_PLUGIN_ID,
  ACP_RUNTIME_DOC,
  ACP_SESSION_DOC,
  ACP_TURNS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
  type AcpConversationBinding,
  type AcpSessionRuntimeDoc,
  type AcpTurnsSessionDoc,
} from '../src/acp.js'
import { makeFauxProvider, waitFor,
  assertRejectsCode,
} from './helpers/plugin-test-env.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE_ACP_CLI = join(HERE, 'acp-fake-cli.mjs')

function readStateEvents(stateFile: string): Array<Record<string, unknown>> {
  if (!existsSync(stateFile)) return []
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

function readSessionDocRow(
  dataDir: string,
  pluginId: string,
  name: string,
  conversationId: number,
): unknown {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try {
    const row = db
      .prepare(
        'SELECT value FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ? AND conversation_id = ?',
      )
      .get(pluginId, name, conversationId) as { value?: string } | undefined
    return row?.value !== undefined ? JSON.parse(row.value) : undefined
  } finally {
    db.close()
  }
}

function writeSessionDocRow(
  dataDir: string,
  pluginId: string,
  name: string,
  conversationId: number,
  value: unknown,
): void {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'))
  try {
    db.prepare(
      `INSERT INTO helmx_plugin_session_docs (plugin_id, name, conversation_id, value, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id, name, conversation_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(pluginId, name, conversationId, JSON.stringify(value), Date.now())
  } finally {
    db.close()
  }
}

async function openHubStack(
  prefix: string,
  opts?: {
    dataDir?: string
    repoDir?: string
    extraPlugins?: PluginDefinition[]
  },
) {
  const ownsRoot = opts?.dataDir === undefined
  const rootDir = opts?.dataDir === undefined ? mkdtempSync(join(tmpdir(), prefix)) : dirname(opts.dataDir)
  const dataDir = opts?.dataDir ?? join(rootDir, 'data')
  const repoDir = opts?.repoDir ?? join(rootDir, 'repo')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  const faux = makeFauxProvider()
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: repoDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    externalSkillRoots: [],
  })
  await app.kernel.plugins.disable('builtin:title').catch(() => {})
  if (opts?.extraPlugins) {
    for (const plugin of opts.extraPlugins) {
      await app.kernel.plugins.register(plugin)
    }
  }

  const notifications: NotificationEvent[] = []
  const unsubNotif = app.kernel.events.subscribe((frame) => {
    if (frame.event.type === 'notification') {
      notifications.push(frame.event as NotificationEvent)
    }
  })

  const rootConv = app.kernel.conversations
    .listConversations()
    .find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)
  assert.ok(rootConv !== undefined, 'Expected default top-level assistant conversation')

  return {
    rootDir,
    dataDir,
    repoDir,
    faux,
    app,
    kernel: app.kernel,
    rootConvId: rootConv.id,
    notifications,
    async close(keepDisk = false) {
      unsubNotif()
      await app.close().catch(() => {})
      if (ownsRoot && !keepDisk) {
        rmSync(rootDir, { recursive: true, force: true })
      }
    },
  }
}

async function saveFakeAcpAgent(
  kernel: Awaited<ReturnType<typeof openHubStack>>['kernel'],
  overrides: {
    id: string
    name?: string
    enabled?: boolean
    defaultNodeId?: string
    defaultCwd?: string
    approvalMode?: 'auto' | 'ask'
    maxConcurrentSessions?: number
    env?: Record<string, string>
    selectedModels?: Array<{
      id: string
      displayName?: string
      thinkingOptionId?: string
      supportedThinkingValues?: string[]
      effortModelIds?: Record<string, string>
      defaultEffort?: string
      contextWindow?: number
    }>
  },
): Promise<void> {
  await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'save', {
    id: overrides.id,
    name: overrides.name ?? `Fake ${overrides.id}`,
    enabled: overrides.enabled ?? true,
    defaultNodeId: overrides.defaultNodeId ?? 'local',
    ...(overrides.defaultCwd !== undefined ? { defaultCwd: overrides.defaultCwd } : {}),
    command: process.execPath,
    args: [FAKE_ACP_CLI],
    env: overrides.env ?? {},
    approvalMode: overrides.approvalMode ?? 'auto',
    maxConcurrentSessions: overrides.maxConcurrentSessions ?? 4,
    selectedModels: overrides.selectedModels ?? [
      {
        id: 'fake-model-1',
        displayName: 'Fake Model 1',
        thinkingOptionId: 'thought_level',
        supportedThinkingValues: ['low', 'high'],
      },
    ],
  })
}

function localizedBodyText(body: NotificationEvent['body']): string {
  if (typeof body === 'string') return body
  if (!body) return ''
  return [body['zh-CN'], body.en].filter((v): v is string => typeof v === 'string').join(' ')
}

async function waitForConvIdle(
  kernel: Awaited<ReturnType<typeof openHubStack>>['kernel'],
  convId: number,
  expectedMinCompletionSeq: number,
) {
  await waitFor(
    () => {
      const c = kernel.conversations.getConversation(convId)
      return (
        c.completionSeq >= expectedMinCompletionSeq &&
        (c.status === 'idle' || c.status === 'done' || c.status === 'error')
      )
    },
    { timeoutMs: 15_000 },
  )
  return kernel.conversations.getConversation(convId)
}

describe('builtin:acp runtime model provider (T1–T7, T12)', () => {
  test('T1: provider catalog projection, thinkingLevels, default fallback, hot refresh, stateless 409 rejection', async () => {
    const stack = await openHubStack('helmx-acp-t1-')
    const stateFile = join(stack.rootDir, 't1-state.json')
    try {
      const { kernel } = stack
      const modelsChangedEvents: unknown[] = []
      const unsub = kernel.events.subscribe((frame) => {
        if (frame.event.type === 'models.changed') modelsChangedEvents.push(frame.event)
      })

      const otherDir = join(stack.rootDir, 'other-dir')
      mkdirSync(otherDir, { recursive: true })

      await saveFakeAcpAgent(kernel, {
        id: 'fake',
        defaultNodeId: 'local',
        defaultCwd: otherDir,
        env: { FAKE_ACP_STATE_FILE: stateFile },
        selectedModels: [
          {
            id: 'm1',
            displayName: 'Fake M1',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'high'],
          },
        ],
      })
      await saveFakeAcpAgent(kernel, {
        id: 'bare',
        defaultNodeId: 'local',
        env: { FAKE_ACP_NO_MODELS: '1', FAKE_ACP_STATE_FILE: stateFile },
        selectedModels: [],
      })

      const catalog = await kernel.models.listModels()
      const m1Entry = catalog.models.find((m) => m.provider === 'acp' && m.modelId === 'fake/m1')
      assert.ok(m1Entry !== undefined, 'acp/fake/m1 should be projected in ModelCatalog')
      assert.equal(m1Entry.available, true)
      assert.equal(m1Entry.executionMode, 'agent_turn')
      assert.deepEqual(m1Entry.turnTrace, {
        pluginId: ACP_PLUGIN_ID,
        liveDoc: ACP_RUNTIME_DOC,
        archiveDoc: ACP_TURNS_DOC,
      })
      assert.equal(m1Entry.contextWindow, undefined, 'unprobed ACP contextWindow must be omitted')
      assert.equal(m1Entry.defaultNodeId, 'local')
      assert.equal(m1Entry.defaultCwd, otherDir)
      assert.deepEqual(catalog.thinkingLevels['acp/fake/m1'], ['off', 'low', 'high'])

      const bareDefault = catalog.models.find((m) => m.provider === 'acp' && m.modelId === 'bare/default')
      assert.ok(bareDefault !== undefined, 'agent with empty selectedModels and no probed list exposes /default')
      assert.equal(bareDefault.executionMode, 'agent_turn')
      assert.ok(modelsChangedEvents.length >= 2, 'acp.save should broadcast models.changed')

      // Stateless completeConversationText MUST reject with 409 acp_stateless_completion_unsupported and spawn 0 processes
      await assert.rejects(
        kernel.conversations.completeConversationText({
          model: 'acp/fake/m1',
          systemPrompt: 'Summarize',
          text: 'hello',
        }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'acp_stateless_completion_unsupported' &&
          err.status === 409,
      )
      assert.equal(readStateEvents(stateFile).length, 0, 'stateless completion must never spawn ACP CLI')

      // Removing agent removes its models immediately
      await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'bare' })
      const afterRemove = await kernel.models.listModels()
      assert.equal(
        afterRemove.models.find((m) => m.provider === 'acp' && m.modelId === 'bare/default'),
        undefined,
      )

      unsub()
    } finally {
      await stack.close()
    }
  })

  test('T2: 2 turns on ACP with dynamic system prompt mutation reuse same acpSessionId, stream pure AssistantMessage, and never drift cwd', async () => {
    let sysCounter = 0
    const mutatingPlugin: PluginDefinition = {
      id: 'test:sys-mutator',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((turn) => {
          sysCounter += 1
          const without = turn.sections.filter((s) => s.id !== 'test.dynamic')
          return {
            action: 'transform',
            value: {
              ...turn,
              sections: [...without, { id: 'test.dynamic', text: `dynamic-system-tick-${sysCounter}` }],
            },
          }
        })
      },
    }

    const stack = await openHubStack('helmx-acp-t2-', { extraPlugins: [mutatingPlugin] })
    const stateFile = join(stack.rootDir, 't2-state.json')
    const defaultOtherCwd = join(stack.rootDir, 'different-default-cwd')
    mkdirSync(defaultOtherCwd, { recursive: true })
    try {
      const { kernel, rootConvId, repoDir } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'fake',
        defaultNodeId: 'local',
        defaultCwd: defaultOtherCwd,
        env: { FAKE_ACP_STATE_FILE: stateFile },
      })

      await kernel.conversations.updateConversation(rootConvId, {
        model: 'acp/fake/fake-model-1',
        thinkingLevel: 'high',
      })

      // Turn 1
      await kernel.conversations.submitInput(rootConvId, 'first message')
      const after1 = await waitForConvIdle(kernel, rootConvId, 1)
      assert.equal(after1.status, 'done')

      // Turn 2 (system prompt mutated by test:sys-mutator -> non-system cursor MUST still match!)
      await kernel.conversations.submitInput(rootConvId, 'second message')
      const after2 = await waitForConvIdle(kernel, rootConvId, 2)
      assert.equal(after2.status, 'done')

      const events = readStateEvents(stateFile)
      const news = events.filter((e) => e['event'] === 'session/new')
      const prompts = events.filter((e) => e['event'] === 'session/prompt')
      assert.equal(news.length, 1, 'should open session/new only once across 2 turns despite system prompt changes')
      assert.equal(news[0]!['cwd'], repoDir, 'existing conversation must strictly use turnCtx.cwd, never agent.defaultCwd')
      assert.equal(prompts.length, 2)
      assert.equal(prompts[0]!['sessionId'], prompts[1]!['sessionId'], 'turn 2 must reuse same acpSessionId')
      assert.equal(prompts[1]!['promptText'], 'second message', 'turn 2 must send only incremental user prompt')

      // Verify pure AssistantMessage (thinking + text, NO toolCall, NO appended machine summary, real usage)
      const detail = await kernel.conversations.getConversationDetail(rootConvId)
      const assistantEntries = detail.entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(assistantEntries.length, 2)
      for (const entry of assistantEntries) {
        const msg = entry.model?.[0] as {
          content?: Array<{ type: string; text?: string; thinking?: string }>
          stopReason?: string
          usage?: { input: number; output: number; totalTokens: number }
          responseId?: string
        }
        assert.equal(msg.stopReason, 'stop')
        assert.ok(msg.content?.some((b) => b.type === 'thinking' && b.thinking?.includes('Analyzing')))
        assert.ok(msg.content?.some((b) => b.type === 'text' && b.text?.includes('echo=')))
        assert.equal(
          msg.content?.some((b) => b.type === 'toolCall'),
          false,
          'must NOT emit unpaired bare toolCall blocks into AssistantMessage.content',
        )
        assert.ok((msg.usage?.totalTokens ?? 0) > 0, 'real ACP token usage must settle on AssistantMessage')
        assert.ok(typeof msg.responseId === 'string' && msg.responseId.startsWith('acp_turn_'))
      }

      // Verify dual-channel public sessionDocs (`acp_turns` & `acp_runtime`)
      const turnsPub = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, rootConvId)
      const turnsValue = turnsPub.value as AcpTurnsSessionDoc
      assert.equal('activeTurn' in turnsValue, false)
      assert.equal(turnsValue.turns.length, 2)
      assert.equal(turnsValue.turns[0]!.toolSteps.length, 1)
      assert.equal(turnsValue.turns[0]!.toolSteps[0]!.toolName, 'read')
      assert.ok(turnsValue.turns[0]!.assistantEntryId !== undefined, 'archived turn must stamp assistantEntryId')

      const runtimePub = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, rootConvId)
      const runtimeValue = runtimePub.value as AcpSessionRuntimeDoc
      assert.equal(runtimeValue.processState, 'warm')
      assert.equal(runtimeValue.activeTurn, null)
      assert.equal(runtimeValue.agentId, 'fake')
    } finally {
      await stack.close()
    }
  })

  test('T3: cross-model switch LLM -> ACP (handoff) -> LLM (<=2 KiB workspace summary once, then zero injection)', async () => {
    const observedSections: Array<{ turn: number; sections: Array<{ id: string; text: string }> }> = []
    let turnNum = 0
    const observerPlugin: PluginDefinition = {
      id: 'test:section-observer',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn(
          (turn) => {
            turnNum += 1
            observedSections.push({
              turn: turnNum,
              sections: turn.sections.map((s) => ({ id: s.id, text: s.text })),
            })
            return { action: 'continue' }
          },
          { priority: -200 },
        )
      },
    }

    const stack = await openHubStack('helmx-acp-t3-', { extraPlugins: [observerPlugin] })
    const stateFile = join(stack.rootDir, 't3-state.json')
    try {
      const { kernel, faux, rootConvId } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'fake',
        env: { FAKE_ACP_STATE_FILE: stateFile },
      })

      // Turn 1 & 2 on ordinary LLM
      faux.setResponses([
        fauxAssistantMessage('llm-reply-1'),
        fauxAssistantMessage('llm-reply-2'),
        fauxAssistantMessage('llm-reply-4-after-acp'),
        fauxAssistantMessage('llm-reply-5-no-repeat'),
      ])
      await kernel.conversations.submitInput(rootConvId, 'llm-user-1')
      await waitForConvIdle(kernel, rootConvId, 1)
      await kernel.conversations.submitInput(rootConvId, 'llm-user-2')
      await waitForConvIdle(kernel, rootConvId, 2)

      // Turn 3: switch to ACP
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/fake/fake-model-1' })
      await kernel.conversations.submitInput(rootConvId, 'acp-turn-3-edit')
      await waitForConvIdle(kernel, rootConvId, 3)

      const prompts = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
      assert.equal(prompts.length, 1)
      const p3 = String(prompts[0]!['promptText'])
      assert.ok(p3.includes('<conversation_history_handoff>'), 'switching LLM->ACP must include handoff block')
      assert.ok(p3.includes('llm-user-1') && p3.includes('llm-reply-2'))
      assert.ok(p3.includes('acp-turn-3-edit'))

      // Turn 4: switch back to ordinary LLM -> should inject concise <=2 KiB `<acp_workspace_summary>`
      await kernel.conversations.updateConversation(rootConvId, { model: 'faux/faux-1' })
      await kernel.conversations.submitInput(rootConvId, 'llm-turn-4-check')
      const after4 = await waitForConvIdle(kernel, rootConvId, 4)
      assert.equal(after4.status, 'done')

      const turn3Sec = observedSections[2]!.sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)
      assert.equal(turn3Sec, undefined, 'ACP turn itself must receive ZERO workspace handoff injection')

      const turn4Sec = observedSections[3]!.sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)
      assert.ok(turn4Sec !== undefined, 'LLM turn immediately after ACP must receive workspace summary section')
      assert.ok(Buffer.byteLength(turn4Sec.text, 'utf8') <= 2048)
      assert.ok(turn4Sec.text.includes('read') && turn4Sec.text.includes('README.md'))

      // Turn 5: ordinary LLM continues -> already absorbed, ZERO injection!
      await kernel.conversations.submitInput(rootConvId, 'llm-turn-5-next')
      await waitForConvIdle(kernel, rootConvId, 5)
      const turn5Sec = observedSections[4]!.sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)
      assert.equal(turn5Sec, undefined, 'subsequent LLM turns must receive ZERO repeated injection')
    } finally {
      await stack.close()
    }
  })

  test('T4: rewind invalidates non-system cursor and rebuilds fresh session/new', async () => {
    const stack = await openHubStack('helmx-acp-t4-')
    const stateFile = join(stack.rootDir, 't4-state.json')
    try {
      const { kernel, rootConvId } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'fake',
        env: { FAKE_ACP_STATE_FILE: stateFile },
      })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/fake/fake-model-1' })

      await kernel.conversations.submitInput(rootConvId, 'turn-1-alpha')
      await waitForConvIdle(kernel, rootConvId, 1)
      await kernel.conversations.submitInput(rootConvId, 'turn-2-beta')
      await waitForConvIdle(kernel, rootConvId, 2)

      // Find the second user entry to rewind/replace from it
      const detail = await kernel.conversations.getConversationDetail(rootConvId)
      const userEntries = detail.entries.filter(
        (e) => Array.isArray(e.model) && (e.model[0] as { role?: string } | undefined)?.role === 'user',
      )
      assert.ok(userEntries.length >= 2)
      const secondUserEntryId = Number(userEntries[1]!.id)

      await kernel.conversations.submitInput(rootConvId, 'turn-2-rewound-gamma', {
        replaceFromEntryId: secondUserEntryId,
      })
      await waitForConvIdle(kernel, rootConvId, 3)

      const news = readStateEvents(stateFile).filter((e) => e['event'] === 'session/new')
      assert.equal(news.length, 2, 'rewind must invalidate cursor and open a fresh session/new')
      assert.notEqual(news[0]!['sessionId'], news[1]!['sessionId'])

      // Rewound turn 2 must have been pruned from acp_turns (keeping turn 1 + new turn 2 = 2 total, not 3)
      const afterRewindTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, rootConvId)
        .value as AcpTurnsSessionDoc
      assert.equal(afterRewindTurns.turns.length, 2, 'helmx.rewind must prune rewound archived turn by assistantEntryId')
    } finally {
      await stack.close()
    }
  })

  test('T5: unresumable evicted rebuild emits info notice; persisted inFlight=true crash recovery emits warning notice and resets inFlight=false', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'helmx-acp-t5-'))
    const dataDir = join(rootDir, 'data')
    const repoDir = join(rootDir, 'repo')
    const stateFile = join(rootDir, 't5-state.json')
    try {
      // Part A: Unresumable agent parked -> rebuild + info notification
      const stack1 = await openHubStack('helmx-acp-t5a-', { dataDir, repoDir })
      const convId = stack1.rootConvId
      try {
        await saveFakeAcpAgent(stack1.kernel, {
          id: 'unres',
          env: {
            FAKE_ACP_STATE_FILE: stateFile,
            FAKE_ACP_RESUMABLE: '0',
            FAKE_ACP_LOADABLE: '0',
          },
        })
        await stack1.kernel.conversations.updateConversation(convId, { model: 'acp/unres/fake-model-1' })

        await stack1.kernel.conversations.submitInput(convId, 'unres-turn-1')
        await waitForConvIdle(stack1.kernel, convId, 1)

        // Park warm idle process -> slot is evicted and runtime doc flips to standby
        const parked = (await stack1.kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'park', {
          agentId: 'unres',
        })) as { parkedProcesses: number }
        assert.equal(parked.parkedProcesses, 1)
        const runtimeAfterPark = stack1.kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, convId)
          .value as AcpSessionRuntimeDoc
        assert.equal(runtimeAfterPark.processState, 'standby')

        // Turn 2 -> prefix matches, but agent cannot cold resume -> fresh session/new + handoff + info notice
        await stack1.kernel.conversations.submitInput(convId, 'unres-turn-2')
        await waitForConvIdle(stack1.kernel, convId, 2)

        const news = readStateEvents(stateFile).filter((e) => e['event'] === 'session/new')
        assert.equal(news.length, 2, 'unresumable evicted process must rebuild via session/new')
        const infoNotice = stack1.notifications.find(
          (n) => n.conversationId === convId && n.level === 'info' && localizedBodyText(n.body).includes('不支持跨进程恢复'),
        )
        assert.ok(infoNotice !== undefined, 'must emit info notice on unresumable rebuild')
      } finally {
        await stack1.close(true)
      }

      // Part B: Simulate Hub crash mid-flight (`inFlight: true` in SQLite `acp_session`) and restart Hub
      const persistedBefore = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
      assert.equal(persistedBefore.inFlight, false)
      writeSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId, {
        ...persistedBefore,
        inFlight: true,
      })

      const stack2 = await openHubStack('helmx-acp-t5b-', { dataDir, repoDir })
      try {
        const beforeSeq = stack2.kernel.conversations.getConversation(convId).completionSeq
        await stack2.kernel.conversations.submitInput(convId, 'after-crash-recovery')
        await waitForConvIdle(stack2.kernel, convId, beforeSeq + 1)

        const prompts = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
        const lastPrompt = String(prompts[prompts.length - 1]!['promptText'])
        assert.ok(
          lastPrompt.includes('<interruption_recovery>'),
          'inFlight=true crash recovery must attach interruption check prompt',
        )
        const warnNotice = stack2.notifications.find(
          (n) => n.conversationId === convId && n.level === 'warning' && localizedBodyText(n.body).includes('意外中断'),
        )
        assert.ok(warnNotice !== undefined, 'crash recovery must emit observable warning notification')
      } finally {
        await stack2.close(true)
      }

      const persistedAfter = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
      assert.equal(persistedAfter.inFlight, false, 'inFlight must reset to false after recovery settlement')
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('T6: in-run steer relay keeps warm slot & same live.run, followUp waits without cancel, promote triggers steer relay, and abortConversation hard-aborts', async () => {
    const stack = await openHubStack('helmx-acp-t6-')
    const stateFile = join(stack.rootDir, 't6-state.json')
    try {
      const { kernel, rootConvId } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'gated',
        env: {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
        },
      })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/gated/fake-model-1' })

      // Start turn 1 and wait until ACP is live in-flight (activeTurn populated in ephemeral acp_runtime)
      const sub1 = await kernel.conversations.submitInput(rootConvId, 'turn-1-running')
      const wait1Promise = kernel.conversations.waitForInput(rootConvId, sub1.submissionId)

      await waitFor(
        () => {
          const rt = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, rootConvId)
            .value as AcpSessionRuntimeDoc | null
          return rt?.activeTurn?.status === 'running' && (rt.activeTurn.toolSteps.length ?? 0) >= 1
        },
        { timeoutMs: 10_000 },
      )
      // Verify zero mid-turn SQLite writes to durable `acp_turns`
      assert.equal(readSessionDocRow(stack.dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, rootConvId), undefined)

      // Busy agent modification/removal MUST reject with 409 acp_agent_busy
      await assert.rejects(
        kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'gated' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_busy' && err.status === 409,
      )

      // 1) Queue a followUp while turn 1 is active -> MUST NOT trigger session/cancel!
      const followSub = await kernel.conversations.submitInput(rootConvId, 'queued-followup-after-steer', {
        whenBusy: 'followUp',
      })
      const waitFollowPromise = kernel.conversations.waitForInput(rootConvId, followSub.submissionId)
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(
        readStateEvents(stateFile).filter((e) => e['event'] === 'session/cancel').length,
        0,
        'followUp must NOT trigger session/cancel',
      )

      // 2) Submit mid-turn steer -> immediately triggers session/cancel, absorbs steer inside SAME live.run,
      //    and keeps warm slot alive! Initial submission wait resolves with final post-steer answer.
      await kernel.conversations.submitInput(rootConvId, 'mid-turn-steer-pivot', { whenBusy: 'steer' })

      const res1 = await wait1Promise
      assert.ok(res1.text.includes('PRE_STEER_PARTIAL_1'), 'pre-steer text must remain in single AssistantMessage')
      assert.ok(
        res1.text.includes('mid-turn-steer-pivot'),
        `initial submission.wait() must resolve with post-steer answer, got: ${res1.text}`,
      )

      // 3) Queued followUp runs ONLY after the steered run finishes, on the same warm slot
      const followRes = await waitFollowPromise
      assert.ok(followRes.text.includes('queued-followup-after-steer'))

      // 4) Next normal turn STILL hits incremental_warm (1 session/new total across initial + steer + followUp + normal)
      const beforeSeq = kernel.conversations.getConversation(rootConvId).completionSeq
      await kernel.conversations.submitInput(rootConvId, 'next-normal-warm-turn')
      await waitForConvIdle(kernel, rootConvId, beforeSeq + 1)

      const evs = readStateEvents(stateFile)
      assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 1, 'warm slot must survive steer + followUp + next turn')
      assert.equal(evs.filter((e) => e['event'] === 'session/cancel').length, 1, 'only the steer should send session/cancel')
      const prompts = evs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(prompts.length, 4)
      assert.ok(String(prompts[1]!['promptText']).includes('<steered_turn_context>'))
      assert.ok(String(prompts[1]!['promptText']).includes('mid-turn-steer-pivot'))
      assert.equal(prompts[2]!['promptText'], 'queued-followup-after-steer')
      assert.equal(prompts[3]!['promptText'], 'next-normal-warm-turn')

      // Verify archived turn 1 recorded exact steeredInputs anchor
      const turnsDoc = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, rootConvId)
        .value as AcpTurnsSessionDoc
      assert.equal(turnsDoc.turns[0]!.steeredInputs?.length, 1)
      assert.ok((turnsDoc.turns[0]!.steeredInputs![0]!.afterContentIndex ?? 0) > 0)

      // 5) promoteQueuedInput on a queued followUp immediately triggers session/cancel + steer relay
      const promoteStateFile = join(stack.rootDir, 't6-promote-state.json')
      await saveFakeAcpAgent(kernel, {
        id: 'promote-agent',
        env: {
          FAKE_ACP_STATE_FILE: promoteStateFile,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
        },
      })
      const convPromote = await kernel.conversations.createConversation({
        title: 'promote-test',
        model: 'acp/promote-agent/fake-model-1',
      })
      const pSub1 = await kernel.conversations.submitInput(convPromote.id, 'promote-initial')
      const pWait1 = kernel.conversations.waitForInput(convPromote.id, pSub1.submissionId)
      await waitFor(
        () => readStateEvents(promoteStateFile).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )
      const qFollow = await kernel.conversations.submitInput(convPromote.id, 'promoted-to-steer-now', {
        whenBusy: 'followUp',
      })
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(
        readStateEvents(promoteStateFile).filter((e) => e['event'] === 'session/cancel').length,
        0,
        'unpromoted followUp must not trigger cancel',
      )
      const promoted = await kernel.conversations.promoteQueuedInput(convPromote.id, {
        submissionId: Number(qFollow.submissionId),
      })
      assert.deepEqual(promoted, { status: 'promoted' })

      const pRes1 = await pWait1
      assert.ok(pRes1.text.includes('promoted-to-steer-now'), 'promote must trigger immediate steer relay in same run')
      const pEvs = readStateEvents(promoteStateFile)
      assert.equal(pEvs.filter((e) => e['event'] === 'session/new').length, 1)
      assert.equal(pEvs.filter((e) => e['event'] === 'session/cancel').length, 1)

      // 6) Explicit abortConversation still sends session/cancel and settles aborted
      const stateFile2 = join(stack.rootDir, 't6-abort-state.json')
      await saveFakeAcpAgent(kernel, {
        id: 'hanging',
        env: {
          FAKE_ACP_STATE_FILE: stateFile2,
          FAKE_ACP_HANG_MS: '8000',
        },
      })
      const conv2 = await kernel.conversations.createConversation({
        title: 'abort-test',
        model: 'acp/hanging/fake-model-1',
      })
      await kernel.conversations.submitInput(conv2.id, 'hang-and-abort')
      await waitFor(
        () => readStateEvents(stateFile2).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )
      await kernel.conversations.abortConversation(conv2.id)
      await waitFor(
        () => {
          const c = kernel.conversations.getConversation(conv2.id)
          return c.status === 'idle' || c.status === 'done'
        },
        { timeoutMs: 10_000 },
      )
      const cancels = readStateEvents(stateFile2).filter((e) => e['event'] === 'session/cancel')
      assert.ok(cancels.length >= 1, 'explicit abortConversation must send session/cancel')
    } finally {
      await stack.close()
    }
  })

  test('T7: side-effect non-replay guard stops auto-retry on post-dispatch crash; manual continue executes as new task', async () => {
    const stack = await openHubStack('helmx-acp-t7-')
    const stateFile = join(stack.rootDir, 't7-state.json')
    const crashOnceFile = join(stack.rootDir, 't7-crash-once.flag')
    try {
      const { kernel, rootConvId } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'crasher',
        env: {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_CRASH_ON_PROMPT: '1',
          FAKE_ACP_CRASH_ONCE_FILE: crashOnceFile,
        },
      })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/crasher/fake-model-1' })

      await kernel.conversations.submitInput(rootConvId, 'do-side-effect')
      await waitFor(
        () => kernel.conversations.getConversation(rootConvId).status === 'error',
        { timeoutMs: 15_000 },
      )
      const afterCrash = kernel.conversations.getConversation(rootConvId)
      assert.equal(afterCrash.status, 'error')

      // Strictly 1 session/prompt dispatched — GenerationTask did NOT auto-replay!
      const promptsAfterCrash = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
      assert.equal(promptsAfterCrash.length, 1, 'must NOT auto-replay session/prompt after crash')

      // Human manually triggers Continue -> new taskId runs and succeeds
      await kernel.conversations.continueConversation(rootConvId)
      await waitFor(
        () => kernel.conversations.getConversation(rootConvId).status === 'done',
        { timeoutMs: 15_000 },
      )
      const afterContinue = kernel.conversations.getConversation(rootConvId)
      assert.equal(afterContinue.status, 'done')
      const promptsAfterContinue = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
      assert.equal(promptsAfterContinue.length, 2, 'manual Continue should dispatch the 2nd prompt')
    } finally {
      await stack.close()
    }
  })

  test('T12 + priority:250 inheritance & nested capacity guard: liveTasks blocks disable, idle disable cleans catalog, delete cascades sessionDocs, nested sync 429', async () => {
    const stack = await openHubStack('helmx-acp-t12-')
    const stateFile = join(stack.rootDir, 't12-state.json')
    const gateFile = join(stack.rootDir, 't12-gate.txt')
    const defaultCwd = join(stack.rootDir, 'agent-default-cwd')
    mkdirSync(defaultCwd, { recursive: true })
    try {
      const { kernel, rootConvId, dataDir } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'cap1',
        defaultNodeId: 'local',
        defaultCwd,
        maxConcurrentSessions: 1,
        env: {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_LIVE_GATE_FILE: gateFile,
        },
      })

      // Priority 250 inheritance test: set global defaultModel -> acp/cap1/fake-model-1, omit model/nodeId/cwd on spawn
      await kernel.models.setDefaultModel('acp/cap1/fake-model-1')
      let seenReq: AgentSpawnRequest | undefined
      await kernel.plugins.runHookAround(
        'agent_spawn',
        {
          parentConversationId: rootConvId,
          prompt: 'pre-worktree check',
        } satisfies AgentSpawnRequest,
        async (req) => {
          seenReq = req
          return 'ok'
        },
      )
      assert.equal(seenReq?.nodeId, 'local')
      assert.equal(seenReq?.cwd, defaultCwd, 'priority 250 must resolve global defaultModel and fill agent.defaultCwd')
      await kernel.models.setDefaultModel('faux/faux-1')

      // Start an in-flight turn on conv2 (maxConcurrentSessions = 1)
      const conv2 = await kernel.conversations.createConversation({
        title: 't12-conv',
        model: 'acp/cap1/fake-model-1',
      })
      await kernel.conversations.submitInput(conv2.id, 'hold-slot-1')
      await waitFor(
        () => {
          const rt = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv2.id)
            .value as AcpSessionRuntimeDoc | null
          return rt?.activeTurn?.status === 'running'
        },
        { timeoutMs: 10_000 },
      )

      // 1) Synchronous nested spawn targeting same agentId while parent holds the only slot -> 429 acp_nested_capacity_risk
      await assert.rejects(
        kernel.plugins.runHookAround(
          'agent_spawn',
          {
            parentConversationId: conv2.id,
            model: 'acp/cap1/fake-model-1',
            prompt: 'sync nested child',
          } satisfies AgentSpawnRequest,
          async () => 'should-not-run',
        ),
        (err: unknown) => err instanceof HelmxError && err.code === 'acp_nested_capacity_risk' && err.status === 429,
      )

      // 2) While turn is in flight, disabling builtin:acp is hard-blocked with 409 plugin_has_live_tasks
      await assertRejectsCode(() => kernel.plugins.disable(ACP_PLUGIN_ID), 'plugin_has_live_tasks', 409)

      // Release gate and wait for settlement
      writeFileSync(gateFile, 'OK', 'utf8')
      await waitForConvIdle(kernel, conv2.id, 1)

      // Verify durable rows exist before delete
      assert.ok(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, conv2.id) !== undefined)
      assert.ok(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv2.id) !== undefined)

      // 3) Deleting conversation atomically cascades both acp_session & acp_turns rows
      await kernel.conversations.deleteConversation(conv2.id)
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, conv2.id), undefined)
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv2.id), undefined)

      // 4) Idle plugin disables cleanly (after turn_settled finishes) and acp/* disappears from ModelCatalog immediately
      await waitFor(
        async () => {
          try {
            await kernel.plugins.disable(ACP_PLUGIN_ID)
            return true
          } catch (err) {
            if (err instanceof HelmxError && err.code === 'plugin_has_live_tasks') return false
            throw err
          }
        },
        { timeoutMs: 5_000 },
      )
      const catalogAfterDisable = await kernel.models.listModels()
      assert.equal(
        catalogAfterDisable.models.some((m) => m.provider === 'acp'),
        false,
        'disabling builtin:acp must immediately remove all acp/* models from ModelCatalog',
      )
    } finally {
      await stack.close()
    }
  })

  test('T13: acp.probe captures usage_update.size into active model contextWindow without fabricating other models', async () => {
    const stack = await openHubStack('helmx-acp-t13-')
    try {
      const { kernel } = stack
      const probed = (await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'probe', {
        nodeId: 'local',
        command: process.execPath,
        args: [FAKE_ACP_CLI],
        env: { FAKE_ACP_USAGE_WINDOW: '1000000' },
      })) as {
        ok: boolean
        availableModels: Array<{ id: string; contextWindow?: number }>
        diagnostics: string[]
      }

      assert.equal(probed.ok, true)
      const activeModel = probed.availableModels.find((m) => m.id === 'fake-model-1')
      const inactiveModel = probed.availableModels.find((m) => m.id === 'fake-model-2')
      assert.equal(activeModel?.contextWindow, 1_000_000)
      assert.equal(inactiveModel?.contextWindow, undefined, 'must never fabricate contextWindow for non-active models')
      assert.ok(probed.diagnostics.some((d) => d.includes('contextWindow=1000000')))
    } finally {
      await stack.close()
    }
  })

  test('T14: full-lifecycle usage_update capture, live streaming, idle updates, park persistence, turn-2+ soft-error detection, and rewind/reset invalidation', async () => {
    const stack = await openHubStack('helmx-acp-t14-')
    const gateFile = join(stack.rootDir, 'live-occ.gate')
    try {
      const { kernel, dataDir } = stack

      // 1) Live mid-turn streaming -> settlement -> park persistence
      await saveFakeAcpAgent(kernel, {
        id: 'occ-live',
        name: 'Occupancy Live',
        env: {
          FAKE_ACP_USAGE_WINDOW: '1000000',
          FAKE_ACP_LIVE_GATE_FILE: gateFile,
        },
      })
      const conv1 = await kernel.conversations.createConversation({
        title: 'occ-live-conv',
        model: 'acp/occ-live/fake-model-1',
      })
      await kernel.conversations.submitInput(conv1.id, 'stream occupancy')

      // Mid-turn usage_update (12000 / 1M) appears live on ephemeral acp_runtime (and activeTurn) with zero mid-turn acp_turns SQLite writes
      await waitFor(
        () => {
          const rt = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv1.id)
            .value as AcpSessionRuntimeDoc | null
          return (
            rt?.contextUsed === 12000 &&
            rt?.contextSize === 1_000_000 &&
            rt?.activeTurn?.contextUsed === 12000 &&
            rt?.activeTurn?.contextSize === 1_000_000
          )
        },
        { timeoutMs: 10_000 },
      )
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id), undefined)

      // Release gate -> emits 34000 / 1M and settles
      writeFileSync(gateFile, 'OK', 'utf8')
      await waitForConvIdle(kernel, conv1.id, 1)

      const settledRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv1.id)
        .value as AcpSessionRuntimeDoc | null
      const settledTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(settledRuntime?.processState, 'warm')
      assert.equal(settledRuntime?.contextUsed, 34000)
      assert.equal(settledRuntime?.contextSize, 1_000_000)
      assert.equal(settledTurns?.lastBinding?.contextUsed, 34000)
      assert.equal(settledTurns?.lastBinding?.contextSize, 1_000_000)
      assert.equal(settledTurns?.turns[0]?.contextUsed, 34000)
      assert.equal(settledTurns?.turns[0]?.contextSize, 1_000_000)
      // Billable usage stays separate (12 + 8 = 20, NOT inflated by 34000)
      assert.equal(settledTurns?.turns[0]?.usage?.totalTokens, 20)

      // Parking process preserves contextUsed/contextSize in standby runtime and durable SQLite acp_turns.lastBinding
      await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'occ-live' })
      const parkedRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv1.id)
        .value as AcpSessionRuntimeDoc | null
      assert.equal(parkedRuntime?.processState, 'standby')
      assert.equal(parkedRuntime?.contextUsed, 34000)
      assert.equal(parkedRuntime?.contextSize, 1_000_000)
      const persistedTurnsRow = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id) as AcpTurnsSessionDoc
      assert.equal(persistedTurnsRow.lastBinding?.contextUsed, 34000)
      assert.equal(persistedTurnsRow.lastBinding?.contextSize, 1_000_000)

      // helmx.rewind clears stale contextUsed while keeping contextSize
      await kernel.events.dispatchInternalOnly('conversation.entry', {
        type: 'conversation.entry',
        conversationId: conv1.id,
        entry: { id: 'rw1', kind: 'helmx.rewind' },
      })
      const afterRewindRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv1.id)
        .value as AcpSessionRuntimeDoc | null
      const afterRewindTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(afterRewindRuntime?.contextUsed, undefined)
      assert.equal(afterRewindRuntime?.contextSize, 1_000_000)
      assert.equal(afterRewindTurns?.lastBinding?.contextUsed, undefined)
      assert.equal(afterRewindTurns?.lastBinding?.contextSize, 1_000_000)

      // pi.reset clears BOTH contextUsed and contextSize
      await kernel.events.dispatchInternalOnly('conversation.entry', {
        type: 'conversation.entry',
        conversationId: conv1.id,
        entry: { id: 'rs1', kind: 'pi.reset' },
      })
      const afterResetRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv1.id)
        .value as AcpSessionRuntimeDoc | null
      const afterResetTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(afterResetRuntime?.contextUsed, undefined)
      assert.equal(afterResetRuntime?.contextSize, undefined)
      assert.equal(afterResetTurns?.lastBinding?.contextUsed, undefined)
      assert.equal(afterResetTurns?.lastBinding?.contextSize, undefined)
      assert.deepEqual(afterResetTurns?.turns, [], 'pi.reset must clear archived acp_turns.turns')

      // 2) Idle usage_update after turn settlement + turn 2+ agy soft error STILL caught with usage_update.used > 0
      await saveFakeAcpAgent(kernel, {
        id: 'occ-idle-soft',
        name: 'Occupancy Idle SoftErr',
        env: {
          FAKE_ACP_USAGE_WINDOW: '1000000',
          FAKE_ACP_IDLE_USAGE_USED: '27500',
          FAKE_ACP_IDLE_USAGE_DELAY_MS: '30',
          FAKE_ACP_SOFT_ERROR_ON_TURN_2: '1',
        },
      })
      const conv2 = await kernel.conversations.createConversation({
        title: 'occ-idle-soft-conv',
        model: 'acp/occ-idle-soft/fake-model-1',
      })
      await kernel.conversations.submitInput(conv2.id, 'turn 1 ok')
      await waitForConvIdle(kernel, conv2.id, 1)

      // Wait for post-turn idle usage_update (27500 / 1M) to be captured by restored idle slot listener
      await waitFor(
        () => {
          const rt = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv2.id)
            .value as AcpSessionRuntimeDoc | null
          const turns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv2.id)
            .value as AcpTurnsSessionDoc | null
          return rt?.contextUsed === 27500 && turns?.lastBinding?.contextUsed === 27500
        },
        { timeoutMs: 5_000 },
      )

      // Turn 2 emits usage_update { used: 50000, size: 1000000 } + AGY_SOFT_ERROR_MARKER (no billable usage)
      // Must settle as error (NOT swallowed) AND persist latest occupancy (50000 / 1M) on lastBinding + failed trace
      await kernel.conversations.submitInput(conv2.id, 'turn 2 soft error')
      const conv2AfterTurn2 = await waitForConvIdle(kernel, conv2.id, 2)
      assert.equal(conv2AfterTurn2.status, 'error', 'turn 2+ agy soft error must still fail even when usage_update.used > 0')
      const turnsAfterErr = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv2.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(turnsAfterErr?.lastBinding?.contextUsed, 50000)
      assert.equal(turnsAfterErr?.lastBinding?.contextSize, 1_000_000)
      const failedTrace = turnsAfterErr?.turns[turnsAfterErr.turns.length - 1]
      assert.equal(failedTrace?.status, 'failed')
      assert.equal(failedTrace?.contextUsed, 50000)
      assert.equal(failedTrace?.contextSize, 1_000_000)

      // 3) session/load captures usage_update while suppressing replay text; fresh session/new clears stale contextUsed
      await saveFakeAcpAgent(kernel, {
        id: 'occ-load',
        name: 'Occupancy Load',
        env: {
          FAKE_ACP_RESUMABLE: '0',
          FAKE_ACP_LOADABLE: '1',
          FAKE_ACP_USAGE_WINDOW: '1000000',
          FAKE_ACP_USAGE_LOAD_USED: '18500',
          FAKE_ACP_USAGE_TURN_USED: '18500',
        },
      })
      await saveFakeAcpAgent(kernel, {
        id: 'occ-silent',
        name: 'Occupancy Silent',
        env: {},
      })
      const conv3 = await kernel.conversations.createConversation({
        title: 'occ-load-conv',
        model: 'acp/occ-load/fake-model-1',
      })
      await kernel.conversations.submitInput(conv3.id, 'load turn 1')
      await waitForConvIdle(kernel, conv3.id, 1)
      await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'occ-load' })
      // Clear runtime to prove cold session/load re-populates occupancy while suppressing replay chunks
      await kernel.conversations.submitInput(conv3.id, 'load turn 2')
      await waitForConvIdle(kernel, conv3.id, 2)
      const afterLoadTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv3.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(afterLoadTurns?.lastBinding?.contextUsed, 18500)
      assert.equal(afterLoadTurns?.lastBinding?.contextSize, 1_000_000)
      const loadTurn2 = afterLoadTurns?.turns[afterLoadTurns.turns.length - 1]
      assert.ok(loadTurn2 !== undefined)
      const loadDetail = await kernel.conversations.getConversationDetail(conv3.id)
      const loadDetailText = JSON.stringify(loadDetail.entries)
      assert.equal(loadDetailText.includes('REPLAYED_HISTORY_SHOULD_NOT_APPEAR'), false)

      // Switching to a fresh session/new on a silent agent clears stale contextUsed/contextSize
      await kernel.conversations.updateConversation(conv3.id, { model: 'acp/occ-silent/fake-model-1' })
      await kernel.conversations.submitInput(conv3.id, 'fresh silent turn')
      await waitForConvIdle(kernel, conv3.id, 3)
      const afterSilentRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, conv3.id)
        .value as AcpSessionRuntimeDoc | null
      const afterSilentTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv3.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(afterSilentRuntime?.contextUsed, undefined)
      assert.equal(afterSilentRuntime?.contextSize, undefined)
      assert.equal(afterSilentTurns?.lastBinding?.contextUsed, undefined)
      assert.equal(afterSilentTurns?.lastBinding?.contextSize, undefined)
    } finally {
      await stack.close()
    }
  })

  test('T15 E2E native timeline: interleaved [thinking -> execute -> text -> read -> text] splits blocks, anchors afterContentIndex, and renders native StepGroup + TraceRow in buildTimelineItems', async () => {
    const stack = await openHubStack('helmx-acp-t15-')
    try {
      const { kernel } = stack
      await saveFakeAcpAgent(kernel, {
        id: 'interleaved',
        name: 'Interleaved Agent',
        env: { FAKE_ACP_INTERLEAVED_TIMELINE: '1' },
      })
      const conv = await kernel.conversations.createConversation({
        title: 'interleaved-timeline',
        model: 'acp/interleaved/fake-model-1',
      })

      await kernel.conversations.submitInput(conv.id, 'inspect repo and read app.ts')
      const settled = await waitForConvIdle(kernel, conv.id, 1)
      assert.equal(settled.status, 'done')

      const detail = await kernel.conversations.getConversationDetail(conv.id)
      const assistantEntries = detail.entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(assistantEntries.length, 1)
      const asstMsg = assistantEntries[0]!.model?.[0] as {
        content?: Array<{ type: string; text?: string; thinking?: string }>
        stopReason?: string
      }
      assert.equal(asstMsg.stopReason, 'stop')
      assert.deepEqual(
        asstMsg.content?.map((b) => b.type),
        ['thinking', 'text', 'text'],
        'provider must split blocks at tool boundaries while keeping pi.assistant 100% pure (zero toolCall)',
      )
      assert.equal(asstMsg.content?.[0]?.thinking, 'Checking git status...')
      assert.equal(asstMsg.content?.[1]?.text, 'Now reading the modified file.')
      assert.equal(asstMsg.content?.[2]?.text, 'All done.')

      const turnsDoc = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv.id)
        .value as AcpTurnsSessionDoc
      assert.equal(turnsDoc.turns.length, 1)
      const archived = turnsDoc.turns[0]!
      assert.equal(archived.assistantEntryId, String(assistantEntries[0]!.id))
      assert.equal(archived.toolSteps.length, 2)
      assert.equal(archived.toolSteps[0]!.toolName, 'bash')
      assert.equal(archived.toolSteps[0]!.afterContentIndex, 1)
      assert.deepEqual(archived.toolSteps[0]!.input, { command: 'git status --short' })
      assert.equal(archived.toolSteps[0]!.resultText, 'M src/app.ts\n')
      assert.deepEqual(archived.toolSteps[0]!.presentationMeta, { exitCode: 0 })
      assert.equal(archived.toolSteps[1]!.toolName, 'read')
      assert.equal(archived.toolSteps[1]!.afterContentIndex, 2)
      assert.deepEqual(archived.toolSteps[1]!.input, { path: 'src/app.ts', offset: 1 })
      assert.equal(archived.toolSteps[1]!.resultText, 'export const app = 1\n')

      // Feed real persisted entries + settled external traces directly into Web's buildTimelineItems!
      const timeline = buildTimelineItems(detail.entries, {
        externalTraces: { settled: turnsDoc.turns },
      })
      const assistantTurn = timeline.find((item): item is AssistantTurn => item.kind === 'assistant')
      assert.ok(assistantTurn !== undefined, 'Expected native AssistantTurn in timeline')
      assert.equal(assistantTurn.segments.length, 4)

      // Segment 0: StepGroup containing [thinking, bash]
      const seg0 = assistantTurn.segments[0]!
      assert.equal(seg0.kind, 'step-group')
      if (seg0.kind === 'step-group') {
        assert.equal(seg0.steps.length, 2)
        assert.equal(seg0.steps[0]!.kind, 'thinking')
        if (seg0.steps[0]!.kind === 'thinking') {
          assert.equal(seg0.steps[0]!.thinking.text, 'Checking git status...')
        }
        assert.equal(seg0.steps[1]!.kind, 'tool')
        if (seg0.steps[1]!.kind === 'tool') {
          assert.equal(seg0.steps[1]!.tool.toolName, 'bash')
          assert.deepEqual(seg0.steps[1]!.tool.input, { command: 'git status --short' })
          assert.equal(seg0.steps[1]!.tool.resultText, 'M src/app.ts\n')
          assert.deepEqual(seg0.steps[1]!.tool.presentationMeta, { exitCode: 0 })
        }
      }

      // Segment 1: interleaved markdown text
      const seg1 = assistantTurn.segments[1]!
      assert.equal(seg1.kind, 'text')
      if (seg1.kind === 'text') assert.equal(seg1.text, 'Now reading the modified file.')

      // Segment 2: StepGroup containing [read]
      const seg2 = assistantTurn.segments[2]!
      assert.equal(seg2.kind, 'step-group')
      if (seg2.kind === 'step-group') {
        assert.equal(seg2.steps.length, 1)
        assert.equal(seg2.steps[0]!.kind, 'tool')
        if (seg2.steps[0]!.kind === 'tool') {
          assert.equal(seg2.steps[0]!.tool.toolName, 'read')
          assert.deepEqual(seg2.steps[0]!.tool.input, { path: 'src/app.ts', offset: 1 })
          assert.equal(seg2.steps[0]!.tool.resultText, 'export const app = 1\n')
        }
      }

      // Segment 3: final markdown text
      const seg3 = assistantTurn.segments[3]!
      assert.equal(seg3.kind, 'text')
      if (seg3.kind === 'text') assert.equal(seg3.text, 'All done.')
    } finally {
      await stack.close()
    }
  })

  test('T16 E2E Plan Mode parity: warm ACP slot survives /plan ON->OFF, session/set_mode switches in-place, approvalMode:auto escalates write permission to AskDoc in read-only mode, and /api/mcp filters & blocks live', async () => {
    const stack = await openHubStack('helmx-acp-t16-')
    const stateFile = join(stack.rootDir, 't16-state.json')
    try {
      const { kernel } = stack
      const hubHandler = createHubHandler({ kernel: kernel as never })
      const postMcpWithToken = async (token: string, body: unknown) => {
        const res = await hubHandler(
          new Request('http://127.0.0.1:3202/api/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
          }),
        )
        assert.equal(res.status, 200)
        return (await res.json()) as {
          result?: {
            tools?: Array<{ name: string }>
            isError?: boolean
            content?: Array<{ text: string }>
          }
        }
      }

      await saveFakeAcpAgent(kernel, {
        id: 'plan-acp',
        name: 'Plan ACP',
        approvalMode: 'auto',
        env: {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_MCP_HTTP: '1',
          FAKE_ACP_MODES: '1',
          FAKE_ACP_PERMISSION: '1',
          FAKE_ACP_PERMISSION_ON_TURN: '2',
          FAKE_ACP_PERMISSION_KIND: 'edit',
        },
      })

      const conv = await kernel.conversations.createConversation({
        title: 'plan-parity',
        model: 'acp/plan-acp/fake-model-1',
      })

      // Turn 1 (normal mode): opens warm ACP slot and mints hxr~ token
      await kernel.conversations.submitInput(conv.id, 'turn 1 normal')
      await waitForConvIdle(kernel, conv.id, 1)

      const events1 = readStateEvents(stateFile)
      const sessionNew1 = events1.find((e) => e['event'] === 'session/new') as {
        sessionId: string
        mcpServers: Array<{ headers?: Array<{ name: string; value: string }> }>
      }
      assert.ok(sessionNew1 !== undefined, 'expected initial session/new')
      const authVal = sessionNew1.mcpServers[0]?.headers?.find((h) => h.name === 'Authorization')?.value ?? ''
      assert.ok(authVal.startsWith('Bearer hxr~'), `expected hxr~ token in session/new, got ${authVal}`)
      const hxrToken = authVal.slice('Bearer '.length)

      // Live /api/mcp in normal mode: discover includes mutating action (builtin:steps.clear)
      const discoverNormal = await postMcpWithToken(hxrToken, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: MCP_META_TOOL_NAME, arguments: { discover: true, pluginId: 'builtin:steps' } },
      })
      const normalStepsText = discoverNormal.result?.content?.[0]?.text ?? ''
      assert.ok(normalStepsText.includes('builtin:steps.clear'), 'normal mode must expose mutating action')

      // Enter Plan Mode via real builtin:plan.set_mode
      await kernel.plugins.invokeAction('builtin:plan', 'set_mode', {
        conversationId: conv.id,
        mode: 'planning',
      })

      // Live /api/mcp with SAME hxr~ token while in Plan Mode:
      // discover filters out mutating actions AND tools/call blocks mutating action with action_read_only_violation!
      const discoverInPlan = await postMcpWithToken(hxrToken, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: MCP_META_TOOL_NAME, arguments: { discover: true, pluginId: 'builtin:steps' } },
      })
      const planStepsText = discoverInPlan.result?.content?.[0]?.text ?? ''
      assert.equal(planStepsText.includes('builtin:steps.clear'), false, 'Plan Mode must filter mutating action from discover')
      assert.ok(planStepsText.includes('builtin:steps.get'), 'Plan Mode must preserve read-only action')

      const callMutateInPlan = await postMcpWithToken(hxrToken, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: MCP_META_TOOL_NAME, arguments: { actionId: 'builtin:steps.clear', input: {} } },
      })
      assert.equal(callMutateInPlan.result?.isError, true)
      assert.ok(
        (callMutateInPlan.result?.content?.[0]?.text ?? '').includes('action_read_only_violation'),
        `expected action_read_only_violation, got ${callMutateInPlan.result?.content?.[0]?.text}`,
      )

      // Turn 2 (in Plan Mode): Fake CLI requests `edit` permission on turn 2.
      // Despite approvalMode: 'auto', read-only Layer 2 MUST escalate to human AskDoc!
      await kernel.conversations.submitInput(conv.id, 'turn 2 in plan mode')
      await waitFor(
        () => kernel.asks.listAsks({ conversationId: conv.id, status: 'pending' }).length > 0,
        { timeoutMs: 10_000 },
      )
      const pendingAsks = kernel.asks.listAsks({ conversationId: conv.id, status: 'pending' })
      assert.equal(pendingAsks.length, 1)
      assert.equal(pendingAsks[0]!.kind, 'approval')
      const askDesc = localizedBodyText(pendingAsks[0]!.description)
      assert.ok(
        askDesc.toLowerCase().includes('read-only'),
        `expected read-only warning in escalated AskDoc, got: ${askDesc}`,
      )
      await kernel.asks.answerAsk(
        pendingAsks[0]!.id,
        { decision: 'reject_once' },
        pendingAsks[0]!.expectedStateSeq,
      )
      await waitForConvIdle(kernel, conv.id, 2)

      // Exit Plan Mode via real builtin:plan.set_mode
      await kernel.plugins.invokeAction('builtin:plan', 'set_mode', {
        conversationId: conv.id,
        mode: 'normal',
      })

      // Live /api/mcp with SAME hxr~ token after exiting Plan Mode restores mutating actions
      const discoverRestored = await postMcpWithToken(hxrToken, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: MCP_META_TOOL_NAME, arguments: { discover: true, pluginId: 'builtin:steps' } },
      })
      assert.ok(
        (discoverRestored.result?.content?.[0]?.text ?? '').includes('builtin:steps.clear'),
        'exiting Plan Mode must immediately restore mutating actions over live MCP',
      )

      // Turn 3 (normal mode again): still SAME warm ACP process!
      await kernel.conversations.submitInput(conv.id, 'turn 3 back to normal')
      await waitForConvIdle(kernel, conv.id, 3)

      const allEvents = readStateEvents(stateFile)
      const allSessionNews = allEvents.filter((e) => e['event'] === 'session/new')
      assert.equal(allSessionNews.length, 1, 'warm ACP process must NOT restart across Plan Mode ON->OFF')
      const allPrompts = allEvents.filter((e) => e['event'] === 'session/prompt')
      assert.equal(allPrompts.length, 3)
      assert.equal(allPrompts[0]!['sessionId'], allPrompts[1]!['sessionId'])
      assert.equal(allPrompts[1]!['sessionId'], allPrompts[2]!['sessionId'])
      const setModes = allEvents.filter((e) => e['event'] === 'session/set_mode')
      assert.deepEqual(
        setModes.map((e) => e['modeId']),
        ['plan', 'code'],
      )
      const planTurnPrompt = String(allPrompts[1]!['promptText'])
      assert.ok(planTurnPrompt.includes('<plan_mode>'))
      assert.equal(planTurnPrompt.includes('<read_only_mode>'), false, 'builtin:plan coversReadOnly must suppress duplicate <read_only_mode>')
      for (const nativeOnly of ['ask_user', 'plan_save', 'plan_propose']) {
        assert.equal(planTurnPrompt.includes(nativeOnly), false, `external plan prompt must not leak native tool ${nativeOnly}`)
      }
      assert.equal(String(allPrompts[2]!['promptText']).includes('<plan_mode>'), false)
    } finally {
      await stack.close()
    }
  })

  test('T17 E2E first-turn <helmx_session_context>, memory update zero-restart, fork acp_turns deep-copy, and mcpAllowKey rebuild notice + [Executed] handoff', async () => {
    const stack = await openHubStack('helmx-acp-t17-')
    const stateFile = join(stack.rootDir, 't17-state.json')
    try {
      const { kernel } = stack
      // Create a Profile with custom SYSTEM.md and configure long-term memory
      await kernel.profiles.save({
        id: 'acp-arch',
        name: 'ACP Architect',
        system: 'PROFILE_SYSTEM_RULE: Always answer concisely in strict TypeScript.',
      })
      await kernel.plugins.invokeAction('builtin:memory', 'set', {
        profileId: 'acp-arch',
        text: 'MEMORY_FACT_ALPHA: Never commit generated dist folders.',
        mode: 'replace',
      })
      await kernel.plugins.invokeAction('builtin:memory', 'set', {
        profileId: 'acp-arch',
        topic: 'deploy-checklist',
        description: 'Production deploy steps',
        text: 'Run pnpm verify before deploy.',
        mode: 'replace',
      })

      await saveFakeAcpAgent(kernel, {
        id: 'parity-acp',
        name: 'Parity ACP',
        env: {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_MCP_HTTP: '1',
          FAKE_ACP_INTERLEAVED_TIMELINE: '1',
        },
      })

      const conv = await kernel.conversations.createConversation({
        title: 'parity-parent',
        profileId: 'acp-arch',
        model: 'acp/parity-acp/fake-model-1',
      })

      // Turn 1: fresh session/new injects <=8 KiB <helmx_session_context> with profile + memory and ZERO host tool leakage
      await kernel.conversations.submitInput(conv.id, 'first turn with tools')
      await waitForConvIdle(kernel, conv.id, 1)

      const eventsAfterT1 = readStateEvents(stateFile)
      const prompt1 = eventsAfterT1.find((e) => e['event'] === 'session/prompt')!
      const prompt1Text = String(prompt1['promptText'])
      assert.ok(prompt1Text.includes('<helmx_session_context>'))
      assert.ok(prompt1Text.includes('PROFILE_SYSTEM_RULE: Always answer concisely in strict TypeScript.'))
      assert.ok(prompt1Text.includes('MEMORY_FACT_ALPHA: Never commit generated dist folders.'))
      assert.ok(prompt1Text.includes('deploy-checklist'))
      for (const forbidden of ['prompt.tools.', 'run_action', 'load_skill', 'update_memory', '<available_actions>']) {
        assert.equal(prompt1Text.includes(forbidden), false, `turn 1 prompt must not leak ${forbidden}`)
      }
      const ctxMatch = prompt1Text.match(/<helmx_session_context>[\s\S]*?<\/helmx_session_context>/)
      assert.ok(ctxMatch !== null && Buffer.byteLength(ctxMatch[0], 'utf8') <= 8 * 1024)

      const detailAfterT1 = await kernel.conversations.getConversationDetail(conv.id)
      const turn1AssistantEntry = detailAfterT1.entries.find((e) => e.kind === 'pi.assistant')!
      const turn1EntryId = Number(turn1AssistantEntry.id)

      // Update memory mid-conversation -> Turn 2 MUST keep warm slot (zero restart) and NOT repeat <helmx_session_context>
      await kernel.plugins.invokeAction('builtin:memory', 'set', {
        profileId: 'acp-arch',
        text: 'MEMORY_FACT_BETA: Updated mid-conversation.',
        mode: 'replace',
      })
      await kernel.conversations.submitInput(conv.id, 'second warm turn after memory update')
      await waitForConvIdle(kernel, conv.id, 2)

      const eventsAfterT2 = readStateEvents(stateFile)
      const promptsAfterT2 = eventsAfterT2.filter((e) => e['event'] === 'session/prompt')
      assert.equal(promptsAfterT2.length, 2)
      assert.equal(promptsAfterT2[0]!['sessionId'], promptsAfterT2[1]!['sessionId'], 'memory update must not restart warm ACP slot')
      assert.equal(String(promptsAfterT2[1]!['promptText']).includes('<helmx_session_context>'), false)

      // Fork at Turn 1 entryId AND fork at latest anchor -> verify server-side acp_turns deep-copy inheritance
      await waitFor(() => {
        const doc = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, conv.id).value as AcpTurnsSessionDoc | null
        return doc !== null && doc.turns.length === 2 && doc.turns.every((t) => t.assistantEntryId !== undefined)
      })
      const forkAtT1 = await kernel.conversations.forkConversation(conv.id, { entryId: turn1EntryId })
      const forkAtLatest = await kernel.conversations.forkConversation(conv.id)

      await waitFor(() => {
        const d1 = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, forkAtT1.id).value as AcpTurnsSessionDoc | null
        const d2 = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, forkAtLatest.id).value as AcpTurnsSessionDoc | null
        return d1 !== null && d1.turns.length === 1 && d2 !== null && d2.turns.length === 2
      })
      const forkT1Doc = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, forkAtT1.id).value as AcpTurnsSessionDoc
      const forkLatestDoc = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, forkAtLatest.id).value as AcpTurnsSessionDoc
      assert.equal(forkT1Doc.turns.length, 1)
      assert.equal(forkT1Doc.turns[0]!.assistantEntryId, String(turn1EntryId))
      assert.equal(forkT1Doc.lastBinding, undefined, 'fork must NOT copy lastBinding')
      assert.equal(readSessionDocRow(stack.dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, forkAtT1.id), undefined, 'fork must NOT copy acp_session')
      assert.equal(forkLatestDoc.turns.length, 2)

      // Change Profile skills so mcpAllowKey changes -> Turn 3 rebuilds with info notice + [Executed: ...] handoff!
      await kernel.profiles.save({ id: 'acp-arch', name: 'ACP Architect', skills: ['notes'] })
      const notifCountBeforeT3 = stack.notifications.length
      await kernel.conversations.submitInput(conv.id, 'third turn after skill change')
      await waitForConvIdle(kernel, conv.id, 3)

      const eventsAfterT3 = readStateEvents(stateFile)
      const promptsAfterT3 = eventsAfterT3.filter((e) => e['event'] === 'session/prompt')
      assert.equal(promptsAfterT3.length, 3)
      assert.notEqual(promptsAfterT3[2]!['sessionId'], promptsAfterT3[1]!['sessionId'], 'skill change must rebuild session/new')
      const prompt3Text = String(promptsAfterT3[2]!['promptText'])
      assert.ok(prompt3Text.includes('<conversation_history_handoff>'))
      assert.ok(
        prompt3Text.includes('[Executed: bash(git status --short), read(src/app.ts)]'),
        `expected compact [Executed: ...] summary in handoff, got:\n${prompt3Text}`,
      )
      const rebuildNotice = stack.notifications
        .slice(notifCountBeforeT3)
        .find((n) => n.level === 'info' && localizedBodyText(n.body).includes('MCP'))
      assert.ok(rebuildNotice !== undefined, 'expected quiet info notice on mcpAllowKey-triggered rebuild')

      // Delete parent conversation -> forked children MUST still retain their deep-copied acp_turns!
      await kernel.conversations.deleteConversation(conv.id)
      const forkT1AfterParentDelete = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, forkAtT1.id)
        .value as AcpTurnsSessionDoc | null
      const forkLatestAfterParentDelete = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, forkAtLatest.id)
        .value as AcpTurnsSessionDoc | null
      assert.equal(forkT1AfterParentDelete?.turns.length, 1)
      assert.equal(forkT1AfterParentDelete?.turns[0]!.toolSteps.length, 2)
      assert.equal(forkLatestAfterParentDelete?.turns.length, 2)
    } finally {
      await stack.close()
    }
  })

  test('T18: inline-suffixed lock strips thinking dropdown in real Hub catalog, ignores conversation default medium, and switches warm models cleanly across dynamic configOptions', async () => {
    const stack = await openHubStack('helmx-acp-t13-')
    const stateFile = join(stack.rootDir, 't13-state.json')
    try {
      const { kernel } = stack

      // Set global default thinkingLevel to 'medium' (simulating normal user settings)
      await kernel.models.setDefaultModel('faux/faux-1', 'medium')

      await saveFakeAcpAgent(kernel, {
        id: 'effort-hub',
        env: {
          FAKE_ACP_STATE_FILE: stateFile,
          FAKE_ACP_EFFORT_MODE: 'bare_dynamic',
          FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response',
        },
        selectedModels: [
          {
            id: 'gemini-4-hydrogen-high',
            displayName: 'Gemini 4 Hydrogen (High)',
            // Polluted legacy metadata must be stripped on save & projection
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'medium', 'high'],
          },
          {
            id: 'gemini-4-hydrogen',
            displayName: 'Gemini 4 Hydrogen',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'high'],
          },
          {
            id: 'claude-fast',
            displayName: 'Claude Fast',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'high'],
          },
        ],
      })

      const catalog = await kernel.models.listModels()
      // Locked inline-suffixed model exposes ONLY ['off'] (no thinking dropdown!)
      assert.deepEqual(catalog.thinkingLevels['acp/effort-hub/gemini-4-hydrogen-high'], ['off'])
      // Bare family model exposes ['off', 'low', 'high']
      assert.deepEqual(catalog.thinkingLevels['acp/effort-hub/gemini-4-hydrogen'], ['off', 'low', 'high'])

      // Create conversation with global default thinkingLevel ('medium') targeting locked `gemini-4-hydrogen-high`
      const conv = await kernel.conversations.createConversation({
        title: 't13-inline-lock',
        model: 'acp/effort-hub/gemini-4-hydrogen-high',
      })
      await kernel.conversations.submitInput(conv.id, 'check inline effort lock')
      const afterT1 = await waitForConvIdle(kernel, conv.id, 1)
      assert.equal(afterT1.status, 'done')

      const detailT1 = await kernel.conversations.getConversationDetail(conv.id)
      const assistantT1 = detailT1.entries.find((e) => e.kind === 'pi.assistant')
      assert.ok(assistantT1 !== undefined)
      // bare_dynamic resolves inline-suffixed `gemini-4-hydrogen-high` -> bare `gemini-4-hydrogen` + thought_level='high'
      const eventsT1 = readStateEvents(stateFile)
      const prompt1 = eventsT1.find((e) => e['event'] === 'session/prompt')!
      assert.equal(prompt1['model'], 'gemini-4-hydrogen')
      assert.equal(prompt1['thinking'], 'high')

      // Switch conversation on the same warm slot to `claude-fast` (which drops thought_level dynamically)
      await kernel.conversations.updateConversation(conv.id, {
        model: 'acp/effort-hub/claude-fast',
        thinkingLevel: 'high',
      })
      await kernel.conversations.submitInput(conv.id, 'switch to model without thought_level')
      const afterT2 = await waitForConvIdle(kernel, conv.id, 2)
      assert.equal(afterT2.status, 'done')

      const eventsT2 = readStateEvents(stateFile)
      const prompts = eventsT2.filter((e) => e['event'] === 'session/prompt')
      assert.equal(prompts.length, 2)
      assert.equal(prompts[1]!['sessionId'], prompts[0]!['sessionId'], 'warm slot must stay alive across model switch')
      assert.equal(prompts[1]!['model'], 'claude-fast')
      assert.equal(prompts[1]!['thinking'], '')
    } finally {
      await stack.close()
    }
  })

  test('T19 E2E steer relay edge cases: rapid multi-steer batching, withdraw during cancel drain, hung cancel fresh-slot fallback, and awaiting_ask supersede', async () => {
    const stack = await openHubStack('helmx-acp-t19-')
    try {
      const { kernel } = stack

      // 1) Rapid multi-steer during cancel drain batches into one continuation prompt
      const batchStateFile = join(stack.rootDir, 't19-batch.json')
      const batchReleaseFile = join(stack.rootDir, 't19-batch-release.txt')
      await saveFakeAcpAgent(kernel, {
        id: 'batch-e2e',
        env: {
          FAKE_ACP_STATE_FILE: batchStateFile,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
          FAKE_ACP_CANCEL_RELEASE_FILE: batchReleaseFile,
        },
      })
      const convBatch = await kernel.conversations.createConversation({
        title: 't19-batch',
        model: 'acp/batch-e2e/fake-model-1',
      })
      const batchSub1 = await kernel.conversations.submitInput(convBatch.id, 'initial batch work')
      const batchWait1 = kernel.conversations.waitForInput(convBatch.id, batchSub1.submissionId)
      await waitFor(
        () => readStateEvents(batchStateFile).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )
      await kernel.conversations.submitInput(convBatch.id, 'rapid-steer-alpha', { whenBusy: 'steer' })
      await waitFor(
        () => readStateEvents(batchStateFile).some((e) => e['event'] === 'session/cancel'),
        { timeoutMs: 10_000 },
      )
      await kernel.conversations.submitInput(convBatch.id, 'rapid-steer-beta', { whenBusy: 'steer' })
      writeFileSync(batchReleaseFile, 'GO', 'utf8')

      const batchRes = await batchWait1
      assert.ok(batchRes.text.includes('rapid-steer-beta'))
      const batchEvs = readStateEvents(batchStateFile)
      assert.equal(batchEvs.filter((e) => e['event'] === 'session/cancel').length, 1)
      const batchPrompts = batchEvs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(batchPrompts.length, 2)
      assert.ok(
        String(batchPrompts[1]!['promptText']).includes('rapid-steer-alpha') &&
          String(batchPrompts[1]!['promptText']).includes('rapid-steer-beta'),
      )
      const batchTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, convBatch.id)
        .value as AcpTurnsSessionDoc
      assert.equal(batchTurns.turns[0]!.steeredInputs?.length, 2)
      assert.equal(
        batchTurns.turns[0]!.steeredInputs![0]!.afterContentIndex,
        batchTurns.turns[0]!.steeredInputs![1]!.afterContentIndex,
      )

      // 2) Withdraw during cancel drain does not swallow withdrawn message
      const wdStateFile = join(stack.rootDir, 't19-withdraw.json')
      const wdReleaseFile = join(stack.rootDir, 't19-withdraw-release.txt')
      await saveFakeAcpAgent(kernel, {
        id: 'withdraw-e2e',
        env: {
          FAKE_ACP_STATE_FILE: wdStateFile,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
          FAKE_ACP_CANCEL_RELEASE_FILE: wdReleaseFile,
        },
      })
      const convWd = await kernel.conversations.createConversation({
        title: 't19-withdraw',
        model: 'acp/withdraw-e2e/fake-model-1',
      })
      const wdSub1 = await kernel.conversations.submitInput(convWd.id, 'initial withdraw test')
      const wdWait1 = kernel.conversations.waitForInput(convWd.id, wdSub1.submissionId)
      await waitFor(
        () => readStateEvents(wdStateFile).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )
      const wdSteer = await kernel.conversations.submitInput(convWd.id, 'withdrawn-steer-text', {
        whenBusy: 'steer',
      })
      await waitFor(
        () => readStateEvents(wdStateFile).some((e) => e['event'] === 'session/cancel'),
        { timeoutMs: 10_000 },
      )
      const wdRes = await kernel.conversations.withdrawQueuedInput(convWd.id, {
        submissionId: Number(wdSteer.submissionId),
      })
      assert.equal(wdRes.status, 'withdrawn')
      writeFileSync(wdReleaseFile, 'GO', 'utf8')

      const wdFinal = await wdWait1
      assert.ok(wdFinal.text.includes('PRE_STEER_PARTIAL_1'))
      assert.equal(wdFinal.text.includes('withdrawn-steer-text'), false)
      assert.equal(readStateEvents(wdStateFile).filter((e) => e['event'] === 'session/prompt').length, 1)

      // 3) Hung session/cancel timeout falls back to fresh slot + handoff inside the SAME run
      const hungStateFile = join(stack.rootDir, 't19-hung.json')
      const hangOnceFile = join(stack.rootDir, 't19-hang-once.flag')
      await saveFakeAcpAgent(kernel, {
        id: 'hung-e2e',
        env: {
          FAKE_ACP_STATE_FILE: hungStateFile,
          FAKE_ACP_STEER_GATE_MODE: 'hang',
          FAKE_ACP_HANG_ONCE_FILE: hangOnceFile,
        },
      })
      const convHung = await kernel.conversations.createConversation({
        title: 't19-hung',
        model: 'acp/hung-e2e/fake-model-1',
      })
      const hungSub1 = await kernel.conversations.submitInput(convHung.id, 'hung-initial-prompt')
      const hungWait1 = kernel.conversations.waitForInput(convHung.id, hungSub1.submissionId)
      await waitFor(
        () => readStateEvents(hungStateFile).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )
      await kernel.conversations.submitInput(convHung.id, 'recover-via-fresh-slot', { whenBusy: 'steer' })

      const hungFinal = await hungWait1
      assert.ok(hungFinal.text.includes('PRE_STEER_PARTIAL_1'))
      assert.ok(hungFinal.text.includes('recover-via-fresh-slot'))
      const hungEvs = readStateEvents(hungStateFile)
      assert.equal(hungEvs.filter((e) => e['event'] === 'session/new').length, 2)
      const hungPrompts = hungEvs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(hungPrompts.length, 2)
      assert.ok(String(hungPrompts[1]!['promptText']).includes('<conversation_history_handoff>'))
      assert.ok(String(hungPrompts[1]!['promptText']).includes('recover-via-fresh-slot'))

      // 4) awaiting_ask + steer supersedes ask and pivots cleanly on the warm slot
      const askStateFile = join(stack.rootDir, 't19-ask.json')
      await saveFakeAcpAgent(kernel, {
        id: 'ask-e2e',
        approvalMode: 'ask',
        env: {
          FAKE_ACP_STATE_FILE: askStateFile,
          FAKE_ACP_PERMISSION: '1',
          FAKE_ACP_PERMISSION_ON_TURN: '1',
        },
      })
      const convAsk = await kernel.conversations.createConversation({
        title: 't19-ask',
        model: 'acp/ask-e2e/fake-model-1',
      })
      const askSub1 = await kernel.conversations.submitInput(convAsk.id, 'ask-initial-edit')
      const askWait1 = kernel.conversations.waitForInput(convAsk.id, askSub1.submissionId)
      await waitFor(
        () => kernel.asks.listAsks({ conversationId: convAsk.id, status: 'pending' }).length === 1,
        { timeoutMs: 10_000 },
      )
      await kernel.conversations.submitInput(convAsk.id, 'skip edit and summarize instead', {
        whenBusy: 'steer',
        whenPendingAsk: 'supersede',
      })

      const askFinal = await askWait1
      assert.ok(askFinal.text.includes('skip edit and summarize instead'))
      assert.equal(kernel.asks.listAsks({ conversationId: convAsk.id, status: 'pending' }).length, 0)
      const askEvs = readStateEvents(askStateFile)
      assert.equal(askEvs.filter((e) => e['event'] === 'session/new').length, 1)
      assert.equal(askEvs.filter((e) => e['event'] === 'session/prompt').length, 2)
    } finally {
      await stack.close()
    }
  })

  test('T20: mid-turn model switch during ACP steer relay settles Model A and runs steer on Model B (ACP B & faux LLM), while thinkingLevel change stays in warm run', async () => {
    const stack = await openHubStack('helmx-acp-t20-')
    try {
      const { kernel, faux } = stack

      // 1) Mid-turn switch: ACP Model A -> ACP Model B + steer
      const stateA = join(stack.rootDir, 't20-agent-a.json')
      const stateB = join(stack.rootDir, 't20-agent-b.json')
      await saveFakeAcpAgent(kernel, {
        id: 'switch-a',
        env: {
          FAKE_ACP_STATE_FILE: stateA,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
        },
        selectedModels: [
          {
            id: 'fake-model-1',
            displayName: 'Fake Model 1',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'high'],
          },
        ],
      })
      await saveFakeAcpAgent(kernel, {
        id: 'switch-b',
        env: {
          FAKE_ACP_STATE_FILE: stateB,
        },
        selectedModels: [
          {
            id: 'fake-model-2',
            displayName: 'Fake Model 2',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'high'],
          },
        ],
      })

      const convAcp = await kernel.conversations.createConversation({
        title: 't20-acp-to-acp',
        model: 'acp/switch-a/fake-model-1',
      })
      const subAcp1 = await kernel.conversations.submitInput(convAcp.id, 'initial work on model A')
      const waitAcp1 = kernel.conversations.waitForInput(convAcp.id, subAcp1.submissionId)
      await waitFor(
        () => readStateEvents(stateA).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )

      await kernel.conversations.updateConversation(convAcp.id, {
        model: 'acp/switch-b/fake-model-2',
      })
      const subAcp2 = await kernel.conversations.submitInput(convAcp.id, 'take over on model B', {
        whenBusy: 'steer',
      })
      const waitAcp2 = kernel.conversations.waitForInput(convAcp.id, subAcp2.submissionId)

      const [resAcp1, resAcp2] = await Promise.all([waitAcp1, waitAcp2])
      await waitForConvIdle(kernel, convAcp.id, 2)
      assert.ok(resAcp1.text.includes('PRE_STEER_PARTIAL_1'))
      assert.equal(resAcp1.text.includes('take over on model B'), false)
      assert.ok(resAcp2.text.includes('model=fake-model-2'), `expected Model B reply, got: ${resAcp2.text}`)

      const detailAcp = await kernel.conversations.getConversationDetail(convAcp.id)
      const assistantAcp = detailAcp.entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(assistantAcp.length, 2, 'must produce two distinct pi.assistant entries across model switch')
      const msgAcp1 = assistantAcp[0]!.model?.[0] as { provider?: string; model?: string }
      const msgAcp2 = assistantAcp[1]!.model?.[0] as { provider?: string; model?: string }
      assert.equal(msgAcp1.provider, 'acp')
      assert.equal(msgAcp1.model, 'switch-a/fake-model-1')
      assert.equal(msgAcp2.provider, 'acp')
      assert.equal(msgAcp2.model, 'switch-b/fake-model-2')

      assert.equal(readStateEvents(stateA).filter((e) => e['event'] === 'session/prompt').length, 1)
      assert.equal(readStateEvents(stateA).filter((e) => e['event'] === 'session/cancel').length, 1)
      const promptsB = readStateEvents(stateB).filter((e) => e['event'] === 'session/prompt')
      assert.equal(promptsB.length, 1)
      assert.ok(String(promptsB[0]!['promptText']).includes('take over on model B'))

      // 2) Mid-turn switch: ACP Model A -> ordinary LLM (faux/faux-1) + steer
      const stateLlm = join(stack.rootDir, 't20-agent-llm.json')
      await saveFakeAcpAgent(kernel, {
        id: 'switch-llm',
        env: {
          FAKE_ACP_STATE_FILE: stateLlm,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
        },
      })
      faux.setResponses([fauxAssistantMessage('FAUX_LLM_HANDOVER_REPLY')])

      const convLlm = await kernel.conversations.createConversation({
        title: 't20-acp-to-llm',
        model: 'acp/switch-llm/fake-model-1',
      })
      const subLlm1 = await kernel.conversations.submitInput(convLlm.id, 'start on ACP before LLM')
      const waitLlm1 = kernel.conversations.waitForInput(convLlm.id, subLlm1.submissionId)
      await waitFor(
        () => readStateEvents(stateLlm).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )

      await kernel.conversations.updateConversation(convLlm.id, { model: 'faux/faux-1' })
      const subLlm2 = await kernel.conversations.submitInput(convLlm.id, 'finish on ordinary LLM', {
        whenBusy: 'steer',
      })
      const waitLlm2 = kernel.conversations.waitForInput(convLlm.id, subLlm2.submissionId)

      const [resLlm1, resLlm2] = await Promise.all([waitLlm1, waitLlm2])
      await waitForConvIdle(kernel, convLlm.id, 2)
      assert.ok(resLlm1.text.includes('PRE_STEER_PARTIAL_1'))
      assert.equal(resLlm2.text, 'FAUX_LLM_HANDOVER_REPLY')

      const detailLlm = await kernel.conversations.getConversationDetail(convLlm.id)
      const assistantLlm = detailLlm.entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(assistantLlm.length, 2, 'must produce ACP entry followed by faux LLM entry')
      const msgLlm1 = assistantLlm[0]!.model?.[0] as { provider?: string; model?: string }
      const msgLlm2 = assistantLlm[1]!.model?.[0] as { provider?: string; model?: string }
      assert.equal(msgLlm1.provider, 'acp')
      assert.equal(msgLlm1.model, 'switch-llm/fake-model-1')
      assert.equal(msgLlm2.provider, 'faux')
      assert.equal(msgLlm2.model, 'faux-1')

      const acpList = (await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'list', {})) as {
        activeExecutions: number
      }
      assert.equal(acpList.activeExecutions, 0, 'no ACP warm slots may leak as active after mid-turn model switches')

      // 3) Same ACP model, mid-turn thinkingLevel switch (low -> high) + steer stays in same warm run
      const stateThink = join(stack.rootDir, 't20-think.json')
      await saveFakeAcpAgent(kernel, {
        id: 'think-e2e',
        env: {
          FAKE_ACP_STATE_FILE: stateThink,
          FAKE_ACP_STEER_GATE_MODE: 'fast',
        },
        selectedModels: [
          {
            id: 'fake-model-1',
            displayName: 'Fake Model 1',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'high'],
          },
        ],
      })

      const convThink = await kernel.conversations.createConversation({
        title: 't20-thinking-switch',
        model: 'acp/think-e2e/fake-model-1',
      })
      await kernel.conversations.updateConversation(convThink.id, { thinkingLevel: 'low' })
      const subThink1 = await kernel.conversations.submitInput(convThink.id, 'initial low effort task')
      const waitThink1 = kernel.conversations.waitForInput(convThink.id, subThink1.submissionId)
      await waitFor(
        () => readStateEvents(stateThink).some((e) => e['event'] === 'session/prompt'),
        { timeoutMs: 10_000 },
      )

      await kernel.conversations.updateConversation(convThink.id, { thinkingLevel: 'high' })
      await kernel.conversations.submitInput(convThink.id, 'escalate reasoning to high', {
        whenBusy: 'steer',
      })

      const resThink = await waitThink1
      await waitForConvIdle(kernel, convThink.id, 1)
      assert.ok(resThink.text.includes('PRE_STEER_PARTIAL_1'))
      assert.ok(resThink.text.includes('thinking=high'))

      const detailThink = await kernel.conversations.getConversationDetail(convThink.id)
      const assistantThink = detailThink.entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(assistantThink.length, 1, 'same-model thinkingLevel change must stay in the same warm turn')
      const msgThink = assistantThink[0]!.model?.[0] as { providerThinkingLevel?: string }
      assert.equal(msgThink.providerThinkingLevel, 'high')

      const thinkEvs = readStateEvents(stateThink)
      assert.equal(thinkEvs.filter((e) => e['event'] === 'session/new').length, 1)
      const thinkPrompts = thinkEvs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(thinkPrompts.length, 2)
      assert.equal(thinkPrompts[0]!['thinking'], 'low')
      assert.equal(thinkPrompts[1]!['thinking'], 'high')
      const thinkTurns = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, convThink.id)
        .value as AcpTurnsSessionDoc
      assert.equal(thinkTurns.turns[0]!.thinkingLevel, 'high')
      assert.equal(thinkTurns.turns[0]!.steeredInputs?.length, 1)
    } finally {
      await stack.close()
    }
  })

  test('T21: graceful Hub restart mid-flight preserves inFlight=true, skips phantom aborted archive, auto-resumes via session/resume without duplicate handoff, and distinguishes manual abort', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'helmx-acp-t21-'))
    const dataDir = join(rootDir, 'data')
    const repoDir = join(rootDir, 'repo')
    const stateFile = join(rootDir, 't21-state.json')
    const gateFile = join(rootDir, 't21-gate.txt')
    try {
      // Phase 1: Establish a resumable ACP session on Turn 1, then start Turn 2 (gated mid-flight after streaming partial text)
      const stack1 = await openHubStack('helmx-acp-t21a-', { dataDir, repoDir })
      const convId = stack1.rootConvId
      let originalSessionId = ''
      try {
        await saveFakeAcpAgent(stack1.kernel, {
          id: 'resumable-restart',
          env: {
            FAKE_ACP_STATE_FILE: stateFile,
            FAKE_ACP_LIVE_GATE_FILE: gateFile,
          },
        })
        await stack1.kernel.conversations.updateConversation(convId, {
          model: 'acp/resumable-restart/fake-model-1',
        })

        // Turn 1 completes normally (gate open)
        writeFileSync(gateFile, 'OK', 'utf8')
        await stack1.kernel.conversations.submitInput(convId, 'turn-1-baseline')
        await waitForConvIdle(stack1.kernel, convId, 1)

        const bindingAfterTurn1 = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
        assert.equal(bindingAfterTurn1.inFlight, false)
        assert.equal(bindingAfterTurn1.resumable, true)
        originalSessionId = bindingAfterTurn1.acpSessionId
        assert.ok(originalSessionId.length > 0)

        // Arm gate so Turn 2 streams partial text and stays in-flight
        rmSync(gateFile, { force: true })
        await stack1.kernel.conversations.submitInput(convId, 'turn-2-interrupted-by-restart')
        await waitFor(
          () => {
            const rt = stack1.kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, convId)
              .value as AcpSessionRuntimeDoc | null
            return (
              rt?.activeTurn?.status === 'running' &&
              readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt').length >= 2
            )
          },
          { timeoutMs: 10_000 },
        )
        // Allow pi-durable partial flush interval (default 100ms) to persist the partial assistant message
        await new Promise((r) => setTimeout(r, 180))
      } finally {
        // Graceful Hub shutdown while Turn 2 is actively in-flight
        await stack1.close(true)
      }

      // Inspect persisted state right after graceful shutdown:
      // 1) `acp_session` MUST retain `inFlight: true` and the original `acpSessionId`
      // 2) `acp_turns` MUST NOT have archived a phantom `aborted` trace for the interrupted Turn 2
      const bindingAfterShutdown = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
      assert.equal(bindingAfterShutdown.inFlight, true, 'graceful shutdown mid-flight must preserve inFlight=true anchor')
      assert.equal(bindingAfterShutdown.acpSessionId, originalSessionId)
      const turnsAfterShutdown = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, convId) as AcpTurnsSessionDoc
      assert.equal(
        turnsAfterShutdown.turns.length,
        1,
        'graceful shutdown mid-flight must NOT archive a phantom aborted trace in acp_turns',
      )
      assert.equal(turnsAfterShutdown.turns[0]!.status, 'completed')

      // Phase 2: Release gate and restart Hub -> pi-durable automatically resumes Turn 2 without user input
      writeFileSync(gateFile, 'OK', 'utf8')
      const stack2 = await openHubStack('helmx-acp-t21b-', { dataDir, repoDir })
      try {
        const recoveredConv = await waitForConvIdle(stack2.kernel, convId, 2)
        assert.equal(recoveredConv.status, 'done')

        const events = readStateEvents(stateFile)
        const resumes = events.filter((e) => e['event'] === 'session/resume')
        assert.equal(resumes.length, 1, 'graceful restart recovery must cold-resume the original ACP session')
        assert.equal(resumes[0]!['sessionId'], originalSessionId)
        assert.equal(
          events.filter((e) => e['event'] === 'session/new').length,
          1,
          'successful cold resume must NOT open a second fresh session/new',
        )

        const prompts = events.filter((e) => e['event'] === 'session/prompt')
        const recoveryPrompt = String(prompts[prompts.length - 1]!['promptText'])
        assert.ok(
          recoveryPrompt.includes('<interruption_recovery>'),
          'recovered turn must include <interruption_recovery> guidance',
        )
        assert.equal(
          recoveryPrompt.includes('<conversation_history_handoff>'),
          false,
          'cold-resumed ACP session already holds prior history and must NOT inject duplicate 32 KiB handoff',
        )

        const warnNotice = stack2.notifications.find(
          (n) => n.conversationId === convId && n.level === 'warning' && localizedBodyText(n.body).includes('意外中断'),
        )
        assert.ok(warnNotice !== undefined, 'graceful restart recovery must emit observable warning notification')

        const bindingAfterRecovery = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
        assert.equal(bindingAfterRecovery.inFlight, false, 'inFlight must reset to false after recovered turn settles')

        // Phase 3: Contrast with manual user abort (NOT host closing) -> resets inFlight=false, archives aborted,
        // and the next normal user turn does NOT trigger a false crash-recovery warning.
        const notifCountBeforeAbort = stack2.notifications.length
        rmSync(gateFile, { force: true })
        await stack2.kernel.conversations.submitInput(convId, 'turn-3-manual-abort')
        await waitFor(
          () => readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt').length >= 4,
          { timeoutMs: 10_000 },
        )
        await stack2.kernel.conversations.abortConversation(convId)
        await waitForConvIdle(stack2.kernel, convId, 3)

        const bindingAfterManualAbort = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
        assert.equal(bindingAfterManualAbort.inFlight, false, 'manual user abort must reset inFlight to false')

        writeFileSync(gateFile, 'OK', 'utf8')
        await stack2.kernel.conversations.submitInput(convId, 'turn-4-after-manual-abort')
        await waitForConvIdle(stack2.kernel, convId, 4)

        const falseRecoveryWarn = stack2.notifications
          .slice(notifCountBeforeAbort)
          .find((n) => n.conversationId === convId && n.level === 'warning' && localizedBodyText(n.body).includes('意外中断'))
        assert.equal(falseRecoveryWarn, undefined, 'manual user abort must NOT trigger false crash-recovery warning on next turn')
      } finally {
        await stack2.close(true)
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('T22 E2E external-agent context capability pipeline: memory (MCP mounted vs unsupported), plan external read-only, swarm coordinator live turn_constraint, worktree & workflow forked subagent', async () => {
    const stack = await openHubStack('helmx-acp-t22-')
    const mountedStateFile = join(stack.rootDir, 't22-mounted.json')
    const unsupportedStateFile = join(stack.rootDir, 't22-unsupported.json')
    const swarmStateFile = join(stack.rootDir, 't22-swarm.json')
    const worktreeStateFile = join(stack.rootDir, 't22-worktree.json')
    const forkStateFile = join(stack.rootDir, 't22-fork.json')
    try {
      const { kernel, faux, repoDir, rootConvId } = stack

      // Initialize a clean git repository in repoDir so builtin:worktree can attach a real managed worktree
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Helmx Test'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@helmx.local'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'README.md'), '# T22 Repo\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      // Configure profile + L0/L1 memory for memory + ACP tests
      await kernel.profiles.save({
        id: 'acp-ctx-profile',
        name: 'ACP Context Profile',
        system: 'CTX_PROFILE_RULE: Verify external context capability.',
      })
      await kernel.plugins.invokeAction('builtin:memory', 'set', {
        profileId: 'acp-ctx-profile',
        text: 'MEM_L0_FACT: Always verify before shipping.',
        mode: 'replace',
      })
      await kernel.plugins.invokeAction('builtin:memory', 'set', {
        profileId: 'acp-ctx-profile',
        topic: 'release-sop',
        description: 'Release verification checklist',
        text: 'Run pnpm verify and inspect diffs.',
        mode: 'replace',
      })

      await saveFakeAcpAgent(kernel, {
        id: 'ctx-mounted',
        env: { FAKE_ACP_STATE_FILE: mountedStateFile, FAKE_ACP_MCP_HTTP: '1' },
      })
      await saveFakeAcpAgent(kernel, {
        id: 'ctx-unsupported',
        env: { FAKE_ACP_STATE_FILE: unsupportedStateFile, FAKE_ACP_MCP_HTTP: '0' },
      })
      await saveFakeAcpAgent(kernel, {
        id: 'ctx-swarm',
        env: { FAKE_ACP_STATE_FILE: swarmStateFile, FAKE_ACP_MCP_HTTP: '1' },
      })
      await saveFakeAcpAgent(kernel, {
        id: 'ctx-worktree',
        env: { FAKE_ACP_STATE_FILE: worktreeStateFile, FAKE_ACP_MCP_HTTP: '1' },
      })
      await saveFakeAcpAgent(kernel, {
        id: 'ctx-fork',
        env: { FAKE_ACP_STATE_FILE: forkStateFile, FAKE_ACP_MCP_HTTP: '1' },
      })

      // 1) builtin:memory + ACP with MCP mounted (`slot.mcpStatus === 'mounted'`)
      const memMountedConv = await kernel.conversations.createConversation({
        title: 't22-mem-mounted',
        profileId: 'acp-ctx-profile',
        model: 'acp/ctx-mounted/fake-model-1',
      })
      await kernel.conversations.submitInput(memMountedConv.id, 'check mounted memory context')
      await waitForConvIdle(kernel, memMountedConv.id, 1)

      const mountedRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, memMountedConv.id)
        .value as AcpSessionRuntimeDoc | null
      assert.equal(mountedRuntime?.mcpStatus, 'mounted')
      const mountedPrompt = String(
        readStateEvents(mountedStateFile).find((e) => e['event'] === 'session/prompt')!['promptText'],
      )
      assert.ok(mountedPrompt.includes('<helmx_session_context>'))
      assert.ok(mountedPrompt.includes('<memory>') && mountedPrompt.includes('MEM_L0_FACT: Always verify before shipping.'))
      assert.ok(mountedPrompt.includes('<memory_topics>') && mountedPrompt.includes('release-sop'))
      assert.ok(mountedPrompt.includes(MCP_META_TOOL_NAME), 'mounted MCP memory context must include helmx_action guidance')
      for (const actionId of [
        'builtin:memory.get',
        'builtin:memory.search',
        'builtin:memory.set',
        'builtin:memory.delete',
      ]) {
        assert.ok(mountedPrompt.includes(actionId), `mounted MCP memory context must reference ${actionId}`)
      }
      for (const forbidden of ['update_memory', 'run_action', 'load_skill']) {
        assert.equal(mountedPrompt.includes(forbidden), false, `mounted memory context must not leak ${forbidden}`)
      }

      // 2) builtin:memory + ACP with MCP unsupported (`FAKE_ACP_MCP_HTTP` off) -> ZERO phantom MCP hints
      const memUnsupportedConv = await kernel.conversations.createConversation({
        title: 't22-mem-unsupported',
        profileId: 'acp-ctx-profile',
        model: 'acp/ctx-unsupported/fake-model-1',
      })
      await kernel.conversations.submitInput(memUnsupportedConv.id, 'check unsupported memory context')
      await waitForConvIdle(kernel, memUnsupportedConv.id, 1)

      const unsupportedRuntime = kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, memUnsupportedConv.id)
        .value as AcpSessionRuntimeDoc | null
      assert.equal(unsupportedRuntime?.mcpStatus, 'unsupported')
      const unsupportedPrompt = String(
        readStateEvents(unsupportedStateFile).find((e) => e['event'] === 'session/prompt')!['promptText'],
      )
      assert.ok(unsupportedPrompt.includes('<helmx_session_context>'))
      assert.ok(unsupportedPrompt.includes('<memory>') && unsupportedPrompt.includes('MEM_L0_FACT: Always verify before shipping.'))
      assert.ok(unsupportedPrompt.includes('<memory_topics>') && unsupportedPrompt.includes('release-sop'))
      for (const phantom of [MCP_META_TOOL_NAME, 'builtin:memory.get', 'builtin:memory.set', 'update_memory', 'run_action']) {
        assert.equal(unsupportedPrompt.includes(phantom), false, `unsupported MCP memory context must not leak ${phantom}`)
      }

      // 3) builtin:plan + ACP in planning mode -> <plan_mode> via turn_constraint, zero native tools & no duplicate <read_only_mode>
      await kernel.plugins.invokeAction('builtin:plan', 'set_mode', {
        conversationId: memMountedConv.id,
        mode: 'planning',
      })
      await kernel.conversations.submitInput(memMountedConv.id, 'draft a plan on warm slot')
      await waitForConvIdle(kernel, memMountedConv.id, 2)
      const mountedPrompts = readStateEvents(mountedStateFile).filter((e) => e['event'] === 'session/prompt')
      assert.equal(mountedPrompts.length, 2)
      assert.equal(mountedPrompts[1]!['sessionId'], mountedPrompts[0]!['sessionId'], 'plan mode must stay on same warm slot')
      const planPrompt = String(mountedPrompts[1]!['promptText'])
      assert.ok(planPrompt.includes('<plan_mode>'))
      assert.equal(planPrompt.includes('<read_only_mode>'), false)
      for (const nativeOnly of ['ask_user', 'plan_save', 'plan_propose']) {
        assert.equal(planPrompt.includes(nativeOnly), false, `plan turn_constraint must not leak ${nativeOnly}`)
      }

      // 4) builtin:swarm Coordinator on an existing warm ACP session:
      //    turn 1 normal -> create_group -> turn 2 injects <active_swarm_group role="coordinator"> via turn_constraint
      //    on the SAME warm slot (zero load_skill) -> close_group -> turn 3 removes it on the SAME warm slot.
      const swarmConv = await kernel.conversations.createConversation({
        title: 't22-swarm-coordinator',
        model: 'acp/ctx-swarm/fake-model-1',
      })
      await kernel.conversations.submitInput(swarmConv.id, 'swarm coord turn 1 before group')
      await waitForConvIdle(kernel, swarmConv.id, 1)

      await kernel.plugins.invokeAction(
        'builtin:swarm',
        'create_group',
        { title: 'T22 ACP Swarm' },
        { conversationId: swarmConv.id },
      )
      await kernel.conversations.submitInput(swarmConv.id, 'swarm coord turn 2 active group')
      await waitForConvIdle(kernel, swarmConv.id, 2)

      await kernel.plugins.invokeAction('builtin:swarm', 'close_group', {}, { conversationId: swarmConv.id })
      await kernel.conversations.submitInput(swarmConv.id, 'swarm coord turn 3 after close')
      await waitForConvIdle(kernel, swarmConv.id, 3)

      const swarmEvents = readStateEvents(swarmStateFile)
      const swarmNews = swarmEvents.filter((e) => e['event'] === 'session/new')
      const swarmPrompts = swarmEvents.filter((e) => e['event'] === 'session/prompt')
      assert.equal(swarmNews.length, 1, 'swarm coordinator create/close must keep the SAME warm ACP slot')
      assert.equal(swarmPrompts.length, 3)
      assert.equal(swarmPrompts[0]!['sessionId'], swarmPrompts[1]!['sessionId'])
      assert.equal(swarmPrompts[1]!['sessionId'], swarmPrompts[2]!['sessionId'])

      const swarmPrompt1 = String(swarmPrompts[0]!['promptText'])
      const swarmPrompt2 = String(swarmPrompts[1]!['promptText'])
      const swarmPrompt3 = String(swarmPrompts[2]!['promptText'])
      assert.equal(swarmPrompt1.includes('<active_swarm_group'), false)
      assert.ok(
        swarmPrompt2.includes('<active_swarm_group') && swarmPrompt2.includes('role="coordinator"'),
        `expected active swarm coordinator turn_constraint on turn 2, got:\n${swarmPrompt2}`,
      )
      assert.ok(
        swarmPrompt2.includes('core:skills.read'),
        `expected MCP core:skills.read guidance for swarm coordinator, got:\n${swarmPrompt2}`,
      )
      assert.equal(swarmPrompt2.includes('load_skill'), false, 'external swarm coordinator must not leak native load_skill')
      assert.equal(
        swarmPrompt3.includes('<active_swarm_group'),
        false,
        'closing swarm group must remove coordinator turn_constraint on next warm turn',
      )

      // 5) builtin:worktree + ACP -> <worktree_context> injected in <helmx_session_context> on session_open
      const wtConv = await kernel.conversations.createConversation({
        title: 't22-worktree',
        model: 'acp/ctx-worktree/fake-model-1',
        cwd: repoDir,
      })
      await kernel.plugins.invokeAction(
        'builtin:worktree',
        'worktree_attach_current',
        {},
        { conversationId: wtConv.id },
      )
      await kernel.conversations.submitInput(wtConv.id, 'inspect attached worktree')
      await waitForConvIdle(kernel, wtConv.id, 1)

      const wtPrompt = String(
        readStateEvents(worktreeStateFile).find((e) => e['event'] === 'session/prompt')!['promptText'],
      )
      assert.ok(wtPrompt.includes('<helmx_session_context>'))
      assert.ok(
        wtPrompt.includes('<worktree_context>') && wtPrompt.includes('branch: helmx/spawn-'),
        `expected <worktree_context> in ACP session_open context, got:\n${wtPrompt}`,
      )
      await kernel.plugins.invokeAction(
        'builtin:worktree',
        'worktree_detach_current',
        { cleanup: true, deleteBranch: true, force: true },
        { conversationId: wtConv.id },
      )

      // 6) builtin:workflow forked subagent + ACP -> <forked_subagent_context> injected in <helmx_session_context>
      faux.setResponses([fauxAssistantMessage('parent baseline reply')])
      await kernel.conversations.submitInput(rootConvId, 'parent baseline prompt')
      await waitForConvIdle(kernel, rootConvId, 1)

      const subRes = (await kernel.plugins.invokeAction(
        'builtin:workflow',
        'subagent',
        {
          prompt: 'execute forked acp subtask',
          fork: true,
          background: false,
          model: 'acp/ctx-fork/fake-model-1',
        },
        { conversationId: rootConvId },
      )) as { ok?: boolean; result?: unknown }
      assert.equal(subRes.ok, true)
      const forkPrompt = String(
        readStateEvents(forkStateFile).find((e) => e['event'] === 'session/prompt')!['promptText'],
      )
      assert.ok(forkPrompt.includes('<helmx_session_context>'))
      assert.ok(
        forkPrompt.includes('<forked_subagent_context>'),
        `expected <forked_subagent_context> in forked ACP subagent session_open context, got:\n${forkPrompt}`,
      )
    } finally {
      await stack.close()
    }
  })
})
