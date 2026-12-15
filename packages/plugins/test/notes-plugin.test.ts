/**
 * `builtin:notes` unit & real `KernelRuntime` integration tests:
 * - Frontmatter / title-source normalization / path validation / default assets;
 * - Default Vault bootstrap, managed profile/skill, restart preservation, anti-preemption;
 * - All 21 public actions, CRUD/CAS/redaction/symlink/remote-node honesty;
 * - `onTurnSettled` `meta.rev` bump & two-phase disable guard (`liveTasks` / `inUse`);
 * - Bearer-protected HTTP `/assets` routes + asset actions;
 * - Multi-vault mounting, overlap guard, `restrictToCwd`, `complete_notes`, context-resolver;
 * - Phase 2 Knowledge Hub: FTS5 search, backlinks, `#L` slices, `/capture`, Git history, `rewrite_selection`;
 * - Remote-node E2E (POSIX & Windows, offline 0ms 409, FTS5 preservation, reconnect sync, non-blocking boot);
 * - Vault-level `.md`-only autoCommit, explicit 409 `model_not_configured`, `read` pagination,
 *   `@` context optimization, `grep`, and `edit` + Plan Mode guard.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric } from '@helmx/envfabric'
import { KernelRuntime, pluginDataDir } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  COMPOSER_MENU_SLOT,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  PREVIEW_TOOLBAR_SLOT,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  HelmxError,
  parseSkillFrontmatter,
  type ComposerCompletionItem,
  type ConversationActionGuardCapability,
  type PluginContextResolver,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { extractSystemSummary, PROFILE_SUMMARY_MAX_CODEPOINTS } from '../src/mentions/catalog.js'
import {
  NOTES_MAX_ASSET_BYTES,
  buildRelativeAssetMarkdownLink,
  type DeleteVaultAssetResult,
  type NotesListAssetsResult,
  type WriteVaultAssetResult,
} from '../src/notes/assets.js'
import {
  parseNoteMarkdown,
  sanitizeNoteFilenameTitle,
  validateNoteFilenameTitle,
} from '../src/notes/note-markdown.js'
import { rewriteRelativeNoteLinksInMarkdown } from '../src/notes/markdown-links.js'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_MAX_FILE_BYTES,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SKILL_ID,
  NOTES_SOURCES_DOC,
  NOTES_VAULT_SUBDIRS,
  type CaptureConversationResult,
  type EditNoteResult,
  type GrepNoteResult,
  type InitGitResult,
  type NoteDeleteResult,
  type NoteHistoryResult,
  type NoteReadResult,
  type NoteRenameResult,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NotesVaultInfo,
  type NotesVaultsResult,
  type RewriteSelectionResult,
  type SearchNotesResult,
} from '../src/notes/contracts.js'
import { DEFAULT_NOTES_STARTERS, DEFAULT_NOTES_SYSTEM_MD } from '../src/notes/defaults.js'
import { createNotesPlugin } from '../src/notes.js'
import { createPlanPlugin } from '../src/plan.js'
import { NotesSearchIndex, resolveNotesIndexDbPath } from '../src/notes/search-index.js'
import { editVaultNoteWithFs } from '../src/notes/edit.js'
import { extractRawMarkdownHeadings, formatRemainingSectionsOutline } from '../src/notes/markdown-headings.js'
import {
  createVaultNoteWithFs,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  saveVaultNoteWithFs,
} from '../src/notes/vault.js'
import {
  PNG_1X1_BYTES,
  SVG_BYTES,
  assertThrowsValidation,
  createNotesAssetsHttpHarness,
  createSimulatedRemoteFabricFactory,
  openNotesTestDir,
  openNotesTestVault,
  openSimulatedRemoteKernel,
  runGit,
  writeTestFiles,
} from './helpers/notes-test-harness.js'
import { assertRejectsCode, deferred, openMinimalRuntime, sameRealPath, waitFor,
  fauxToolMsg,
} from './helpers/plugin-test-env.js'

test('note-markdown parser: filename is sole title source and full standard Markdown body/excerpt/preview are preserved cleanly', () => {
  const richNote = [
    '先保留一条正文分隔线：', '', '---', '', '核心结论：保持机制与策略分离。', '',
    '---', '', '### 原始记录', '', '今天开会聊了很多，先记下来：机制一定留在内核，策略放插件。',
  ].join('\n')
  const parsed = parseNoteMarkdown(richNote, 'inbox/2026-04/架构评审 Helmx 微内核边界.md')
  assert.equal(parsed.title, '架构评审 Helmx 微内核边界')
  assert.ok(parsed.body.includes('核心结论：保持机制与策略分离。'))
  assert.ok(parsed.body.includes('### 原始记录'))
  assert.ok(parsed.excerpt.length > 0)

  const parsedPlain = parseNoteMarkdown('\uFEFF只有一句短笔记，没有标题。', 'inbox/2026-04/短笔记.md')
  assert.equal(parsedPlain.title, '短笔记')
  assert.equal(parsedPlain.body, '只有一句短笔记，没有标题。')
  assert.equal(parsedPlain.preview, '只有一句短笔记，没有标题。')

  // Multi-line card preview keeps valid Markdown syntax (paragraphs, lists, tasks, auto-closed code fences) while stripping duplicate H1.
  const structuredNote = [
    '# 周会要点',
    '',
    '第一段：**重点** 与 [说明文档](./spec.md)。',
    '',
    '- 第一条清单',
    '- [x] 已完成事项',
    '',
    '```bash',
    'pnpm verify',
    '```',
  ].join('\n')
  const parsedStructured = parseNoteMarkdown(structuredNote, 'inbox/2026-04/周会要点.md')
  assert.equal(
    parsedStructured.preview,
    [
      '第一段：**重点** 与 [说明文档](./spec.md)。',
      '',
      '- 第一条清单',
      '- [x] 已完成事项',
      '',
      '```bash',
      'pnpm verify',
      '```',
    ].join('\n'),
  )

  // GFM table preview atomically keeps header + delimiter + up to 4 data rows, and plain excerpt strips table pipes & delimiter lines.
  const tableNote = [
    '| 模块 | 状态 |',
    '| :--- | ---: |',
    '| Kernel | OK |',
    '| UI | OK |',
    '| Hub | OK |',
    '| CLI | OK |',
    '| Extra | Dropped |',
  ].join('\n')
  const parsedTable = parseNoteMarkdown(tableNote, 'topics/状态表.md')
  assert.equal(parsedTable.preview.includes('| :--- | ---: |'), true)
  assert.equal(parsedTable.preview.includes('| CLI | OK |'), true)
  assert.equal(parsedTable.preview.includes('| Extra | Dropped |'), false)
  assert.equal(parsedTable.excerpt.includes('---'), false)
  assert.equal(parsedTable.excerpt.includes('|'), false)
  assert.ok(parsedTable.excerpt.includes('Kernel OK'))

  // Milkdown / remark-gfm 1-dash delimiter cells (`| :- | :- | :- |`) with empty cells stay an atomic table without spurious blank lines.
  const milkdownTableNote = [
    '| 1 | 2 | 3 |',
    '| :- | :- | :- |',
    '| 王 | | |',
    '| 啊 | | |',
    '',
    '> [!TIP]',
    '> 1',
  ].join('\n')
  const parsedMilkdownTable = parseNoteMarkdown(milkdownTableNote, 'inbox/2026-12/未命名.md')
  assert.equal(parsedMilkdownTable.preview, milkdownTableNote)
  assert.equal(parsedMilkdownTable.excerpt.includes(':-'), false)
  assert.equal(parsedMilkdownTable.excerpt.includes('|'), false)
  assert.ok(parsedMilkdownTable.excerpt.includes('王'))

  // Consecutive lines at the top of a note must never get a spurious blank line injected between line 0 and line 1.
  assert.equal(parseNoteMarkdown('- 第一条\n- 第二条', 'inbox/2026-12/列表.md').preview, '- 第一条\n- 第二条')
  assert.equal(parseNoteMarkdown('> [!TIP]\n> 正文', 'inbox/2026-12/提示.md').preview, '> [!TIP]\n> 正文')

  // Long code fence is capped cleanly with a matching closing fence.
  const longFenceNote = ['```ts', 'const a = 1', 'const b = 2', 'const c = 3', 'const d = 4', 'const e = 5', '```'].join('\n')
  const parsedFence = parseNoteMarkdown(longFenceNote, 'topics/代码片段.md')
  assert.ok(parsedFence.preview.startsWith('```ts\n'))
  assert.ok(parsedFence.preview.endsWith('\n```'))
  assert.equal(parsedFence.preview.includes('const d = 4'), true)
  assert.equal(parsedFence.preview.includes('const e = 5'), false)

  // Long note preview caps line count cleanly with trailing ellipsis and preserves adjacent lines.
  const longLines = Array.from({ length: 24 }, (_, idx) => `第 ${idx + 1} 行正文内容`).join('\n')
  const parsedLong = parseNoteMarkdown(longLines, 'topics/长文.md')
  assert.ok(parsedLong.preview.startsWith('第 1 行正文内容\n第 2 行正文内容\n'))
  assert.ok(parsedLong.preview.endsWith('…'))
  assert.ok(parsedLong.preview.split('\n').length <= 14)
})

test('filename title validation, sanitization, and relative Markdown link rewriting', () => {
  assert.equal(validateNoteFilenameTitle('  架构评审 (v2)  '), '架构评审 (v2)')
  for (const bad of ['', '   ', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', '.', '..', '.hidden']) {
    assertThrowsValidation(() => validateNoteFilenameTitle(bad), `expected validation_error for "${bad}"`)
  }
  assert.equal(sanitizeNoteFilenameTitle('Design Draft: v1 / API?'), 'Design Draft- v1 - API')
  assert.equal(sanitizeNoteFilenameTitle('   '), 'Untitled')

  const rewritten = rewriteRelativeNoteLinksInMarkdown(
    [
      'See [Old Title](./old-note.md#sec-1 "Hover") and [Sub](../topics/old-note.md).',
      'Deep link: [Deep](screen:builtin:notes/library?path=topics%2Fold-note.md).',
      'Other vault stays: [Other](screen:builtin:notes/library?vault=other&path=topics%2Fold-note.md).',
      '```md',
      '[Code](./old-note.md)',
      '```',
      'Inline `[Code](./old-note.md)` stays untouched.',
    ].join('\n'),
    'default',
    'topics/index.md',
    'topics/old-note.md',
    'topics/新标题.md',
  )
  assert.equal(rewritten.updatedCount, 3)
  assert.ok(rewritten.markdown.includes('[Old Title](新标题.md#sec-1 "Hover")'))
  assert.ok(rewritten.markdown.includes('[Sub](新标题.md)'))
  assert.ok(rewritten.markdown.includes('[Deep](screen:builtin:notes/library?path=topics%2F%E6%96%B0%E6%A0%87%E9%A2%98.md)'))
  assert.ok(rewritten.markdown.includes('vault=other&path=topics%2Fold-note.md'))
  assert.ok(rewritten.markdown.includes('[Code](./old-note.md)'))
})

test('normalizeNoteRelPath & default assets: validates paths, starter labels <= 24 code points, and SYSTEM.md summary <= 100 code points', () => {
  assert.equal(normalizeNoteRelPath('inbox/2026-04/note.md'), 'inbox/2026-04/note.md')
  assert.equal(normalizeNoteRelPath('topics/Architecture.MD'), 'topics/Architecture.MD')

  for (const bad of [
    '', '   ', '/etc/passwd.md', '../escape.md', 'inbox/../../escape.md', 'inbox\\win.md',
    'C:drive/note.md', '.git/config.md', '.obsidian/workspace.md', 'topics/.hidden.md',
    'topics/sub//dup.md', 'topics/plain.txt', 'inbox/null\0byte.md',
  ]) {
    assertThrowsValidation(() => normalizeNoteRelPath(bad), `expected validation_error for "${bad}"`)
  }

  assert.equal(normalizeNoteFolderRelPath(''), '')
  assert.equal(normalizeNoteFolderRelPath('  topics/ai/  '), 'topics/ai')
  for (const badFolder of ['/etc', '../escape', 'topics/../escape', 'inbox\\win', 'C:drive/sub', '.git', 'topics/.hidden', 'topics//sub', 'inbox/null\0byte']) {
    assertThrowsValidation(() => normalizeNoteFolderRelPath(badFolder), `expected validation_error for folder "${badFolder}"`)
  }

  assert.equal(DEFAULT_NOTES_STARTERS.length, 4)
  for (const starter of DEFAULT_NOTES_STARTERS) {
    assert.ok([...starter.label.trim()].length <= PROFILE_STARTER_LABEL_MAX_LENGTH)
    assert.match(starter.prompt, /\{\{[^}]+\}\}/)
  }

  const summary = extractSystemSummary(DEFAULT_NOTES_SYSTEM_MD)
  assert.ok(summary !== undefined && summary.length > 0 && [...summary].length <= PROFILE_SUMMARY_MAX_CODEPOINTS && !summary.endsWith('…'))
  assert.equal(DEFAULT_NOTES_SYSTEM_MD.includes('`glob`'), false)
  assert.ok(DEFAULT_NOTES_SYSTEM_MD.includes('builtin:notes.search'))
})

test('bootstrap & lifecycle: isolates default Vault in dataDir, registers managed profile/skill, preserves user edits across restart, and blocks custom notes preemption', async (t) => {
  const dataDir = await openNotesTestDir(t, 'helmx-notes-bootstrap-')
  const expectedVaultDir = path.join(dataDir, 'notes')

  const rt1 = await openMinimalRuntime([createNotesPlugin()], { dataDir })
  try {
    const profile = await rt1.kernel.profiles.get(NOTES_PROFILE_ID)
    assert.ok(profile !== undefined)
    assert.equal(profile.id, NOTES_PROFILE_ID)
    assert.equal(profile.name, 'Notes')
    assert.equal(profile.nodeId, 'local')
    assert.notEqual(profile.restrictToCwd, true)
    assert.equal(profile.managedByPlugin, NOTES_PLUGIN_ID)
    assert.ok(profile.cwd !== undefined && sameRealPath(profile.cwd, expectedVaultDir))
    assert.equal(profile.starters?.length, 4)
    for (const sub of NOTES_VAULT_SUBDIRS) assert.equal(existsSync(path.join(expectedVaultDir, sub)), true)

    const notesSkill = (await rt1.kernel.skills.list()).find((s) => s.id === NOTES_SKILL_ID)
    assert.equal(notesSkill?.managedByPlugin, NOTES_PLUGIN_ID)
    const skillMd = await rt1.kernel.skills.readFile(NOTES_SKILL_ID, 'SKILL.md')
    assert.equal(parseSkillFrontmatter(skillMd).managedByPlugin, NOTES_PLUGIN_ID)
    assert.ok(skillMd.includes('### 原始记录') && skillMd.includes('register_artifact'))
    assert.equal(skillMd.includes('`glob`'), false)
    assert.ok(skillMd.includes('notes_edit_overlap'))
    for (const actionId of ['index', 'read', 'save', 'delete', 'list_assets', 'import_asset', 'delete_asset']) {
      assert.ok(skillMd.includes(`builtin:notes.${actionId}`))
    }

    const customVaultDir = path.join(dataDir, 'my-custom-vault')
    await mkdir(customVaultDir, { recursive: true })
    await rt1.kernel.profiles.save({
      ...profile,
      model: 'faux/faux-1',
      cwd: customVaultDir,
      starters: [{ label: '自定义', prompt: '记录：{{内容}}' }],
      system: '用户自定义的笔记系统提示词。',
    })
  } finally {
    await rt1.close()
  }

  const rt2 = await openMinimalRuntime([createNotesPlugin()], { dataDir })
  try {
    const after = await rt2.kernel.profiles.get(NOTES_PROFILE_ID)
    assert.equal(after?.managedByPlugin, NOTES_PLUGIN_ID)
    assert.equal(after?.model, 'faux/faux-1')
    assert.ok(after?.cwd !== undefined && sameRealPath(after.cwd, path.join(dataDir, 'my-custom-vault')))
    assert.deepEqual(after?.starters, [{ label: '自定义', prompt: '记录：{{内容}}' }])
    assert.equal(await rt2.kernel.profiles.getSystem(NOTES_PROFILE_ID), '用户自定义的笔记系统提示词。')
  } finally {
    await rt2.close()
  }

  // Anti-preemption: pre-existing user-created `notes` profile must NEVER be overwritten.
  const customDataDir = await openNotesTestDir(t, 'helmx-notes-custom-profile-')
  const customCwd = path.join(customDataDir, 'existing-user-notes')
  await mkdir(customCwd, { recursive: true })
  const preRt = await openMinimalRuntime([], { dataDir: customDataDir })
  try {
    await preRt.kernel.profiles.save({
      id: NOTES_PROFILE_ID,
      name: 'My Own Notes',
      nodeId: 'local',
      cwd: customCwd,
      system: '我的私有角色提示词，绝不可覆盖。',
    })
  } finally {
    await preRt.close()
  }

  const notifications: Array<{ level?: string; body?: string }> = []
  let unsubEvents: (() => void) | undefined
  const rtWithPlugin = await openMinimalRuntime([createNotesPlugin()], {
    dataDir: customDataDir,
    beforeStart(kernel) {
      unsubEvents = kernel.events.subscribe((frame) => {
        if (frame.event.type === 'notification') notifications.push(frame.event as { level?: string; body?: string })
      })
    },
  })
  try {
    const preserved = await rtWithPlugin.kernel.profiles.get(NOTES_PROFILE_ID)
    assert.equal(preserved?.name, 'My Own Notes')
    assert.equal(preserved?.managedByPlugin, undefined)
    assert.ok(preserved?.cwd !== undefined && sameRealPath(preserved.cwd, customCwd))
    assert.equal(await rtWithPlugin.kernel.profiles.getSystem(NOTES_PROFILE_ID), '我的私有角色提示词，绝不可覆盖。')
    assert.ok(notifications.some((n) => n.level === 'warning' && (n.body ?? '').includes(NOTES_PROFILE_ID)))
  } finally {
    unsubEvents?.()
    await rtWithPlugin.close()
  }
})

test('Vault CRUD, CAS conflict, secret redaction, symlink escape guard, and remote-node honesty', async (t) => {
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-outside-', { 'outside.md': '# Outside Secret\n' })
  const h = await openNotesTestVault(t, {
    files: {
      'assets/diagram.png': 'not-markdown',
      '.obsidian/secret.md': '# Hidden\n',
      'inbox/2026-04/20260410-0900-older.md': '---\ntitle: "旧笔记"\ntags: ["想法"]\ncaptured_at: "2026-04-10T09:00:00Z"\n---\n\n早期灵感。\n',
      'inbox/2026-04/20260412-1100-newer.md': '---\ntitle: "新笔记: 重要"\ntags: ["想法", "产品"]\ncaptured_at: "2026-04-12T11:00:00Z"\n---\n\n核心想法。\n\n---\n\n### 原始记录\n\n口述原始记录。\n',
      'topics/design.md': '---\ntitle: "设计原则"\ntags: ["产品", "架构"]\n---\n\n# 设计原则\n\n保持极简。\n',
    },
  })
  const secretValue = 'sk-notes-super-secret-token-987654'
  h.kernel.stash.addRedaction(secretValue)
  await symlink(path.join(outsideDir, 'outside.md'), path.join(h.vaultDir, 'topics/escape.md'))

  const tiedMtime = new Date('2026-04-12T10:00:00Z')
  const newestMtime = new Date('2026-04-12T12:00:00Z')
  await utimes(path.join(h.vaultDir, 'inbox/2026-04/20260410-0900-older.md'), tiedMtime, tiedMtime)
  await utimes(path.join(h.vaultDir, 'inbox/2026-04/20260412-1100-newer.md'), tiedMtime, tiedMtime)
  await utimes(path.join(h.vaultDir, 'topics/design.md'), newestMtime, newestMtime)

  // All 21 public actions, exposeToPrompt: false, zero tools, full CLI metadata
  const manifests = h.kernel.plugins.listActions().filter((a) => a.pluginId === NOTES_PLUGIN_ID)
  const expectedActions = [
    ['vaults', true, ['notes', 'vaults'], undefined],
    ['add_vault', false, ['notes', 'add-vault'], [{ field: 'path', required: true }]],
    ['update_vault', false, ['notes', 'update-vault'], [{ field: 'id', required: true }]],
    ['remove_vault', false, ['notes', 'remove-vault'], [{ field: 'id', required: true }]],
    ['complete_notes', true, ['notes', 'complete_notes'], undefined],
    ['index', true, ['notes', 'index'], undefined],
    ['search', true, ['notes', 'search'], [{ field: 'query', required: true }]],
    ['read', true, ['notes', 'read'], [{ field: 'path', required: true }]],
    ['grep', true, ['notes', 'grep'], [{ field: 'path', required: true }, { field: 'query', required: false }]],
    ['edit', false, ['notes', 'edit'], [{ field: 'path', required: true }]],
    ['create', false, ['notes', 'create'], undefined],
    ['import', false, ['notes', 'import'], [{ field: 'sourcePath', required: false }]],
    ['save', false, ['notes', 'save'], [{ field: 'path', required: true }]],
    ['rename', false, ['notes', 'rename'], [{ field: 'path', required: true }]],
    ['delete', false, ['notes', 'delete'], [{ field: 'path', required: true }]],
    ['capture_conversation', false, ['notes', 'capture'], undefined],
    ['history', true, ['notes', 'history'], [{ field: 'path', required: true }]],
    ['revision', true, ['notes', 'revision'], [{ field: 'path', required: true }]],
    ['init_git', false, ['notes', 'init-git'], undefined],
    ['rewrite_selection', true, ['notes', 'rewrite'], undefined],
    ['list_assets', true, ['notes', 'assets'], undefined],
    ['import_asset', false, ['notes', 'import-asset'], [{ field: 'sourcePath', required: true }]],
    ['delete_asset', false, ['notes', 'delete-asset'], [{ field: 'path', required: true }]],
    ['create_folder', false, ['notes', 'create-folder'], [{ field: 'path', required: true }]],
    ['rename_folder', false, ['notes', 'rename-folder'], [{ field: 'path', required: true }]],
    ['delete_folder', false, ['notes', 'delete-folder'], [{ field: 'path', required: true }]],
  ] as const
  assert.deepEqual(manifests.map((m) => m.id).sort(), expectedActions.map(([id]) => id).sort())
  assert.equal(h.kernel.plugins.getManifest(NOTES_PLUGIN_ID).tools.length, 0)
  const byId = new Map(manifests.map((m) => [m.id, m] as const))
  for (const [id, idempotent, command, positional] of expectedActions) {
    const m = byId.get(id)!
    assert.equal(m.visibility, 'public')
    assert.equal(m.exposeToPrompt, false)
    assert.equal(m.idempotent, idempotent)
    assert.deepEqual(m.cli?.command, command)
    assert.deepEqual(m.cli?.positional, positional)
  }

  const viaRunAction = await h.invoke<NotesIndexResult>('index', {}, { conversationId: 1 }, { surface: 'run_action' })
  assert.ok(sameRealPath(viaRunAction.vaultDir, h.vaultDir) && viaRunAction.notes.length === 3)

  // 1) index
  const idx = await h.invoke<NotesIndexResult>('index')
  assert.ok(sameRealPath(idx.vaultDir, h.vaultDir))
  assert.deepEqual(Object.keys(idx).sort(), ['nodeId', 'notes', 'target', 'tree', 'vault', 'vaultDir'])
  assert.equal(idx.vault, NOTES_DEFAULT_VAULT_ID)
  assert.equal(idx.nodeId, 'local')
  assert.equal(idx.target, 'screen:builtin:notes/library')
  assert.deepEqual(idx.notes.map((n) => n.path), ['topics/design.md', 'inbox/2026-04/20260410-0900-older.md', 'inbox/2026-04/20260412-1100-newer.md'])
  assert.deepEqual(idx.notes.map((n) => n.folder), ['topics', 'inbox/2026-04', 'inbox/2026-04'])
  for (const note of idx.notes) {
    assert.deepEqual(
      Object.keys(note).sort(),
      ['excerpt', 'folder', 'modifiedAt', 'path', 'preview', 'size', 'title'],
    )
  }
  assert.equal(idx.notes.some((n) => n.path.includes('.obsidian') || n.path.includes('escape.md')), false)
  assert.deepEqual(
    idx.tree.map((n) => ({ name: n.name, path: n.path, count: n.count })),
    [
      { name: 'inbox', path: 'inbox', count: 2 },
      { name: 'projects', path: 'projects', count: 0 },
      { name: 'topics', path: 'topics', count: 1 },
    ],
  )
  assert.deepEqual(idx.tree[0]!.children?.[0]?.children?.map((c) => c.path), ['inbox/2026-04/20260410-0900-older.md', 'inbox/2026-04/20260412-1100-newer.md'])
  assert.equal(idx.tree[2]!.children?.[0]?.path, 'topics/design.md')

  // 2) read
  const readRes = await h.invoke<NoteReadResult>('read', { path: 'inbox/2026-04/20260412-1100-newer.md' })
  assert.equal(readRes.title, '20260412-1100-newer')
  assert.equal('body' in readRes || 'rawRecord' in readRes, false)
  assert.ok(readRes.content.includes('核心想法。') && readRes.content.includes('口述原始记录。'))
  assert.equal(readRes.startLine, 1)
  assert.equal(readRes.endLine, readRes.totalLines)
  assert.equal(readRes.hasMore, false)
  assert.equal(readRes.sha256.length, 64)

  await assertRejectsCode(() => h.invoke('read', { path: '../escape.md' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('read', { path: '.obsidian/secret.md' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('read', { path: 'topics/escape.md' }), 'notes_path_escape', 403)

  // 3) save: CAS conflict, secret redaction, lossless body preservation
  const revBeforeSave = h.readRev()
  await assertRejectsCode(() => h.invoke('save', { path: 'inbox/2026-04/20260412-1100-newer.md', content: 'stale', expectedSha256: '0'.repeat(64) }), 'conflict', 409)

  const saved = await h.invoke<NoteSaveResult>('save', {
    path: 'inbox/2026-04/20260412-1100-newer.md',
    content: `---\ntags: ["产品"]\n---\n\n含机密 ${secretValue}\n`,
    expectedSha256: readRes.sha256,
  })
  assert.notEqual(saved.sha256, readRes.sha256)
  assert.equal((await readFile(path.join(h.vaultDir, 'inbox/2026-04/20260412-1100-newer.md'), 'utf-8')).includes(secretValue), false)
  assert.equal(h.readRev(), revBeforeSave + 1)

  const savedPlain = await h.invoke<NoteSaveResult>('save', {
    path: 'inbox/2026-04/20260412-1100-newer.md',
    content: '# 保留正文标题\n\n正文保留。\n',
    expectedSha256: saved.sha256,
  })
  assert.equal(savedPlain.content, '# 保留正文标题\n\n正文保留。\n')
  assert.equal(await readFile(path.join(h.vaultDir, 'inbox/2026-04/20260412-1100-newer.md'), 'utf-8'), savedPlain.content)
  assert.equal(h.readRev(), revBeforeSave + 2)
  await assertRejectsCode(() => h.invoke('save', { path: 'topics/escape.md', content: 'x' }), 'notes_path_escape', 403)

  // 4) delete & zero-YAML filename-titled create
  await assertRejectsCode(() => h.invoke('delete', { path: 'topics/escape.md' }), 'notes_path_escape', 403)
  assert.deepEqual(await h.invoke<NoteDeleteResult>('delete', { path: 'inbox/2026-04/20260410-0900-older.md' }), {
    path: 'inbox/2026-04/20260410-0900-older.md',
    deleted: true,
    deletedAssets: [],
    retainedAssets: [],
  })
  assert.equal(existsSync(path.join(h.vaultDir, 'inbox/2026-04/20260410-0900-older.md')), false)
  assert.equal(h.readRev(), revBeforeSave + 3)

  const createdDefault = await h.invoke<NoteReadResult>('create')
  assert.match(createdDefault.path, /^inbox\/\d{4}-\d{2}\/Untitled\.md$/)
  assert.equal(createdDefault.title, 'Untitled')
  assert.equal(createdDefault.content, '')
  assert.equal(createdDefault.sha256.length, 64)
  assert.equal(h.readRev(), revBeforeSave + 4)

  const createdCustom = await h.invoke<NoteReadResult>('create', {
    folder: 'topics/notes',
    title: 'Design Draft: v1',
    content: `Initial body with ${secretValue}`,
  })
  assert.equal(createdCustom.path, 'topics/notes/Design Draft- v1.md')
  assert.equal(createdCustom.title, 'Design Draft- v1')
  assert.equal(createdCustom.content.startsWith('---'), false)
  assert.equal(createdCustom.content.includes(secretValue), false)

  const createdPlainZeroYaml = await h.invoke<NoteReadResult>('create', {
    folder: 'topics/notes',
    title: 'Zero YAML Draft',
    content: 'Pure Markdown body.',
  })
  assert.equal(createdPlainZeroYaml.path, 'topics/notes/Zero YAML Draft.md')
  assert.equal(createdPlainZeroYaml.title, 'Zero YAML Draft')
  assert.equal(createdPlainZeroYaml.content, 'Pure Markdown body.')
  assert.equal('body' in createdPlainZeroYaml, false)

  // Direct ScopedNodeFs writer collision suffixing (` 2`, ` 3`) & zero-YAML content
  const directDeps = { redact: (s: string) => s, now: () => new Date(2026, 11, 4, 9, 30, 0) }
  const vaultFs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  const c1 = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Same Title' }, directDeps)
  const c2 = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Same Title' }, directDeps)
  const c3 = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Same Title' }, directDeps)
  assert.deepEqual([c1.path, c2.path, c3.path], [
    'projects/Same Title.md',
    'projects/Same Title 2.md',
    'projects/Same Title 3.md',
  ])
  assert.equal(c1.content, '')

  const sBody = await saveVaultNoteWithFs(vaultFs, { path: c1.path, content: 'Saved body.\n' }, directDeps)
  assert.equal(sBody.content, 'Saved body.\n')
  assert.equal(await readFile(path.join(h.vaultDir, c1.path), 'utf-8'), sBody.content)
  await assertRejectsCode(() => saveVaultNoteWithFs(vaultFs, { path: c1.path, content: 'stale', expectedSha256: '0'.repeat(64) }, directDeps), 'conflict', 409)
  const missingVaultFs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: path.join(h.dataDir, 'missing-vault-dir') })
  await assertRejectsCode(() => saveVaultNoteWithFs(missingVaultFs, { path: 'topics/new.md', content: '# New' }, directDeps), 'not_found', 404)

  await assertRejectsCode(() => h.invoke('create', { folder: '../escape' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('create', { folder: '.git' }), 'validation_error', 400)
  await symlink(outsideDir, path.join(h.vaultDir, 'escape-dir'))
  await assertRejectsCode(() => h.invoke('create', { folder: 'escape-dir' }), 'notes_path_escape', 403)

  // 5) Config vaultDir fallback when notes profile has no cwd
  const configVaultDir = path.join(h.dataDir, 'configured-vault')
  await writeTestFiles(configVaultDir, { 'topics/cfg.md': '# Configured Vault\n' })
  const { cwd: _omittedCwd, ...profileWithoutCwd } = (await h.kernel.profiles.get(NOTES_PROFILE_ID))!
  await h.kernel.profiles.save(profileWithoutCwd)
  await h.kernel.plugins.setConfig(NOTES_PLUGIN_ID, { vaultDir: configVaultDir })
  const cfgIndex = await h.invoke<NotesIndexResult>('index')
  assert.ok(sameRealPath(cfgIndex.vaultDir, configVaultDir) && cfgIndex.notes.some((n) => n.path === 'topics/cfg.md'))

  // 6) Offline remote node fails fast with 409 node_offline
  const profile = (await h.kernel.profiles.get(NOTES_PROFILE_ID))!
  await h.kernel.profiles.save({ ...profile, nodeId: 'remote-gpu-1', cwd: '/srv/remote-notes' })
  for (const [act, input] of [['index', {}], ['read', { path: 'topics/design.md' }], ['create', { title: 'Remote note' }]] as const) {
    await assertRejectsCode(() => h.invoke(act, { ...input }), 'node_offline', 409)
  }
})

test('onTurnSettled & two-phase disable guard: bumps meta.rev only for notes turns, blocks working disable (liveTasks), and gates idle conversations via inUse', async (t) => {
  const h = await openNotesTestVault(t, { prefix: 'helmx-notes-guards-' })

  const assistantConv = await h.kernel.conversations.createConversation({ profileId: 'assistant', title: 'chat' })
  h.faux.setResponses([fauxAssistantMessage('hello from assistant')])
  const rev0 = h.readRev()
  await h.kernel.conversations.submitInput(assistantConv.id, 'hi')
  await h.kernel.conversations.waitForIdle(assistantConv.id)
  assert.equal(h.readRev(), rev0)

  const notesConv = await h.kernel.conversations.createConversation({ profileId: NOTES_PROFILE_ID, title: 'quick capture' })
  h.faux.setResponses([fauxAssistantMessage('saved note')])
  await h.kernel.conversations.submitInput(notesConv.id, '记一下测试')
  await h.kernel.conversations.waitForIdle(notesConv.id)
  await waitFor(() => h.readRev() === rev0 + 1, { message: 'notes turn settled bumps meta.rev' })

  const gate = deferred<void>()
  let started = false
  h.faux.setResponses([async () => { started = true; await gate.promise; return fauxAssistantMessage('done after gate') }])
  await h.kernel.conversations.submitInput(notesConv.id, '正在整理笔记')
  await waitFor(() => started, { message: 'notes turn entered working state' })
  try {
    const liveErr = (await assertRejectsCode(() => h.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks', 409)) as HelmxError
    assert.ok(JSON.stringify(liveErr.details ?? {}).includes(`notes:conversation:${notesConv.id}`))
  } finally {
    gate.resolve()
  }
  await h.kernel.conversations.waitForIdle(notesConv.id)

  const inUseErr = (await assertRejectsCode(() => h.kernel.plugins.disable(NOTES_PLUGIN_ID), 'plugin_in_use', 409)) as HelmxError
  const usages = (inUseErr.details as { usages?: Array<{ kind?: string; id?: string }> } | undefined)?.usages ?? []
  assert.ok(usages.some((u) => u.kind === 'profile_conversations' && u.id === NOTES_PROFILE_ID))
  await h.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true })

  assert.equal(h.kernel.plugins.listUi().some((u) => u.pluginId === NOTES_PLUGIN_ID), false)
  assert.ok((await h.kernel.profiles.get(NOTES_PROFILE_ID)) !== undefined)
  assert.equal(h.kernel.plugins.list().some((p) => p.enabled && p.id === NOTES_PLUGIN_ID), false)
  const notesSkillMeta = (await h.kernel.skills.list()).find((s) => s.id === NOTES_SKILL_ID)
  assert.ok(notesSkillMeta === undefined || notesSkillMeta.managedByPlugin === NOTES_PLUGIN_ID)
})

test('attachments HTTP routes & actions: enforces Bearer auth, uploads/downloads with ETag/304 & XSS-safe headers, guards 20 MiB cap & remote-node 501, and supports list/import/delete', async (t) => {
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-asset-import-', { 'diagram-copy.png': PNG_1X1_BYTES })
  const h = await openNotesTestVault(t, { prefix: 'helmx-notes-assets-http-' })
  const http = createNotesAssetsHttpHarness(h.kernel)

  const notesRoutes = h.kernel.plugins.listRoutes().filter((r) => r.pluginId === NOTES_PLUGIN_ID)
  const postRoute = notesRoutes.find((r) => r.method === 'POST' && r.path.endsWith('/assets'))
  const getRoute = notesRoutes.find((r) => r.method === 'GET' && r.path.endsWith('/assets'))
  assert.ok(postRoute !== undefined && getRoute !== undefined && postRoute.public !== true && getRoute.public !== true)

  // 1) Unauthenticated -> 401
  assert.equal((await http.handler(new Request(`${http.routeBase}?name=diagram.png`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: PNG_1X1_BYTES }))).status, 401)
  assert.equal((await http.handler(new Request(`${http.routeBase}?path=assets/2026-12/x.png`))).status, 401)

  // 2) Authenticated POST /assets
  const rev0 = h.readRev()
  const uploadRes = await http.handler(
    new Request(`${http.routeBase}?name=${encodeURIComponent('架构图 (1).png')}&notePath=${encodeURIComponent('inbox/2026-12/note.md')}`, {
      method: 'POST',
      headers: { ...http.authHeaders, 'content-type': 'application/octet-stream' },
      body: PNG_1X1_BYTES,
    }),
  )
  assert.equal(uploadRes.status, 201)
  const uploaded = (await uploadRes.json()) as WriteVaultAssetResult
  assert.match(uploaded.path, /^assets\/\d{4}-\d{2}\/\d{8}-\d{6}-.+\.png$/)
  assert.equal(uploaded.mime, 'image/png')
  assert.equal(uploaded.inlineSafe, true)
  assert.equal(uploaded.size, PNG_1X1_BYTES.byteLength)
  assert.ok(uploaded.relativePath?.startsWith('../../assets/') && uploaded.markdownLink?.startsWith('!['))
  assert.equal(h.readRev(), rev0 + 1)

  // 3) GET /assets inline + ETag/304 + download=1
  const getInline = await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent(uploaded.path)}`, { headers: http.authHeaders }))
  assert.equal(getInline.status, 200)
  assert.equal(getInline.headers.get('content-type'), 'image/png')
  assert.equal(getInline.headers.get('x-content-type-options'), 'nosniff')
  assert.match(getInline.headers.get('content-disposition') ?? '', /^inline;/)
  const etag = getInline.headers.get('etag')!
  assert.ok(etag.includes(uploaded.sha256))
  assert.deepEqual(new Uint8Array(await getInline.arrayBuffer()), PNG_1X1_BYTES)

  assert.equal((await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent(uploaded.path)}`, { headers: { ...http.authHeaders, 'if-none-match': etag } }))).status, 304)

  const getDl = await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent(uploaded.path)}&download=1`, { headers: http.authHeaders }))
  assert.equal(getDl.status, 200)
  assert.equal(getDl.headers.get('content-type'), 'application/octet-stream')
  assert.match(getDl.headers.get('content-disposition') ?? '', /^attachment;/)

  // 4) SVG forced attachment
  const svgUpload = await http.handler(new Request(`${http.routeBase}?name=icon.svg&notePath=topics/spec.md`, { method: 'POST', headers: { ...http.authHeaders, 'content-type': 'image/svg+xml' }, body: SVG_BYTES }))
  assert.equal(svgUpload.status, 201)
  const svgMeta = (await svgUpload.json()) as WriteVaultAssetResult
  assert.equal(svgMeta.inlineSafe, false)
  assert.equal(svgMeta.markdownLink?.startsWith('!['), false)
  const svgGet = await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent(svgMeta.path)}`, { headers: http.authHeaders }))
  assert.equal(svgGet.status, 200)
  assert.equal(svgGet.headers.get('content-type'), 'application/octet-stream')
  assert.match(svgGet.headers.get('content-disposition') ?? '', /^attachment;/)

  // 5) 400 & 413 checks
  assert.equal((await http.handler(new Request(http.routeBase, { method: 'POST', headers: { ...http.authHeaders, 'content-type': 'application/octet-stream' }, body: PNG_1X1_BYTES }))).status, 400)
  assert.equal((await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent('topics/spec.md')}`, { headers: http.authHeaders }))).status, 400)
  const oversizedRes = await http.handler(new Request(`${http.routeBase}?name=huge.bin`, {
    method: 'POST',
    headers: { ...http.authHeaders, 'content-type': 'application/octet-stream', 'content-length': String(NOTES_MAX_ASSET_BYTES + 1) },
    body: new Uint8Array([1, 2, 3]),
  }))
  assert.equal(oversizedRes.status, 413)
  assert.equal(((await oversizedRes.json()) as { error?: { code?: string } }).error?.code, 'notes_asset_too_large')

  // 6) Public asset actions + reference protection + cascade delete
  const importSource = path.join(outsideDir, 'diagram-copy.png')
  const revBeforeImport = h.readRev()
  const imported = await h.invoke<WriteVaultAssetResult>('import_asset', { sourcePath: importSource, filename: 'imported.png', notePath: 'topics/spec.md' })
  assert.match(imported.path, /^assets\/\d{4}-\d{2}\/.+-imported\.png$/)
  assert.equal(imported.mime, 'image/png')
  assert.ok(imported.markdownLink?.startsWith('!['))
  assert.equal(h.readRev(), revBeforeImport + 1)

  const listed = await h.invoke<NotesListAssetsResult>('list_assets')
  assert.ok(listed.vaultDir.length > 0 && listed.assets.some((a) => a.path === uploaded.path) && listed.assets.some((a) => a.path === imported.path))

  const revBeforeDel = h.readRev()
  assert.deepEqual(await h.invoke<DeleteVaultAssetResult>('delete_asset', { path: imported.path }), { path: imported.path, deleted: true })
  assert.equal(h.readRev(), revBeforeDel + 1)
  assert.equal((await h.invoke<NotesListAssetsResult>('list_assets')).assets.some((a) => a.path === imported.path), false)

  const soloAsset = await h.invoke<WriteVaultAssetResult>('import_asset', { sourcePath: importSource, filename: 'solo-life.png', notePath: 'topics/spec.md' })
  await h.invoke('save', { path: 'topics/spec.md', content: `# Spec\n\n${buildRelativeAssetMarkdownLink('topics/spec.md', uploaded.path, 'Shared', true)}\n${soloAsset.markdownLink}\n` })
  await h.invoke('save', { path: 'topics/other.md', content: `# Other\n\n![Shared](<../${uploaded.path}>)\n` })

  const inspected = await h.invoke<NotesListAssetsResult>('list_assets', { notePath: 'topics/spec.md', includeReferences: true })
  assert.equal(inspected.referenceScanComplete, true)
  assert.deepEqual(inspected.assets.map((a) => ({ path: a.path, referencedBy: a.referencedBy })), [
    { path: uploaded.path, referencedBy: ['topics/other.md', 'topics/spec.md'] },
    { path: soloAsset.path, referencedBy: ['topics/spec.md'] },
  ])
  await assertRejectsCode(() => h.invoke('delete_asset', { path: soloAsset.path }), 'notes_asset_in_use', 409)

  const delSpec = await h.invoke<NoteDeleteResult>('delete', { path: 'topics/spec.md', deleteOrphanAssets: true })
  assert.deepEqual(delSpec.deletedAssets, [soloAsset.path])
  assert.deepEqual(delSpec.retainedAssets, [{ path: uploaded.path, reason: 'referenced_by_other_notes', referencedBy: ['topics/other.md'] }])
  assert.deepEqual(await h.invoke<DeleteVaultAssetResult>('delete_asset', { path: uploaded.path, force: true }), { path: uploaded.path, deleted: true })

  // 7) Offline remote node -> 409 node_offline on routes & actions
  const profile = (await h.kernel.profiles.get(NOTES_PROFILE_ID))!
  await h.kernel.profiles.save({ ...profile, nodeId: 'remote-gpu-2', cwd: '/srv/remote-notes' })
  const remotePost = await http.handler(new Request(`${http.routeBase}?name=a.png`, { method: 'POST', headers: { ...http.authHeaders, 'content-type': 'application/octet-stream' }, body: PNG_1X1_BYTES }))
  assert.equal(remotePost.status, 409)
  assert.equal(((await remotePost.json()) as { error?: { code?: string } }).error?.code, 'node_offline')
  const remoteGet = await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent(uploaded.path)}`, { headers: http.authHeaders }))
  assert.equal(remoteGet.status, 409)
  assert.equal(((await remoteGet.json()) as { error?: { code?: string } }).error?.code, 'node_offline')
  for (const [act, input] of [['list_assets', {}], ['import_asset', { sourcePath: importSource }], ['delete_asset', { path: uploaded.path }]] as const) {
    await assertRejectsCode(() => h.invoke(act, { ...input }), 'node_offline', 409)
  }
})

test('multi-vault: non-intrusive mount, overlap guard, equal-footing CRUD/assets, ignore dirs, restrictToCwd guard, complete_notes, and context-resolver', async (t) => {
  const extRoot = await openNotesTestDir(t, 'helmx-notes-ext-root-', {
    'Work Docs/README.md': '---\ntitle: "Work Architecture"\ntags: ["arch", "work"]\n---\n\n![Photo](./images/photo.png)\n',
    'Work Docs/images/photo.png': PNG_1X1_BYTES,
    'Work Docs/images/xss.svg': SVG_BYTES,
    'Work Docs/node_modules/pkg/ignored.md': '# Ignored dep\n',
    'Work Docs/dist/bundle.md': '# Ignored dist\n',
    'outside.png': PNG_1X1_BYTES,
    'sandbox-ws/inside.png': PNG_1X1_BYTES,
  })
  const workVaultDir = path.join(extRoot, 'Work Docs')
  const secondWorkDir = path.join(extRoot, 'other', 'Work Docs')
  const nestedChildDir = path.join(workVaultDir, 'nested')
  const restrictedCwd = path.join(extRoot, 'sandbox-ws')
  const insideRestrictedDir = path.join(restrictedCwd, 'team-notes')
  await Promise.all([nestedChildDir, secondWorkDir, insideRestrictedDir].map((d) => mkdir(d, { recursive: true })))

  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-multi-vault-',
    files: { 'topics/README.md': '---\ntitle: "Default Guide"\ntags: ["guide"]\n---\n\nDefault vault note.\n' },
  })
  const http = createNotesAssetsHttpHarness(h.kernel, { fullHub: true })
  t.onTestFinished(() => http.dispose())

  // 1) Non-intrusive mount & overlap guard
  const added = await h.invoke<NotesVaultInfo>('add_vault', { path: workVaultDir })
  assert.equal(added.id, 'work-docs')
  assert.equal(added.label, 'Work Docs')
  assert.equal(added.isDefault, false)
  assert.equal(added.exists, true)
  assert.ok(sameRealPath(added.path, workVaultDir))
  for (const sub of ['inbox', 'topics', 'projects', 'assets', '.git']) {
    assert.equal(existsSync(path.join(workVaultDir, sub)), false)
  }

  assert.equal((await h.invoke<NotesVaultInfo>('add_vault', { path: secondWorkDir })).id, 'work-docs-2')
  for (const overlapping of [workVaultDir, nestedChildDir, extRoot, path.join(h.vaultDir, 'topics')]) {
    await assertRejectsCode(() => h.invoke('add_vault', { path: overlapping }), 'notes_vault_overlap', 409)
  }
  assert.deepEqual(
    (await h.invoke<NotesVaultsResult>('vaults')).vaults.map((v) => ({ id: v.id, isDefault: v.isDefault, exists: v.exists })),
    [
      { id: NOTES_DEFAULT_VAULT_ID, isDefault: true, exists: true },
      { id: 'work-docs', isDefault: false, exists: true },
      { id: 'work-docs-2', isDefault: false, exists: true },
    ],
  )

  // 2) External vault CRUD + ignore dirs
  assert.deepEqual((await h.invoke<NotesIndexResult>('index', { vault: 'work-docs' })).notes.map((n) => n.path), ['README.md'])
  const createdAtRoot = await h.invoke<NoteReadResult>('create', { vault: 'work-docs', title: 'Root Note', content: 'Created directly at external vault root.' })
  assert.ok(!createdAtRoot.path.includes('/') && createdAtRoot.path.endsWith('.md'))
  assert.equal((await h.invoke<NoteSaveResult>('save', { vault: 'work-docs', path: createdAtRoot.path, content: `${createdAtRoot.content}\nUpdated.`, expectedSha256: createdAtRoot.sha256 })).path, createdAtRoot.path)

  // 3) External vault assets & orphan delete boundary
  const extImgRes = await http.handler(new Request(`${http.routeBase}?vault=work-docs&path=${encodeURIComponent('images/photo.png')}`, { headers: http.authHeaders }))
  assert.equal(extImgRes.status, 200)
  assert.equal(extImgRes.headers.get('content-type'), 'image/png')
  assert.ok((extImgRes.headers.get('content-disposition') ?? '').startsWith('inline;'))

  const extSvgRes = await http.handler(new Request(`${http.routeBase}?vault=work-docs&path=${encodeURIComponent('images/xss.svg')}`, { headers: http.authHeaders }))
  assert.equal(extSvgRes.status, 200)
  assert.equal(extSvgRes.headers.get('content-type'), 'application/octet-stream')
  assert.ok((extSvgRes.headers.get('content-disposition') ?? '').startsWith('attachment;'))
  assert.equal((await http.handler(new Request(`${http.routeBase}?path=${encodeURIComponent('images/photo.png')}`, { headers: http.authHeaders }))).status, 400)

  const uploadExtRes = await http.handler(new Request(`${http.routeBase}?vault=work-docs&name=chart.png&notePath=${encodeURIComponent(createdAtRoot.path)}`, {
    method: 'POST',
    headers: { ...http.authHeaders, 'content-type': 'application/octet-stream' },
    body: PNG_1X1_BYTES,
  }))
  assert.equal(uploadExtRes.status, 201)
  const uploadedExt = (await uploadExtRes.json()) as WriteVaultAssetResult
  assert.ok(uploadedExt.path.startsWith('assets/'))

  await h.invoke('save', { vault: 'work-docs', path: createdAtRoot.path, content: `![Keep](./images/photo.png)\n\n${uploadedExt.markdownLink}\n` })
  const delExt = await h.invoke<NoteDeleteResult>('delete', { vault: 'work-docs', path: createdAtRoot.path, deleteOrphanAssets: true })
  assert.deepEqual(delExt.deletedAssets, [uploadedExt.path])
  assert.equal(existsSync(path.join(workVaultDir, 'images/photo.png')), true)
  assert.equal(existsSync(path.join(workVaultDir, ...uploadedExt.path.split('/'))), false)

  // 4) Profile.restrictToCwd guard on add_vault & import_asset (including symlinks)
  await h.kernel.profiles.save({ id: 'strict-agent', name: 'Strict Agent', nodeId: 'local', cwd: restrictedCwd, restrictToCwd: true, system: 'Strict profile.' })
  const restrictedConv = await h.kernel.conversations.createConversation({ profileId: 'strict-agent', nodeId: 'local', cwd: restrictedCwd })
  const outsideEscapeDir = path.join(extRoot, 'outside-symlink-target')
  await mkdir(outsideEscapeDir, { recursive: true })
  await symlink(outsideEscapeDir, path.join(restrictedCwd, 'escape-dir-link'))
  await symlink(path.join(extRoot, 'outside.png'), path.join(restrictedCwd, 'escape-file-link.png'))

  for (const [act, input] of [
    ['add_vault', { path: path.join(extRoot, 'does-not-exist-outside') }],
    ['import_asset', { sourcePath: path.join(extRoot, 'outside.png') }],
    ['add_vault', { path: path.join(restrictedCwd, 'escape-dir-link') }],
    ['import_asset', { sourcePath: path.join(restrictedCwd, 'escape-file-link.png') }],
  ] as const) {
    await assertRejectsCode(() => h.invoke(act, { ...input }, { conversationId: restrictedConv.id }), 'path_outside_workspace', 403)
  }

  assert.equal((await h.invoke<NotesVaultInfo>('add_vault', { path: insideRestrictedDir }, { conversationId: restrictedConv.id })).id, 'team-notes')
  assert.ok((await h.invoke<WriteVaultAssetResult>('import_asset', { vault: 'team-notes', sourcePath: path.join(restrictedCwd, 'inside.png') }, { conversationId: restrictedConv.id })).path.startsWith('assets/'))

  // 5) complete_notes + composerCompleter + context-resolver
  const completers = h.kernel.plugins.listUi().filter((s) => s.pluginId === NOTES_PLUGIN_ID && s.surface === 'composer.completer')
  assert.equal(completers.length, 1)
  assert.deepEqual(completers[0]!.spec, {
    id: 'note-references',
    label: { en: 'Notes', 'zh-CN': '笔记库' },
    icon: 'book-open',
    trigger: '@',
    priority: 80,
    source: { kind: 'action', actionId: 'complete_notes' },
  })

  const completed = await h.invoke<{ items: ComposerCompletionItem[] }>('complete_notes', { query: '', conversationId: restrictedConv.id })
  const defaultItem = completed.items.find((i) => i.id === 'topics/README.md')!
  const extItem = completed.items.find((i) => i.id === 'work-docs:README.md')!
  assert.ok(defaultItem && extItem && defaultItem.insertText === '' && defaultItem.icon === 'file-text')
  assert.deepEqual(defaultItem.reference, {
    provider: NOTES_PLUGIN_ID, id: 'topics/README.md', label: 'README', hint: 'topics/README.md',
    icon: 'file-text', target: 'screen:builtin:notes/library?path=topics%2FREADME.md',
  })
  assert.deepEqual(extItem.reference, {
    provider: NOTES_PLUGIN_ID, id: 'work-docs:README.md', label: 'README', hint: 'Work Docs · README.md',
    icon: 'file-text', target: 'screen:builtin:notes/library?vault=work-docs&path=README.md',
  })
  assert.deepEqual((await h.invoke<{ items: ComposerCompletionItem[] }>('complete_notes', { query: 'arch' })).items.map((i) => i.id), ['work-docs:README.md'])

  const resolver = h.kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === NOTES_PLUGIN_ID)!.impl
  const convSummary = h.kernel.conversations.getConversation(restrictedConv.id)
  const resolvedDefault = await resolver.resolve({ reference: defaultItem.reference!, conversation: convSummary, maxBytes: 24_576 })
  assert.ok(resolvedDefault.content.includes('Default vault note.'))
  assert.equal(resolvedDefault.readMoreHint, `Use run_action with builtin:notes.read ${JSON.stringify({ vault: 'default', path: 'topics/README.md' })} to read the full note.`)
  const resolvedExt = await resolver.resolve({ reference: extItem.reference!, conversation: convSummary, maxBytes: 24_576 })
  assert.ok(resolvedExt.content.includes('Work Architecture'))
  assert.equal(resolvedExt.readMoreHint, `Use run_action with builtin:notes.read ${JSON.stringify({ vault: 'work-docs', path: 'README.md' })} to read the full note.`)

  // 6) update_vault & remove_vault preserve disk files
  assert.equal((await h.invoke<NotesVaultInfo>('update_vault', { id: 'work-docs', label: 'Engineering Handbook' })).label, 'Engineering Handbook')
  assert.deepEqual(await h.invoke('remove_vault', { id: 'work-docs' }), { id: 'work-docs', removed: true })
  assert.equal(existsSync(path.join(workVaultDir, 'README.md')), true)
  const sourcesDoc = h.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_SOURCES_DOC).value as { vaults?: NotesVaultInfo[] }
  assert.deepEqual((sourcesDoc.vaults ?? []).map((v) => v.id), ['work-docs-2', 'team-notes'])
})

test('Phase 2 Knowledge Hub: FTS5 search, backlinks, #L line-slice context refs, /capture, Git history/CAS restore, and AI selection rewrite', async (t) => {
  const extVaultDir = await openNotesTestDir(t, 'helmx-notes-hub-ext-', {
    'service-handbook.md': '---\ntitle: "Service Handbook"\ntags: ["ops"]\n---\n\nSee [Cache Guide](screen:builtin:notes/library?path=topics%2Fcache-architecture.md).\n',
  })
  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-hub-wire-',
    files: {
      'topics/cache-architecture.md': [
        '---', 'title: "缓存架构指南"', 'tags: ["缓存", "架构"]', '---', '',
        'Line 6: First architecture paragraph.',
        'Line 7: Second architecture paragraph about Redis.',
        'Line 8: Third architecture paragraph.', '',
      ].join('\n'),
      'topics/gateway-notes.md': '---\ntitle: "网关鉴权设计"\ntags: ["鉴权"]\n---\n\n参见 [缓存架构指南](./cache-architecture.md)。\n',
    },
  })
  h.faux.setResponses([
    fauxAssistantMessage('Redis caching reduces p99 latency by 60% when TTL is tuned carefully.'),
    fauxAssistantMessage(JSON.stringify({
      title: 'Redis latency notes',
      summaryBody: '# Redis latency notes\n\nRedis caching reduces p99 latency by 60% when TTL is tuned carefully.',
    })),
  ])

  // 0) UI contributions
  const uiList = h.kernel.plugins.listUi().filter((u) => u.pluginId === NOTES_PLUGIN_ID)
  const captureCmd = uiList.find((u) => u.surface === 'commandPalette' && (u.spec as Record<string, unknown>)['id'] === 'capture-conversation')?.spec as Record<string, unknown>
  assert.equal(captureCmd['slash'], 'capture')
  assert.equal(captureCmd['acceptsArgs'], true)
  assert.equal(captureCmd['argField'], 'hint')
  assert.equal(captureCmd['actionId'], 'capture_conversation')
  assert.deepEqual(captureCmd['surfaces'], ['conversation'])

  const captureSlot = uiList.find((u) => u.surface === 'plugin.slot' && (u.spec as Record<string, unknown>)['id'] === 'notes-capture-menu-item')?.spec as Record<string, unknown>
  assert.equal(captureSlot['target'], COMPOSER_MENU_SLOT)
  assert.deepEqual(captureSlot['client'], { module: 'client.tsx', export: 'ComposerCaptureMenuItem' })

  const previewSaveSlot = uiList.find((u) => u.surface === 'plugin.slot' && (u.spec as Record<string, unknown>)['id'] === 'notes-preview-save-button')?.spec as Record<string, unknown>
  assert.equal(previewSaveSlot['target'], PREVIEW_TOOLBAR_SLOT)
  assert.deepEqual(previewSaveSlot['client'], { module: 'client.tsx', export: 'PreviewSaveToNotesButton' })

  const libraryScreen = uiList.find((u) => u.surface === 'screen' && (u.spec as Record<string, unknown>)['id'] === 'library')?.spec as Record<string, unknown>
  assert.deepEqual(libraryScreen['workspaceTabs'], { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' })

  // 1) Cross-vault FTS5 & backlinks
  await h.invoke('add_vault', { path: extVaultDir, id: 'handbook', label: 'Handbook' })
  assert.ok((await h.invoke<SearchNotesResult>('search', { query: '缓存' })).hits.some((hit) => hit.path === 'topics/cache-architecture.md'))
  assert.deepEqual((await h.invoke<SearchNotesResult>('search', { query: '鉴权' })).hits.map((hit) => hit.path), ['topics/gateway-notes.md'])

  const readWithBacklinks = await h.invoke<NoteReadResult>('read', { path: 'topics/cache-architecture.md' })
  assert.deepEqual(readWithBacklinks.backlinks?.map((b) => `${b.vault}:${b.path}`).sort(), ['default:topics/gateway-notes.md', 'handbook:service-handbook.md'])

  // 2) #L line slicing
  const conv = await h.kernel.conversations.createConversation({ profileId: 'assistant', title: 'Redis Caching Discussion' })
  await h.kernel.conversations.submitInput(conv.id, 'Summarize Redis caching best practices.', { origin: 'human' })
  await h.kernel.conversations.waitForIdle(conv.id)

  const resolver = h.kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === NOTES_PLUGIN_ID)!.impl
  const convSummary = h.kernel.conversations.getConversation(conv.id)
  const sliced = await resolver.resolve({
    reference: { provider: NOTES_PLUGIN_ID, id: 'topics/cache-architecture.md#L6-L7', label: '缓存架构指南 (L6-L7)' },
    conversation: convSummary,
    maxBytes: 24_576,
  })
  assert.equal(sliced.content, 'Line 6: First architecture paragraph.\nLine 7: Second architecture paragraph about Redis.')
  assert.ok(sliced.contextHint?.includes('L6-L7') && sliced.contextHint.includes('builtin:notes.read') && sliced.contextHint.includes('builtin:notes.grep') && sliced.contextHint.includes('builtin:notes.edit'))
  assert.equal(sliced.totalBytes, Buffer.byteLength(sliced.content, 'utf-8'))
  await assertRejectsCode(
    () => resolver.resolve({ reference: { provider: NOTES_PLUGIN_ID, id: 'topics/cache-architecture.md#L10-L5', label: 'Bad Range' }, conversation: convSummary, maxBytes: 24_576 }),
    'validation_error',
    400,
  )

  // 3) capture_conversation
  const revBeforeCapture = h.readRev()
  const captured = await h.invoke<CaptureConversationResult>('capture_conversation', { conversationId: conv.id, hint: 'Redis latency notes' })
  assert.equal(captured.vault, 'default')
  assert.equal(captured.conversationId, conv.id)
  assert.ok(captured.path.startsWith('inbox/') && captured.target.startsWith('screen:builtin:notes/library?path='))
  assert.ok(h.readRev() > revBeforeCapture)

  const capturedRead = await h.invoke<NoteReadResult>('read', { path: captured.path })
  assert.equal(capturedRead.title, 'Redis latency notes')
  assert.equal(capturedRead.content.startsWith('---'), false)
  assert.ok(capturedRead.content.includes(`> 来源：[对话 #${conv.id}](conversation:${conv.id})`))
  assert.ok(parseNoteMarkdown(capturedRead.content, capturedRead.path).body.includes('Redis caching reduces p99 latency by 60% when TTL is tuned carefully.'))
  assert.ok((await h.invoke<SearchNotesResult>('search', { query: 'p99 latency' })).hits.some((hit) => hit.path === captured.path))

  // 4) Git history / init_git / revision
  const initialHistory = await h.invoke<NoteHistoryResult>('history', { vault: 'handbook', path: 'service-handbook.md' })
  assert.equal(initialHistory.gitAvailable, false)
  assert.equal(initialHistory.canInitGit, true)
  assert.equal((await h.invoke<InitGitResult>('init_git', { vault: 'handbook' })).initialized, true)

  const hb1 = await h.invoke<NoteReadResult>('read', { vault: 'handbook', path: 'service-handbook.md' })
  await h.invoke('save', { vault: 'handbook', path: 'service-handbook.md', content: `${hb1.content}\nSecond revision line.\n`, expectedSha256: hb1.sha256 })
  await runGit(extVaultDir, ['add', 'service-handbook.md'])
  await runGit(extVaultDir, ['commit', '-m', 'Update handbook'])

  const gitHistory = await h.invoke<NoteHistoryResult>('history', { vault: 'handbook', path: 'service-handbook.md' })
  assert.equal(gitHistory.gitAvailable, true)
  assert.equal(gitHistory.canInitGit, false)
  assert.equal(gitHistory.entries.length, 2)
  assert.equal(gitHistory.entries[1]!.subject, 'notes: init vault baseline')
  const revRead = await h.invoke<NoteRevisionResult>('revision', { vault: 'handbook', path: 'service-handbook.md', rev: gitHistory.entries[1]!.rev })
  assert.equal(revRead.content.includes('Second revision line.'), false)

  // 5) rewrite_selection never mutates disk
  h.faux.setResponses([fauxAssistantMessage('Concise rewritten passage preserving facts.')])
  const beforeDisk = await readFile(path.join(h.vaultDir, 'topics/cache-architecture.md'), 'utf-8')
  const rewritten = await h.invoke<RewriteSelectionResult>('rewrite_selection', {
    text: 'This is a verbose paragraph with lots of extra filler words.',
    preset: 'concise',
    notePath: 'topics/cache-architecture.md',
  })
  assert.equal(rewritten.proposedText, 'Concise rewritten passage preserving facts.')
  assert.equal(await readFile(path.join(h.vaultDir, 'topics/cache-architecture.md'), 'utf-8'), beforeDisk)
})

test('remote-node vaults: cross-node CRUD/CAS, streaming GET /assets, Git history, Windows remote path, overlap rules, offline 0ms 409 node_offline, FTS5 preservation, reconnect auto-sync, and non-blocking remote boot', async (t) => {
  const root = await openNotesTestDir(t, 'helmx-notes-remote-e2e-', {
    'remote-posix-vault/topics/cluster.md': '---\ntitle: "Remote Cluster Spec"\ntags: ["remote", "infra"]\n---\n\nCluster architecture on remote-box.\n',
    'remote-win-vault/specs/win-note.md': '---\ntitle: "Windows Remote Note"\n---\n\nStored on D:\\Docs.\n',
  })
  const dataDir = path.join(root, 'data')
  const remotePosixVault = path.join(root, 'remote-posix-vault')
  const remoteWinVault = path.join(root, 'remote-win-vault')
  const sharedPathDir = path.join(root, 'shared-same-path')
  await Promise.all([dataDir, sharedPathDir].map((d) => mkdir(d, { recursive: true })))

  const sim = createSimulatedRemoteFabricFactory([
    { nodeId: 'remote-box', platform: process.platform === 'win32' ? 'win32' : 'linux', online: true },
    { nodeId: 'win-box', platform: 'win32', online: true, pathMap: [{ virtualRoot: 'D:\\Docs', backingDir: remoteWinVault }] },
    { nodeId: 'offline-boot-box', platform: 'linux', online: false },
  ])
  const { kernel } = await openSimulatedRemoteKernel({
    dataDir,
    simFactory: sim.factory,
    nodeIds: ['remote-box', 'win-box', 'offline-boot-box'],
    pluginOptions: { autoCommitDebounceMs: 50 },
  })
  const invoke = <T = unknown>(actionId: string, input: Record<string, unknown> = {}) =>
    kernel.plugins.invokeAction(NOTES_PLUGIN_ID, actionId, input) as Promise<T>
  const http = createNotesAssetsHttpHarness(kernel)

  try {
    // 1) Mount remote POSIX & Windows vaults
    const remoteVault = await invoke<NotesVaultInfo>('add_vault', { nodeId: 'remote-box', path: remotePosixVault, id: 'remote-kb', label: 'Remote KB' })
    assert.deepEqual({ id: remoteVault.id, nodeId: remoteVault.nodeId, online: remoteVault.online, exists: remoteVault.exists }, { id: 'remote-kb', nodeId: 'remote-box', online: true, exists: true })

    const winVault = await invoke<NotesVaultInfo>('add_vault', { nodeId: 'win-box', path: 'D:\\Docs', id: 'win-docs', label: 'Win Docs' })
    assert.equal(winVault.nodeId, 'win-box')
    assert.equal(winVault.path, 'D:\\Docs')
    const winRead = await invoke<NoteReadResult>('read', { vault: 'win-docs', path: 'specs/win-note.md' })
    assert.equal(winRead.title, 'win-note')
    assert.equal(winRead.vault, 'win-docs')
    assert.equal(winRead.nodeId, 'win-box')
    assert.equal(winRead.target, 'screen:builtin:notes/library?vault=win-docs&path=specs%2Fwin-note.md')

    // 2) Same path across different nodes allowed; overlap on same nodeId rejected 409
    await invoke('add_vault', { nodeId: 'local', path: sharedPathDir, id: 'shared-local' })
    await invoke('add_vault', { nodeId: 'remote-box', path: sharedPathDir, id: 'shared-remote' })
    await assertRejectsCode(() => invoke('add_vault', { nodeId: 'remote-box', path: path.join(remotePosixVault, 'topics') }), 'notes_vault_overlap', 409)

    // 3) Remote CRUD + CAS + canonical targets across search/complete_notes
    const remoteIndex = await invoke<NotesIndexResult>('index', { vault: 'remote-kb' })
    assert.ok(remoteIndex.notes.some((n) => n.path === 'topics/cluster.md'))
    assert.equal(remoteIndex.vault, 'remote-kb')
    assert.equal(remoteIndex.nodeId, 'remote-box')
    assert.equal(remoteIndex.target, 'screen:builtin:notes/library?vault=remote-kb')

    const created = await invoke<NoteReadResult>('create', { vault: 'remote-kb', folder: 'topics', title: 'Remote Runbook', content: 'Initial runbook.' })
    assert.equal(created.path, 'topics/Remote Runbook.md')
    const expectedRemoteTarget = `screen:builtin:notes/library?vault=remote-kb&path=${encodeURIComponent(created.path)}`
    assert.equal(created.target, expectedRemoteTarget)
    assert.equal(created.content, 'Initial runbook.')

    const saved = await invoke<NoteSaveResult>('save', { vault: 'remote-kb', path: created.path, content: 'Step 2.\n', expectedSha256: created.sha256 })
    assert.equal(saved.target, expectedRemoteTarget)
    assert.equal(saved.content, 'Step 2.\n')
    assert.equal(await readFile(path.join(remotePosixVault, created.path), 'utf-8'), saved.content)

    const edited = await invoke<EditNoteResult>('edit', { vault: 'remote-kb', path: created.path, append: 'Step 3.', expectedSha256: saved.sha256 })
    assert.equal(edited.target, expectedRemoteTarget)

    const matchedHit = (await invoke<SearchNotesResult>('search', { query: 'Remote Runbook', vault: 'remote-kb' })).hits.find((x) => x.path === created.path)!
    assert.equal(matchedHit.nodeId, 'remote-box')
    assert.equal(matchedHit.target, expectedRemoteTarget)
    assert.ok((await invoke<{ items: ComposerCompletionItem[] }>('complete_notes', { query: 'Remote Runbook' })).items.some((i) => i.reference?.target === expectedRemoteTarget))

    const localCreated = await invoke<NoteReadResult>('create', { title: '本地笔记', content: '默认库直链校验' })
    assert.equal(localCreated.target, `screen:builtin:notes/library?path=${encodeURIComponent(localCreated.path)}`)
    assert.equal((await invoke<NotesIndexResult>('index')).target, 'screen:builtin:notes/library')
    await assertRejectsCode(() => invoke('save', { vault: 'remote-kb', path: created.path, content: 'Stale', expectedSha256: created.sha256 }), 'conflict', 409)

    // 4) Remote streaming POST/GET /assets (ETag, 304, SVG forced attachment)
    const upRes = await http.handler(new Request(`${http.routeBase}?vault=remote-kb&name=diagram.svg`, { method: 'POST', headers: { ...http.authHeaders, 'content-type': 'image/svg+xml' }, body: SVG_BYTES }))
    assert.equal(upRes.status, 201)
    const uploaded = (await upRes.json()) as WriteVaultAssetResult
    const getRes = await http.handler(new Request(`${http.routeBase}?vault=remote-kb&path=${encodeURIComponent(uploaded.path)}`, { headers: http.authHeaders }))
    assert.equal(getRes.status, 200)
    assert.ok(getRes.headers.get('content-disposition')?.startsWith('attachment;'))
    const etag = getRes.headers.get('etag')!
    assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), SVG_BYTES)
    assert.equal((await http.handler(new Request(`${http.routeBase}?vault=remote-kb&path=${encodeURIComponent(uploaded.path)}`, { headers: { ...http.authHeaders, 'if-none-match': etag } }))).status, 304)

    // 5) Remote Git history
    assert.equal((await invoke<InitGitResult>('init_git', { vault: 'remote-kb' })).initialized, true)
    const hist = await invoke<NoteHistoryResult>('history', { vault: 'remote-kb', path: 'topics/cluster.md' })
    assert.equal(hist.gitAvailable, true)
    assert.equal(hist.entries.length, 1)
    assert.equal(hist.entries[0]!.subject, 'notes: init vault baseline')
    assert.ok((await invoke<NoteRevisionResult>('revision', { vault: 'remote-kb', path: 'topics/cluster.md', rev: hist.entries[0]!.rev })).content.includes('Cluster architecture on remote-box.'))

    // 6) Remote @ context-resolver & FTS5 search
    const conv = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Remote Ref' })
    const resolver = kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === NOTES_PLUGIN_ID)!.impl
    const convSummary = kernel.conversations.getConversation(conv.id)
    assert.ok((await resolver.resolve({ reference: { provider: NOTES_PLUGIN_ID, id: 'remote-kb:topics/cluster.md', label: 'Remote Cluster Spec' }, conversation: convSummary, maxBytes: 24_576 })).content.includes('Cluster architecture on remote-box.'))

    await invoke('create', { folder: 'topics', title: 'Local Cluster Anchor', content: 'Cluster architecture on local.' })
    const beforeOffline = await invoke<SearchNotesResult>('search', { query: 'Cluster architecture' })
    assert.ok(beforeOffline.hits.some((x) => x.vault === 'remote-kb') && beforeOffline.hits.some((x) => x.vault === 'default'))

    // 7) Toggle remote-box OFFLINE: 0ms 409, skip offline in complete/omnibox, preserve FTS5 rows
    sim.setOnline('remote-box', false)
    assert.equal((await invoke<NotesVaultsResult>('vaults')).vaults.find((v) => v.id === 'remote-kb')?.online, false)

    const t0 = Date.now()
    await assertRejectsCode(() => invoke('read', { vault: 'remote-kb', path: 'topics/cluster.md' }), 'node_offline', 409)
    assert.ok(Date.now() - t0 < 2_000)
    await assertRejectsCode(() => resolver.resolve({ reference: { provider: NOTES_PLUGIN_ID, id: 'remote-kb:topics/cluster.md', label: 'Remote Cluster Spec' }, conversation: convSummary, maxBytes: 24_576 }), 'node_offline', 409)
    assert.equal((await http.handler(new Request(`${http.routeBase}?vault=remote-kb&path=${encodeURIComponent(uploaded.path)}`, { headers: http.authHeaders }))).status, 409)

    const completionOffline = await invoke<{ items: ComposerCompletionItem[] }>('complete_notes', { query: 'Cluster' })
    assert.ok(completionOffline.items.some((i) => i.label === 'Local Cluster Anchor') && !completionOffline.items.some((i) => i.id.startsWith('remote-kb:')))
    await assertRejectsCode(() => invoke('search', { vault: 'remote-kb', query: 'Cluster architecture' }), 'node_offline', 409)

    const searchProvider = kernel.plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find((e) => e.pluginId === NOTES_PLUGIN_ID)!.impl
    const omniboxOffline = await searchProvider.search({ query: 'Cluster architecture', limit: 10 }, new AbortController().signal)
    assert.ok(omniboxOffline.some((item) => item.title === 'Local Cluster Anchor') && !omniboxOffline.some((item) => item.target.includes('vault=remote-kb')))

    const ftsPreserved = await invoke<SearchNotesResult>('search', { query: 'Cluster architecture' })
    assert.ok(ftsPreserved.hits.some((x) => x.vault === 'default') && ftsPreserved.hits.some((x) => x.vault === 'remote-kb' && x.path === 'topics/cluster.md'))

    // 8) Reconnect auto-syncs newly written remote file into FTS5 & Omnibox
    await writeFile(path.join(remotePosixVault, 'topics/Reconnected Sync Note.md'), 'Arrived after reconnect.\n', 'utf-8')
    sim.setOnline('remote-box', true)
    await waitFor(
      async () => (await searchProvider.search({ query: 'Reconnected Sync', limit: 10 }, new AbortController().signal)).some((item) => item.title === 'Reconnected Sync Note'),
      { timeoutMs: 5_000, intervalMs: 25, message: 'node.changed reconnect must auto-sync remote-box into FTS5 & Omnibox' },
    )

    // 9) Non-blocking boot when default notes profile points to an offline remote node
    const notesProfile = (await kernel.profiles.get(NOTES_PROFILE_ID))!
    await kernel.profiles.save({ ...notesProfile, nodeId: 'offline-boot-box', cwd: '/srv/offline-notes' })
  } finally {
    await kernel.close()
  }

  const bootStart = Date.now()
  const { kernel: kernelReboot } = await openSimulatedRemoteKernel({ dataDir, simFactory: sim.factory, pluginOptions: { autoCommitDebounceMs: 50 } })
  try {
    assert.ok(Date.now() - bootStart < 5_000)
    await assertRejectsCode(() => kernelReboot.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {}), 'node_offline', 409)
  } finally {
    await kernelReboot.close()
  }
})

test('agent parity & explicit Profile.restrictToCwd guard: unrestricted notes assistant mounts cross-node vaults while sandboxed profile blocks cross-node & out-of-cwd with 403 path_outside_workspace', async (t) => {
  const root = await openNotesTestDir(t, 'helmx-notes-parity-')
  const dataDir = path.join(root, 'data')
  const sandboxCwd = path.join(root, 'sandbox')
  const outsideLocalDir = path.join(root, 'outside-local')
  const remoteDir = path.join(root, 'remote-notes')
  await Promise.all([dataDir, path.join(sandboxCwd, 'inside-vault'), outsideLocalDir, remoteDir].map((d) => mkdir(d, { recursive: true })))

  const sim = createSimulatedRemoteFabricFactory([{ nodeId: 'remote-dev', platform: 'linux', online: true }])
  const { kernel } = await openSimulatedRemoteKernel({ dataDir, simFactory: sim.factory, nodeIds: ['remote-dev'] })
  t.onTestFinished(() => kernel.close())

  const notesConv = await kernel.conversations.createConversation({ profileId: NOTES_PROFILE_ID, title: 'Notes Agent Parity' })
  assert.equal(((await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: outsideLocalDir, id: 'outside-local' }, { conversationId: notesConv.id })) as NotesVaultInfo).id, 'outside-local')
  assert.equal(((await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { nodeId: 'remote-dev', path: remoteDir, id: 'remote-dev-kb' }, { conversationId: notesConv.id })) as NotesVaultInfo).nodeId, 'remote-dev')

  await kernel.profiles.save({ id: 'sandboxed-worker', name: 'Sandboxed Worker', nodeId: 'local', cwd: sandboxCwd, restrictToCwd: true })
  const sandboxConv = await kernel.conversations.createConversation({ profileId: 'sandboxed-worker', nodeId: 'local', cwd: sandboxCwd })
  await assertRejectsCode(() => kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { nodeId: 'remote-dev', path: remoteDir, id: 'blocked-remote' }, { conversationId: sandboxConv.id }), 'path_outside_workspace', 403)
  await assertRejectsCode(() => kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: root, id: 'blocked-parent' }, { conversationId: sandboxConv.id }), 'path_outside_workspace', 403)
  assert.equal(((await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: path.join(sandboxCwd, 'inside-vault'), id: 'allowed-inside' }, { conversationId: sandboxConv.id })) as NotesVaultInfo).id, 'allowed-inside')
})

test('vault-level .md-only autoCommit: default always on, external opt-in/off/cancel/unlink, parent-repo guard, update_vault validation, and history metadata', async (t) => {
  const extVaultDir = await openNotesTestDir(t, 'helmx-notes-autocommit-ext-', { 'ext.md': '# External\n' })
  const extVault2Dir = await openNotesTestDir(t, 'helmx-notes-autocommit-ext2-', { 'two.md': '# Two\n' })
  const parentRepoRoot = await openNotesTestDir(t, 'helmx-notes-autocommit-parent-', { 'nested-notes/nested.md': '# Nested\n' })
  const h = await openNotesTestVault(t, { prefix: 'helmx-notes-autocommit-', pluginOptions: { autoCommitDebounceMs: 60 } })
  const http = createNotesAssetsHttpHarness(h.kernel)

  assert.deepEqual(h.kernel.plugins.getManifest(NOTES_PLUGIN_ID).configFields?.map((f) => f.key), ['vaultDir'])
  const initialVaults = await h.invoke<NotesVaultsResult>('vaults')
  assert.equal(initialVaults.vaults[0]?.id, 'default')
  assert.equal(initialVaults.vaults[0]?.autoCommit, true)

  // 1-2) Default vault auto-commits .md writes after debounce, NEVER assets/
  const note = await h.invoke<NoteReadResult>('create', { folder: 'topics', title: 'Auto Commit Note', content: 'First version.' })
  await waitFor(
    async () => {
      const hist = await h.invoke<NoteHistoryResult>('history', { path: note.path })
      return hist.gitAvailable && hist.isOwnRepo && hist.autoCommit && hist.entries.length >= 1
    },
    { timeoutMs: 5_000, intervalMs: 30, message: 'default vault .md write must auto-commit after debounce' },
  )

  const upRes = await http.handler(new Request(`${http.routeBase}?name=shot.png`, { method: 'POST', headers: { ...http.authHeaders, 'content-type': 'image/png' }, body: PNG_1X1_BYTES }))
  assert.equal(upRes.status, 201)
  const uploaded = (await upRes.json()) as WriteVaultAssetResult
  await h.invoke('save', { path: note.path, content: `${note.content}\nSecond version referencing ![](${uploaded.path}).\n`, expectedSha256: note.sha256 })
  await waitFor(async () => (await h.invoke<NoteHistoryResult>('history', { path: note.path })).entries.length >= 2, { timeoutMs: 5_000, intervalMs: 30 })
  assert.equal((await runGit(h.vaultDir, ['ls-files'])).includes(uploaded.path), false)

  // 3-4) External vault defaults to autoCommit: false; update_vault validation
  assert.equal((await h.invoke<NotesVaultInfo>('add_vault', { path: extVaultDir, id: 'ext-git', label: 'External Git' })).autoCommit, false)
  const preInit = await h.invoke<NoteHistoryResult>('history', { vault: 'ext-git', path: 'ext.md' })
  assert.deepEqual({ gitAvailable: preInit.gitAvailable, isOwnRepo: preInit.isOwnRepo, autoCommit: preInit.autoCommit }, { gitAvailable: false, isOwnRepo: false, autoCommit: false })

  await h.invoke('init_git', { vault: 'ext-git' })
  const extRead = await h.invoke<NoteReadResult>('read', { vault: 'ext-git', path: 'ext.md' })
  await h.invoke('save', { vault: 'ext-git', path: 'ext.md', content: '# External Updated While Off\n', expectedSha256: extRead.sha256 })
  await new Promise((r) => setTimeout(r, 150))
  const extOff = await h.invoke<NoteHistoryResult>('history', { vault: 'ext-git', path: 'ext.md' })
  assert.deepEqual({ gitAvailable: extOff.gitAvailable, isOwnRepo: extOff.isOwnRepo, autoCommit: extOff.autoCommit, count: extOff.entries.length }, { gitAvailable: true, isOwnRepo: true, autoCommit: false, count: 1 })

  await assertRejectsCode(() => h.invoke('update_vault', { id: 'ext-git' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('update_vault', { id: 'default', autoCommit: false }), 'validation_error', 400)

  // 5-6) Enabling autoCommit commits Notes writes only; disabling cancels pending debounce
  const enabledExt = await h.invoke<NotesVaultInfo>('update_vault', { id: 'ext-git', autoCommit: true })
  assert.equal(enabledExt.label, 'External Git')
  assert.equal(enabledExt.autoCommit, true)
  await writeFile(path.join(extVaultDir, 'external-editor.md'), '# Untracked External Editor File\n', 'utf-8')
  const extRead2 = await h.invoke<NoteReadResult>('read', { vault: 'ext-git', path: 'ext.md' })
  await h.invoke('save', { vault: 'ext-git', path: 'ext.md', content: '# External Updated While On\n', expectedSha256: extRead2.sha256 })
  await waitFor(async () => { const hist = await h.invoke<NoteHistoryResult>('history', { vault: 'ext-git', path: 'ext.md' }); return hist.autoCommit && hist.entries.length >= 2 }, { timeoutMs: 5_000, intervalMs: 30 })
  assert.equal((await runGit(extVaultDir, ['ls-files'])).includes('external-editor.md'), false)

  const extRead3 = await h.invoke<NoteReadResult>('read', { vault: 'ext-git', path: 'ext.md' })
  await h.invoke('save', { vault: 'ext-git', path: 'ext.md', content: '# External Pending Then Cancelled\n', expectedSha256: extRead3.sha256 })
  assert.equal((await h.invoke<NotesVaultInfo>('update_vault', { id: 'ext-git', autoCommit: false })).autoCommit, false)
  await new Promise((r) => setTimeout(r, 150))
  assert.equal((await h.invoke<NoteHistoryResult>('history', { vault: 'ext-git', path: 'ext.md' })).entries.length, 2)

  // 7) remove_vault cancels pending debounced commit
  assert.equal((await h.invoke<NotesVaultInfo>('add_vault', { path: extVault2Dir, id: 'ext-git-2', autoCommit: true })).autoCommit, true)
  await h.invoke('init_git', { vault: 'ext-git-2' })
  const ext2Read = await h.invoke<NoteReadResult>('read', { vault: 'ext-git-2', path: 'two.md' })
  await h.invoke('save', { vault: 'ext-git-2', path: 'two.md', content: '# Two Pending Before Unlink\n', expectedSha256: ext2Read.sha256 })
  await h.invoke('remove_vault', { id: 'ext-git-2' })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(await runGit(extVault2Dir, ['rev-list', '--count', 'HEAD']), '1')

  // 8) Vault inside parent Git repo reports isOwnRepo: false and never auto-commits
  await runGit(parentRepoRoot, ['init'])
  await runGit(parentRepoRoot, ['add', 'nested-notes/nested.md'])
  await runGit(parentRepoRoot, ['commit', '-m', 'parent init'])
  assert.equal((await h.invoke<NotesVaultInfo>('add_vault', { path: path.join(parentRepoRoot, 'nested-notes'), id: 'nested-git', autoCommit: true })).autoCommit, true)
  const nestedRead = await h.invoke<NoteReadResult>('read', { vault: 'nested-git', path: 'nested.md' })
  await h.invoke('save', { vault: 'nested-git', path: 'nested.md', content: '# Nested Updated\n', expectedSha256: nestedRead.sha256 })
  await new Promise((r) => setTimeout(r, 150))
  const nestedHist = await h.invoke<NoteHistoryResult>('history', { vault: 'nested-git', path: 'nested.md' })
  assert.deepEqual({ gitAvailable: nestedHist.gitAvailable, isOwnRepo: nestedHist.isOwnRepo, autoCommit: nestedHist.autoCommit, count: nestedHist.entries.length }, { gitAvailable: true, isOwnRepo: false, autoCommit: true, count: 1 })
})

test('AI-native capture_conversation & rewrite_selection: explicit 409 model_not_configured without silent fallback', async (t) => {
  const noModelDir = await openNotesTestDir(t, 'helmx-notes-no-model-')
  let seededConvId = 0
  const seedRt = await openMinimalRuntime([createNotesPlugin()], { dataDir: noModelDir })
  try {
    seedRt.faux.setResponses([fauxAssistantMessage('Redis uses in-memory storage for sub-millisecond reads.')])
    const seededConv = await seedRt.kernel.conversations.createConversation({ profileId: 'assistant', title: 'No Model' })
    seededConvId = seededConv.id
    await seedRt.kernel.conversations.submitInput(seededConv.id, 'Why is Redis fast?', { origin: 'human' })
    await seedRt.kernel.conversations.waitForIdle(seededConv.id)
  } finally {
    await seedRt.close()
  }

  const noModelKernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir: noModelDir,
    cwd: noModelDir,
    providers: [],
    autoResume: false,
  })
  t.onTestFinished(() => noModelKernel.close())
  await noModelKernel.plugins.register(createNotesPlugin())
  await noModelKernel.start()
  await assertRejectsCode(() => noModelKernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'capture_conversation', { conversationId: seededConvId }), 'model_not_configured', 409)
  await assertRejectsCode(() => noModelKernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'rewrite_selection', { text: 'hello', preset: 'concise' }), 'model_not_configured', 409)
})

test('builtin:notes.read pagination, verbatim roundtrip invariant, empty file, out-of-range, and validation', async (t) => {
  const rawCrlf = '\uFEFF---\r\ntitle: "CRLF Note"\r\ntags: ["crlf"]\r\n---\r\n\r\nLine 6\r\nLine 7\r\nLine 8\r\n'
  const h = await openNotesTestVault(t, { prefix: 'helmx-notes-read-page-', files: { 'topics/crlf.md': rawCrlf, 'topics/empty.md': '' } })

  const full = await h.invoke<NoteReadResult>('read', { path: 'topics/crlf.md' })
  assert.equal(full.content, rawCrlf)
  assert.equal('body' in full || 'rawRecord' in full, false)
  assert.deepEqual({ totalLines: full.totalLines, startLine: full.startLine, endLine: full.endLine, hasMore: full.hasMore }, { totalLines: 8, startLine: 1, endLine: 8, hasMore: false })

  const emptyFull = await h.invoke<NoteReadResult>('read', { path: 'topics/empty.md' })
  assert.deepEqual({ content: emptyFull.content, totalLines: emptyFull.totalLines, startLine: emptyFull.startLine, endLine: emptyFull.endLine, hasMore: emptyFull.hasMore }, { content: '', totalLines: 0, startLine: 0, endLine: 0, hasMore: false })

  const page1 = await h.invoke<NoteReadResult>('read', { path: 'topics/crlf.md', offset: 1, limit: 5 })
  assert.deepEqual({ startLine: page1.startLine, endLine: page1.endLine, totalLines: page1.totalLines, hasMore: page1.hasMore, title: page1.title, size: page1.size, sha256: page1.sha256 }, {
    startLine: 1, endLine: 5, totalLines: 8, hasMore: true, title: 'crlf', size: full.size, sha256: full.sha256,
  })

  const page2 = await h.invoke<NoteReadResult>('read', { path: 'topics/crlf.md', offset: 6, limit: 5 })
  assert.deepEqual({ content: page2.content, startLine: page2.startLine, endLine: page2.endLine, totalLines: page2.totalLines, hasMore: page2.hasMore }, { content: 'Line 6\nLine 7\nLine 8', startLine: 6, endLine: 8, totalLines: 8, hasMore: false })

  const limitOnly = await h.invoke<NoteReadResult>('read', { path: 'topics/crlf.md', limit: 2 })
  assert.deepEqual({ startLine: limitOnly.startLine, endLine: limitOnly.endLine, hasMore: limitOnly.hasMore }, { startLine: 1, endLine: 2, hasMore: true })

  const offsetOnly = await h.invoke<NoteReadResult>('read', { path: 'topics/crlf.md', offset: 7 })
  assert.deepEqual({ content: offsetOnly.content, startLine: offsetOnly.startLine, endLine: offsetOnly.endLine, hasMore: offsetOnly.hasMore }, { content: 'Line 7\nLine 8', startLine: 7, endLine: 8, hasMore: false })

  const pastEnd = await h.invoke<NoteReadResult>('read', { path: 'topics/crlf.md', offset: 50, limit: 10 })
  assert.deepEqual({ content: pastEnd.content, totalLines: pastEnd.totalLines, startLine: pastEnd.startLine, endLine: pastEnd.endLine, hasMore: pastEnd.hasMore }, { content: '', totalLines: 8, startLine: 0, endLine: 0, hasMore: false })

  for (const bad of [{ offset: 0 }, { offset: -2 }, { offset: 1.5 }, { limit: 0 }, { limit: -1 }, { limit: 2.3 }]) {
    await assertRejectsCode(() => h.invoke('read', { path: 'topics/crlf.md', ...bad }), 'validation_error', 400)
  }
})

test('@ note context references: line-aligned truncation, bounded H1-H3 remaining outline, short note no comment, honest #L contextHint, and oversized #L truncation', async (t) => {
  const longLines: string[] = ['---', 'title: "Long Architecture Spec"', 'tags: ["arch"]', '---', '', '# Intro Section']
  for (let i = 1; i <= 320; i += 1) longLines.push(`Paragraph line ${String(i).padStart(3, '0')}: ${'alpha-beta-gamma-delta '.repeat(4)}END_${i}`)
  longLines.push('```bash', '# Fake bash heading inside backtick fence', '## Fake H2 inside backtick fence', '```', '~~~md', '### Fake H3 inside tilde fence', '~~~', '#### Ignored H4 Heading')
  for (let s = 1; s <= 15; s += 1) longLines.push(`${s % 3 === 1 ? '#' : s % 3 === 2 ? '##' : '###'} Section ${s} 主题`, `Body of section ${s}.`)
  const longContent = `${longLines.join('\n')}\n`

  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-ctx-opt-',
    files: {
      'topics/long.md': longContent,
      'topics/short.md': '---\ntitle: "Short Note"\n---\n\nLine 5 A\nLine 6 B\nLine 7 C\n',
      'topics/giant-line.md': `${'汉'.repeat(3000)}\nSecond line\n`,
    },
  })
  const capturedPrompts: string[] = []
  const captureLastUser = (ctx: { messages: unknown[] }) => {
    const messages = ctx.messages as Array<{ role?: string; content?: unknown }>
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role !== 'user') continue
      const c = messages[i]!.content
      capturedPrompts.push(typeof c === 'string' ? c : Array.isArray(c) ? (c as Array<{ type?: string; text?: string }>).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('') : '')
      break
    }
    return fauxAssistantMessage('ok')
  }
  h.faux.setResponses([captureLastUser, captureLastUser])

  const extracted = extractRawMarkdownHeadings(longContent, { minLevel: 1, maxLevel: 3 })
  assert.ok(!extracted.some((x) => x.text.includes('Fake') || x.text.includes('Ignored H4')) && extracted[0]!.line === 6)
  const outlineStr = formatRemainingSectionsOutline(extracted, 200)
  assert.ok(outlineStr.startsWith('Remaining sections: ') && outlineStr.includes('(+') && Buffer.byteLength(outlineStr, 'utf-8') <= 512)

  const resolver = h.kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === NOTES_PLUGIN_ID)!.impl
  const conv = await h.kernel.conversations.createConversation({ profileId: 'assistant', title: 'ctx-test' })
  const convSummary = h.kernel.conversations.getConversation(conv.id)

  await h.kernel.conversations.submitInput(conv.id, 'inspect all three', {
    origin: 'human',
    references: [
      { provider: NOTES_PLUGIN_ID, id: 'topics/short.md', label: 'Short Note' },
      { provider: NOTES_PLUGIN_ID, id: 'topics/short.md#L5-L6', label: 'Short Excerpt' },
      { provider: NOTES_PLUGIN_ID, id: 'topics/long.md', label: 'Long Spec' },
    ],
  })
  await h.kernel.conversations.waitForIdle(conv.id)

  const prompt1 = capturedPrompts[0]!
  const shortBlock = prompt1.match(/<context_reference[^>]*id="topics\/short\.md"[^>]*>([\s\S]*?)<\/context_reference>/)!
  assert.ok(shortBlock[0].includes('truncated="false"') && !shortBlock[1]!.includes('<!--'))

  const excerptBlock = prompt1.match(/<context_reference[^>]*id="topics\/short\.md#L5-L6"[^>]*>([\s\S]*?)<\/context_reference>/)!
  assert.ok(excerptBlock[0].includes('truncated="false"') && excerptBlock[1]!.includes('<!-- Excerpt L5-L6 of 7 lines from topics/short.md.') && excerptBlock[1]!.includes('builtin:notes.read') && excerptBlock[1]!.includes('builtin:notes.grep') && excerptBlock[1]!.includes('builtin:notes.edit'))

  const longBlock = prompt1.match(/<context_reference[^>]*id="topics\/long\.md"[^>]*>([\s\S]*?)<\/context_reference>/)!
  assert.ok(longBlock[0].includes('truncated="true"'))
  const hintText = longBlock[1]!.match(/<!-- ([\s\S]*?) -->/)![1]!
  const [, endStr, totalStr] = hintText.match(/Injected lines 1-(\d+) of (\d+)\./)!
  const injectedEnd = Number(endStr)
  assert.equal(Number(totalStr), longLines.length)
  assert.ok(hintText.includes(`"offset":${injectedEnd + 1}`) && hintText.includes('Remaining sections: ') && !hintText.includes('Fake bash heading') && !hintText.includes('Ignored H4'))

  const injectedLines = longBlock[1]!.replace(/^\n/, '').split('\n<!-- ')[0]!.split('\n')
  assert.equal(injectedLines.length, injectedEnd)
  assert.equal(injectedLines.at(-1), longLines[injectedEnd - 1])
  assert.equal((await h.invoke<NoteReadResult>('read', { path: 'topics/long.md', offset: injectedEnd + 1, limit: 1 })).content, longLines[injectedEnd])

  assert.equal((await resolver.resolve({ reference: { provider: NOTES_PLUGIN_ID, id: 'topics/short.md#L1-L7', label: 'All Lines' }, conversation: convSummary, maxBytes: 24_576 })).contextHint, undefined)

  const giantResolved = await resolver.resolve({ reference: { provider: NOTES_PLUGIN_ID, id: 'topics/giant-line.md', label: 'Giant Line' }, conversation: convSummary, maxBytes: 100 })
  assert.ok(Buffer.byteLength(giantResolved.content, 'utf-8') <= 100 && !giantResolved.content.includes('\uFFFD') && giantResolved.readMoreHint?.includes('"offset":1'))

  const oversizedExcerpt = await resolver.resolve({ reference: { provider: NOTES_PLUGIN_ID, id: 'topics/long.md#L10-L200', label: 'Long Excerpt' }, conversation: convSummary, maxBytes: 1024 })
  assert.ok(Buffer.byteLength(oversizedExcerpt.content, 'utf-8') <= 1024 && (oversizedExcerpt.totalBytes ?? 0) > Buffer.byteLength(oversizedExcerpt.content, 'utf-8'))
  assert.ok(oversizedExcerpt.readMoreHint?.includes('excerpt L10-L200') && oversizedExcerpt.contextHint === undefined)
  const excerptLines = oversizedExcerpt.content.split('\n')
  assert.equal(excerptLines[0], longLines[9])
  assert.equal(excerptLines.at(-1), longLines[9 + excerptLines.length - 1])
  assert.ok(oversizedExcerpt.readMoreHint?.includes(`"offset":${10 + excerptLines.length}`))
})

test('builtin:notes.grep: literal single/multi-keyword search, case sensitivity, 1-based frontmatter line numbers, context lines, redaction, caps, and validation', async (t) => {
  const secret = 'sk-notes-grep-secret-999'
  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-grep-',
    files: {
      'topics/grep-target.md': [
        '---', 'title: "Grep Target"', 'tags: ["search"]', '---', '',
        'Alpha line one', 'Regex chars [a-z]+.*($foo) literally here', `Line with secret ${secret} and marker`,
        'BETA line uppercase', `prefix-keyword ${'x'.repeat(650)} tail`, 'Closing line', '',
      ].join('\n'),
      'topics/many.md': `${Array.from({ length: 120 }, (_, i) => `hit-${i + 1} ${'z'.repeat(420)}`).join('\n')}\n`,
    },
  })
  h.kernel.stash.addRedaction(secret)

  const singleHit = await h.invoke<GrepNoteResult>('grep', { path: 'topics/grep-target.md', query: 'beta' })
  assert.deepEqual({ path: singleHit.path, totalLines: singleHit.totalLines, truncated: singleHit.truncated, count: singleHit.matches.length }, { path: 'topics/grep-target.md', totalLines: 11, truncated: false, count: 1 })
  assert.equal(singleHit.matches[0]!.line, 9)
  assert.equal(singleHit.matches[0]!.text, 'BETA line uppercase')
  assert.equal(singleHit.matches[0]!.before?.length, 2)
  assert.ok(!singleHit.matches[0]!.before![1]!.includes(secret))
  assert.equal(singleHit.matches[0]!.after?.length, 2)
  assert.ok(singleHit.matches[0]!.after![0]!.length <= 500 && singleHit.matches[0]!.after![0]!.endsWith('...'))

  assert.equal((await h.invoke<GrepNoteResult>('grep', { path: 'topics/grep-target.md', query: 'beta', ignoreCase: false })).matches.length, 0)

  const multiHit = await h.invoke<GrepNoteResult>('grep', { path: 'topics/grep-target.md', queries: ['[a-z]+.*($foo)', 'prefix-keyword'], contextLines: 0 })
  assert.deepEqual(multiHit.matches.map((m) => m.line), [7, 10])
  assert.equal(multiHit.matches[0]!.before, undefined)
  assert.equal(multiHit.matches[0]!.after, undefined)
  assert.ok(multiHit.matches[1]!.text.length <= 500 && multiHit.matches[1]!.text.endsWith('...'))

  assert.deepEqual((await h.invoke<GrepNoteResult>('grep', { path: 'topics/grep-target.md', query: secret })).matches, [])
  const markerHit = await h.invoke<GrepNoteResult>('grep', { path: 'topics/grep-target.md', query: 'marker', contextLines: 0 })
  assert.equal(markerHit.matches[0]!.line, 8)
  assert.ok(!markerHit.matches[0]!.text.includes(secret) && markerHit.matches[0]!.text.includes('[REDACTED]'))

  const byCount = await h.invoke<GrepNoteResult>('grep', { path: 'topics/many.md', query: 'hit-', contextLines: 0, maxMatches: 5 })
  assert.equal(byCount.matches.length, 5)
  assert.equal(byCount.truncated, true)

  const byBytes = await h.invoke<GrepNoteResult>('grep', { path: 'topics/many.md', query: 'hit-', contextLines: 2, maxMatches: 100 })
  assert.ok(byBytes.truncated && byBytes.matches.length < 100 && Buffer.byteLength(JSON.stringify(byBytes.matches), 'utf-8') <= 32 * 1024)

  for (const bad of [
    { path: 'topics/grep-target.md' },
    { path: 'topics/grep-target.md', query: 'a', queries: ['b'] },
    { path: 'topics/grep-target.md', query: '   ' },
    { path: 'topics/grep-target.md', queries: [] },
    { path: 'topics/grep-target.md', queries: Array.from({ length: 17 }, (_, i) => `k${i}`) },
    { path: 'topics/grep-target.md', query: 'a', contextLines: 11 },
    { path: 'topics/grep-target.md', query: 'a', maxMatches: 101 },
    { path: '../escape.md', query: 'a' },
  ]) {
    await assertRejectsCode(() => h.invoke('grep', bad), 'validation_error', 400)
  }
})

test('builtin:notes.edit: single/batch snapshot replace, overlap/0/multi-hit diagnostics, exact matching, 3-segment raw-record append, BOM/CRLF, single-file serialization, and Plan Mode guard', async (t) => {
  const secret = 'sk-notes-edit-secret-777'
  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-edit-',
    extraPlugins: [createPlanPlugin()],
    files: {
      'topics/editable.md': '\uFEFF---\r\ntitle: "Editable"\r\ntags: ["doc"]\r\n---\r\n\r\nFirst line.\r\nUnique target line.\r\nRepeated token.\r\nMiddle.\r\nRepeated token.\r\n',
      'topics/with-raw-record.md': '---\ntitle: "Spoken Capture"\n---\n\nSummary paragraph.\n\n---\n\n### 原始记录\n\nOriginal verbatim transcript.\n',
      'topics/plain-crlf.md': '---\r\ntitle: "Plain"\r\n---\r\n\r\nParagraph 1.\r\n',
      'topics/concurrent.md': '---\ntitle: "Concurrent"\n---\n\nSlot A: init\nSlot B: init\nSlot C: init\n',
      'topics/snapshot-swap.md': 'Alpha\nBeta\n“Smart Quote”\n',
      'topics/corrupt-utf8.md': new Uint8Array([0xff, 0xfe, 0x80, 0x81]),
    },
  })
  h.kernel.stash.addRedaction(secret)
  const crlfPath = path.join(h.vaultDir, 'topics/editable.md')

  // 1) BOM + CRLF + redaction + meta.rev + FTS5 refresh
  const revBefore = h.readRev()
  const singleRes = await h.invoke<EditNoteResult>('edit', {
    path: 'topics/editable.md',
    oldText: 'Unique target line.',
    newText: `Updated line with ${secret} and uniquefuzzytoken.`,
  })
  assert.equal('content' in singleRes, false)
  assert.deepEqual({ path: singleRes.path, appliedEdits: singleRes.appliedEdits, totalLines: singleRes.totalLines, shaLen: singleRes.sha256.length }, { path: 'topics/editable.md', appliedEdits: 1, totalLines: 10, shaLen: 64 })
  const afterSingleDisk = await readFile(crlfPath, 'utf-8')
  assert.ok(afterSingleDisk.startsWith('\uFEFF') && afterSingleDisk.includes('First line.\r\nUpdated line with [REDACTED] and uniquefuzzytoken.\r\n') && !afterSingleDisk.includes(secret))
  assert.equal(h.readRev(), revBefore + 1)
  assert.ok((await h.invoke<SearchNotesResult>('search', { query: 'uniquefuzzytoken' })).hits.some((x) => x.path === 'topics/editable.md'))

  // 2) 0-match & ambiguous line diagnostics (relative path only), plus replaceAll & embedded-match guard
  const notFoundErr = (await assertRejectsCode(() => h.invoke('edit', { path: 'topics/editable.md', oldText: 'Non-existent snippet', newText: 'Replacement' }), 'notes_edit_not_found', 400)) as HelmxError
  assert.equal(notFoundErr.message.includes(h.vaultDir), false)
  const ambiguousErr = (await assertRejectsCode(() => h.invoke('edit', { path: 'topics/editable.md', oldText: 'Repeated token.', newText: 'Disambiguated' }), 'notes_edit_ambiguous', 409)) as HelmxError
  assert.deepEqual((ambiguousErr.details as Record<string, unknown> | undefined)?.['lines'], [8, 10])
  assert.ok(ambiguousErr.message.includes('8, 10'))
  assert.equal(ambiguousErr.message.includes(h.vaultDir), false)

  // replaceAll replaces every exact occurrence atomically and updates FTS5
  const replaceAllRes = await h.invoke<EditNoteResult>('edit', {
    path: 'topics/editable.md',
    oldText: 'Repeated token.',
    newText: 'ReplacedAllToken.',
    replaceAll: true,
  })
  assert.equal(replaceAllRes.appliedEdits, 2)
  const afterReplaceAll = await readFile(crlfPath, 'utf-8')
  assert.equal(afterReplaceAll.includes('Repeated token.'), false)
  assert.equal(afterReplaceAll.split('ReplacedAllToken.').length - 1, 2)
  assert.ok((await h.invoke<SearchNotesResult>('search', { query: 'ReplacedAllToken' })).hits.some((x) => x.path === 'topics/editable.md'))

  // replaceAll guards against partial-identifier corruption (409 notes_edit_embedded_match) unless allowEmbeddedMatch: true
  await h.invoke('create', { folder: 'topics', title: 'embed-guard', content: 'Context and createContext and Context\n' })
  const embeddedErr = (await assertRejectsCode(
    () => h.invoke('edit', { path: 'topics/embed-guard.md', oldText: 'Context', newText: 'Scope', replaceAll: true }),
    'notes_edit_embedded_match',
    409,
  )) as HelmxError
  assert.equal(embeddedErr.message.includes(h.vaultDir), false)
  assert.ok(embeddedErr.message.includes('createContext'))
  const allowEmbeddedRes = await h.invoke<EditNoteResult>('edit', {
    path: 'topics/embed-guard.md',
    oldText: 'Context',
    newText: 'Scope',
    replaceAll: true,
    allowEmbeddedMatch: true,
  })
  assert.equal(allowEmbeddedRes.appliedEdits, 3)
  assert.equal(await readFile(path.join(h.vaultDir, 'topics/embed-guard.md'), 'utf-8'), 'Scope and createScope and Scope\n')

  // Batch edit item with replaceAll: true
  const batchReplaceAllRes = await h.invoke<EditNoteResult>('edit', {
    path: 'topics/embed-guard.md',
    edits: [{ oldText: 'Scope', newText: 'Ctx', replaceAll: true, allowEmbeddedMatch: true }],
  })
  assert.equal(batchReplaceAllRes.appliedEdits, 3)
  assert.equal(await readFile(path.join(h.vaultDir, 'topics/embed-guard.md'), 'utf-8'), 'Ctx and createCtx and Ctx\n')

  // 3) Atomic batch rollback, snapshot non-overlapping batch, overlap 409, exact matching (fuzzy: false), invalid UTF-8 & size limit
  const beforeBatchDisk = await readFile(crlfPath, 'utf-8')
  await assertRejectsCode(() => h.invoke('edit', { path: 'topics/editable.md', edits: [{ oldText: 'First line.', newText: 'Rollback' }, { oldText: 'Missing', newText: 'No' }] }), 'notes_edit_not_found', 400)
  assert.equal(await readFile(crlfPath, 'utf-8'), beforeBatchDisk)
  assert.equal((await h.invoke<EditNoteResult>('edit', { path: 'topics/editable.md', edits: [{ oldText: 'First line.', newText: 'First line v2.' }, { oldText: 'Middle.', newText: 'Middle v2.' }] })).appliedEdits, 2)
  const afterBatchDisk = await readFile(crlfPath, 'utf-8')
  assert.ok(afterBatchDisk.includes('First line v2.\r\n') && afterBatchDisk.includes('Middle v2.\r\n'))

  // Overlapping edits fail atomically with 409 notes_edit_overlap leaving disk unchanged
  const overlapErr = (await assertRejectsCode(
    () => h.invoke('edit', { path: 'topics/editable.md', edits: [{ oldText: 'First line v2.', newText: 'X' }, { oldText: 'line v2.', newText: 'Y' }] }),
    'notes_edit_overlap',
    409,
  )) as HelmxError
  assert.equal(overlapErr.message.includes(h.vaultDir), false)
  assert.equal(await readFile(crlfPath, 'utf-8'), afterBatchDisk)

  // Snapshot-based batch swaps against original snapshot (Alpha->Beta & Beta->Gamma => Beta/Gamma, not Gamma/Gamma)
  const swapRes = await h.invoke<EditNoteResult>('edit', {
    path: 'topics/snapshot-swap.md',
    edits: [
      { oldText: 'Alpha', newText: 'Beta' },
      { oldText: 'Beta', newText: 'Gamma' },
    ],
  })
  assert.equal(swapRes.appliedEdits, 2)
  assert.equal(await readFile(path.join(h.vaultDir, 'topics/snapshot-swap.md'), 'utf-8'), 'Beta\nGamma\n“Smart Quote”\n')

  // Strict exact matching (fuzzy: false): ASCII straight quotes must NOT match curly smart quotes
  await assertRejectsCode(
    () => h.invoke('edit', { path: 'topics/snapshot-swap.md', oldText: '"Smart Quote"', newText: '"Replaced"' }),
    'notes_edit_not_found',
    400,
  )

  // Invalid UTF-8 -> 400 validation_error; oversized output -> 413 notes_file_too_large
  await assertRejectsCode(
    () => h.invoke('edit', { path: 'topics/corrupt-utf8.md', oldText: 'a', newText: 'b' }),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => h.invoke('edit', { path: 'topics/snapshot-swap.md', oldText: 'Beta', newText: 'x'.repeat(NOTES_MAX_FILE_BYTES + 128) }),
    'notes_file_too_large',
    413,
  )

  // 4) Explicit expectedSha256 conflict on both replace and append modes
  await assertRejectsCode(() => h.invoke('edit', { path: 'topics/editable.md', oldText: 'Middle v2.', newText: 'Middle v3.', expectedSha256: '0'.repeat(64) }), 'conflict', 409)
  await assertRejectsCode(() => h.invoke('edit', { path: 'topics/editable.md', append: 'Should conflict', expectedSha256: '0'.repeat(64) }), 'conflict', 409)

  // 5) Standard end-of-note append (LF & CRLF)
  assert.equal((await h.invoke<EditNoteResult>('edit', { path: 'topics/with-raw-record.md', append: '## Follow-up\n\nAppended insight.' })).appliedEdits, 1)
  const afterAppend = await readFile(path.join(h.vaultDir, 'topics/with-raw-record.md'), 'utf-8')
  assert.ok(afterAppend.endsWith('Original verbatim transcript.\n\n## Follow-up\n\nAppended insight.\n'))

  await h.invoke('edit', { path: 'topics/plain-crlf.md', append: 'Paragraph 2.\nLine 2b.' })
  assert.equal(await readFile(path.join(h.vaultDir, 'topics/plain-crlf.md'), 'utf-8'), '---\r\ntitle: "Plain"\r\n---\r\n\r\nParagraph 1.\r\n\r\nParagraph 2.\r\nLine 2b.\r\n')

  // 6) Real single-file serialization via ScopedNodeFs.editText / updateTextCas (zero lost updates under concurrency)
  const concurrentPath = path.join(h.vaultDir, 'topics/concurrent.md')
  const realFs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  const concurrentResults = await Promise.all([
    editVaultNoteWithFs(realFs, { path: 'topics/concurrent.md', oldText: 'Slot A: init', newText: 'Slot A: done' }, { redact: (s) => s }),
    editVaultNoteWithFs(realFs, { path: 'topics/concurrent.md', oldText: 'Slot B: init', newText: 'Slot B: done' }, { redact: (s) => s }),
    editVaultNoteWithFs(realFs, { path: 'topics/concurrent.md', oldText: 'Slot C: init', newText: 'Slot C: done' }, { redact: (s) => s }),
    editVaultNoteWithFs(realFs, { path: 'topics/concurrent.md', append: 'Appended line 1' }, { redact: (s) => s }),
    editVaultNoteWithFs(realFs, { path: 'topics/concurrent.md', append: 'Appended line 2' }, { redact: (s) => s }),
  ])
  assert.equal(concurrentResults.length, 5)
  const finalConcurrentDisk = await readFile(concurrentPath, 'utf-8')
  assert.ok(finalConcurrentDisk.includes('Slot A: done\n'))
  assert.ok(finalConcurrentDisk.includes('Slot B: done\n'))
  assert.ok(finalConcurrentDisk.includes('Slot C: done\n'))
  assert.ok(finalConcurrentDisk.includes('Appended line 1'))
  assert.ok(finalConcurrentDisk.includes('Appended line 2'))

  // 7) Invalid mode combinations -> 400 validation_error
  for (const bad of [
    {}, { oldText: 'only old' }, { newText: 'only new' }, { oldText: 'same', newText: 'same' },
    { oldText: 'a', newText: 'b', append: 'c' }, { edits: [{ oldText: 'a', newText: 'b' }], append: 'c' },
    { edits: [{ oldText: 'a', newText: 'b' }], replaceAll: true },
    { append: 'more', replaceAll: true },
    { edits: [] }, { append: '   ' },
  ]) {
    await assertRejectsCode(() => h.invoke('edit', { path: 'topics/editable.md', ...bad }), 'validation_error', 400)
  }

  // 8) Plan Mode guard blocks edit (403) while allowing grep & read
  const conv = await h.kernel.conversations.createConversation({ profileId: 'assistant', title: 'plan-guard' })
  await h.kernel.plugins.invokeAction('builtin:plan', 'set_mode', { conversationId: conv.id, mode: 'planning' })
  const guards = h.kernel.plugins.consumeCapability<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)
  assert.ok(guards.length >= 1)
  const assertGuards = (actionId: string, input: Record<string, unknown>): void => {
    const prepared = h.kernel.plugins.prepareAction(NOTES_PLUGIN_ID, actionId, input, { conversationId: conv.id }, { surface: 'run_action' })
    for (const provider of guards) {
      provider.impl.assertActionAllowed({ conversationId: conv.id, pluginId: NOTES_PLUGIN_ID, actionId, idempotent: prepared.idempotent, surface: 'run_action' })
    }
  }
  assertGuards('grep', { path: 'topics/editable.md', query: 'First line' })
  assertGuards('read', { path: 'topics/editable.md', offset: 1, limit: 3 })
  assert.throws(
    () => assertGuards('edit', { path: 'topics/editable.md', append: 'blocked in plan mode' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'action_read_only_violation' && err.status === 403,
  )
})

test('builtin:notes.rename atomically renames note, rewrites same-vault relative links, syncs FTS5, enforces validation/409, and preserves Git --follow history/revision', async (t) => {
  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-rename-',
    files: {
      'topics/Old Spec.md': 'Original specification body.\n',
      'topics/Existing.md': 'Already exists here.\n',
      'topics/Overview.md': 'See [Old Spec](./Old%20Spec.md#details) for architecture.\n',
    },
  })

  // Commit initial baseline so we can verify Git --follow history + revision across rename.
  await runGit(h.vaultDir, ['init'])
  await runGit(h.vaultDir, ['config', 'user.name', 'Test'])
  await runGit(h.vaultDir, ['config', 'user.email', 'test@example.com'])
  await runGit(h.vaultDir, ['add', '.'])
  await runGit(h.vaultDir, ['commit', '-m', 'Initial notes'])

  const revBefore = h.readRev()
  // Validation: illegal filename chars -> 400; duplicate target -> 409 already_exists
  await assertRejectsCode(() => h.invoke('rename', { path: 'topics/Old Spec.md', title: 'Bad/Title' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('rename', { path: 'topics/Old Spec.md', title: 'Existing' }), 'already_exists', 409)

  // Atomic rename by title
  const renamed = await h.invoke<NoteRenameResult>('rename', {
    path: 'topics/Old Spec.md',
    title: '架构规范',
  })
  assert.equal(renamed.oldPath, 'topics/Old Spec.md')
  assert.equal(renamed.path, 'topics/架构规范.md')
  assert.equal(renamed.title, '架构规范')
  assert.deepEqual(renamed.updatedLinks, ['topics/Overview.md'])
  assert.equal(existsSync(path.join(h.vaultDir, 'topics/Old Spec.md')), false)
  assert.equal(existsSync(path.join(h.vaultDir, 'topics/架构规范.md')), true)
  assert.ok(h.readRev() > revBefore)

  // Referencing note link was rewritten while preserving label & #details anchor
  const overviewContent = await readFile(path.join(h.vaultDir, 'topics/Overview.md'), 'utf-8')
  assert.equal(overviewContent, 'See [Old Spec](架构规范.md#details) for architecture.\n')

  // FTS5 index reflects new title (#1 rank) & drops old path
  const newHits = await h.invoke<SearchNotesResult>('search', { query: '架构规范' })
  assert.equal(newHits.hits[0]?.path, 'topics/架构规范.md')
  assert.equal(newHits.hits.some((hit) => hit.path === 'topics/Old Spec.md'), false)
  const oldHits = await h.invoke<SearchNotesResult>('search', { query: 'Old Spec' })
  assert.equal(oldHits.hits.some((hit) => hit.path === 'topics/Old Spec.md'), false)

  // Commit the rename and verify Git --follow history + readFileRevision reads pre-rename commit cleanly!
  await runGit(h.vaultDir, ['add', '-A'])
  await runGit(h.vaultDir, ['commit', '-m', 'Rename Old Spec to 架构规范'])

  const hist = await h.invoke<NoteHistoryResult>('history', { path: 'topics/架构规范.md' })
  assert.equal(hist.gitAvailable, true)
  assert.equal(hist.entries.length, 2)
  const initialRev = hist.entries[1]!.rev
  const preRenameRevision = await h.invoke<NoteRevisionResult>('revision', {
    path: 'topics/架构规范.md',
    rev: initialRev,
  })
  assert.equal(preRenameRevision.content, 'Original specification body.\n')
})

test('Folder lifecycle (create_folder/rename_folder/delete_folder), empty folders in index, and bidirectional outgoing/incoming link & asset rewriting on cross-folder move', async (t) => {
  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-folders-',
    files: {
      'inbox/2026-12/Draft.md': [
        'See [Spec](../../topics/Spec.md#arch) and image ![Shot](../../assets/2026-12/shot.png).',
        '',
        '<img src="../../assets/2026-12/shot.png" alt="html-shot" />',
        '',
        '```md',
        '![CodeExample](../../assets/2026-12/shot.png)',
        '```',
      ].join('\n'),
      'topics/Spec.md': 'Origin [Draft](../inbox/2026-12/Draft.md) and shared ![Shared](../assets/2026-12/shared.png).\n',
      'projects/alpha/Plan.md': 'Alpha plan ![OnlyAlpha](../../assets/2026-12/only-alpha.png) and ![Shared](../../assets/2026-12/shared.png) and [Spec](../../topics/Spec.md).\n',
    },
  })

  // Seed binary assets on disk
  await mkdir(path.join(h.vaultDir, 'assets', '2026-12'), { recursive: true })
  await writeFile(path.join(h.vaultDir, 'assets', '2026-12', 'shot.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
  await writeFile(path.join(h.vaultDir, 'assets', '2026-12', 'only-alpha.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
  await writeFile(path.join(h.vaultDir, 'assets', '2026-12', 'shared.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

  // 1. create_folder rejects reserved `assets`, hidden `.git`, and duplicates; empty folders appear in `index.tree`
  await assertRejectsCode(() => h.invoke('create_folder', { path: 'assets' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('create_folder', { path: 'projects/assets' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('create_folder', { path: '.hidden' }), 'validation_error', 400)
  const createdFolder = await h.invoke<{ path: string; created: true }>('create_folder', { path: 'reading/empty-shelf' })
  assert.equal(createdFolder.path, 'reading/empty-shelf')
  assert.equal(createdFolder.created, true)
  await assertRejectsCode(() => h.invoke('create_folder', { path: 'reading/empty-shelf' }), 'already_exists', 409)

  const indexed = await h.invoke<NotesIndexResult>('index')
  const readingNode = indexed.tree.find((n) => n.kind === 'dir' && n.path === 'reading')
  assert.ok(readingNode !== undefined && readingNode.count === 0)
  assert.ok(readingNode.children?.some((c) => c.kind === 'dir' && c.path === 'reading/empty-shelf' && c.count === 0))

  // 2. Cross-folder note move via `rename(newPath)` rewrites BOTH incoming links AND outgoing `.md` + `assets/` links (leaving code blocks intact)
  const movedDraft = await h.invoke<NoteRenameResult>('rename', {
    path: 'inbox/2026-12/Draft.md',
    newPath: 'topics/Draft.md',
  })
  assert.equal(movedDraft.path, 'topics/Draft.md')
  assert.deepEqual(movedDraft.updatedLinks, ['topics/Spec.md'])

  const movedDraftContent = await readFile(path.join(h.vaultDir, 'topics/Draft.md'), 'utf-8')
  assert.ok(movedDraftContent.includes('[Spec](Spec.md#arch)'), `expected rewritten outgoing note link, got: ${movedDraftContent}`)
  assert.ok(movedDraftContent.includes('![Shot](../assets/2026-12/shot.png)'), `expected rewritten markdown image asset link, got: ${movedDraftContent}`)
  assert.ok(movedDraftContent.includes('<img src="../assets/2026-12/shot.png"'), `expected rewritten html image asset link, got: ${movedDraftContent}`)
  assert.ok(movedDraftContent.includes('![CodeExample](../../assets/2026-12/shot.png)'), 'code block must remain untouched')

  const specAfterDraftMove = await readFile(path.join(h.vaultDir, 'topics/Spec.md'), 'utf-8')
  assert.ok(specAfterDraftMove.includes('[Draft](Draft.md)'))

  // 3. rename_folder rejects descendant cycle & reserved target; moving depth 2 -> depth 3 rewrites outgoing & incoming links + syncs FTS5
  await assertRejectsCode(() => h.invoke('rename_folder', { path: 'projects/alpha', newPath: 'projects/alpha/sub' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('rename_folder', { path: 'projects/alpha', newPath: 'assets' }), 'validation_error', 400)
  await h.invoke('save', { path: 'topics/Spec.md', content: `${specAfterDraftMove}See [Plan](../projects/alpha/Plan.md).\n` })

  const renamedFolder = await h.invoke<{
    oldPath: string
    path: string
    movedNotes: Array<{ oldPath: string; path: string }>
    updatedLinks: string[]
  }>('rename_folder', {
    path: 'projects/alpha',
    newPath: 'archive/2026/alpha-final',
  })
  assert.equal(renamedFolder.oldPath, 'projects/alpha')
  assert.equal(renamedFolder.path, 'archive/2026/alpha-final')
  assert.deepEqual(renamedFolder.movedNotes, [
    { oldPath: 'projects/alpha/Plan.md', path: 'archive/2026/alpha-final/Plan.md' },
  ])
  assert.deepEqual(renamedFolder.updatedLinks, ['archive/2026/alpha-final/Plan.md', 'topics/Spec.md'])

  const movedPlanContent = await readFile(path.join(h.vaultDir, 'archive/2026/alpha-final/Plan.md'), 'utf-8')
  assert.ok(movedPlanContent.includes('![OnlyAlpha](../../../assets/2026-12/only-alpha.png)'))
  assert.ok(movedPlanContent.includes('[Spec](../../../topics/Spec.md)'))
  const specAfterFolderRename = await readFile(path.join(h.vaultDir, 'topics/Spec.md'), 'utf-8')
  assert.ok(specAfterFolderRename.includes('[Plan](../archive/2026/alpha-final/Plan.md)'))

  const planSearch = await h.invoke<SearchNotesResult>('search', { query: 'Alpha plan' })
  assert.equal(planSearch.hits[0]?.path, 'archive/2026/alpha-final/Plan.md')

  // 4. delete_folder: empty succeeds; folder with non-.md file rejects 409 folder_not_empty with accurate counts; recursive cleans orphan assets while keeping shared
  const deletedEmpty = await h.invoke<{ path: string; deleted: true; deletedNotes: string[]; deletedOtherFiles: number }>('delete_folder', {
    path: 'reading/empty-shelf',
  })
  assert.equal(deletedEmpty.deleted, true)
  assert.deepEqual(deletedEmpty.deletedNotes, [])
  assert.equal(deletedEmpty.deletedOtherFiles, 0)

  await writeFile(path.join(h.vaultDir, 'reading', 'manual.pdf'), 'pdf-bytes', 'utf-8')
  await assert.rejects(
    () => h.invoke('delete_folder', { path: 'reading' }),
    (err: unknown) => {
      if (!(err instanceof HelmxError) || err.code !== 'folder_not_empty' || err.status !== 409) return false
      const details = err.details as Record<string, unknown> | undefined
      return details?.['noteCount'] === 0 && details?.['otherFileCount'] === 1
    },
  )
  assert.equal(existsSync(path.join(h.vaultDir, 'reading', 'manual.pdf')), true)

  const deletedRecursive = await h.invoke<{
    deleted: true
    deletedNotes: string[]
    deletedOtherFiles: number
    deletedAssets: string[]
    retainedAssets: Array<{ path: string; reason: string }>
  }>('delete_folder', {
    path: 'archive/2026/alpha-final',
    recursive: true,
    deleteOrphanAssets: true,
  })
  assert.equal(deletedRecursive.deleted, true)
  assert.deepEqual(deletedRecursive.deletedNotes, ['archive/2026/alpha-final/Plan.md'])
  assert.deepEqual(deletedRecursive.deletedAssets, ['assets/2026-12/only-alpha.png'])
  assert.equal(
    deletedRecursive.retainedAssets.some((a) => a.path === 'assets/2026-12/shared.png' && a.reason === 'referenced_by_other_notes'),
    true,
  )
  assert.equal(existsSync(path.join(h.vaultDir, 'assets/2026-12/only-alpha.png')), false)
  assert.equal(existsSync(path.join(h.vaultDir, 'assets/2026-12/shared.png')), true)
})

test('onTurnSettled dual-track reconcile: direct kernel write/edit/delete in notes turn syncs FTS5/backlinks and schedules .md autoCommit', async (t) => {
  const h = await openNotesTestVault(t, {
    prefix: 'helmx-notes-dual-track-',
    pluginOptions: { autoCommitDebounceMs: 60 },
  })

  // Seed one committed note via notes.create so baseline FTS5 & Git history exist.
  const seeded = await h.invoke<NoteReadResult>('create', {
    folder: 'topics',
    title: 'Seeded Note',
    content: 'Original baseline content.\n',
  })
  await waitFor(
    async () => (await h.invoke<NoteHistoryResult>('history', { path: seeded.path })).entries.length >= 1,
    { timeoutMs: 5_000, intervalMs: 30, message: 'seeded note baseline auto-commit' },
  )

  const notesConv = await h.kernel.conversations.createConversation({
    profileId: NOTES_PROFILE_ID,
    title: 'direct file tools in notes turn',
  })
  const revBeforeTurn = h.readRev()

  // Model directly invokes kernel `write` and `edit` tools inside the notes conversation (bypassing builtin:notes.*).
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('write', {
          path: 'topics/Direct Tool Note.md',
          content: 'Created directly with kernel write tool: directturnftstoken.\n',
        }),
        fauxToolCall('edit', {
          path: seeded.path,
          oldText: 'Original baseline content.',
          newText: 'Updated via kernel edit tool: directeditedtoken. See [Direct Tool Note](./Direct%20Tool%20Note.md).',
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('Done updating notes directly.'),
  ])
  await h.kernel.conversations.submitInput(notesConv.id, '直接写入和编辑两篇笔记')
  await h.kernel.conversations.waitForIdle(notesConv.id)

  assert.ok(h.readRev() > revBeforeTurn, 'onTurnSettled must bump meta.rev after reconcile')

  // Verify FTS5 & backlinks were ALREADY persisted into notes-index.sqlite by onTurnSettled (before invoking search/read).
  const dbPath = resolveNotesIndexDbPath(pluginDataDir(h.dataDir, NOTES_PLUGIN_ID))
  const inspectIndex = (): NotesSearchIndex => new NotesSearchIndex(dbPath)
  const idxAfterEdit = inspectIndex()
  try {
    assert.equal(
      idxAfterEdit.search({ query: 'directturnftstoken' }).some((hit) => hit.path === 'topics/Direct Tool Note.md'),
      true,
      'onTurnSettled must index direct kernel write into FTS5 immediately',
    )
    assert.equal(
      idxAfterEdit.search({ query: 'directeditedtoken' }).some((hit) => hit.path === seeded.path),
      true,
      'onTurnSettled must re-index direct kernel edit into FTS5 immediately',
    )
    assert.equal(
      idxAfterEdit.getBacklinks(NOTES_DEFAULT_VAULT_ID, 'topics/Direct Tool Note.md').some((b) => b.path === seeded.path),
      true,
      'onTurnSettled must index backlinks created by direct kernel edit',
    )
  } finally {
    idxAfterEdit.close()
  }

  // Verify autoCommit scheduled & committed both newly written and directly edited .md notes.
  await waitFor(
    async () => {
      const [hNew, hSeed] = await Promise.all([
        h.invoke<NoteHistoryResult>('history', { path: 'topics/Direct Tool Note.md' }),
        h.invoke<NoteHistoryResult>('history', { path: seeded.path }),
      ])
      return hNew.entries.length >= 1 && hSeed.entries.length >= 2
    },
    { timeoutMs: 5_000, intervalMs: 30, message: 'onTurnSettled must auto-commit direct write/edit .md files' },
  )

  // Verify direct deletion in a notes turn removes the note from FTS5 and schedules Git removal commit.
  const headBeforeDelete = await runGit(h.vaultDir, ['rev-parse', 'HEAD'])
  h.faux.setResponses([
    fauxToolMsg('bash', { command: 'rm "topics/Direct Tool Note.md"', }),
    fauxAssistantMessage('Deleted direct note.'),
  ])
  await h.kernel.conversations.submitInput(notesConv.id, '删除刚创建的笔记')
  await h.kernel.conversations.waitForIdle(notesConv.id)

  const idxAfterDelete = inspectIndex()
  try {
    assert.equal(
      idxAfterDelete.search({ query: 'directturnftstoken' }).some((hit) => hit.path === 'topics/Direct Tool Note.md'),
      false,
      'onTurnSettled must prune directly deleted .md note from FTS5 immediately',
    )
  } finally {
    idxAfterDelete.close()
  }
  await waitFor(
    async () => (await runGit(h.vaultDir, ['rev-parse', 'HEAD'])) !== headBeforeDelete,
    { timeoutMs: 5_000, intervalMs: 30, message: 'onTurnSettled must auto-commit direct .md deletion' },
  )
  assert.equal((await runGit(h.vaultDir, ['ls-files'])).includes('topics/Direct Tool Note.md'), false)
})

test('T8 notes agent_turn guard: rewrite_selection returns 409 acp_stateless_completion_unsupported when default model is agent_turn, while explicit LLM succeeds', async (t) => {
  const { fauxProvider } = await import('@earendil-works/pi-ai/providers/faux')
  const dir = await openNotesTestDir(t, 'helmx-notes-agent-turn-')
  let agentTurnStreamCalls = 0
  const fakeAcp = fauxProvider({ provider: 'acp', models: [{ id: 'fake/m1', name: 'Fake ACP m1' }] })
  fakeAcp.setResponses([
    () => {
      agentTurnStreamCalls += 1
      return fauxAssistantMessage('must never run')
    },
  ])
  const agentTurnProviderPlugin = {
    id: 'test:agent-turn-provider',
    name: 'Test Agent Turn Provider',
    description: 'Registers an executionMode: agent_turn provider for T8',
    version: '0.1.0',
    definePlugin(ctx: { provider: (provider: unknown, options?: unknown) => void }) {
      ctx.provider(fakeAcp.provider, {
        executionMode: 'agent_turn',
        disableAutoCompaction: true,
        statelessCompletionErrorCode: 'acp_stateless_completion_unsupported',
      })
    },
  }

  const rt = await openMinimalRuntime([agentTurnProviderPlugin as never, createNotesPlugin()], { dataDir: dir })
  t.onTestFinished(() => rt.close())

  // Set global default model to agent_turn `acp/fake/m1`
  await rt.kernel.models.setDefaultModel('acp/fake/m1')

  // 1. rewrite_selection without explicit LLM -> 409 acp_stateless_completion_unsupported (never spawns provider)
  await assertRejectsCode(
    () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'rewrite_selection', { text: 'Original sentence.', preset: 'concise' }),
    'acp_stateless_completion_unsupported',
    409,
  )
  assert.equal(agentTurnStreamCalls, 0)

  // 2. rewrite_selection WITH explicit LLM model -> succeeds cleanly
  rt.faux.setResponses([fauxAssistantMessage('Concise sentence.')])
  const ok = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'rewrite_selection', {
    text: 'Original sentence.',
    preset: 'concise',
    model: 'faux/faux-1',
  })) as RewriteSelectionResult
  assert.equal(ok.proposedText, 'Concise sentence.')
  assert.equal(agentTurnStreamCalls, 0)
})
