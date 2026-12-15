import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildTimelineItems, type AssistantTurn } from '../../web/src/conversation/timeline-model.js'
import { withStack } from './helpers/acp-hub-stack.js'
import { waitForConvIdle } from './helpers/acp-test-harness.js'

test('T15 E2E native timeline: interleaved [thinking -> execute -> text -> read -> text] renders native StepGroup + TraceRow in buildTimelineItems', () =>
  withStack('helmx-acp-t15-', async ({ kernel, save, getTurns }) => {
    await save({ id: 'interleaved', env: { FAKE_ACP_INTERLEAVED_TIMELINE: '1' } })
    const conv = await kernel.conversations.createConversation({ title: 'interleaved-timeline', model: 'acp/interleaved/fake-model-1' })
    await kernel.conversations.submitInput(conv.id, 'inspect repo and read app.ts')
    assert.equal((await waitForConvIdle(kernel, conv.id, 1)).status, 'done')

    const detail = await kernel.conversations.getConversationDetail(conv.id)
    const assistants = detail.entries.filter((e) => e.kind === 'pi.assistant')
    assert.equal(assistants.length, 1)
    const asstMsg = assistants[0]!.model?.[0] as { content?: Array<{ type: string; text?: string; thinking?: string }>; stopReason?: string }
    assert.equal(asstMsg.stopReason, 'stop')
    assert.deepEqual(asstMsg.content?.map((b) => b.type), ['thinking', 'text', 'text'])
    assert.deepEqual([asstMsg.content?.[0]?.thinking, asstMsg.content?.[1]?.text, asstMsg.content?.[2]?.text], ['Checking git status...', 'Now reading the modified file.', 'All done.'])

    const archived = getTurns(conv.id)!.turns[0]!
    assert.equal(archived.assistantEntryId, String(assistants[0]!.id))
    assert.deepEqual(
      archived.toolSteps.map((s) => ({ toolName: s.toolName, afterContentIndex: s.afterContentIndex, input: s.input, resultText: s.resultText, meta: s.presentationMeta })),
      [
        { toolName: 'bash', afterContentIndex: 1, input: { command: 'git status --short' }, resultText: 'M src/app.ts\n', meta: { exitCode: 0 } },
        { toolName: 'read', afterContentIndex: 2, input: { path: 'src/app.ts', offset: 1 }, resultText: 'export const app = 1\n', meta: { path: 'src/app.ts', nodeId: 'local' } },
      ],
    )

    const turn = buildTimelineItems(detail.entries, { externalTraces: { settled: getTurns(conv.id)!.turns } }).find((i): i is AssistantTurn => i.kind === 'assistant')!
    assert.equal(turn.segments.length, 4)
    const [s0, s1, s2, s3] = turn.segments as [typeof turn.segments[0], typeof turn.segments[0], typeof turn.segments[0], typeof turn.segments[0]]
    assert.ok(s0.kind === 'step-group' && s0.steps.length === 2 && s0.steps[0]!.kind === 'thinking' && s0.steps[0]!.thinking.text === 'Checking git status...')
    assert.ok(s0.kind === 'step-group' && s0.steps[1]!.kind === 'tool' && s0.steps[1]!.tool.toolName === 'bash' && s0.steps[1]!.tool.resultText === 'M src/app.ts\n')
    assert.ok(s1.kind === 'text' && s1.text === 'Now reading the modified file.')
    assert.ok(s2.kind === 'step-group' && s2.steps.length === 1 && s2.steps[0]!.kind === 'tool' && s2.steps[0]!.tool.toolName === 'read' && s2.steps[0]!.tool.resultText === 'export const app = 1\n')
    assert.ok(s3.kind === 'text' && s3.text === 'All done.')
  }))
