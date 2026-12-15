import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { canConfigureSessionEnv, envDraftError, envDraftOnNodeChange, formatEnvSubtitle } from '../src/conversation/composer-model.js'

const enT = createWebTranslator('en')
const e = (kind: string) => ({ kind })

test('canConfigureSessionEnv: empty or handoff-less /reset only', () => {
  const cases: Array<[Parameters<typeof canConfigureSessionEnv>[0], Parameters<typeof canConfigureSessionEnv>[1], boolean]> = [
    [[], 'idle', true],
    [undefined, 'idle', false],
    [[e('helmx.input')], 'idle', false],
    [[e('pi.user')], 'idle', false],
    [[e('pi.assistant')], 'idle', false],
    [[e('pi.tool-call')], 'idle', false],
    [[e('pi.tool-result')], 'idle', false],
    [[e('pi.tool_call')], 'idle', true],
    [[e('pi.tool_result')], 'idle', true],
    [[e('pi.reset'), e('pi.compaction')], 'idle', false],
    [[], 'working', false],
    [[], 'blocked', false],
    [[e('helmx.input'), e('pi.assistant'), e('pi.reset')], 'idle', true],
    [[e('helmx.input'), e('pi.reset'), e('helmx.input')], 'idle', false],
    [[{ kind: 'pi.reset', data: { handoff: '继续之前的任务环境' } }], 'idle', false],
    [[{ kind: 'pi.reset', data: { handoff: '' } }], 'idle', true],
    [[{ kind: 'pi.reset', data: null, model: [{ role: 'user', content: 'Handoff summary：节点 gpu-box' }] }], 'idle', false],
    [[{ kind: 'pi.reset', model: [{ role: 'user', content: [{ type: 'text', text: 'Handoff summary' }] }] }], 'idle', false],
    [[{ kind: 'pi.reset', model: [{ role: 'assistant', content: 'x' }] }], 'idle', true],
    [[e('helmx.notice')], 'idle', true],
  ]
  for (const [entries, status, expected] of cases) assert.equal(canConfigureSessionEnv(entries, status), expected)
})

test('envDraftOnNodeChange, envDraftError, and formatEnvSubtitle (POSIX / Windows / root / compact)', () => {
  assert.deepEqual(envDraftOnNodeChange({ nodeId: 'local', cwd: '/root/code/helm' }, 'local'), { nodeId: 'local', cwd: '/root/code/helm' })
  assert.deepEqual(envDraftOnNodeChange({ nodeId: 'local', cwd: '/root/code/helm' }, 'gpu-box'), { nodeId: 'gpu-box', cwd: '' })

  assert.match(envDraftError({ nodeId: 'local', cwd: '' }, enT) ?? '', /Enter the working directory/)
  assert.match(envDraftError({ nodeId: 'local', cwd: '  ' }, enT) ?? '', /Enter the working directory/)
  assert.match(envDraftError({ nodeId: 'local', cwd: 'relative/path' }, enT) ?? '', /absolute path/)
  for (const d of [{ nodeId: 'local', cwd: '/root/code/helm' }, { nodeId: 'win-node', cwd: 'C:\\workspace\\helmx' }, { nodeId: 'win-node', cwd: 'C:/workspace/helmx' }]) {
    assert.equal(envDraftError(d, enT), null)
  }

  assert.deepEqual(formatEnvSubtitle({ profileId: 'assistant', nodeId: 'local', cwd: '/root/code/helm' }, enT), {
    text: 'assistant · code/helm', tooltip: 'Agent: assistant · Node: local · Working directory: /root/code/helm',
  })
  assert.deepEqual(formatEnvSubtitle({ profileId: 'assistant', nodeId: 'gpu-box', cwd: '/home/user/code/helmx' }, enT), {
    text: 'assistant · @gpu-box:code/helmx', tooltip: 'Agent: assistant · Node: gpu-box · Working directory: /home/user/code/helmx',
  })
  assert.deepEqual(formatEnvSubtitle({ profileId: 'p', nodeId: 'gpu-box', cwd: '/x/y', compact: true }, enT), {
    text: '@gpu-box', tooltip: 'Agent: p · Node: gpu-box · Working directory: /x/y',
  })
  assert.equal(formatEnvSubtitle({ profileId: 'p', cwd: '' }, enT).tooltip, 'Agent: p · Node: local · Working directory: (not set)')

  for (const [opts, expectedText] of [
    [{ profileId: 'assistant', cwd: '/root/code/helm' }, 'assistant · code/helm'],
    [{ profileId: 'assistant', nodeId: 'local', cwd: '' }, 'assistant'],
    [{ profileId: 'assistant', nodeId: 'gpu-box', cwd: '' }, 'assistant · @gpu-box'],
    [{ profileId: 'p', cwd: '/a/b/c/d', segments: 3 }, 'p · b/c/d'],
    [{ profileId: 'p', nodeId: 'win-node', cwd: 'C:\\Users\\dev\\work\\helmx' }, 'p · @win-node:work/helmx'],
    [{ profileId: 'p', cwd: 'C:\\a/b/c' }, 'p · b/c'],
    [{ profileId: 'p', cwd: '/' }, 'p · /'],
    [{ profileId: 'p', nodeId: 'win', cwd: 'C:\\' }, 'p · @win:C:'],
    [{ profileId: 'p', nodeId: 'local', cwd: '/x/y', compact: true }, ''],
  ] as const) assert.equal(formatEnvSubtitle(opts, enT).text, expectedText)
})
