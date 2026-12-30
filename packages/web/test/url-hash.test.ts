import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isSameResolvedTarget, parseScreenTargetQuery, resolveTargetString, type ResolvedTarget } from '../src/lib/types.js'
import {
  formatLocationHash,
  formatRightFrameToken,
  hashHasPrimaryTarget,
  isSameLocationState,
  parseLocationHash,
  parseRightFrameToken,
  shouldPushLocationHistory,
  type WorkspaceLocationState,
} from '../src/lib/url-hash-model.js'
import { formatTargetValue, parseTargetValue } from '../src/lib/target-path-model.js'
import { rightStageFrameKey } from '../src/lib/right-stage-model.js'

const conv = (conversationId: number, patch: Partial<WorkspaceLocationState> = {}): WorkspaceLocationState => ({
  primaryTarget: { kind: 'conversation', conversationId }, rightFrame: null, activeModal: null, ...patch,
})
const primary = (primaryTarget: ResolvedTarget, patch: Partial<WorkspaceLocationState> = {}): WorkspaceLocationState => ({
  primaryTarget, rightFrame: null, activeModal: null, ...patch,
})
const roundtrip = (state: WorkspaceLocationState): WorkspaceLocationState => parseLocationHash(formatLocationHash(state))

test('assistant shortcut and conversation entry links round trip with stable tab identity', () => {
  const home = primary({ kind: 'assistant' })
  assert.ok(hashHasPrimaryTarget('#/assistant'))
  assert.deepEqual(roundtrip(home), home)
  assert.deepEqual(resolveTargetString('assistant', []), home.primaryTarget)
  const chat = conv(9, { rightFrame: { kind: 'conversation', conversationId: 3 } })
  const anchored = primary({ kind: 'conversation', conversationId: 9, entryId: 14 }, { rightFrame: chat.rightFrame })
  assert.deepEqual(roundtrip(anchored), anchored)
  assert.ok(isSameResolvedTarget(anchored.primaryTarget, chat.primaryTarget) && !isSameLocationState(anchored, chat))
  assert.deepEqual(parseLocationHash('#/c/9?unknown=1&entry=14').primaryTarget, anchored.primaryTarget)
})

