import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildTimelineItems, type AssistantTurn } from '../../web/src/conversation/timeline-model.js'
import { withStack } from './helpers/acp-hub-stack.js'
import { waitForConvIdle } from './helpers/acp-test-harness.js'

test('T15 E2E native timeline: interleaved [thinking -> execute -> text -> read -> text] keeps source order in buildTimelineItems', () =>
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
    assert.equal(archived.assistantEntryId, assistants[0]!.id)
    assert.deepEqual(
      archived.toolSteps.map((s) => ({ toolName: s.toolName, afterContentIndex: s.afterContentIndex, input: s.input, resultText: s.resultText, meta: s.presentationMeta })),
      [
        { toolName: 'bash', afterContentIndex: 1, input: { command: 'git status --short' }, resultText: 'M src/app.ts\n', meta: { exitCode: 0 } },
        { toolName: 'read', afterContentIndex: 2, input: { path: 'src/app.ts', offset: 1 }, resultText: 'export const app = 1\n', meta: { path: 'src/app.ts', nodeId: 'local' } },
      ],
    )

    const turn = buildTimelineItems(detail.entries, { externalTraces: { settled: getTurns(conv.id)!.turns } }).find((i): i is AssistantTurn => i.kind === 'assistant')!
    assert.deepEqual(turn.segments.map(s => s.kind), ['thinking', 'tool', 'text', 'tool', 'text'])
    const [thought, command, note, read, answer] = turn.segments
    assert.ok(thought?.kind === 'thinking' && thought.thinking.text === 'Checking git status...')
    assert.ok(command?.kind === 'tool' && command.tool.toolName === 'bash' && command.tool.resultText === 'M src/app.ts\n')
    assert.ok(note?.kind === 'text' && note.text === 'Now reading the modified file.')
    assert.ok(read?.kind === 'tool' && read.tool.toolName === 'read' && read.tool.resultText === 'export const app = 1\n')
    assert.ok(answer?.kind === 'text' && answer.text === 'All done.')
  }))
