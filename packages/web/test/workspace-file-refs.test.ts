/**
 * Pure unit tests for workspace file reference helpers (`workspace-file-refs.ts`):
 * - normalization, line ranges, display labels, deduplicating merge;
 * - Markdown serialization with `/skill:<id>` prefix preservation;
 * - standalone leading link line extraction & security/boundary guards.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parseLeadingSkillInvocation } from '@helmx/protocol/browser'
import {
  composeTextWithWorkspaceFileRefs,
  formatWorkspaceFileRefMarkdown,
  mergeStandbyFileRefs,
  normalizeWorkspaceFileReference,
  parseLeadingWorkspaceFileRefs,
  workspaceFileRefDisplayLabel,
} from '../src/conversation/workspace-file-refs.js'

const RESOLVE_OPTS = {
  conversationId: 77,
  conversationCwd: '/repo',
  treeWorkspaces: [
    { id: 77, cwd: '/repo' },
    { id: 88, cwd: '/other-worktree' },
  ],
}

describe('workspace-file-refs', () => {
  test('normalizeWorkspaceFileReference trims fields and sanitizes line ranges', { timeout: 60_000 }, () => {
    assert.equal(normalizeWorkspaceFileReference({ path: '   ' }), null)

    assert.deepEqual(
      normalizeWorkspaceFileReference({
        path: '  topics/overview.md  ',
        label: '  架构\n[v1]\t总览  ',
        startLine: 10,
        endLine: 25,
      }),
      {
        path: 'topics/overview.md',
        label: '架构 [v1] 总览',
        startLine: 10,
        endLine: 25,
      },
    )

    assert.deepEqual(
      normalizeWorkspaceFileReference({
        path: 'src/index.ts',
        label: '   ',
        startLine: 0,
        endLine: 5,
      }),
      { path: 'src/index.ts' },
      'zero or negative startLine drops both startLine and endLine',
    )

    assert.deepEqual(
      normalizeWorkspaceFileReference({
        path: 'src/index.ts',
        startLine: 20,
        endLine: 10,
      }),
      { path: 'src/index.ts', startLine: 20 },
      'endLine smaller than startLine is dropped',
    )
  })

  test('workspaceFileRefDisplayLabel falls back to basename and appends line range once', { timeout: 60_000 }, () => {
    assert.equal(
      workspaceFileRefDisplayLabel({ path: 'topics/overview.md' }),
      'overview.md',
    )
    assert.equal(
      workspaceFileRefDisplayLabel({ path: 'topics/overview.md', label: 'Vault Overview' }),
      'Vault Overview',
    )
    assert.equal(
      workspaceFileRefDisplayLabel({ path: 'src/app.ts', startLine: 12, endLine: 20 }),
      'app.ts#L12-L20',
    )
    assert.equal(
      workspaceFileRefDisplayLabel({ path: 'src/app.ts', label: 'src/app.ts#L12-L20', startLine: 12, endLine: 20 }),
      'src/app.ts#L12-L20',
      'does not duplicate existing #L suffix',
    )
    assert.equal(
      workspaceFileRefDisplayLabel({ path: 'src/app.ts', label: 'src/app.ts:12', startLine: 12 }),
      'src/app.ts:12',
      'does not append duplicate #L after :line label',
    )
  })

  test('mergeStandbyFileRefs appends distinctly and deduplicates by path + line range', { timeout: 60_000 }, () => {
    const first = mergeStandbyFileRefs([], [
      { path: 'topics/overview.md', label: 'Overview' },
      { path: '   ' },
    ])
    assert.equal(first.changed, true)
    assert.deepEqual(first.fileRefs, [{ path: 'topics/overview.md', label: 'Overview' }])

    const duplicate = mergeStandbyFileRefs(first.fileRefs, [
      { path: 'topics/overview.md', label: 'Renamed Overview' },
    ])
    assert.equal(duplicate.changed, false)
    assert.deepEqual(duplicate.fileRefs, first.fileRefs)

    const second = mergeStandbyFileRefs(first.fileRefs, [
      { path: 'topics/overview.md', startLine: 10, endLine: 15 },
      { path: 'topics/linked.md', label: 'Linked' },
    ])
    assert.equal(second.changed, true)
    assert.deepEqual(second.fileRefs, [
      { path: 'topics/overview.md', label: 'Overview' },
      { path: 'topics/overview.md', startLine: 10, endLine: 15 },
      { path: 'topics/linked.md', label: 'Linked' },
    ])
  })

  test('formatWorkspaceFileRefMarkdown and composeTextWithWorkspaceFileRefs handle escaping and /skill: ordering', { timeout: 60_000 }, () => {
    const specialMd = formatWorkspaceFileRefMarkdown({
      path: 'inbox/2026-12/架构 & 方案 (v1) 100%.md',
      label: '架构 [v1]\n草稿',
    })
    assert.equal(
      specialMd,
      '[架构 \\[v1\\] 草稿](inbox/2026-12/架构%20&%20方案%20%28v1%29%20100%25.md)',
    )

    assert.equal(
      composeTextWithWorkspaceFileRefs('unchanged', []),
      'unchanged',
    )
    assert.equal(
      composeTextWithWorkspaceFileRefs('   ', [{ path: 'topics/overview.md', label: 'Overview' }]),
      '[Overview](topics/overview.md)',
    )
    assert.equal(
      composeTextWithWorkspaceFileRefs('请帮我总结重点', [
        { path: 'topics/overview.md', label: 'Overview' },
        { path: 'topics/linked.md', label: 'Linked' },
      ]),
      '[Overview](topics/overview.md) [Linked](topics/linked.md)\n\n请帮我总结重点',
    )

    const withSkill = composeTextWithWorkspaceFileRefs('/skill:notes-tidy   整理要点', [
      { path: 'inbox/raw.md', label: 'Raw' },
    ])
    assert.equal(withSkill, '/skill:notes-tidy\n[Raw](inbox/raw.md)\n\n整理要点')
    const parsedSkill = parseLeadingSkillInvocation(withSkill)
    assert.equal(parsedSkill.kind, 'match')
    assert.equal(parsedSkill.skillId, 'notes-tidy')
    const parsedFiles = parseLeadingWorkspaceFileRefs(parsedSkill.remainder, RESOLVE_OPTS)
    assert.deepEqual(parsedFiles.fileRefs, [
      { label: 'Raw', path: 'inbox/raw.md', conversationId: 77 },
    ])
    assert.equal(parsedFiles.remainder, '整理要点')

    const skillOnly = composeTextWithWorkspaceFileRefs('/skill:notes-tidy', [
      { path: 'inbox/raw.md', label: 'Raw' },
    ])
    assert.equal(skillOnly, '/skill:notes-tidy\n[Raw](inbox/raw.md)')
  })

  test('parseLeadingWorkspaceFileRefs extracts leading standalone link lines and preserves body boundaries', { timeout: 60_000 }, () => {
    // 1. Round-trip multiple links + CJK + special chars + line range
    const composed = composeTextWithWorkspaceFileRefs('Analyze these sections', [
      { path: 'inbox/2026-12/架构 & 方案 (v1) 100%.md', label: '架构 [v1] 草稿' },
      { path: 'src/app.ts', label: 'app.ts', startLine: 10, endLine: 25 },
    ])
    const parsed = parseLeadingWorkspaceFileRefs(composed, RESOLVE_OPTS)
    assert.deepEqual(parsed.fileRefs, [
      {
        label: '架构 [v1] 草稿',
        path: 'inbox/2026-12/架构 & 方案 (v1) 100%.md',
        conversationId: 77,
      },
      {
        label: 'app.ts',
        path: 'src/app.ts',
        conversationId: 77,
        startLine: 10,
        endLine: 25,
      },
    ])
    assert.equal(parsed.remainder, 'Analyze these sections')

    // 2. Multi-line consecutive header stops on paragraph break so later standalone links stay in body
    const withParagraphLink = [
      '[First](topics/a.md)',
      '[Second](topics/b.md)',
      '',
      '[Body Link](topics/c.md)',
      'Follow-up text',
    ].join('\n')
    const paraResult = parseLeadingWorkspaceFileRefs(withParagraphLink, RESOLVE_OPTS)
    assert.deepEqual(
      paraResult.fileRefs.map((r) => r.path),
      ['topics/a.md', 'topics/b.md'],
    )
    assert.equal(paraResult.remainder, '[Body Link](topics/c.md)\nFollow-up text')

    // 3. Single file ref with empty body
    assert.deepEqual(
      parseLeadingWorkspaceFileRefs('[Overview](topics/overview.md)', RESOLVE_OPTS),
      {
        fileRefs: [{ label: 'Overview', path: 'topics/overview.md', conversationId: 77 }],
        remainder: '',
      },
    )

    // 4. Guards: external URL, path traversal, image link, and mixed prose stay untouched in body
    for (const raw of [
      '[Example](https://example.com/docs)',
      '[Secret](../etc/passwd)',
      '![Diagram](assets/diagram.png)',
      '[Overview](topics/overview.md) look at this',
      'Look at [Overview](topics/overview.md)',
    ]) {
      const guarded = parseLeadingWorkspaceFileRefs(raw, RESOLVE_OPTS)
      assert.deepEqual(guarded.fileRefs, [], `must not extract leading ref for: ${raw}`)
      assert.equal(guarded.remainder, raw)
    }

    // 5. Same-tree sibling workspace absolute path resolves to matching sibling conversation
    const crossWs = parseLeadingWorkspaceFileRefs(
      '[Sibling File](/other-worktree/README.md#L5)\n\nCompare',
      RESOLVE_OPTS,
    )
    assert.deepEqual(crossWs.fileRefs, [
      {
        label: 'Sibling File',
        path: 'README.md',
        conversationId: 88,
        startLine: 5,
      },
    ])
    assert.equal(crossWs.remainder, 'Compare')
  })
})
