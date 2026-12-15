import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  buildSameTreeWorkspacesMap, isDisallowedFileUrl, parseWorkspaceFileRef,
  resolveWorkspaceFileRef, type WorkspaceConversationNode,
} from '../src/conversation/workspace-file-url.js'

describe('workspace-file-url', () => {
  test('isDisallowedFileUrl & parseWorkspaceFileRef: relative, baseDir, file://, bare absolute, :line(:col), and rejections', () => {
    for (const [url, exp] of [
      ['file:///etc/passwd', true], ['  FILE:///C:/secret.txt  ', true], ['file:relative.txt', true],
      ['C:/etc/secret.txt', true], ['d:\\repo\\a.ts', true], ['\\\\server\\share\\a.ts', true],
      ['C:%5Cetc%5Csecret.txt', true], ['d:%5crepo%5ca.ts', true], ['%5C%5Cserver%5Cshare%5Ca.ts', true],
      ['/etc/passwd', false], ['https://example.com/file://foo', false], ['docs/file.md', false], [undefined, false],
    ] as const) assert.equal(isDisallowedFileUrl(url), exp, String(url))

    const parseCases: Array<[string, Parameters<typeof parseWorkspaceFileRef>[1], ReturnType<typeof parseWorkspaceFileRef>]> = [
      ['README.md', undefined, { path: 'README.md' }],
      ['./docs/guide.md', undefined, { path: 'docs/guide.md' }],
      ['docs/guide.md#install', undefined, { path: 'docs/guide.md' }],
      ['src/app.ts#L12', undefined, { path: 'src/app.ts', startLine: 12 }],
      ['src/app.ts#L12-L34', undefined, { path: 'src/app.ts', startLine: 12, endLine: 34 }],
      ['src/app.ts#l5-10', undefined, { path: 'src/app.ts', startLine: 5, endLine: 10 }],
      ['src/app.ts#L12C5-L34C10', undefined, { path: 'src/app.ts', startLine: 12, endLine: 34 }],
      ['docs/my%20notes.md#L3', undefined, { path: 'docs/my notes.md', startLine: 3 }],
      ['./images/arch.png', { workspaceBaseDir: 'docs/sub' }, { path: 'docs/sub/images/arch.png' }],
      ['../src/index.ts#L8', { workspaceBaseDir: 'docs' }, { path: 'src/index.ts', startLine: 8 }],
      ['file:///repo/src/a.ts#L10-L20', { conversationCwd: '/repo/' }, { path: 'src/a.ts', startLine: 10, endLine: 20 }],
      ['file://localhost/repo/my%20file.md#section', { conversationCwd: '/repo' }, { path: 'my file.md' }],
      ['FILE:///C:/Users/Alice/Repo/src/App.tsx#L4', { conversationCwd: 'c:\\users\\alice\\repo' }, { path: 'src/App.tsx', startLine: 4 }],
      ['/root/code/helm/packages/plugins/src/profile/skill/SKILL.md', { conversationCwd: '/root/code/helm', workspaceBaseDir: 'packages/plugins' }, { path: 'packages/plugins/src/profile/skill/SKILL.md' }],
      ['/Users/me/My%20Repo/docs/guide.md#L8-L16', { conversationCwd: '/Users/me/My Repo/' }, { path: 'docs/guide.md', startLine: 8, endLine: 16 }],
      ['C:/Users/Alice/Repo/src/App.tsx#L4', { conversationCwd: 'c:\\users\\alice\\repo', workspaceBaseDir: 'src' }, { path: 'src/App.tsx', startLine: 4 }],
      ['/mnt/c/Users/Alice/Repo/README.md', { conversationCwd: 'C:\\Users\\Alice\\Repo' }, { path: 'README.md' }],
      ['/c/Users/Alice/Repo/README.md', { conversationCwd: 'C:\\Users\\Alice\\Repo' }, { path: 'README.md' }],
      // Compiler-style :line(:col) & explicit #L precedence
      ['packages/protocol/src/plugin.ts:420', undefined, { path: 'packages/protocol/src/plugin.ts', startLine: 420 }],
      ['plugin.ts:420', undefined, { path: 'plugin.ts', startLine: 420 }],
      ['./src/app.ts:8', undefined, { path: 'src/app.ts', startLine: 8 }],
      ['src/app.ts:12:5', undefined, { path: 'src/app.ts', startLine: 12 }],
      ['src/app.ts:12-34', undefined, { path: 'src/app.ts', startLine: 12, endLine: 34 }],
      ['src/app.ts:12:5-34:9', undefined, { path: 'src/app.ts', startLine: 12, endLine: 34 }],
      ['../src/index.ts:8', { workspaceBaseDir: 'docs' }, { path: 'src/index.ts', startLine: 8 }],
      ['/repo/src/a.ts:10-20', { conversationCwd: '/repo' }, { path: 'src/a.ts', startLine: 10, endLine: 20 }],
      ['C:/repo/src/a.ts:7', { conversationCwd: 'C:\\repo' }, { path: 'src/a.ts', startLine: 7 }],
      ['file:///repo/CHANGELOG.md:3', { conversationCwd: '/repo' }, { path: 'CHANGELOG.md', startLine: 3 }],
      ['file:///repo/src/a.ts:10-20', { conversationCwd: '/repo' }, { path: 'src/a.ts', startLine: 10, endLine: 20 }],
      ['file:///repo/src/a.ts:12:5-34:9', { conversationCwd: '/repo' }, { path: 'src/a.ts', startLine: 12, endLine: 34 }],
      ['file:///C:/Users/Alice/Repo/src/App.tsx:7', { conversationCwd: 'C:\\Users\\Alice\\Repo' }, { path: 'src/App.tsx', startLine: 7 }],
      ['C:%5CUsers%5CAlice%5CRepo%5Csrc%5CApp.tsx:7', { conversationCwd: 'C:\\Users\\Alice\\Repo' }, { path: 'src/App.tsx', startLine: 7 }],
      ['src/app.ts:12#L30', undefined, { path: 'src/app.ts', startLine: 30 }],
      ['src/app.ts:12#L30-L40', undefined, { path: 'src/app.ts', startLine: 30, endLine: 40 }],
      ['src/app.ts:12-34#L30', undefined, { path: 'src/app.ts', startLine: 30 }],
      ['file:///repo/src/a.ts:10-20#L30', { conversationCwd: '/repo' }, { path: 'src/a.ts', startLine: 30 }],
      ['src/app.ts:0', undefined, { path: 'src/app.ts:0' }],
      ['src/app.ts:20-10', undefined, { path: 'src/app.ts', startLine: 20 }],
      ['src/app.ts:12345678', undefined, { path: 'src/app.ts:12345678' }],
      ['./github.com/local.md', undefined, { path: 'github.com/local.md' }],
      ['src/github.com/pkg.ts', undefined, { path: 'src/github.com/pkg.ts' }],
    ]
    for (const [input, opts, exp] of parseCases) assert.deepEqual(parseWorkspaceFileRef(input, opts), exp, input)

    const nullCases: Array<[string | undefined, Parameters<typeof parseWorkspaceFileRef>[1]]> = [
      ['../../etc/passwd', { workspaceBaseDir: 'docs' }], ['../outside.md', undefined], ['.', undefined], ['./', undefined],
      ['..', { workspaceBaseDir: 'docs' }], ['docs/', undefined], ['file:///repo/src/a.ts', undefined],
      ['file:///etc/passwd', { conversationCwd: '/repo' }], ['file:///repo-other/a.ts', { conversationCwd: '/repo' }],
      ['file:///repo', { conversationCwd: '/repo' }], ['file:///repo/', { conversationCwd: '/repo' }],
      ['file://remote-host/repo/a.ts', { conversationCwd: '/repo' }],
      ['file:///D:/Users/Alice/Repo/src/App.tsx', { conversationCwd: 'C:\\Users\\Alice\\Repo' }],
      ['/repo/a.ts', undefined], ['/etc/passwd', { conversationCwd: '/' }], ['C:/secret.txt', { conversationCwd: 'C:\\' }],
      ['/repo/../../etc/passwd', { conversationCwd: '/repo' }], ['/repo/..%2fetc/passwd', { conversationCwd: '/repo' }],
      ['/repo-other/a.ts', { conversationCwd: '/repo' }], ['/repo', { conversationCwd: '/repo' }],
      ['/repo/a.ts?raw=1', { conversationCwd: '/repo' }], ['C:/repo/a.ts', { conversationCwd: '/repo' }],
      ['D:/Users/Alice/Repo/a.ts', { conversationCwd: 'C:\\Users\\Alice\\Repo' }],
      ['/api/artifacts/1/content', { conversationCwd: 'C:\\Users\\Alice\\Repo' }],
    ]
    for (const [input, opts] of nullCases) assert.equal(parseWorkspaceFileRef(input, opts), null, String(input))

    for (const input of [
      undefined, '', '   ', '#heading', '//cdn.example.com/a.png', '/api/conversations/1/files/content?path=a.ts',
      '/etc/passwd', 'docs/guide.md?raw=1', 'https://github.com/foo/bar', 'http://localhost:3000/a', 'mailto:a@b.com',
      'javascript:alert(1)', 'artifact:art-123', 'localhost:3000/foo', 'localhost:3000', 'localhost/foo',
      '127.0.0.1/foo', '127.0.0.1:8080/bar', '127.0.0.1:8080', 'github.com/foo/bar', 'EXAMPLE.ORG:8443/docs',
      'EXAMPLE.ORG:8443', 'docs.io/guide', 'app.dev/index', 'telnet:23',
    ]) assert.equal(parseWorkspaceFileRef(input, { conversationCwd: '/repo' }), null, String(input))
  })

  test('buildSameTreeWorkspacesMap & resolveWorkspaceFileRef: tree/node isolation, cycle guard, longest prefix, tie-breaking', () => {
    const map = buildSameTreeWorkspacesMap([
      { id: 1, nodeId: 'local', cwd: '/root/code/helm' },
      { id: 2, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-bbcc88d1', parentConversationId: 1 },
      { id: 3, nodeId: 'local', cwd: '/root/code/helm', parentConversationId: 1 },
      { id: 4, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-child', parentConversationId: 2 },
      { id: 5, nodeId: 'local', cwd: '   ', parentConversationId: 1 },
      { id: 6, nodeId: 'remote-gpu', cwd: '/root/code/.helmx-worktrees/helm-bbcc88d1', parentConversationId: 1 },
      { id: 99, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-other' },
      { id: 201, nodeId: 'local', cwd: '/cycle/a', parentConversationId: 202 },
      { id: 202, nodeId: 'local', cwd: '/cycle/b', parentConversationId: 201 },
      { id: 203, nodeId: 'local', cwd: '/cycle/c', parentConversationId: 202 },
    ])
    assert.deepEqual(map.get(1)?.map((n) => n.id), [1, 2, 3, 4])
    assert.ok(map.get(1) === map.get(3) && map.get(1) === map.get(5) && Object.isFrozen(map.get(1)))
    assert.deepEqual(map.get(6)?.map((n) => n.id), [6])
    assert.deepEqual(map.get(99)?.map((n) => n.id), [99])
    assert.deepEqual(map.get(203)?.map((n) => n.id), [201, 202, 203])
    assert.equal(map.get(201), map.get(203))

    const nodes: WorkspaceConversationNode[] = [
      { id: 1, nodeId: 'local', cwd: '/root/code/helm' },
      { id: 2, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-bbcc88d1', parentConversationId: 1 },
      { id: 3, nodeId: 'local', cwd: '/root/code/helm', parentConversationId: 1 },
      { id: 4, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli', parentConversationId: 2 },
      { id: 5, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-dup', parentConversationId: 1 },
      { id: 6, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-dup', parentConversationId: 1 },
      { id: 7, nodeId: 'remote-1', cwd: '/remote/wt', parentConversationId: 1 },
      { id: 99, nodeId: 'local', cwd: '/root/code/.helmx-worktrees/helm-other' },
    ]
    const treeMap = buildSameTreeWorkspacesMap(nodes)
    const from1 = (href: string) => resolveWorkspaceFileRef(href, { conversationId: 1, conversationCwd: '/root/code/helm', treeWorkspaces: treeMap.get(1) })
    assert.equal(from1('../.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137'), null)
    assert.deepEqual(from1('src/commands/conversations.ts:137'), { conversationId: 1, path: 'src/commands/conversations.ts', startLine: 137 })
    assert.deepEqual(from1('/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137'), { conversationId: 4, path: 'src/commands/conversations.ts', startLine: 137 })
    assert.deepEqual(
      resolveWorkspaceFileRef('/root/code/.helmx-worktrees/helm-bbcc88d1/packages/kernel/src/http/validate.ts:349', { conversationId: 3, conversationCwd: '/root/code/helm', treeWorkspaces: treeMap.get(3) }),
      { conversationId: 2, path: 'packages/kernel/src/http/validate.ts', startLine: 349 },
    )
    assert.deepEqual(from1('/root/code/.helmx-worktrees/helm-dup/src/index.ts#L10'), { conversationId: 6, path: 'src/index.ts', startLine: 10 })
    assert.deepEqual(from1('file:///root/code/.helmx-worktrees/helm-bbcc88d1/README.md#L5'), { conversationId: 2, path: 'README.md', startLine: 5 })
    assert.deepEqual(from1('file:///root/code/.helmx-worktrees/helm-bbcc88d1/CHANGELOG.md:3-74'), { conversationId: 2, path: 'CHANGELOG.md', startLine: 3, endLine: 74 })
    for (const bad of ['/etc/passwd', '/root/code/.helmx-worktrees/helm-other/secret.ts:12', '/remote/wt/src/app.ts']) {
      assert.equal(from1(bad), null)
    }
  })
})
