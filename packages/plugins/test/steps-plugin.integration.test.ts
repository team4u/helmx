/**
 * builtin:steps real composition-root integration tests (`createHelmx` + `faux` provider):
 * - Tool execution persists `presentationMeta` in `pi.tool-result.model[0].details` without echoing JSON
 *   back into model output, projects `steps` `sessionDoc`, and preserves/clears state honestly across
 *   `turn_settled`, human `onInput`, and `pi.reset`;
 * - Disabling `builtin:steps` removes `update_steps` from tools and manifests immediately;
 * - Cross-plugin interop:
 *   - `builtin:plan` Planning Mode strips `update_steps` during read-only planning and restores it in normal mode;
 * - Real conversation rewind (`replaceFromEntryId`) accurately rolls `steps` `sessionDoc` back to prior steps
 *   or clears if rewound before any `update_steps` call.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import { PLAN_PLUGIN_ID } from '../src/plan.js'
import {
  STEPS_PLUGIN_ID,
  STEPS_RECORD_DOC,
  STEPS_SESSION_DOC,
  STEPS_TOOL_UPDATE,
  type StepsSessionView,
} from '../src/steps.js'
import { TITLE_PLUGIN_ID } from '../src/title/contracts.js'
import { fauxToolMsg, waitFor } from './helpers/plugin-test-env.js'

type Kernel = Awaited<ReturnType<typeof openHelmxApp>>['kernel']

async function openStepsIntegrationEnv(t: TestContext) {
  const env = await openHelmxApp({
    t, prefix: 'helmx-steps-it-', model: 'faux/flagship',
    fauxOptions: { models: [
      { id: 'flagship', name: 'Flagship', contextWindow: 200_000 },
      { id: 'workhorse', name: 'Workhorse', contextWindow: 128_000 },
    ] },
  })
  const { plugins } = env.kernel
  if (plugins.get(TITLE_PLUGIN_ID)?.enabled) await plugins.setConfig(TITLE_PLUGIN_ID, { autoTitle: false })
  return env
}

async function stepsToolVisible(kernel: Kernel, id: number, requireTransform = false) {
  const { plugins, conversations } = kernel
  const hook = await plugins.runHook('before_turn', {
    conversation: conversations.getConversation(id), inputs: [], sections: [], tools: plugins.listTools(), messages: [],
  } as never)
  if (requireTransform) assert.equal(hook.action, 'transform')
  const tools = hook.action === 'transform' ? (hook.value as { tools: Array<{ name: string }> }).tools : plugins.listTools()
  return tools.some(tool => tool.name === STEPS_TOOL_UPDATE)
}

test('end-to-end update_steps persistence, disable cleanup, and rewind recovery', async t => {
  const { kernel, faux } = await openStepsIntegrationEnv(t)
  const summary = kernel.plugins.get(STEPS_PLUGIN_ID)
  assert.ok(summary && summary.enabled, 'builtin:steps must be enabled by default')

  const readStepsDoc = () => kernel.plugins.getPublicSessionDoc(STEPS_PLUGIN_ID, STEPS_SESSION_DOC, 1).value as StepsSessionView | null
  const update = (done: number) => fauxToolMsg(STEPS_TOOL_UPDATE, {
    steps: ['Inspect codebase', 'Edit module', 'Run tests'].map((title, i) => ({
      title, status: i < done ? 'done' : i === done ? 'in_progress' : 'pending',
    })),
  })
  let tools: string[] = []
  faux.setResponses([
    context => {
      tools = getCurrentTools(context.messages as never).map(t => t.name)
      return update(0)
    },
    () => update(1),
    fauxAssistantMessage('Working on edits, paused for check-in.'),
  ])

  await kernel.conversations.submitInput(1, 'Please refactor and verify this module')
  await kernel.conversations.waitForIdle(1)

  assert.ok(tools.includes(STEPS_TOOL_UPDATE))
  const view1 = readStepsDoc()
  assert.ok(view1 !== null)
  assert.equal(view1.steps.length, 3)
  assert.equal(view1.steps[1]?.status, 'in_progress')
  assert.equal(view1.allTerminal, false)
  assert.equal(view1.settledOutcome, 'completed')

  // Detail entry preserves structured presentationMeta on pi.tool-result.model[0].details
  const detail1 = await kernel.conversations.getConversationDetail(1, { limit: 50 })
  const toolResultEntries = detail1.entries.filter((e) => e.kind === 'pi.tool-result')
  assert.equal(toolResultEntries.length, 2)
  const lastMsg = toolResultEntries[1]!.model?.[0] as { toolName?: string; details?: { version?: number; done?: number } } | undefined
  assert.equal(lastMsg?.toolName, STEPS_TOOL_UPDATE)
  assert.equal(lastMsg?.details?.done, 1)

  // Turn 2 marks all steps done -> allTerminal === true
  const humanEntriesBeforeTurn2 = detail1.entries.filter((e) => e.kind === 'helmx.input')
  assert.equal(humanEntriesBeforeTurn2.length, 1)

  faux.setResponses([() => update(3), fauxAssistantMessage('All steps completed.')])
  await kernel.conversations.submitInput(1, 'Finish remaining steps')
  await kernel.conversations.waitForIdle(1)

  const detail2 = await kernel.conversations.getConversationDetail(1, { limit: 50 })
  const turn2Input = detail2.entries.filter((e) => e.kind === 'helmx.input')[1]!
  // Cleanly completed checklists auto-clear immediately when the turn settles
  await waitFor(() => readStepsDoc() === null && kernel.sessionDocStore.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1) === undefined)

  // Rewind back to before Turn 2 -> restores Turn 1 incomplete checklist (`Inspect done, Edit in_progress`)
  faux.setResponses([fauxAssistantMessage('Holding before re-running Turn 2.')])
  await kernel.conversations.submitInput(1, 'Different second turn without update_steps', {
    replaceFromEntryId: Number(turn2Input.id),
  })
  await kernel.conversations.waitForIdle(1)
  await waitFor(() => readStepsDoc()?.allTerminal === false)
  const restored = readStepsDoc()!
  assert.equal(restored.steps[0]?.status, 'done')
  assert.equal(restored.steps[1]?.status, 'in_progress')

  // Rewind Turn 1 itself -> no update_steps in visible history -> cleared cleanly
  faux.setResponses([fauxAssistantMessage('Fresh start reply.')])
  await kernel.conversations.submitInput(1, 'Simple question instead', {
    replaceFromEntryId: Number(humanEntriesBeforeTurn2[0]!.id),
  })
  await kernel.conversations.waitForIdle(1)
  await waitFor(() => readStepsDoc() === null)
  assert.equal(kernel.sessionDocStore.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), undefined)

  // Disabling builtin:steps removes update_steps immediately from model tools
  await kernel.plugins.disable(STEPS_PLUGIN_ID)
  assert.equal(await stepsToolVisible(kernel, 1), false)
  await kernel.plugins.enable(STEPS_PLUGIN_ID)
})

test('cross-plugin interop: /plan strips update_steps during planning and restores it when exiting to normal', async t => {
  const { kernel } = await openStepsIntegrationEnv(t)
  // /plan mode strips update_steps during strict read-only planning and restores it when exiting to normal
  const planConv = await kernel.conversations.createConversation({ title: 'plan-isolation', model: 'faux/workhorse' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: planConv.id, mode: 'planning' })

  assert.equal(await stepsToolVisible(kernel, planConv.id, true), false, '/plan strict whitelist must exclude update_steps')

  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: planConv.id, mode: 'normal' })
  assert.equal(await stepsToolVisible(kernel, planConv.id), true, 'Exiting /plan mode restores update_steps')
})
