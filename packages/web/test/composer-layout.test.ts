import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  canConfigureSessionEnv,
  envDraftError,
  envDraftOnNodeChange,
  formatEnvSubtitle,
  isWorktreeCwd,
  resolveComposerCollapsed,
  resolveComposerEnvTelemetry,
  resolveConversationDefaultEnv,
} from '../src/conversation/composer-model.js'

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

  assert.deepEqual(formatEnvSubtitle({ profileLabel: 'Personal Assistant', nodeId: 'local', cwd: '/root/code/helm' }, enT), {
    text: 'Personal Assistant · code/helm', tooltip: 'Agent: Personal Assistant · Node: local · Working directory: /root/code/helm',
  })
  assert.deepEqual(formatEnvSubtitle({ profileLabel: 'assistant', nodeId: 'gpu-box', cwd: '/home/user/code/helmx' }, enT), {
    text: 'assistant · @gpu-box:code/helmx', tooltip: 'Agent: assistant · Node: gpu-box · Working directory: /home/user/code/helmx',
  })
  assert.deepEqual(formatEnvSubtitle({ profileLabel: 'p', nodeId: 'gpu-box', cwd: '/x/y', compact: true }, enT), {
    text: '@gpu-box', tooltip: 'Agent: p · Node: gpu-box · Working directory: /x/y',
  })
  assert.equal(formatEnvSubtitle({ profileLabel: 'p', cwd: '' }, enT).tooltip, 'Agent: p · Node: local · Working directory: (not set)')

  for (const [opts, expectedText] of [
    [{ profileLabel: 'assistant', cwd: '/root/code/helm' }, 'assistant · code/helm'],
    [{ profileLabel: 'assistant', nodeId: 'local', cwd: '' }, 'assistant'],
    [{ profileLabel: 'assistant', nodeId: 'gpu-box', cwd: '' }, 'assistant · @gpu-box'],
    [{ profileLabel: 'p', cwd: '/a/b/c/d', segments: 3 }, 'p · b/c/d'],
    [{ profileLabel: 'p', nodeId: 'win-node', cwd: 'C:\\Users\\dev\\work\\helmx' }, 'p · @win-node:work/helmx'],
    [{ profileLabel: 'p', cwd: 'C:\\a/b/c' }, 'p · b/c'],
    [{ profileLabel: 'p', cwd: '/' }, 'p · /'],
    [{ profileLabel: 'p', nodeId: 'win', cwd: 'C:\\' }, 'p · @win:C:'],
    [{ profileLabel: 'p', nodeId: 'local', cwd: '/x/y', compact: true }, ''],
  ] as const) assert.equal(formatEnvSubtitle(opts, enT).text, expectedText)
})

test('default env precedence (model default > profile pin) and worktree detection', () => {
  assert.deepEqual(resolveConversationDefaultEnv({}), { nodeId: 'local' })
  assert.deepEqual(resolveConversationDefaultEnv({ profileNodeId: 'gpu-box', profileCwd: '/work' }), { nodeId: 'gpu-box', cwd: '/work' })
  assert.deepEqual(resolveConversationDefaultEnv({ profileNodeId: 'gpu-box', profileCwd: '/work', modelNodeId: 'local', modelCwd: ' /home/me ' }), { nodeId: 'local', cwd: '/home/me' })
  // A model default node without a model cwd does not borrow a cwd pinned to another node.
  assert.deepEqual(resolveConversationDefaultEnv({ profileCwd: '/work', modelNodeId: 'gpu-box' }), { nodeId: 'gpu-box' })
  for (const [cwd, expected] of [
    ['/root/code/helm/.helmx-worktrees/helm-7e0e6e0c', true], ['/root/code/helm-worktrees/feat-x', true], ['C:\\code\\helm\\.helmx-worktrees\\x', true],
    ['/root/code/helm', false], ['/root/code/.helmx-worktrees', false], ['/srv/project', false], ['', false],
  ] as const) assert.equal(isWorktreeCwd(cwd), expected, cwd)
})

test('read-only env telemetry: silent for local + default + online, visible for remote / offline / worktree / non-default cwd', () => {
  const local = { nodeId: 'local', cwd: '/root/code/helm' }
  const defaults = resolveConversationDefaultEnv({ profileCwd: '/root/code/helm' })
  // Local node, default directory (also with trailing-slash noise), online: nothing to add to the top bar subtitle.
  assert.equal(resolveComposerEnvTelemetry({ ...local, cwd: '/root/code/helm/', defaultEnv: defaults, nodeOnline: true }).visible, false)
  // Unknown default directory on the local node is treated as default (cannot be reported as a deviation).
  assert.equal(resolveComposerEnvTelemetry({ ...local, defaultEnv: resolveConversationDefaultEnv({}), nodeOnline: true }).visible, false)
  // Non-default directory on the local node.
  const nonDefault = resolveComposerEnvTelemetry({ ...local, cwd: '/srv/project', defaultEnv: defaults, nodeOnline: true })
  assert.deepEqual([nonDefault.visible, nonDefault.showNode, nonDefault.showCwd, nonDefault.nonDefaultCwd, nonDefault.defaultCwd, nonDefault.worktree], [true, false, true, true, '/root/code/helm', false])
  // Managed worktree checkout: visible even when the default directory is unknown, flagged as worktree.
  const worktree = resolveComposerEnvTelemetry({ ...local, cwd: '/root/code/helm/.helmx-worktrees/helm-7e0e6e0c', defaultEnv: resolveConversationDefaultEnv({}), nodeOnline: true })
  assert.deepEqual([worktree.visible, worktree.showCwd, worktree.worktree, worktree.nonDefaultCwd], [true, true, true, false])
  // Remote node that is the profile default: silent while online with the default cwd, reported when offline.
  const remoteDefaults = resolveConversationDefaultEnv({ profileNodeId: 'gpu-box', profileCwd: '/work' })
  const remote = { nodeId: 'gpu-box', cwd: '/work', defaultEnv: remoteDefaults }
  assert.equal(resolveComposerEnvTelemetry({ ...remote, nodeOnline: true }).visible, false)
  const offline = resolveComposerEnvTelemetry({ ...remote, nodeOnline: false })
  assert.deepEqual([offline.visible, offline.showNode, offline.offline, offline.nodeDiffers, offline.showCwd], [true, true, true, false, false])
  // Node deviating from the default (local default, remote execution) shows node + full path even with an unknown default cwd.
  const deviated = resolveComposerEnvTelemetry({ nodeId: 'gpu-box', cwd: '/srv/project', defaultEnv: resolveConversationDefaultEnv({}), nodeOnline: true })
  assert.deepEqual([deviated.visible, deviated.nodeDiffers, deviated.showNode, deviated.showCwd], [true, true, true, true])
  // Unknown node (not in the catalog) is never reported as offline.
  assert.equal(resolveComposerEnvTelemetry({ nodeId: 'ghost', cwd: '', defaultEnv: resolveConversationDefaultEnv({}) }).offline, false)
})

test('short-screen composer collapse gate: only short viewport + pending cards + empty idle unfocused draft', () => {
  const base = { shortViewport: true, hasPendingAsks: true, focused: false, draftEmpty: true, stateful: false }
  assert.equal(resolveComposerCollapsed(base), true)
  for (const override of [
    { shortViewport: false }, { hasPendingAsks: false }, { focused: true }, { draftEmpty: false }, { stateful: true },
  ] as const) assert.equal(resolveComposerCollapsed({ ...base, ...override }), false, JSON.stringify(override))
})