// The same route examples exercise the bare path, the browser hash, and the
// declarative API (including whitespace around an alias). Each target is literal.
const routes: Array<[string, ResolvedTarget, ...string[]]> = [
  ['#/c/42', { kind: 'conversation', conversationId: 42 }, 'conversation:42'],
  ['#/a/assistant', { kind: 'agent', profileId: 'assistant' }, 'agent:assistant'],
  ['#/overview', { kind: 'overview' }, 'overview', 'overview?'],
  ['#/views/builtin:workflow/runs', { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs' }],
  ['#/settings/plugins/foo%20bar', { kind: 'plugins', pluginId: 'foo bar' }, 'plugins:foo%20bar'],
  ['#/settings/profiles/coder', { kind: 'profiles', profileId: 'coder' }, 'profiles:coder'],
  ['#/settings/models', { kind: 'models' }, 'models'],
  ['#/settings/models/anthropic', { kind: 'models', providerId: 'anthropic' }, 'models:anthropic'],
  ['#/settings/models/anthropic/defaults', { kind: 'models', providerId: 'anthropic', tab: 'defaults' }, 'models:anthropic/defaults'],
  ['#/settings/models/deepseek', { kind: 'models', providerId: 'deepseek' }],
  ['#/settings/models/deepseek/defaults', { kind: 'models', providerId: 'deepseek', tab: 'defaults' }],
  ['#/settings/models/defaults', { kind: 'models', tab: 'defaults' }, 'models:defaults'],
  ['#/settings/models/openai', { kind: 'models', providerId: 'openai' }],
  ['#/settings/nodes', { kind: 'nodes' }, 'nodes'],
  ['#/settings/nodes/gpu-box', { kind: 'nodes', nodeId: 'gpu-box' }],
  ['#/settings/nodes/gpu-server', { kind: 'nodes', nodeId: 'gpu-server' }],
  ['#/settings/nodes/gpu-server-1', { kind: 'nodes', nodeId: 'gpu-server-1' }],
  ['#/settings/nodes/local', { kind: 'nodes', nodeId: 'local' }, 'nodes:local'],
  ['#/settings/plugins', { kind: 'plugins' }, 'plugins', 'plugins:'],
  ['#/settings/plugins/builtin:herdr', { kind: 'plugins', pluginId: 'builtin:herdr' }],
  ['#/settings/plugins/builtin:workflow', { kind: 'plugins', pluginId: 'builtin:workflow' }, 'plugins:builtin:workflow'],
  ['#/settings/plugins/core', { kind: 'plugins', tab: 'core' }, 'plugins:core'],
  ['#/settings/plugins/core/core:conversations', { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations' }],
  ['#/settings/plugins/core/core:conversations/search', { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' }, 'plugins:core/core:conversations/search', 'plugins:core:conversations/search'],
  ['#/settings/plugins/core/core:host', { kind: 'plugins', tab: 'core', coreOwner: 'core:host' }, 'plugins:core/core:host', 'plugins:core:host'],
  ['#/settings/plugins/custom-tool', { kind: 'plugins', pluginId: 'custom-tool' }],
  ['#/settings/profiles', { kind: 'profiles' }, 'profiles'],
  ['#/settings/profiles/assistant', { kind: 'profiles', profileId: 'assistant' }],
  ['#/settings/profiles/superagent', { kind: 'profiles', profileId: 'superagent' }],
  ['#/settings/profiles/team%2Falpha', { kind: 'profiles', profileId: 'team/alpha' }],
  ['#/settings/profiles/templates', { kind: 'profiles', tab: 'templates' }, 'profiles:templates'],
  ['#/settings/profiles/templates/code-review', { kind: 'profiles', tab: 'templates', templateId: 'code-review' }, 'profiles:templates/code-review'],
  ['#/settings/profiles/templates/new', { kind: 'profiles', tab: 'templates', templateId: 'new' }],
  ['#/settings/profiles/watchdog', { kind: 'profiles', profileId: 'watchdog' }],
  ['#/settings/profiles/worker:analysis', { kind: 'profiles', profileId: 'worker:analysis' }],
  ['#/settings/skills', { kind: 'skills' }, 'skills'],
  ['#/settings/skills/deploy-runbook?node=code2', { kind: 'skills', skillId: 'deploy-runbook', nodeId: 'code2' }],
  ['#/settings/skills/git-commit', { kind: 'skills', skillId: 'git-commit' }],
  ['#/settings/skills/helmx-cli', { kind: 'skills', skillId: 'helmx-cli' }, 'skills:helmx-cli'],
  ['#/settings/skills?node=remote-1', { kind: 'skills', nodeId: 'remote-1' }],
]

test.each(routes)('深链 %s 的路径、目标与规范编码一致', (hash, target, ...aliases) => {
  if (!hash.includes('?')) {
    const path = hash.slice(2)
    assert.equal(formatTargetValue(target), path)
    assert.deepEqual(parseTargetValue(path), target)
  }
  for (const alias of aliases) {
    const resolved = resolveTargetString(alias, [])
    assert.deepEqual(resolved, target, alias)
    assert.deepEqual(resolveTargetString(`  ${alias}  `, []), target, alias)
    assert.deepEqual(roundtrip(primary(resolved!)).primaryTarget, target, alias)
  }
  const parsed = parseLocationHash(hash)
  assert.deepEqual(parsed, primary(target))
  assert.equal(formatLocationHash(primary(target)), hash)
  assert.ok(isSameLocationState(roundtrip(parsed), parsed), `round-trip drift: ${hash} -> ${formatLocationHash(parsed)}`)
})

test('设置中心与右侧会话、产物弹窗独立编码', () => {
  for (const [hash, target, id] of [
    ['#/settings/profiles/superagent', { kind: 'profiles', profileId: 'superagent' }, 5],
    ['#/settings/plugins/builtin:herdr', { kind: 'plugins', pluginId: 'builtin:herdr' }, 11],
  ] as const) {
    const composed = formatLocationHash(primary(target, {
      rightFrame: { kind: 'conversation', conversationId: id },
      activeModal: { kind: 'artifact', artifactId: 'a1' },
    }))
    assert.ok(composed.startsWith(`${hash}?`))
    const query = new URLSearchParams(composed.slice(hash.length + 1))
    assert.deepEqual([query.getAll('right'), query.get('modal'), query.get('id')], [[`c/${id}`], 'artifact', 'a1'])
  }
})

test('parseLocationHash: 主屏、右舞台、设置中心路径与非法/旧格式防御', () => {
  for (const raw of ['', '#', '#/']) assert.deepEqual(parseLocationHash(raw), primary({ kind: 'profiles' }))

  // 主屏解析表
  const primaryCases: Array<[string, ResolvedTarget]> = [
    ['#/settings/skills/', { kind: 'skills' }],
    ['#/settings/profiles/worker%3Aanalysis', { kind: 'profiles', profileId: 'worker:analysis' }],
    ['#/settings/plugins/', { kind: 'plugins' }],
    ['#/settings/plugins/builtin%3Aworkflow', { kind: 'plugins', pluginId: 'builtin:workflow' }],
    ['#/settings/plugins/core/core%3Aplugins/list', { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins', coreAction: 'list' }],
    ['#/views/builtin:herdr/overview', { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' }],
    ['#/views/builtin%3Aherdr/overview', { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' }],
    ['#/views/a%2Fb/c', { kind: 'screen', pluginId: 'a/b', screenId: 'c' }],
    ['#/settings/skills?node=code2&cwd=%2Fignored', { kind: 'skills', nodeId: 'code2' }],
    ['#/settings/plugins/builtin%3Aherdr', { kind: 'plugins', pluginId: 'builtin:herdr' }],
    ['#/settings/plugins?p=builtin:workflow', { kind: 'plugins' }],
    ['#/a/builtin:herdr', { kind: 'agent', profileId: 'builtin:herdr' }],
    ['#/a/builtin%3Aherdr', { kind: 'agent', profileId: 'builtin:herdr' }],
    ['#/a/team%2Falpha', { kind: 'agent', profileId: 'team/alpha' }],
    ['#/a/assistant?node=remote-1&cwd=%2Fremote%2Fwork', { kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' }],
    ['#/a/assistant?node=remote-1', { kind: 'agent', profileId: 'assistant', nodeId: 'remote-1' }],
    ['#/a/assistant?cwd=%2Fw', { kind: 'agent', profileId: 'assistant', cwd: '/w' }],
    ['#/a/assistant?node=&cwd=', { kind: 'agent', profileId: 'assistant' }],
    ['#/c/1?node=local&cwd=%2Fa', { kind: 'conversation', conversationId: 1 }],
  ]
  for (const [raw, expected] of primaryCases) assert.deepEqual(parseLocationHash(raw).primaryTarget, expected, raw)

  // 非法/旧主屏路径均回退 profiles
  for (const raw of [
    '#/c/abc', '#/c/0', '#/c/-5', '#/c/1.5', '#/c/ 1', '#/c/9999999999999999999999', '#/unknown',
    '#/views/onlyone', '#/views//x', '#/views/x/', '#/views/a/b/c', '#/views/%E0%A4%A/x',
    '#/settings', '#/settings/', '#/settings/unknown', '#/settings//profiles', '#/settings/profiles/',
    '#/settings/profiles/a/b', '#/settings/profiles/team/alpha', '#/settings/profiles/%E0%A4%A',
    '#/settings/profiles/templates/a/b', '#/settings/skills/a/b', '#/settings/skills/%E0%A4%A',
    '#/settings/models/defaults/x', '#/settings/models/anthropic/providers',
    '#/settings/plugins/core/a/b/c', '#/settings/plugins/core/core:host/a/b', '#/settings/plugins/builtin:workflow/extra',
    '#/profiles', '#/profiles?id=watchdog', '#/models', '#/models?tab=defaults', '#/models?id=anthropic',
    '#/skills?id=git-commit', '#/nodes', '#/plugins?p=builtin:herdr', '#/providers',
    '#/s/builtin:herdr/overview', '#/s/p/main', '#/a/', '#/a', '#/a/foo/bar', '#/a/%E0%A4%A',
  ]) {
    assert.deepEqual(parseLocationHash(raw).primaryTarget, { kind: 'profiles' }, raw)
  }

  // 右舞台 rightFrame 解析表（含多令牌取最后合法项）
  const rightCases: Array<[string, WorkspaceLocationState['rightFrame']]> = [
    ['#/c/1', null],
    ['#/c/1?right=settings%2Fplugins%2Fcore%2Fcore%3Ahost', { kind: 'plugins', tab: 'core', coreOwner: 'core:host' }],
    ['#/c/1?right=settings%2Fplugins%2Fcore%2F', null],
    ['#/c/1?right=c/42', { kind: 'conversation', conversationId: 42 }],
    ['#/c/1?right=views/builtin:herdr/overview', { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' }],
    ['#/c/1?right=views%2Fbuiltin%3Aherdr%2Foverview', { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' }],
    ['#/c/1?right=file%407%3Fpath%3Dsrc%252FApp.tsx%26line%3D10-25', { kind: 'file', conversationId: 7, path: 'src/App.tsx', startLine: 10, endLine: 25 }],
    ['#/c/1?right=' + encodeURIComponent('file@7?path=README.md&line=42'), { kind: 'file', conversationId: 7, path: 'README.md', startLine: 42 }],
    ['#/c/1?right=artifact%2Fart-1%3Fconv%3D7', { kind: 'artifact', artifactId: 'art-1', conversationId: 7 }],
    ['#/c/1?right=' + encodeURIComponent('artifact/dir%2Ffile.txt'), { kind: 'artifact', artifactId: 'dir/file.txt' }],
    ['#/c/1?right=settings%2Fmodels%2Fdefaults', { kind: 'models', tab: 'defaults' }],
    ['#/c/1?right=settings%2Fplugins%2Fbuiltin%3Aherdr', { kind: 'plugins', pluginId: 'builtin:herdr' }],
    ['#/c/1?right=wb/artifacts', { kind: 'workbench', tab: 'artifacts' }],
    ['#/c/10?right=wb%2Fplugin%3Abuiltin%3Aswarm%2Fgroups&right=c%2F67&right=bad', { kind: 'conversation', conversationId: 67 }],
    ['#/c/1?right=wb%4067%2Fartifacts', { kind: 'workbench', conversationId: 67, tab: 'artifacts' }],
    [`#/c/1?right=${encodeURIComponent('a/coder?cwd=/srv')}`, { kind: 'agent', profileId: 'coder', cwd: '/srv' }],
  ]
  for (const [raw, expected] of rightCases) assert.deepEqual(parseLocationHash(raw).rightFrame, expected, raw)

  // 非法/旧右舞台值全部丢弃
  for (const raw of [
    '#/c/1?right=c%2F42%40plugin%3Abuiltin%3Achanges%2Fchanges',
    '#/c/1?right=' + encodeURIComponent('file@7?path=../etc/passwd'),
    '#/c/1?right=' + encodeURIComponent('file@7'),
    '#/c/1?right=artifact/a/b', '#/c/1?split=c/42&drawer=wb/artifacts',
    '#/c/1?right=wb/&right=c/0&right=c/10@chat', '#/c/1?right=c/10@changes',
    '#/c/1?right=bad', '#/c/1?right=', '#/c/1?right=c/0', '#/c/1?right=c/abc',
    '#/c/1?right=views/only-plugin', '#/c/1?right=views/a/b/c', '#/c/1?right=x/1',
    '#/c/1?right=settings/profiles/a/b', '#/c/1?right=settings/profiles/', '#/c/1?right=settings%2Fprofiles%2F',
    '#/c/1?right=profiles%3Fid%3Dwatchdog', '#/c/1?right=plugins%3Fp%3Dbuiltin%3Aherdr', '#/c/1?right=s%2Fp%2Fmain',
  ]) {
    assert.equal(parseLocationHash(raw).rightFrame, null, raw)
  }

  // sidebar 参数忽略并丢弃
  const sidebarParsed = parseLocationHash('#/c/5?sidebar=settings')
  assert.deepEqual(sidebarParsed.primaryTarget, { kind: 'conversation', conversationId: 5 })
  assert.equal((sidebarParsed as unknown as Record<string, unknown>).sidebarSpace, undefined)
  assert.equal(formatLocationHash(sidebarParsed), '#/c/5')
  assert.equal(formatLocationHash(parseLocationHash('#/views/p/main?sidebar=settings&right=wb/artifacts')), '#/views/p/main?right=wb%2Fartifacts')
})

test('formatLocationHash & roundtrip: 全形态双向往返无损、分段编解码与规范序列化', () => {
  for (const [kind, idKey] of [
    ['profiles', 'profileId'], ['skills', 'skillId'], ['nodes', 'nodeId'], ['models', 'providerId'], ['plugins', 'pluginId'],
  ] as const) assert.equal(formatLocationHash(primary({ kind, [idKey]: '' })), `#/settings/${kind}`)
  assert.equal(formatLocationHash(conv(1)), '#/c/1')
  assert.equal(formatLocationHash(conv(1, { activeModal: { kind: 'command-palette' } })), '#/c/1')
  assert.equal(formatLocationHash(conv(1, { activeModal: { kind: 'shortcuts' } })), '#/c/1')
  assert.equal(formatLocationHash(primary({ kind: 'models', tab: 'providers' })), '#/settings/models')
  assert.equal(formatLocationHash(primary({ kind: 'plugins', tab: 'plugins' })), '#/settings/plugins')
  assert.equal(formatLocationHash(primary({ kind: 'plugins', pluginId: 'core' })), '#/settings/plugins')
  assert.equal(formatLocationHash(primary({ kind: 'agent', profileId: 'assistant', nodeId: 'r', cwd: '/w' })), '#/a/assistant?node=r&cwd=%2Fw')

  const combo: WorkspaceLocationState = {
    primaryTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' },
    rightFrame: { kind: 'conversation', conversationId: 11 },
    activeModal: { kind: 'artifact', artifactId: 'art-1', conversationId: 42 },
  }
  const comboHash = formatLocationHash(combo)
  const q = new URLSearchParams(comboHash.slice(comboHash.indexOf('?') + 1))
  assert.deepEqual([q.getAll('right'), q.get('modal'), q.get('id'), q.get('conv')], [['c/11'], 'artifact', 'art-1', '42'])
  assert.deepEqual(roundtrip(combo), combo)

  const states: WorkspaceLocationState[] = [
    conv(1), conv(777),
    primary({ kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' }, { rightFrame: { kind: 'screen', pluginId: 'builtin:superagent', screenId: 'router' } }),
    conv(1, { rightFrame: { kind: 'conversation', conversationId: 42 } }),
    conv(1, { rightFrame: { kind: 'workbench', conversationId: 42, tab: 'plugin:builtin:changes/changes' } }),
    conv(1, { rightFrame: { kind: 'plugins', pluginId: 'builtin:herdr' } }),
    primary({ kind: 'profiles', profileId: 'coder' }, { rightFrame: { kind: 'nodes', nodeId: 'local' } }),
    primary({ kind: 'profiles', profileId: 'coder' }, { rightFrame: { kind: 'workbench', tab: 'artifacts' } }),
    primary({ kind: 'plugins', pluginId: 'builtin:workflow' }, { rightFrame: { kind: 'conversation', conversationId: 5 } }),
    primary({ kind: 'plugins', pluginId: 'builtin:workflow' }, { rightFrame: { kind: 'workbench', tab: 'artifacts' } }),
    primary({ kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' }, { rightFrame: { kind: 'skills', skillId: 'helmx-cli' } }),
    conv(1, { rightFrame: { kind: 'workbench', tab: 'artifacts' } }),
    conv(1, { rightFrame: { kind: 'workbench', conversationId: 11, tab: 'plugin:builtin:swarm/groups' } }),
    conv(1, { rightFrame: { kind: 'file', conversationId: 11, path: 'src/app.ts', startLine: 10, endLine: 24 } }),
    conv(1, { rightFrame: { kind: 'file', conversationId: 11, path: 'README.md', startLine: 3 } }),
    conv(1, { rightFrame: { kind: 'file', conversationId: 11, path: 'README.md' } }),
    conv(1, { rightFrame: { kind: 'artifact', artifactId: 'art-9' } }),
    conv(1, { rightFrame: { kind: 'artifact', artifactId: 'art/with:slash', conversationId: 42 } }),
    conv(1, { activeModal: { kind: 'artifact', artifactId: 'art-9' } }),
    conv(1, { activeModal: { kind: 'artifact', artifactId: 'art-9', conversationId: 42 } }),
    conv(1, { activeModal: { kind: 'file', conversationId: 1, path: 'README.md', startLine: 3, endLine: 5 } }),
    conv(1, { rightFrame: { kind: 'conversation', conversationId: 11 }, activeModal: { kind: 'file', conversationId: 11, path: 'src/app.ts', startLine: 10 } }),
    primary({ kind: 'skills', nodeId: 'code2' }, { rightFrame: { kind: 'skills', skillId: 'detail', nodeId: 'remote-1' } }),
  ]
  for (const s of states) assert.equal(isSameLocationState(roundtrip(s), s), true, JSON.stringify(s))

  // 特殊字符分段编码往返
  for (const id of ['builtin:herdr', 'hello world', '中文', 'a/b', 'a%2Fb', 'a+b&c=d?#e', '%E0%A4%A']) {
    const t = { kind: 'screen' as const, pluginId: id, screenId: id }
    const s1 = primary(t, { rightFrame: { kind: 'artifact', artifactId: id, conversationId: 11 }, activeModal: { kind: 'artifact', artifactId: id } })
    assert.deepEqual(roundtrip(s1), s1, id)
    const s2 = primary(t, { rightFrame: t })
    assert.deepEqual(roundtrip(s2), s2, `right ${id}`)
  }
  for (const id of ['team/alpha', 'hello world', '中文', 'builtin:herdr']) {
    const s = primary({ kind: 'profiles', profileId: id })
    assert.deepEqual(roundtrip(s), s, id)
  }

  // agent 主/右舞台 env 隔离往返
  const agentPair = primary({ kind: 'agent', profileId: 'assistant', nodeId: 'main-node', cwd: '/main' }, { rightFrame: { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/remote/work' } })
  const agentHash = formatLocationHash(agentPair)
  assert.equal(agentHash, '#/a/assistant?node=main-node&cwd=%2Fmain&right=a%2Fcoder%3Fnode%3Dremote-1%26cwd%3D%252Fremote%252Fwork')
  assert.deepEqual(parseLocationHash(agentHash), agentPair)
  assert.deepEqual(roundtrip(agentPair), agentPair)
  const scoped = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'team', id: 'docs' }, workspaceId: 'repo', nodeId: 'r', cwd: '/code' }
  const pair = primary(scoped, { rightFrame: { ...scoped, workspaceId: 'other' } })
  assert.deepEqual(roundtrip(pair), pair)
  for (const token of ['a/coder?workspace=repo', 'a/coder/scope/team/docs?workspace=', 'a/coder/scope/team/docs?workspace=repo&workspace=other']) {
    assert.equal(parseRightFrameToken(token), null)
  }

  // hashHasPrimaryTarget
  for (const raw of ['', '#', '#/', '#/?wb=artifacts', '#/xyz']) assert.equal(hashHasPrimaryTarget(raw), false, raw)
  for (const raw of ['#/c/1?right=a/x', '#/settings/profiles', '#/a/assistant', '#/views/p/q']) assert.equal(hashHasPrimaryTarget(raw), true, raw)
})

test('modal 深链：artifact-preview、workspace-file、skill-preview 与非法/原型键拦截', () => {
  for (const bad of ['profiles', 'providers', 'skills', 'plugins', 'nodes', 'drawer', 'unknown', 'command-palette', 'shortcuts', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(parseLocationHash(`#/c/1?modal=${bad}`).activeModal, null, bad)
    assert.equal(parseLocationHash(`#/c/1?modal=${bad}&id=42`).activeModal, null, bad)
  }
  assert.deepEqual(parseLocationHash('#/c/1?modal=artifact&id=art-123&conv=42').activeModal, { kind: 'artifact', artifactId: 'art-123', conversationId: 42 })
  assert.equal(parseLocationHash('#/c/1?modal=artifact').activeModal, null)
  assert.equal(parseLocationHash('#/c/1?modal=artifact&id=').activeModal, null)
  assert.deepEqual(parseLocationHash('#/c/1?modal=artifact&id=a1&conv=abc').activeModal, { kind: 'artifact', artifactId: 'a1' })

  // workspace-file
  const fileState = conv(7, { activeModal: { kind: 'file', conversationId: 7, path: 'src/conversation/MarkdownView.tsx', startLine: 12, endLine: 34 } })
  assert.equal(formatLocationHash(fileState), '#/c/7?modal=file&conv=7&path=src%2Fconversation%2FMarkdownView.tsx&line=12-34')
  const fileStates = [
    fileState,
    conv(7, { activeModal: { kind: 'file', conversationId: 7, path: 'README.md', startLine: 5 } }),
    conv(7, { activeModal: { kind: 'file', conversationId: 7, path: 'docs/guide.md' } }),
    conv(7, { activeModal: { kind: 'file', conversationId: 7, path: '/etc/nginx/nginx.conf', startLine: 10 } }),
    conv(7, { activeModal: { kind: 'file', conversationId: 7, path: '~/.config/app.toml' } }),
    conv(7, { activeModal: { kind: 'file', conversationId: 7, path: 'C:\\Users\\me\\config.toml' } }),
  ]
  for (const s of fileStates) assert.deepEqual(roundtrip(s), s)
  const bound = { kind: 'file' as const, conversationId: 7, path: 'notes.md#L5', startLine: 2, binding: `node:${'a'.repeat(64)}`, expectedRevision: 'b'.repeat(64) }
  for (const state of [conv(7, { activeModal: bound }), conv(7, { rightFrame: bound })]) assert.deepEqual(roundtrip(state), state)
  assert.equal(parseLocationHash('#/c/7?modal=file&conv=7&path=README.md&binding=invalid').activeModal, null)
  for (const bad of [
    '#/c/7?modal=file&path=README.md', '#/c/7?modal=file&conv=0&path=README.md', '#/c/7?modal=file&conv=7',
    '#/c/7?modal=file&conv=7&path=../../etc/passwd', '#/c/7?modal=file&conv=7&path=/', '#/c/7?modal=file&conv=7&path=~', '#/c/7?modal=file&conv=7&path=.',
  ]) {
    assert.equal(parseLocationHash(bad).activeModal, null, bad)
  }
  assert.deepEqual(parseLocationHash('#/c/7?modal=file&conv=7&path=README.md&line=abc').activeModal, { kind: 'file', conversationId: 7, path: 'README.md' })
  assert.deepEqual([
    isSameLocationState(fileState, roundtrip(fileState)), isSameLocationState(fileState, fileStates[1]!),
    shouldPushLocationHistory(fileState, fileStates[1]!), shouldPushLocationHistory(fileState, roundtrip(fileState)),
  ], [true, false, true, false])

  // skill-preview & zero collision with ?node=
  const hubSkill = conv(1, { activeModal: { kind: 'skill-preview', skillId: 'git-commit' } })
  const convSkill = conv(1, { activeModal: { kind: 'skill-preview', skillId: 'git-commit', conversationId: 42 } })
  assert.deepEqual(parseLocationHash('#/c/1?modal=skill&id=git-commit').activeModal, hubSkill.activeModal)
  assert.deepEqual(parseLocationHash('#/c/1?modal=skill&id=git-commit&conv=42').activeModal, convSkill.activeModal)
  assert.deepEqual(roundtrip(hubSkill), hubSkill)
  assert.deepEqual(roundtrip(convSkill), convSkill)
  assert.equal(parseLocationHash('#/c/1?modal=skill').activeModal, null)
  assert.equal(parseLocationHash('#/c/1?modal=skill&id=').activeModal, null)
  assert.deepEqual(parseLocationHash('#/c/1?modal=skill&id=git-commit&conv=abc').activeModal, hubSkill.activeModal)
  const otherSkill = conv(1, { activeModal: { kind: 'skill-preview', skillId: 'other-skill' } })
  assert.deepEqual([
    isSameLocationState(hubSkill, { ...hubSkill }), isSameLocationState(hubSkill, convSkill), isSameLocationState(hubSkill, otherSkill),
    shouldPushLocationHistory(conv(1), hubSkill), shouldPushLocationHistory(hubSkill, convSkill),
    shouldPushLocationHistory(hubSkill, otherSkill), shouldPushLocationHistory(convSkill, { ...convSkill }),
  ], [true, false, false, true, true, true, false])

  for (const [hash, expectedTarget] of [
    ['#/a/assistant?node=prod&modal=skill&id=git-commit', { kind: 'agent', profileId: 'assistant', nodeId: 'prod' }],
    ['#/settings/skills?node=prod&modal=skill&id=git-commit', { kind: 'skills', nodeId: 'prod' }],
  ] as const) {
    const parsed = parseLocationHash(hash)
    assert.deepEqual(parsed.primaryTarget, expectedTarget)
    assert.deepEqual(parsed.activeModal, { kind: 'skill-preview', skillId: 'git-commit' })
    assert.equal(formatLocationHash(parsed), hash)
    assert.deepEqual(roundtrip(parsed), parsed)
  }
})

test('screen/overview/workbench sp.* & ssp.* 参数、WorkspaceScene token 与不二次解码', () => {
  const dual = parseLocationHash('#/views/builtin:workflow/runs?sp.runId=wf_1&right=views/builtin:herdr/overview&ssp.node=local&ssp.status=blocked')
  assert.deepEqual(dual.primaryTarget, { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { runId: 'wf_1' } })
  assert.deepEqual(dual.rightFrame, { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview', params: { node: 'local', status: 'blocked' } })

  const sameDual: WorkspaceLocationState = {
    primaryTarget: { kind: 'screen', pluginId: 'p', screenId: 'main', params: { tab: 'a', filter: 'x' } },
    rightFrame: { kind: 'screen', pluginId: 'p', screenId: 'main', params: { tab: 'b' } },
    activeModal: null,
  }
  assert.deepEqual(roundtrip(sameDual), sameDual)
  assert.deepEqual(parseLocationHash('#/views/p/main').primaryTarget, { kind: 'screen', pluginId: 'p', screenId: 'main' })
  const backToConv = parseLocationHash('#/c/1?sp.k=v&right=views/p/main&ssp.k2=v2')
  assert.deepEqual(backToConv.primaryTarget, { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(backToConv.rightFrame, { kind: 'screen', pluginId: 'p', screenId: 'main', params: { k2: 'v2' } })
  assert.equal(formatLocationHash({ ...backToConv, rightFrame: null }), '#/c/1')
  assert.equal(
    formatLocationHash({ primaryTarget: { kind: 'screen', pluginId: 'p', screenId: 'main', params: { zeta: '1', alpha: '2', mid: '3' } }, rightFrame: { kind: 'workbench', tab: 'tasks' }, activeModal: null }),
    '#/views/p/main?sp.alpha=2&sp.mid=3&sp.zeta=1&right=wb%2Ftasks',
  )

  for (const bad of ['#/views/p/main?sp.=v', '#/views/p/main?sp.a%20b=v', '#/views/p/main?sp.a%28b%29=v', '#/views/p/main?sp.%E4%B8%AD=v', '#/views/p/main?sp.a=', '#/views/p/main?sp.%E0%A4%A=v', '#/views/p/main?sp.__proto__=x&sp.constructor=y', '#/views/p/main?runId=wf_1']) {
    assert.deepEqual(parseLocationHash(bad).primaryTarget, { kind: 'screen', pluginId: 'p', screenId: 'main' }, bad)
  }

  for (const val of ['100%', '100% done', 'a%2Fb', '50%25', '%E0%A4%A', 'a+b&c=d?#e', '中文 / 检索 %20']) {
    const scr: WorkspaceLocationState = {
      primaryTarget: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { q: val, filter: 'all' } },
      rightFrame: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { q: val } },
      activeModal: null,
    }
    const once = roundtrip(scr)
    assert.deepEqual(once, scr, val)
    assert.deepEqual(roundtrip(once), scr, `double ${val}`)

    const ov = primary({ kind: 'overview', params: { q: val } })
    const onceOv = roundtrip(ov)
    assert.deepEqual(onceOv, ov, `ov ${val}`)
    assert.deepEqual(roundtrip(onceOv), ov, `ov2 ${val}`)
  }

  // workbench rightFrame ssp.* params & WorkspaceScene token
  const tab = 'plugin:builtin:changes/changes'
  const wbBase = conv(12, { rightFrame: { kind: 'workbench', tab } })
  const wbDrill = conv(12, { rightFrame: { kind: 'workbench', tab, params: { file: 'packages/web/src/styles/timeline.css' } } })
  const fmt = formatLocationHash(wbDrill)
  assert.equal(fmt, '#/c/12?right=wb%2Fplugin%3Abuiltin%3Achanges%2Fchanges&ssp.file=packages%2Fweb%2Fsrc%2Fstyles%2Ftimeline.css')
  assert.deepEqual(parseLocationHash(fmt), wbDrill)
  assert.deepEqual([isSameLocationState(wbBase, wbDrill), shouldPushLocationHistory(wbBase, wbDrill), shouldPushLocationHistory(wbDrill, wbBase)], [false, false, false])
  const scoped = { kind: 'workbench' as const, conversationId: 12, tab, params: { file: 'src/a.ts' } }
  const token = formatRightFrameToken(scoped, { includeScreenParams: true })
  assert.equal(token, 'wb@12/plugin:builtin:changes/changes?ssp.file=src%2Fa.ts')
  assert.deepEqual(parseRightFrameToken(token), scoped)
  assert.equal(rightStageFrameKey(scoped), rightStageFrameKey({ kind: 'workbench', conversationId: 12, tab }))
})

test('isSameLocationState / isSameResolvedTarget / shouldPushLocationHistory 规则矩阵', () => {
  const base = conv(1)
  const wbA = conv(1, { rightFrame: { kind: 'workbench', tab: 'artifacts' } })
  const wbB = conv(1, { rightFrame: { kind: 'workbench', tab: 'plugin:example/queue' } })
  const rConv = conv(1, { rightFrame: { kind: 'conversation', conversationId: 11 } })
  const art1 = conv(1, { activeModal: { kind: 'artifact', artifactId: 'a1' } })
  const art2 = conv(1, { activeModal: { kind: 'artifact', artifactId: 'a2' } })
  const art1c1 = conv(1, { activeModal: { kind: 'artifact', artifactId: 'a1', conversationId: 1 } })
  const art1c2 = conv(1, { activeModal: { kind: 'artifact', artifactId: 'a1', conversationId: 2 } })
  const wsFile = conv(1, { activeModal: { kind: 'file', conversationId: 1, path: 'README.md' } })

  // isSameLocationState
  const eqCases: Array<[WorkspaceLocationState, WorkspaceLocationState, boolean]> = [
    [base, conv(1), true],
    [base, conv(2), false],
    [base, conv(1, { rightFrame: { kind: 'conversation', conversationId: 1 } }), false],
    [base, wbA, false],
    [wbA, wbB, false],
    [base, conv(1, { activeModal: { kind: 'command-palette' } }), true],
    [base, conv(1, { activeModal: { kind: 'shortcuts' } }), true],
    [conv(1, { rightFrame: { kind: 'conversation', conversationId: 2 } }), conv(1, { rightFrame: { kind: 'workbench', conversationId: 2, tab: 'changes' } }), false],
    [art1, art2, false],
    [primary({ kind: 'models' }), primary({ kind: 'models', tab: 'defaults' }), false],
  ]
  for (const [a, b, exp] of eqCases) assert.equal(isSameLocationState(a, b), exp)

  // shouldPushLocationHistory
  const scr = (params?: Record<string, string>) => primary({ kind: 'screen', pluginId: 'p', screenId: 'main', ...(params ? { params } : {}) })
  const slashP = primary({ kind: 'screen', pluginId: 'a/b', screenId: 'c' })
  const slashS = primary({ kind: 'screen', pluginId: 'a', screenId: 'b/c' })
  assert.deepEqual([formatLocationHash(slashP), formatLocationHash(slashS)], ['#/views/a%2Fb/c', '#/views/a/b%2Fc'])
  const agentBase = primary({ kind: 'agent', profileId: 'assistant' })
  const agentEnv = primary({ kind: 'agent', profileId: 'assistant', nodeId: 'remote-1', cwd: '/r' })
  const skillsNode = primary({ kind: 'skills', nodeId: 'code2' })
  const skillsOther = primary({ kind: 'skills', nodeId: 'lx' })
  const skillsHub = primary({ kind: 'skills' })
  const tplList = primary({ kind: 'profiles', tab: 'templates' })
  const tplDetail = primary({ kind: 'profiles', tab: 'templates', templateId: 'code-review' })

  const pushCases: Array<[WorkspaceLocationState, WorkspaceLocationState, boolean]> = [
    [base, conv(2), true],
    [base, primary({ kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' }), true],
    [base, rConv, true],
    [base, wbA, true],
    [wbA, rConv, true],
    [rConv, base, false],
    [wbA, wbB, true],
    [wbA, wbA, false],
    [conv(1, { rightFrame: { kind: 'file', conversationId: 7, path: 'src/a.ts', startLine: 10 } }), conv(1, { rightFrame: { kind: 'file', conversationId: 7, path: 'src/a.ts', startLine: 42 } }), false],
    [base, conv(1, { activeModal: { kind: 'command-palette' } }), false],
    [base, conv(1, { activeModal: { kind: 'shortcuts' } }), false],
    [conv(1, { activeModal: { kind: 'shortcuts' } }), base, false],
    [art1, wsFile, true],
    [art1, art2, true],
    [art1c1, art1c2, true],
    [art1, art1, false],
    [primary({ kind: 'models' }), primary({ kind: 'models', tab: 'defaults' }), false],
    [primary({ kind: 'models', tab: 'defaults' }), primary({ kind: 'models' }), false],
    [scr({ runId: 'wf_1' }), scr({ runId: 'wf_2' }), false],
    [scr({ runId: 'wf_1' }), scr(), false],
    [scr({ runId: 'wf_1' }), primary({ kind: 'screen', pluginId: 'p', screenId: 'other' }), true],
    [scr({ runId: 'wf_1' }), conv(2), true],
    [slashP, slashS, true],
    [slashS, slashP, true],
    [skillsNode, skillsOther, true],
    [skillsNode, skillsHub, true],
    [skillsHub, primary({ kind: 'skills', skillId: 'x' }), true],
    [skillsNode, primary({ kind: 'skills', nodeId: 'code2', skillId: 'x' }), true],
    [agentBase, agentEnv, false],
    [agentEnv, agentBase, false],
    [base, agentBase, true],
    [agentBase, base, true],
    [agentBase, primary({ kind: 'agent', profileId: 'coder' }), true],
    [agentBase, primary({ kind: 'profiles' }), true],
    [tplList, tplDetail, true],
    [tplDetail, tplList, false],
  ]
  for (const [a, b, exp] of pushCases) assert.equal(shouldPushLocationHistory(a, b), exp)

  // isSameResolvedTarget
  const s1 = { kind: 'screen' as const, pluginId: 'p', screenId: 'main', params: { a: '1' } }
  assert.deepEqual([
    isSameResolvedTarget(s1, { ...s1, params: { a: '2' } }),
    isSameResolvedTarget(s1, { kind: 'screen', pluginId: 'p', screenId: 'main' }),
    isSameResolvedTarget(s1, { ...s1, params: { a: '1' } }),
    isSameResolvedTarget({ ...s1, params: { a: '1', b: '2' } }, { ...s1, params: { b: '2', a: '1' } }),
    isSameResolvedTarget(skillsNode.primaryTarget, skillsOther.primaryTarget),
    isSameResolvedTarget(skillsNode.primaryTarget, skillsHub.primaryTarget),
    isSameResolvedTarget(skillsNode.primaryTarget, { kind: 'skills', nodeId: 'code2' }),
    isSameResolvedTarget({ kind: 'agent', profileId: 'p' }, { kind: 'agent', profileId: 'p' }),
    isSameResolvedTarget({ kind: 'agent', profileId: 'p' }, { kind: 'agent', profileId: 'q' }),
    isSameResolvedTarget({ kind: 'agent', profileId: 'p', nodeId: 'r' }, { kind: 'agent', profileId: 'p' }),
    isSameResolvedTarget({ kind: 'agent', profileId: 'p', nodeId: 'r', cwd: '/w' }, { kind: 'agent', profileId: 'p', nodeId: 'r', cwd: '/w' }),
    isSameResolvedTarget({ kind: 'agent', profileId: 'p' }, { kind: 'profiles', profileId: 'p' }),
  ], [false, false, true, true, false, false, true, true, false, false, true, false])
})

test('resolveTargetString & parseScreenTargetQuery: 声明式目标与严格查询串解析', () => {
  assert.deepEqual(resolveTargetString('screen:builtin:workflow/runs?runId=wf_1&tab=all', []), { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { runId: 'wf_1', tab: 'all' } })
  assert.deepEqual(resolveTargetString('screen:p/main', []), { kind: 'screen', pluginId: 'p', screenId: 'main' })
  assert.deepEqual(resolveTargetString('screen:p/main?', []), { kind: 'screen', pluginId: 'p', screenId: 'main' })
  assert.deepEqual(resolveTargetString('screen:p/main?q=a%20b%26c', []), { kind: 'screen', pluginId: 'p', screenId: 'main', params: { q: 'a b&c' } })
  for (const bad of [
    'screen:p/main?k=v&k=v2', 'screen:p/main?=v', 'screen:p/main?k=', 'screen:p/main?k', 'screen:p/main?a b=v',
    'screen:p/main?__proto__=x', 'screen:p/main?constructor=x', 'screen:p/main?k=%E0%A4%A', 'screen:p/main?&',
    'overview?bad', 'overview?__proto__=1', 'conversation:profile:none', 'agent:', 'agent',
  ]) {
    assert.equal(resolveTargetString(bad, []), null, bad)
  }
  assert.deepEqual([parseScreenTargetQuery(''), parseScreenTargetQuery('k=%E0%A4%A'), parseScreenTargetQuery('b=2&a=1')], [undefined, null, { a: '1', b: '2' }])
  assert.deepEqual(resolveTargetString('overview?bucket=needs_attention&q=deploy', []), { kind: 'overview', params: { bucket: 'needs_attention', q: 'deploy' } })
  for (const spec of [
    'overview?bucket=archived', 'plugins:core/core:host/info', 'screen:builtin:workflow/runs?tab=active', 'agent:coder',
  ]) {
    const target = resolveTargetString(spec, [])
    assert.ok(target !== null, spec)
    assert.deepEqual(roundtrip(primary(target)).primaryTarget, target, spec)
  }
})
