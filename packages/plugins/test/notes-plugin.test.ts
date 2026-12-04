/**
 * `builtin:notes` unit & real `KernelRuntime` integration tests:
 * - Deterministic zero-dep frontmatter & trailing `### 原始记录` parser (colons,
 *   quotes, Chinese tags, inline & multi-line arrays, fallback titles, malformed input);
 * - Strict Vault path validation (rejects `..`, absolute paths, backslashes, hidden
 *   segments like `.git`/`.obsidian`, non-`.md` files) and `lstat`/`realpath` symlink
 *   escape protection on `index`, `read`, `save`, and `delete`;
 * - Isolated `<dataDir>/notes` default Vault bootstrap, 4 interactive `starters`
 *   (label <= 24 code points), `SYSTEM.md` summary <= 100 code points, managed skill
 *   `notes` lifecycle, restart preservation of user edits, and anti-preemption guard
 *   for user-created `notes` profiles;
 * - Public visibility (`visibility: 'public'`, `exposeToPrompt: false`, `cli.command` mapping)
 *   for HTTP / CLI / `run_action` / Web parity, atomic CAS `save` (`409 conflict`) +
 *   `SecretStash` redaction, honest remote-node rejection (`501 notes_remote_node_unsupported`);
 * - `onTurnSettled` live `meta.rev` bump strictly for `notes` profile turns;
 * - Two-phase disable guard (`liveTasks` working/blocked hard block `409 plugin_has_live_tasks`,
 *   `inUse` existing conversations `409 plugin_in_use` with `force: true` override).
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import {
  COMPOSER_MENU_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  parseSkillFrontmatter,
  type ComposerCompletionItem,
  type HelmxError,
  type PluginContextResolver,
} from '@helmx/protocol'
import { extractSystemSummary, PROFILE_SUMMARY_MAX_CODEPOINTS } from '../src/mentions/catalog.js'
import { createHubHandler } from '@helmx/hub-http'
import { buildRelativeAssetMarkdownLink } from '../src/notes/assets.js'
import {
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
  NOTES_DEFAULT_VAULT_ID,
  NOTES_MAX_ASSET_BYTES,
  NOTES_META_DOC,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SKILL_ID,
  NOTES_SOURCES_DOC,
  NOTES_VAULT_SUBDIRS,
  createNotesPlugin,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  parseNoteMarkdown,
  type ApplyOrganizerProposalResult,
  type CaptureConversationResult,
  type DeleteVaultAssetResult,
  type InitGitResult,
  type NoteDeleteResult,
  type NoteHistoryResult,
  type NoteReadResult,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NotesListAssetsResult,
  type NotesMetaDoc,
  type NotesVaultInfo,
  type NotesVaultsResult,
  type PlanInboxCleanupResult,
  type RewriteSelectionResult,
  type SearchNotesResult,
  type WriteVaultAssetResult,
} from '../src/notes.js'
import { createVaultNote } from '../src/notes/vault.js'
import {
  assertRejectsCode,
  cleanupDir,
  deferred,
  makeTempDir,
  openMinimalRuntime,
  sameRealPath,
  waitFor,
} from './helpers/plugin-test-env.js'

const TIMEOUT = { timeout: 60_000 } as const

test('frontmatter parser: parses double-quoted/unquoted colons, inline & multiline Chinese tags, and trailing raw record without throwing', TIMEOUT, () => {
  const richNote = [
    '---',
    'title: "架构评审: Helmx \"微内核\" 边界"',
    'tags: ["架构", "笔记:速记", "Helmx"]',
    'captured_at: "2026-04-12T10:30:00+08:00"',
    '---',
    '',
    '先保留一条正文分隔线：',
    '',
    '---',
    '',
    '核心结论：保持机制与策略分离。',
    '',
    '---',
    '',
    '### 原始记录',
    '',
    '今天开会聊了很多，先记下来：机制一定留在内核，策略放插件。',
  ].join('\n')

  const parsed = parseNoteMarkdown(richNote, 'inbox/2026-04/20260412-1030-arch.md')
  assert.equal(parsed.title, '架构评审: Helmx "微内核" 边界')
  assert.deepEqual(parsed.tags, ['架构', '笔记:速记', 'Helmx'])
  assert.equal(parsed.capturedAt, '2026-04-12T10:30:00+08:00')
  assert.ok(parsed.body.includes('核心结论：保持机制与策略分离。'))
  assert.equal(parsed.body.includes('### 原始记录'), false)
  assert.equal(parsed.rawRecord, '今天开会聊了很多，先记下来：机制一定留在内核，策略放插件。')
  assert.ok(parsed.excerpt.length > 0)

  // Multi-line YAML tags + unquoted colon title + single quotes
  const multiLineNote = [
    '---',
    'title: API: 认证与会话设计',
    'tags:',
    '  - 后端',
    "  - 'OAuth:PKCE'",
    '  - "中文标签"',
    '  - 后端',
    '---',
    '',
    '# 忽略 H1，优先 frontmatter 标题',
    '',
    '正文第一段。',
  ].join('\n')
  const parsedMulti = parseNoteMarkdown(multiLineNote, 'topics/auth.md')
  assert.equal(parsedMulti.title, 'API: 认证与会话设计')
  assert.deepEqual(parsedMulti.tags, ['后端', 'OAuth:PKCE', '中文标签'])
  assert.equal(parsedMulti.rawRecord, undefined)

  // Unterminated frontmatter never throws; falls back to H1 then filename
  const brokenFm = '---\ntitle: "unclosed\n\n# 真实标题\n\n内容'
  const parsedBroken = parseNoteMarkdown(brokenFm, 'topics/fallback-name.md')
  assert.equal(parsedBroken.title, '真实标题')

  const plainFile = '只有一句短笔记，没有标题。'
  const parsedPlain = parseNoteMarkdown(plainFile, 'inbox/2026-04/20260412-short-note.md')
  assert.equal(parsedPlain.title, '20260412-short-note')
  assert.equal(parsedPlain.body, '只有一句短笔记，没有标题。')
  assert.equal(parsedPlain.extraFields, undefined)

  // Custom extra frontmatter fields (source, author, array, block) are preserved in declaration order
  const clippingNote = [
    '---',
    'title: "剪藏: 微内核设计"',
    'source: "https://example.com/microkernel"',
    'tags: ["架构"]',
    'reviewers:',
    '  - alice',
    '  - bob',
    'summary: |',
    '  第一点',
    '  第二点',
    '---',
    '',
    '剪藏正文。',
  ].join('\n')
  const parsedClipping = parseNoteMarkdown(clippingNote, 'inbox/2026-04/clipping.md')
  assert.equal(parsedClipping.title, '剪藏: 微内核设计')
  assert.deepEqual(parsedClipping.tags, ['架构'])
  assert.deepEqual(parsedClipping.extraFields, [
    { key: 'source', value: 'https://example.com/microkernel' },
    { key: 'reviewers', items: ['alice', 'bob'] },
    { key: 'summary', value: '第一点\n第二点' },
  ])
})

test('normalizeNoteRelPath & default assets: validates paths, starter labels <= 24 code points, and SYSTEM.md summary <= 100 code points', TIMEOUT, () => {
  assert.equal(normalizeNoteRelPath('inbox/2026-04/note.md'), 'inbox/2026-04/note.md')
  assert.equal(normalizeNoteRelPath('topics/Architecture.MD'), 'topics/Architecture.MD')

  for (const bad of [
    '',
    '   ',
    '/etc/passwd.md',
    '../escape.md',
    'inbox/../../escape.md',
    'inbox\\win.md',
    'C:drive/note.md',
    '.git/config.md',
    '.obsidian/workspace.md',
    'topics/.hidden.md',
    'topics/sub//dup.md',
    'topics/plain.txt',
    'inbox/null\0byte.md',
  ]) {
    assert.throws(
      () => normalizeNoteRelPath(bad),
      (err: unknown) => err instanceof Error && (err as HelmxError).code === 'validation_error',
      `expected validation_error for "${bad}"`,
    )
  }

  assert.equal(normalizeNoteFolderRelPath(''), '')
  assert.equal(normalizeNoteFolderRelPath('  topics/ai/  '), 'topics/ai')
  for (const badFolder of [
    '/etc',
    '../escape',
    'topics/../escape',
    'inbox\\win',
    'C:drive/sub',
    '.git',
    'topics/.hidden',
    'topics//sub',
    'inbox/null\0byte',
  ]) {
    assert.throws(
      () => normalizeNoteFolderRelPath(badFolder),
      (err: unknown) => err instanceof Error && (err as HelmxError).code === 'validation_error',
      `expected validation_error for folder "${badFolder}"`,
    )
  }

  assert.equal(DEFAULT_NOTES_STARTERS.length, 4)
  for (const starter of DEFAULT_NOTES_STARTERS) {
    assert.ok(
      [...starter.label.trim()].length <= PROFILE_STARTER_LABEL_MAX_LENGTH,
      `starter label "${starter.label}" must be <= ${PROFILE_STARTER_LABEL_MAX_LENGTH} code points`,
    )
    assert.match(starter.prompt, /\{\{[^}]+\}\}/, `starter "${starter.label}" should contain template slots`)
  }

  const summary = extractSystemSummary(DEFAULT_NOTES_SYSTEM_MD)
  assert.ok(summary !== undefined && summary.length > 0)
  assert.ok(
    [...summary].length <= PROFILE_SUMMARY_MAX_CODEPOINTS,
    `SYSTEM.md summary should be <= ${PROFILE_SUMMARY_MAX_CODEPOINTS} code points`,
  )
  assert.equal(summary.endsWith('…'), false, 'SYSTEM.md first paragraph should fit without truncation')
})

test('bootstrap & lifecycle: isolates default Vault in dataDir, registers managed profile/skill, preserves user edits across restart, and blocks custom notes preemption', TIMEOUT, async () => {
  const dataDir = await makeTempDir('helmx-notes-bootstrap-')
  const expectedVaultDir = path.join(dataDir, 'notes')
  try {
    // 1) Fresh startup bootstraps <dataDir>/notes, subdirs, managed profile & managed skill
    const rt1 = await openMinimalRuntime([createNotesPlugin()], { dataDir })
    try {
      const profile = await rt1.kernel.profiles.get(NOTES_PROFILE_ID)
      assert.ok(profile !== undefined, 'notes profile should be bootstrapped')
      assert.equal(profile.id, NOTES_PROFILE_ID)
      assert.equal(profile.name, 'Notes')
      assert.equal(profile.nodeId, 'local')
      assert.equal(profile.restrictToCwd, true)
      assert.equal(profile.managedByPlugin, NOTES_PLUGIN_ID)
      assert.ok(profile.cwd !== undefined && sameRealPath(profile.cwd, expectedVaultDir))
      assert.equal(profile.starters?.length, 4)

      for (const sub of NOTES_VAULT_SUBDIRS) {
        assert.equal(existsSync(path.join(expectedVaultDir, sub)), true, `expected ${sub}/ subdir`)
      }

      const skills = await rt1.kernel.skills.list()
      const notesSkill = skills.find((s) => s.id === NOTES_SKILL_ID)
      assert.ok(notesSkill !== undefined, 'managed skill notes should be bootstrapped')
      assert.equal(notesSkill.managedByPlugin, NOTES_PLUGIN_ID)
      const skillMd = await rt1.kernel.skills.readFile(NOTES_SKILL_ID, 'SKILL.md')
      assert.equal(parseSkillFrontmatter(skillMd).managedByPlugin, NOTES_PLUGIN_ID)
      assert.ok(skillMd.includes('### 原始记录'))
      assert.ok(skillMd.includes('register_artifact'))
      for (const actionId of ['index', 'read', 'save', 'delete', 'list_assets', 'import_asset', 'delete_asset']) {
        assert.ok(skillMd.includes(`builtin:notes.${actionId}`), `notes SKILL.md must document builtin:notes.${actionId}`)
      }

      // User customizes managed notes profile (model, cwd, starters, SYSTEM.md)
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

    // 2) Restart MUST NOT overwrite user's customized managed notes profile
    const rt2 = await openMinimalRuntime([createNotesPlugin()], { dataDir })
    try {
      const profileAfterRestart = await rt2.kernel.profiles.get(NOTES_PROFILE_ID)
      assert.ok(profileAfterRestart !== undefined)
      assert.equal(profileAfterRestart.managedByPlugin, NOTES_PLUGIN_ID)
      assert.equal(profileAfterRestart.model, 'faux/faux-1')
      assert.ok(
        profileAfterRestart.cwd !== undefined &&
          sameRealPath(profileAfterRestart.cwd, path.join(dataDir, 'my-custom-vault')),
      )
      assert.deepEqual(profileAfterRestart.starters, [{ label: '自定义', prompt: '记录：{{内容}}' }])
      const systemAfterRestart = await rt2.kernel.profiles.getSystem(NOTES_PROFILE_ID)
      assert.equal(systemAfterRestart, '用户自定义的笔记系统提示词。')
    } finally {
      await rt2.close()
    }
  } finally {
    await cleanupDir(dataDir)
  }

  // 3) Anti-preemption: pre-existing user-created `notes` profile must NEVER be overwritten
  const customDataDir = await makeTempDir('helmx-notes-custom-profile-')
  try {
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

    const notifications: Array<{ level?: string; title?: string; body?: string }> = []
    let unsubEvents: (() => void) | undefined
    const rtWithPlugin = await openMinimalRuntime([createNotesPlugin()], {
      dataDir: customDataDir,
      beforeStart(kernel) {
        unsubEvents = kernel.events.subscribe((frame) => {
          if (frame.event.type === 'notification') {
            const ev = frame.event as { level?: string; title?: string; body?: string }
            notifications.push(ev)
          }
        })
      },
    })
    try {
      const preserved = await rtWithPlugin.kernel.profiles.get(NOTES_PROFILE_ID)
      assert.ok(preserved !== undefined)
      assert.equal(preserved.name, 'My Own Notes')
      assert.equal(preserved.managedByPlugin, undefined, 'must not hijack managedByPlugin')
      assert.ok(preserved.cwd !== undefined && sameRealPath(preserved.cwd, customCwd))
      assert.equal(await rtWithPlugin.kernel.profiles.getSystem(NOTES_PROFILE_ID), '我的私有角色提示词，绝不可覆盖。')
      assert.ok(
        notifications.some((n) => n.level === 'warning' && (n.body ?? '').includes(NOTES_PROFILE_ID)),
        'should emit warning notification when custom notes profile already exists',
      )
    } finally {
      unsubEvents?.()
      await rtWithPlugin.close()
    }
  } finally {
    await cleanupDir(customDataDir)
  }
})

test('Vault CRUD, CAS conflict, secret redaction, symlink escape guard, and remote-node honesty', TIMEOUT, async () => {
  const outsideDir = await makeTempDir('helmx-notes-outside-')
  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-vault-' })
  try {
    const vaultDir = path.join(rt.dataDir, 'notes')
    const secretValue = 'sk-notes-super-secret-token-987654'
    rt.kernel.stash.addRedaction(secretValue)

    // Write visible notes across inbox/ & topics/, a non-md asset, hidden files, and an escaping symlink
    await mkdir(path.join(vaultDir, 'inbox', '2026-04'), { recursive: true })
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })
    await mkdir(path.join(vaultDir, 'assets'), { recursive: true })
    await mkdir(path.join(vaultDir, '.obsidian'), { recursive: true })
    await writeFile(path.join(vaultDir, 'assets', 'diagram.png'), 'not-markdown', 'utf-8')
    await writeFile(path.join(vaultDir, '.obsidian', 'secret.md'), '# Hidden\n', 'utf-8')
    await writeFile(path.join(outsideDir, 'outside.md'), '# Outside Secret\n', 'utf-8')
    await symlink(path.join(outsideDir, 'outside.md'), path.join(vaultDir, 'topics', 'escape.md'))

    const olderPath = path.join(vaultDir, 'inbox', '2026-04', '20260410-0900-older.md')
    const newerPath = path.join(vaultDir, 'inbox', '2026-04', '20260412-1100-newer.md')
    const designPath = path.join(vaultDir, 'topics', 'design.md')

    await writeFile(
      olderPath,
      '---\ntitle: "旧速记"\ntags: ["想法"]\ncaptured_at: "2026-04-10T09:00:00Z"\n---\n\n早期灵感。\n',
      'utf-8',
    )
    await writeFile(
      newerPath,
      '---\ntitle: "新速记: 重要"\ntags: ["想法", "产品"]\ncaptured_at: "2026-04-12T11:00:00Z"\n---\n\n核心想法。\n\n---\n\n### 原始记录\n\n口述原始记录。\n',
      'utf-8',
    )
    await writeFile(
      designPath,
      '---\ntitle: "设计原则"\ntags: ["产品", "架构"]\n---\n\n# 设计原则\n\n保持极简。\n',
      'utf-8',
    )
    const tiedMtime = new Date('2026-04-12T10:00:00Z')
    const newestMtime = new Date('2026-04-12T12:00:00Z')
    await utimes(olderPath, tiedMtime, tiedMtime)
    await utimes(newerPath, tiedMtime, tiedMtime)
    await utimes(designPath, newestMtime, newestMtime)

    // All 21 actions are public with exposeToPrompt: false, zero model tool tax, and full CLI metadata
    const manifests = rt.kernel.plugins.listActions().filter((a) => a.pluginId === NOTES_PLUGIN_ID)
    assert.deepEqual(
      manifests.map((m) => m.id).sort(),
      [
        'add_vault',
        'apply_proposal',
        'capture_conversation',
        'complete_notes',
        'create',
        'delete',
        'delete_asset',
        'history',
        'import_asset',
        'index',
        'init_git',
        'list_assets',
        'plan_inbox_cleanup',
        'read',
        'remove_vault',
        'revision',
        'rewrite_selection',
        'save',
        'search',
        'update_vault',
        'vaults',
      ],
    )
    assert.equal(rt.kernel.plugins.getManifest(NOTES_PLUGIN_ID).tools.length, 0)
    const byId = new Map(manifests.map((m) => [m.id, m] as const))
    for (const [id, expected] of [
      ['vaults', { idempotent: true, command: ['notes', 'vaults'], positional: undefined }],
      [
        'add_vault',
        { idempotent: false, command: ['notes', 'add-vault'], positional: [{ field: 'path', required: true }] },
      ],
      [
        'update_vault',
        { idempotent: false, command: ['notes', 'update-vault'], positional: [{ field: 'id', required: true }] },
      ],
      [
        'remove_vault',
        { idempotent: false, command: ['notes', 'remove-vault'], positional: [{ field: 'id', required: true }] },
      ],
      ['complete_notes', { idempotent: true, command: ['notes', 'complete_notes'], positional: undefined }],
      ['index', { idempotent: true, command: ['notes', 'index'], positional: undefined }],
      ['search', { idempotent: true, command: ['notes', 'search'], positional: [{ field: 'query', required: true }] }],
      ['read', { idempotent: true, command: ['notes', 'read'], positional: [{ field: 'path', required: true }] }],
      ['create', { idempotent: false, command: ['notes', 'create'], positional: undefined }],
      ['save', { idempotent: false, command: ['notes', 'save'], positional: [{ field: 'path', required: true }] }],
      ['delete', { idempotent: false, command: ['notes', 'delete'], positional: [{ field: 'path', required: true }] }],
      ['capture_conversation', { idempotent: false, command: ['notes', 'capture'], positional: undefined }],
      ['history', { idempotent: true, command: ['notes', 'history'], positional: [{ field: 'path', required: true }] }],
      ['revision', { idempotent: true, command: ['notes', 'revision'], positional: [{ field: 'path', required: true }] }],
      ['init_git', { idempotent: false, command: ['notes', 'init-git'], positional: undefined }],
      ['plan_inbox_cleanup', { idempotent: true, command: ['notes', 'plan-inbox'], positional: undefined }],
      ['apply_proposal', { idempotent: false, command: ['notes', 'apply-proposal'], positional: undefined }],
      ['rewrite_selection', { idempotent: true, command: ['notes', 'rewrite'], positional: undefined }],
      ['list_assets', { idempotent: true, command: ['notes', 'assets'], positional: undefined }],
      [
        'import_asset',
        { idempotent: false, command: ['notes', 'import-asset'], positional: [{ field: 'sourcePath', required: true }] },
      ],
      [
        'delete_asset',
        { idempotent: false, command: ['notes', 'delete-asset'], positional: [{ field: 'path', required: true }] },
      ],
    ] as const) {
      const m = byId.get(id)!
      assert.equal(m.visibility, 'public', `builtin:notes.${id} must be public`)
      assert.equal(m.exposeToPrompt, false, `builtin:notes.${id} must stay exposeToPrompt: false`)
      assert.equal(m.idempotent, expected.idempotent, `builtin:notes.${id} idempotent flag`)
      assert.deepEqual(m.cli?.command, expected.command, `builtin:notes.${id} CLI command`)
      assert.deepEqual(m.cli?.positional, expected.positional, `builtin:notes.${id} CLI positional`)
    }

    // Reachable on run_action surface (not blocked as UI-only)
    const viaRunAction = (await rt.kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'index',
      {},
      { conversationId: 1 },
      { surface: 'run_action' },
    )) as NotesIndexResult
    assert.ok(sameRealPath(viaRunAction.vaultDir, vaultDir))
    assert.equal(viaRunAction.notes.length, 3)

    // 1) index: unified notes sorted by modifiedAt desc (tie-breaker: path asc),
    //    tree includes inbox/ alongside topics/ while omitting empty projects/ and non-md assets/,
    //    hidden files & escaping symlinks excluded
    const idx = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {})) as NotesIndexResult
    assert.ok(sameRealPath(idx.vaultDir, vaultDir))
    assert.deepEqual(Object.keys(idx).sort(), ['notes', 'tags', 'tree', 'vaultDir'])
    assert.deepEqual(
      idx.notes.map((n) => n.path),
      [
        'topics/design.md',
        'inbox/2026-04/20260410-0900-older.md',
        'inbox/2026-04/20260412-1100-newer.md',
      ],
    )
    assert.deepEqual(
      idx.notes.map((n) => n.folder),
      ['topics', 'inbox/2026-04', 'inbox/2026-04'],
    )
    for (const note of idx.notes) {
      const expectedKeys =
        note.capturedAt !== undefined
          ? ['capturedAt', 'excerpt', 'folder', 'modifiedAt', 'path', 'size', 'tags', 'title']
          : ['excerpt', 'folder', 'modifiedAt', 'path', 'size', 'tags', 'title']
      assert.deepEqual(Object.keys(note).sort(), expectedKeys)
    }
    assert.equal(
      idx.notes.some((n) => n.path.includes('.obsidian') || n.path.includes('escape.md')),
      false,
      'index must never expose hidden files or symlinks escaping Vault',
    )
    assert.deepEqual(
      idx.tree.map((node) => ({ name: node.name, path: node.path, count: node.count })),
      [
        { name: 'inbox', path: 'inbox', count: 2 },
        { name: 'topics', path: 'topics', count: 1 },
      ],
    )
    assert.equal(idx.tree[0]!.children?.length, 1)
    assert.equal(idx.tree[0]!.children?.[0]?.path, 'inbox/2026-04')
    assert.equal(idx.tree[0]!.children?.[0]?.count, 2)
    assert.deepEqual(
      idx.tree[0]!.children?.[0]?.children?.map((c) => c.path),
      ['inbox/2026-04/20260410-0900-older.md', 'inbox/2026-04/20260412-1100-newer.md'],
    )
    assert.equal(idx.tree[1]!.children?.length, 1)
    assert.equal(idx.tree[1]!.children?.[0]?.path, 'topics/design.md')
    assert.deepEqual(idx.tags, [
      { tag: '产品', count: 2 },
      { tag: '想法', count: 2 },
      { tag: '架构', count: 1 },
    ])

    // 2) read: parses body, rawRecord, tags, sha256; rejects traversal, hidden & escaping symlink
    const readRes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
    })) as NoteReadResult
    assert.equal(readRes.title, '新速记: 重要')
    assert.equal(readRes.body, '核心想法。')
    assert.equal(readRes.rawRecord, '口述原始记录。')
    assert.ok(readRes.sha256.length === 64)

    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: '../escape.md' }),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: '.obsidian/secret.md' }),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: 'topics/escape.md' }),
      'notes_path_escape',
      403,
    )

    // 3) save: CAS conflict rejected, valid save persists redacted text and increments meta.rev
    const revBeforeSave =
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc)?.rev ?? 0
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
          path: 'inbox/2026-04/20260412-1100-newer.md',
          content: 'stale overwrite',
          expectedSha256: '0'.repeat(64),
        }),
      'conflict',
      409,
    )

    const saved = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
      content: `---\ntitle: "新速记: 已修订"\ntags: ["产品"]\n---\n\n含机密 ${secretValue}\n`,
      expectedSha256: readRes.sha256,
    })) as NoteSaveResult
    assert.notEqual(saved.sha256, readRes.sha256)
    const onDisk = await readFile(path.join(vaultDir, 'inbox', '2026-04', '20260412-1100-newer.md'), 'utf-8')
    assert.equal(onDisk.includes(secretValue), false, 'saved note must redact registered secrets')
    const revAfterSave =
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc)?.rev ?? 0
    assert.equal(revAfterSave, revBeforeSave + 1)

    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
          path: 'topics/escape.md',
          content: 'should never overwrite outside file',
        }),
      'notes_path_escape',
      403,
    )

    // 4) delete: rejects symlink escape, deletes real note and increments meta.rev
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete', { path: 'topics/escape.md' }),
      'notes_path_escape',
      403,
    )
    const deleted = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete', {
      path: 'inbox/2026-04/20260410-0900-older.md',
    })) as NoteDeleteResult
    assert.deepEqual(deleted, {
      path: 'inbox/2026-04/20260410-0900-older.md',
      deleted: true,
      deletedAssets: [],
      retainedAssets: [],
    })
    assert.equal(existsSync(path.join(vaultDir, 'inbox', '2026-04', '20260410-0900-older.md')), false)
    const revAfterDelete =
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc)?.rev ?? 0
    assert.equal(revAfterDelete, revAfterSave + 1)

    // 4.5) create: defaults to inbox/YYYY-MM, honors explicit folder/title/tags/content, redacts secrets,
    //      auto-suffixes collisions (-2, -3) without overwriting, bumps meta.rev, and blocks folder escapes
    const createdDefault = (await rt.kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'create',
      {},
    )) as NoteReadResult
    assert.match(createdDefault.path, /^inbox\/\d{4}-\d{2}\/\d{8}-\d{4}-untitled\.md$/)
    assert.ok(createdDefault.content.includes('title: ""'))
    assert.ok(createdDefault.capturedAt !== undefined)
    assert.equal(createdDefault.sha256.length, 64)
    const revAfterCreate1 =
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc)?.rev ?? 0
    assert.equal(revAfterCreate1, revAfterDelete + 1)

    const createdCustom = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      folder: 'topics/notes',
      title: 'Design Draft: v1',
      tags: ['arch', 'arch', 'design'],
      content: `Initial body with ${secretValue}`,
    })) as NoteReadResult
    assert.match(createdCustom.path, /^topics\/notes\/\d{8}-\d{4}-Design-Draft-v1\.md$/)
    assert.equal(createdCustom.title, 'Design Draft: v1')
    assert.deepEqual(createdCustom.tags, ['arch', 'design'])
    assert.equal(createdCustom.content.includes(secretValue), false, 'created note must redact registered secrets')

    // Deterministic collision suffixing (-2, -3) via createVaultNote
    const fixedClock = (): Date => new Date(2026, 11, 4, 9, 30, 0)
    const collisionDeps = {
      withFileLock: async <T>(_p: string, fn: () => Promise<T>) => fn(),
      atomicWriteFile: async (p: string, c: string) => writeFile(p, c, 'utf-8'),
      redact: (t: string) => t,
      now: fixedClock,
    }
    const c1 = await createVaultNote(vaultDir, { folder: 'projects', title: 'Same Title' }, collisionDeps)
    const c2 = await createVaultNote(vaultDir, { folder: 'projects', title: 'Same Title' }, collisionDeps)
    const c3 = await createVaultNote(vaultDir, { folder: 'projects', title: 'Same Title' }, collisionDeps)
    assert.equal(c1.path, 'projects/20261204-0930-Same-Title.md')
    assert.equal(c2.path, 'projects/20261204-0930-Same-Title-2.md')
    assert.equal(c3.path, 'projects/20261204-0930-Same-Title-3.md')

    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', { folder: '../escape' }),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', { folder: '.git' }),
      'validation_error',
      400,
    )
    await symlink(outsideDir, path.join(vaultDir, 'escape-dir'))
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', { folder: 'escape-dir' }),
      'notes_path_escape',
      403,
    )

    // 5) Config vaultDir fallback when notes profile has no cwd
    const configVaultDir = path.join(rt.dataDir, 'configured-vault')
    await mkdir(path.join(configVaultDir, 'topics'), { recursive: true })
    await writeFile(path.join(configVaultDir, 'topics', 'cfg.md'), '# Configured Vault\n', 'utf-8')
    const baseProfile = (await rt.kernel.profiles.get(NOTES_PROFILE_ID))!
    const { cwd: _omittedCwd, ...profileWithoutCwd } = baseProfile
    await rt.kernel.profiles.save(profileWithoutCwd)
    await rt.kernel.plugins.setConfig(NOTES_PLUGIN_ID, { vaultDir: configVaultDir })
    const cfgIndex = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {})) as NotesIndexResult
    assert.ok(sameRealPath(cfgIndex.vaultDir, configVaultDir))
    assert.ok(cfgIndex.notes.some((n) => n.path === 'topics/cfg.md'))

    // 6) Remote node honesty: profile bound to non-local node MUST fail explicitly (never silently read local)
    const profile = (await rt.kernel.profiles.get(NOTES_PROFILE_ID))!
    await rt.kernel.profiles.save({ ...profile, nodeId: 'remote-gpu-1', cwd: '/srv/remote-notes' })
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {}),
      'notes_remote_node_unsupported',
      501,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: 'topics/design.md' }),
      'notes_remote_node_unsupported',
      501,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', { title: 'Remote note' }),
      'notes_remote_node_unsupported',
      501,
    )
  } finally {
    await rt.close()
    await cleanupDir(outsideDir)
  }
})

test('onTurnSettled & two-phase disable guard: bumps meta.rev only for notes turns, blocks working disable (liveTasks), and gates idle conversations via inUse', TIMEOUT, async () => {
  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-guards-' })
  try {
    const readRev = (): number =>
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc | undefined)?.rev ?? 0

    // 1) Non-notes conversation turn settled does NOT increment meta.rev
    const assistantConv = await rt.kernel.conversations.createConversation({ profileId: 'assistant', title: 'chat' })
    rt.faux.setResponses([fauxAssistantMessage('hello from assistant')])
    const rev0 = readRev()
    await rt.kernel.conversations.submitInput(assistantConv.id, 'hi')
    await rt.kernel.conversations.waitForIdle(assistantConv.id)
    assert.equal(readRev(), rev0, 'assistant turn must not bump notes meta.rev')

    // 2) Notes conversation turn settled DOES increment meta.rev
    const notesConv = await rt.kernel.conversations.createConversation({ profileId: NOTES_PROFILE_ID, title: 'quick capture' })
    rt.faux.setResponses([fauxAssistantMessage('saved note')])
    await rt.kernel.conversations.submitInput(notesConv.id, '记一下测试')
    await rt.kernel.conversations.waitForIdle(notesConv.id)
    await waitFor(() => readRev() === rev0 + 1, { message: 'notes turn settled bumps meta.rev' })

    // 3) While a notes conversation is actively working, disable is HARD-BLOCKED even with force: true
    const gate = deferred<void>()
    let started = false
    rt.faux.setResponses([
      async () => {
        started = true
        await gate.promise
        return fauxAssistantMessage('done after gate')
      },
    ])
    await rt.kernel.conversations.submitInput(notesConv.id, '正在整理速记')
    await waitFor(() => started, { message: 'notes turn entered working state' })

    try {
      const liveErr = (await assertRejectsCode(
        () => rt.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true }),
        'plugin_has_live_tasks',
        409,
      )) as HelmxError
      assert.ok(
        JSON.stringify(liveErr.details ?? {}).includes(`notes:conversation:${notesConv.id}`),
        'liveTasks error details should include notes:conversation:<id>',
      )
    } finally {
      gate.resolve()
    }
    await rt.kernel.conversations.waitForIdle(notesConv.id)

    // 4) Once idle, existing notes conversation triggers inUse (409 plugin_in_use), overridable via force: true
    const inUseErr = (await assertRejectsCode(
      () => rt.kernel.plugins.disable(NOTES_PLUGIN_ID),
      'plugin_in_use',
      409,
    )) as HelmxError
    const usages = (inUseErr.details as { usages?: Array<{ kind?: string; id?: string }> } | undefined)?.usages ?? []
    assert.ok(
      usages.some((u) => u.kind === 'profile_conversations' && u.id === NOTES_PROFILE_ID),
      'inUse usages must declare kind="profile_conversations"',
    )
    await rt.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true })

    // 5) After disable, UI contributions vanish and managed skill is no longer available to load
    assert.equal(
      rt.kernel.plugins.listUi().some((u) => u.pluginId === NOTES_PLUGIN_ID),
      false,
      'UI contributions must disappear immediately on disable',
    )
    const notesProfile = await rt.kernel.profiles.get(NOTES_PROFILE_ID)
    assert.ok(notesProfile !== undefined)
    const activePlugins = new Set(rt.kernel.plugins.list().filter((p) => p.enabled).map((p) => p.id))
    assert.equal(activePlugins.has(NOTES_PLUGIN_ID), false)
    const skillsAfterDisable = await rt.kernel.skills.list()
    const notesSkillMeta = skillsAfterDisable.find((s) => s.id === NOTES_SKILL_ID)
    assert.ok(
      notesSkillMeta === undefined || notesSkillMeta.managedByPlugin === NOTES_PLUGIN_ID,
      'notes skill remains tagged with disabled builtin:notes owner so host availability filter hides it',
    )
  } finally {
    await rt.close()
  }
})

const PNG_1X1_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

test('attachments HTTP routes & actions: enforces Bearer auth, uploads/downloads with ETag/304 & XSS-safe headers, guards 20 MiB cap & remote-node 501, and supports list/import/delete', TIMEOUT, async () => {
  const outsideDir = await makeTempDir('helmx-notes-asset-import-')
  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-assets-http-' })
  try {
    const readRev = (): number =>
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc | undefined)?.rev ?? 0

    // Verify routes are registered as non-public (Bearer-protected)
    const notesRoutes = rt.kernel.plugins.listRoutes().filter((r) => r.pluginId === NOTES_PLUGIN_ID)
    const postRoute = notesRoutes.find((r) => r.method === 'POST' && r.path.endsWith('/assets'))
    const getRoute = notesRoutes.find((r) => r.method === 'GET' && r.path.endsWith('/assets'))
    assert.ok(postRoute !== undefined, 'POST /assets route must be registered')
    assert.ok(getRoute !== undefined, 'GET /assets route must be registered')
    assert.notEqual(postRoute.public, true, 'POST /assets must NOT be public')
    assert.notEqual(getRoute.public, true, 'GET /assets must NOT be public')

    const validToken = 'test-notes-bearer-token'
    const hubHandler = createHubHandler({
      auth: {
        verifyToken: async (token: string) => token === validToken,
        status: async () => ({ configured: true }),
        setup: async () => {
          throw new Error('unused')
        },
        login: async () => {
          throw new Error('unused')
        },
      },
      plugins: rt.kernel.plugins,
      stash: rt.kernel.stash,
    } as unknown as Parameters<typeof createHubHandler>[0])

    const routeBase = `http://localhost/api/plugins/${encodeURIComponent(NOTES_PLUGIN_ID)}/routes/assets`
    const authHeaders = { authorization: `Bearer ${validToken}` }

    // 1) Unauthenticated requests are rejected with 401
    const unauthPost = await hubHandler(
      new Request(`${routeBase}?name=diagram.png`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: PNG_1X1_BYTES,
      }),
    )
    assert.equal(unauthPost.status, 401)
    const unauthGet = await hubHandler(new Request(`${routeBase}?path=assets/2026-12/x.png`))
    assert.equal(unauthGet.status, 401)

    // 2) Authenticated POST /assets uploads PNG, computes relative Markdown link, and bumps meta.rev
    const rev0 = readRev()
    const uploadRes = await hubHandler(
      new Request(
        `${routeBase}?name=${encodeURIComponent('架构图 (1).png')}&notePath=${encodeURIComponent('inbox/2026-12/note.md')}`,
        {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
          body: PNG_1X1_BYTES,
        },
      ),
    )
    assert.equal(uploadRes.status, 201)
    const uploaded = (await uploadRes.json()) as WriteVaultAssetResult
    assert.match(uploaded.path, /^assets\/\d{4}-\d{2}\/\d{8}-\d{6}-.+\.png$/)
    assert.equal(uploaded.mime, 'image/png')
    assert.equal(uploaded.inlineSafe, true)
    assert.equal(uploaded.size, PNG_1X1_BYTES.byteLength)
    assert.ok(uploaded.relativePath?.startsWith('../../assets/'))
    assert.ok(uploaded.markdownLink?.startsWith('!['))
    assert.equal(readRev(), rev0 + 1)

    // 3) GET /assets serves inline image with ETag + nosniff, honors If-None-Match -> 304, and download=1 forces attachment
    const getInline = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent(uploaded.path)}`, { headers: authHeaders }),
    )
    assert.equal(getInline.status, 200)
    assert.equal(getInline.headers.get('content-type'), 'image/png')
    assert.equal(getInline.headers.get('x-content-type-options'), 'nosniff')
    assert.match(getInline.headers.get('content-disposition') ?? '', /^inline;/)
    const etag = getInline.headers.get('etag')
    assert.ok(etag !== null && etag.includes(uploaded.sha256))
    const downloadedBytes = new Uint8Array(await getInline.arrayBuffer())
    assert.deepEqual(downloadedBytes, PNG_1X1_BYTES)

    const get304 = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent(uploaded.path)}`, {
        headers: { ...authHeaders, 'if-none-match': etag },
      }),
    )
    assert.equal(get304.status, 304)

    const getForcedDownload = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent(uploaded.path)}&download=1`, { headers: authHeaders }),
    )
    assert.equal(getForcedDownload.status, 200)
    assert.equal(getForcedDownload.headers.get('content-type'), 'application/octet-stream')
    assert.match(getForcedDownload.headers.get('content-disposition') ?? '', /^attachment;/)

    // 4) Active markup (SVG) is sniffed inlineSafe: false and forced to application/octet-stream + attachment
    const svgUpload = await hubHandler(
      new Request(`${routeBase}?name=icon.svg&notePath=topics/spec.md`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'image/svg+xml' },
        body: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      }),
    )
    assert.equal(svgUpload.status, 201)
    const svgMeta = (await svgUpload.json()) as WriteVaultAssetResult
    assert.equal(svgMeta.inlineSafe, false)
    assert.equal(svgMeta.markdownLink?.startsWith('!['), false, 'non-inline-safe SVG must use file link, not image embed')
    const svgGet = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent(svgMeta.path)}`, { headers: authHeaders }),
    )
    assert.equal(svgGet.status, 200)
    assert.equal(svgGet.headers.get('content-type'), 'application/octet-stream')
    assert.match(svgGet.headers.get('content-disposition') ?? '', /^attachment;/)

    // 5) Missing query params & non-assets/ paths return 400; oversized upload returns 413 notes_asset_too_large
    const missingNameRes = await hubHandler(
      new Request(routeBase, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
        body: PNG_1X1_BYTES,
      }),
    )
    assert.equal(missingNameRes.status, 400)

    const nonAssetsGet = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent('topics/spec.md')}`, { headers: authHeaders }),
    )
    assert.equal(nonAssetsGet.status, 400)

    const oversizedRes = await hubHandler(
      new Request(`${routeBase}?name=huge.bin`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'content-type': 'application/octet-stream',
          'content-length': String(NOTES_MAX_ASSET_BYTES + 1),
        },
        body: new Uint8Array([1, 2, 3]),
      }),
    )
    assert.equal(oversizedRes.status, 413)
    const oversizedErr = (await oversizedRes.json()) as { error?: { code?: string } }
    assert.equal(oversizedErr.error?.code, 'notes_asset_too_large')

    // 6) Public actions: list_assets, import_asset, delete_asset
    const importSource = path.join(outsideDir, 'diagram-copy.png')
    await writeFile(importSource, PNG_1X1_BYTES)
    const revBeforeImport = readRev()
    const imported = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import_asset', {
      sourcePath: importSource,
      filename: 'imported.png',
      notePath: 'topics/spec.md',
    })) as WriteVaultAssetResult
    assert.match(imported.path, /^assets\/\d{4}-\d{2}\/.+-imported\.png$/)
    assert.equal(imported.mime, 'image/png')
    assert.ok(imported.markdownLink?.startsWith('!['))
    assert.equal(readRev(), revBeforeImport + 1)

    const listed = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'list_assets', {})) as NotesListAssetsResult
    assert.ok(listed.vaultDir.length > 0)
    assert.ok(listed.assets.some((a) => a.path === uploaded.path))
    assert.ok(listed.assets.some((a) => a.path === imported.path))

    const revBeforeDeleteAsset = readRev()
    const deletedAsset = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete_asset', {
      path: imported.path,
    })) as DeleteVaultAssetResult
    assert.deepEqual(deletedAsset, { path: imported.path, deleted: true })
    assert.equal(readRev(), revBeforeDeleteAsset + 1)
    const listedAfterDelete = (await rt.kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'list_assets',
      {},
    )) as NotesListAssetsResult
    assert.equal(listedAfterDelete.assets.some((a) => a.path === imported.path), false)

    // 6b) Cross-action lifecycle: list_assets(notePath + includeReferences), 409 delete_asset, cascade delete
    const soloAsset = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import_asset', {
      sourcePath: importSource,
      filename: 'solo-life.png',
      notePath: 'topics/spec.md',
    })) as WriteVaultAssetResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: 'topics/spec.md',
      content: `# Spec\n\n${buildRelativeAssetMarkdownLink('topics/spec.md', uploaded.path, 'Shared', true)}\n${soloAsset.markdownLink}\n`,
    })
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: 'topics/other.md',
      content: `# Other\n\n![Shared](<../${uploaded.path}>)\n`,
    })

    const inspected = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'list_assets', {
      notePath: 'topics/spec.md',
      includeReferences: true,
    })) as NotesListAssetsResult
    assert.equal(inspected.referenceScanComplete, true)
    assert.deepEqual(
      inspected.assets.map((a) => ({ path: a.path, referencedBy: a.referencedBy })),
      [
        { path: uploaded.path, referencedBy: ['topics/other.md', 'topics/spec.md'] },
        { path: soloAsset.path, referencedBy: ['topics/spec.md'] },
      ],
    )

    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete_asset', { path: soloAsset.path }),
      'notes_asset_in_use',
      409,
    )

    const delSpec = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete', {
      path: 'topics/spec.md',
      deleteOrphanAssets: true,
    })) as NoteDeleteResult
    assert.deepEqual(delSpec.deletedAssets, [soloAsset.path])
    assert.deepEqual(delSpec.retainedAssets, [
      { path: uploaded.path, reason: 'referenced_by_other_notes', referencedBy: ['topics/other.md'] },
    ])

    // force: true allows deleting still-referenced asset when explicitly requested
    const forcedDel = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete_asset', {
      path: uploaded.path,
      force: true,
    })) as DeleteVaultAssetResult
    assert.deepEqual(forcedDel, { path: uploaded.path, deleted: true })

    // 7) Remote node honesty on HTTP routes and asset actions (501 notes_remote_node_unsupported)
    const profile = (await rt.kernel.profiles.get(NOTES_PROFILE_ID))!
    await rt.kernel.profiles.save({ ...profile, nodeId: 'remote-gpu-2', cwd: '/srv/remote-notes' })

    const remotePost = await hubHandler(
      new Request(`${routeBase}?name=a.png`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
        body: PNG_1X1_BYTES,
      }),
    )
    assert.equal(remotePost.status, 501)
    assert.equal(((await remotePost.json()) as { error?: { code?: string } }).error?.code, 'notes_remote_node_unsupported')

    const remoteGet = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent(uploaded.path)}`, { headers: authHeaders }),
    )
    assert.equal(remoteGet.status, 501)
    assert.equal(((await remoteGet.json()) as { error?: { code?: string } }).error?.code, 'notes_remote_node_unsupported')

    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'list_assets', {}),
      'notes_remote_node_unsupported',
      501,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import_asset', { sourcePath: importSource }),
      'notes_remote_node_unsupported',
      501,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete_asset', { path: uploaded.path }),
      'notes_remote_node_unsupported',
      501,
    )
  } finally {
    await rt.close()
    await cleanupDir(outsideDir)
  }
})

test('multi-vault: non-intrusive mount, overlap guard, equal-footing CRUD/assets, ignore dirs, restrictToCwd guard, complete_notes, and context-resolver', TIMEOUT, async () => {
  const extRoot = await makeTempDir('helmx-notes-ext-root-')
  const workVaultDir = path.join(extRoot, 'Work Docs')
  const secondWorkDir = path.join(extRoot, 'other', 'Work Docs')
  const nestedChildDir = path.join(workVaultDir, 'nested')
  const restrictedCwd = path.join(extRoot, 'sandbox-ws')
  const insideRestrictedDir = path.join(restrictedCwd, 'team-notes')
  const outsideFile = path.join(extRoot, 'outside.png')
  const insideFile = path.join(restrictedCwd, 'inside.png')

  await mkdir(path.join(workVaultDir, 'images'), { recursive: true })
  await mkdir(path.join(workVaultDir, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(path.join(workVaultDir, 'dist'), { recursive: true })
  await mkdir(nestedChildDir, { recursive: true })
  await mkdir(secondWorkDir, { recursive: true })
  await mkdir(insideRestrictedDir, { recursive: true })

  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ])
  const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

  await writeFile(
    path.join(workVaultDir, 'README.md'),
    '---\ntitle: "Work Architecture"\ntags: ["arch", "work"]\n---\n\n![Photo](./images/photo.png)\n',
    'utf-8',
  )
  await writeFile(path.join(workVaultDir, 'images', 'photo.png'), PNG_BYTES)
  await writeFile(path.join(workVaultDir, 'images', 'xss.svg'), SVG_BYTES)
  await writeFile(path.join(workVaultDir, 'node_modules', 'pkg', 'ignored.md'), '# Ignored dep\n', 'utf-8')
  await writeFile(path.join(workVaultDir, 'dist', 'bundle.md'), '# Ignored dist\n', 'utf-8')
  await writeFile(outsideFile, PNG_BYTES)
  await writeFile(insideFile, PNG_BYTES)

  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-multi-vault-' })
  const hubHandler = createHubHandler(rt.kernel)
  const cred = rt.kernel.processTokens.createProcessToken()
  const authHeaders = { authorization: `Bearer ${cred.token}` }
  const routeBase = `http://127.0.0.1:3202/api/plugins/${encodeURIComponent(NOTES_PLUGIN_ID)}/routes/assets`

  try {
    const defaultVaultDir = path.join(rt.dataDir, 'notes')
    await writeFile(
      path.join(defaultVaultDir, 'topics', 'README.md'),
      '---\ntitle: "Default Guide"\ntags: ["guide"]\n---\n\nDefault vault note.\n',
      'utf-8',
    )

    // 1) Mount external vault without creating inbox/topics/projects/assets or .git
    const added = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: workVaultDir,
    })) as NotesVaultInfo
    assert.equal(added.id, 'work-docs')
    assert.equal(added.label, 'Work Docs')
    assert.equal(added.isDefault, false)
    assert.equal(added.exists, true)
    assert.ok(sameRealPath(added.path, workVaultDir))
    assert.equal(existsSync(path.join(workVaultDir, 'inbox')), false, 'must NOT auto-create inbox/')
    assert.equal(existsSync(path.join(workVaultDir, 'topics')), false, 'must NOT auto-create topics/')
    assert.equal(existsSync(path.join(workVaultDir, 'projects')), false, 'must NOT auto-create projects/')
    assert.equal(existsSync(path.join(workVaultDir, 'assets')), false, 'must NOT auto-create assets/')
    assert.equal(existsSync(path.join(workVaultDir, '.git')), false, 'must NOT run git init')

    // Auto-derived collision suffix `-2`
    const added2 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: secondWorkDir,
    })) as NotesVaultInfo
    assert.equal(added2.id, 'work-docs-2')

    // Overlap guard: duplicate, child, parent, and default vault overlap -> 409 notes_vault_overlap
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: workVaultDir }),
      'notes_vault_overlap',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: nestedChildDir }),
      'notes_vault_overlap',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: extRoot }),
      'notes_vault_overlap',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: path.join(defaultVaultDir, 'topics') }),
      'notes_vault_overlap',
      409,
    )

    // vaults action lists default + mounted external vaults
    const listedVaults = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'vaults', {})) as NotesVaultsResult
    assert.deepEqual(
      listedVaults.vaults.map((v) => ({ id: v.id, isDefault: v.isDefault, exists: v.exists })),
      [
        { id: NOTES_DEFAULT_VAULT_ID, isDefault: true, exists: true },
        { id: 'work-docs', isDefault: false, exists: true },
        { id: 'work-docs-2', isDefault: false, exists: true },
      ],
    )

    // 2) External vault index ignores node_modules & dist; create with empty folder writes to vault root
    const extIndex = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {
      vault: 'work-docs',
    })) as NotesIndexResult
    assert.deepEqual(
      extIndex.notes.map((n) => n.path),
      ['README.md'],
    )

    const createdAtRoot = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      vault: 'work-docs',
      title: 'Root Note',
      content: 'Created directly at external vault root.',
    })) as NoteReadResult
    assert.equal(createdAtRoot.path.includes('/'), false, 'external vault empty folder must write directly to vault root')
    assert.ok(createdAtRoot.path.endsWith('.md'))

    const savedExt = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'work-docs',
      path: createdAtRoot.path,
      content: `${createdAtRoot.content}\nUpdated.`,
      expectedSha256: createdAtRoot.sha256,
    })) as NoteSaveResult
    assert.equal(savedExt.path, createdAtRoot.path)

    // 3) External vault GET /assets reads non-assets relative images safely, forces attachment on SVG,
    //    POST /assets writes into assets/YYYY-MM/, and delete(deleteOrphanAssets: true) ONLY deletes assets/
    const extImgRes = await hubHandler(
      new Request(`${routeBase}?vault=work-docs&path=${encodeURIComponent('images/photo.png')}`, {
        headers: authHeaders,
      }),
    )
    assert.equal(extImgRes.status, 200)
    assert.equal(extImgRes.headers.get('content-type'), 'image/png')
    assert.ok((extImgRes.headers.get('content-disposition') ?? '').startsWith('inline;'))

    const extSvgRes = await hubHandler(
      new Request(`${routeBase}?vault=work-docs&path=${encodeURIComponent('images/xss.svg')}`, {
        headers: authHeaders,
      }),
    )
    assert.equal(extSvgRes.status, 200)
    assert.equal(extSvgRes.headers.get('content-type'), 'application/octet-stream')
    assert.ok((extSvgRes.headers.get('content-disposition') ?? '').startsWith('attachment;'))

    // Default vault still strictly blocks non-assets/ paths
    const defaultNonAssets = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent('images/photo.png')}`, {
        headers: authHeaders,
      }),
    )
    assert.equal(defaultNonAssets.status, 400)

    const uploadExtRes = await hubHandler(
      new Request(`${routeBase}?vault=work-docs&name=chart.png&notePath=${encodeURIComponent(createdAtRoot.path)}`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
        body: PNG_BYTES,
      }),
    )
    assert.equal(uploadExtRes.status, 201)
    const uploadedExt = (await uploadExtRes.json()) as WriteVaultAssetResult
    assert.ok(uploadedExt.path.startsWith('assets/'))

    // Save note referencing both images/photo.png (outside assets/) and uploadedExt.path (inside assets/)
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'work-docs',
      path: createdAtRoot.path,
      content: `![Keep](./images/photo.png)\n\n${uploadedExt.markdownLink}\n`,
    })
    const delExt = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete', {
      vault: 'work-docs',
      path: createdAtRoot.path,
      deleteOrphanAssets: true,
    })) as NoteDeleteResult
    assert.deepEqual(delExt.deletedAssets, [uploadedExt.path])
    assert.equal(existsSync(path.join(workVaultDir, 'images', 'photo.png')), true, 'non-assets file must NEVER be deleted')
    assert.equal(existsSync(path.join(workVaultDir, ...uploadedExt.path.split('/'))), false)

    // 4) Profile.restrictToCwd guard on add_vault AND import_asset (checked BEFORE filesystem IO)
    await rt.kernel.profiles.save({
      id: 'strict-agent',
      name: 'Strict Agent',
      nodeId: 'local',
      cwd: restrictedCwd,
      restrictToCwd: true,
      system: 'Strict profile.',
    })
    const restrictedConv = await rt.kernel.conversations.createConversation({
      profileId: 'strict-agent',
      nodeId: 'local',
      cwd: restrictedCwd,
    })
    // Outside path (even nonexistent -> must throw 403 BEFORE stat/realpath, never 404)
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(
          NOTES_PLUGIN_ID,
          'add_vault',
          { path: path.join(extRoot, 'does-not-exist-outside') },
          { conversationId: restrictedConv.id },
        ),
      'path_outside_workspace',
      403,
    )
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(
          NOTES_PLUGIN_ID,
          'import_asset',
          { sourcePath: outsideFile },
          { conversationId: restrictedConv.id },
        ),
      'path_outside_workspace',
      403,
    )
    // Symlinks inside caller cwd pointing outside cwd must also be blocked with 403 path_outside_workspace
    const outsideEscapeDir = path.join(extRoot, 'outside-symlink-target')
    await mkdir(outsideEscapeDir, { recursive: true })
    const escapeDirLink = path.join(restrictedCwd, 'escape-dir-link')
    const escapeFileLink = path.join(restrictedCwd, 'escape-file-link.png')
    await symlink(outsideEscapeDir, escapeDirLink)
    await symlink(outsideFile, escapeFileLink)
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(
          NOTES_PLUGIN_ID,
          'add_vault',
          { path: escapeDirLink },
          { conversationId: restrictedConv.id },
        ),
      'path_outside_workspace',
      403,
    )
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(
          NOTES_PLUGIN_ID,
          'import_asset',
          { sourcePath: escapeFileLink },
          { conversationId: restrictedConv.id },
        ),
      'path_outside_workspace',
      403,
    )
    // Inside caller cwd succeeds
    const insideVault = (await rt.kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'add_vault',
      { path: insideRestrictedDir },
      { conversationId: restrictedConv.id },
    )) as NotesVaultInfo
    assert.equal(insideVault.id, 'team-notes')
    const importedInside = (await rt.kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'import_asset',
      { vault: 'team-notes', sourcePath: insideFile },
      { conversationId: restrictedConv.id },
    )) as WriteVaultAssetResult
    assert.ok(importedInside.path.startsWith('assets/'))

    // 5) @ Note completion (`complete_notes`) + composerCompleter registration + context-resolver
    const completers = rt.kernel.plugins.listUi().filter(
      (s) => s.pluginId === NOTES_PLUGIN_ID && s.surface === 'composer.completer',
    )
    assert.equal(completers.length, 1)
    assert.deepEqual(completers[0]!.spec, {
      id: 'note-references',
      label: { en: 'Notes', 'zh-CN': '笔记库' },
      trigger: '@',
      priority: 80,
      source: { kind: 'action', actionId: 'complete_notes' },
    })

    const completed = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'complete_notes', {
      query: '',
      conversationId: restrictedConv.id,
    })) as { items: ComposerCompletionItem[] }
    const defaultItem = completed.items.find((i) => i.id === 'topics/README.md')
    const extItem = completed.items.find((i) => i.id === 'work-docs:README.md')
    assert.ok(defaultItem, 'default vault note should appear in complete_notes')
    assert.ok(extItem, 'external vault note should appear in complete_notes')
    assert.equal(defaultItem.insertText, '')
    assert.equal(defaultItem.icon, 'file-text')
    assert.deepEqual(defaultItem.reference, {
      provider: NOTES_PLUGIN_ID,
      id: 'topics/README.md',
      label: 'Default Guide',
      hint: 'topics/README.md',
      icon: 'file-text',
      target: 'screen:builtin:notes/library?path=topics%2FREADME.md',
    })
    assert.deepEqual(extItem.reference, {
      provider: NOTES_PLUGIN_ID,
      id: 'work-docs:README.md',
      label: 'Work Architecture',
      hint: 'Work Docs · README.md',
      icon: 'file-text',
      target: 'screen:builtin:notes/library?vault=work-docs&path=README.md',
    })

    const filtered = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'complete_notes', {
      query: 'Architecture',
    })) as { items: ComposerCompletionItem[] }
    assert.deepEqual(filtered.items.map((i) => i.id), ['work-docs:README.md'])

    const resolverEntry = rt.kernel.plugins
      .consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
      .find((entry) => entry.pluginId === NOTES_PLUGIN_ID)
    assert.ok(resolverEntry, 'builtin:notes must provide helmx.context-resolver')
    const convSummary = rt.kernel.conversations.getConversation(restrictedConv.id)

    const resolvedDefault = await resolverEntry.impl.resolve({
      reference: defaultItem.reference!,
      conversation: convSummary,
      maxBytes: 24_576,
    })
    assert.ok(resolvedDefault.content.includes('Default vault note.'))
    assert.equal(
      resolvedDefault.readMoreHint,
      `Use run_action with builtin:notes.read ${JSON.stringify({ vault: 'default', path: 'topics/README.md' })} to read the full note.`,
    )

    const resolvedExt = await resolverEntry.impl.resolve({
      reference: extItem.reference!,
      conversation: convSummary,
      maxBytes: 24_576,
    })
    assert.ok(resolvedExt.content.includes('Work Architecture'))
    assert.equal(
      resolvedExt.readMoreHint,
      `Use run_action with builtin:notes.read ${JSON.stringify({ vault: 'work-docs', path: 'README.md' })} to read the full note.`,
    )

    // 6) update_vault renames label; remove_vault unlinks ONLY registration and preserves files on disk
    const renamed = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'update_vault', {
      id: 'work-docs',
      label: 'Engineering Handbook',
    })) as NotesVaultInfo
    assert.equal(renamed.label, 'Engineering Handbook')

    const removed = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'remove_vault', {
      id: 'work-docs',
    })) as { id: string; removed: boolean }
    assert.deepEqual(removed, { id: 'work-docs', removed: true })
    assert.equal(existsSync(path.join(workVaultDir, 'README.md')), true, 'remove_vault must NEVER delete disk files')

    // Durable sources doc reflects remaining vaults
    const sourcesDoc = rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_SOURCES_DOC).value as {
      vaults?: NotesVaultInfo[]
    }
    assert.deepEqual((sourcesDoc.vaults ?? []).map((v) => v.id), ['work-docs-2', 'team-notes'])
  } finally {
    cred.dispose()
    await rt.close()
    await cleanupDir(extRoot)
  }
})

const execFileAsync = promisify(execFile)

test('Phase 2 Knowledge Hub: FTS5 search, backlinks, #L line-slice context refs, /capture, Git history/CAS restore, inbox organizer, and AI selection rewrite', TIMEOUT, async () => {
  const extVaultDir = await makeTempDir('helmx-notes-hub-ext-')
  const rt = await openMinimalRuntime([createNotesPlugin()], {
    prefix: 'helmx-notes-hub-wire-',
  })
  rt.faux.setResponses([
    fauxAssistantMessage('Redis caching reduces p99 latency by 60% when TTL is tuned carefully.'),
    fauxAssistantMessage('Concise rewritten passage preserving facts.'),
  ])
  try {
    const defaultVaultDir = path.join(rt.dataDir, 'notes')
    // 0) Verify /capture slash command & COMPOSER_MENU_SLOT UI contributions
    const uiList = rt.kernel.plugins.listUi().filter((u) => u.pluginId === NOTES_PLUGIN_ID)
    const captureCmd = uiList.find(
      (u) => u.surface === 'commandPalette' && (u.spec as Record<string, unknown>)['id'] === 'capture-conversation',
    )?.spec as Record<string, unknown> | undefined
    assert.ok(captureCmd !== undefined, '/capture command must be registered')
    assert.equal(captureCmd['slash'], 'capture')
    assert.equal(captureCmd['acceptsArgs'], true)
    assert.equal(captureCmd['argField'], 'hint')
    assert.equal(captureCmd['actionId'], 'capture_conversation')
    assert.deepEqual(captureCmd['surfaces'], ['conversation'])

    const captureSlot = uiList.find(
      (u) => u.surface === 'plugin.slot' && (u.spec as Record<string, unknown>)['id'] === 'notes-capture-menu-item',
    )?.spec as Record<string, unknown> | undefined
    assert.ok(captureSlot !== undefined, 'COMPOSER_MENU_SLOT capture item must be registered')
    assert.equal(captureSlot['target'], COMPOSER_MENU_SLOT)
    assert.deepEqual(captureSlot['client'], { module: 'client.tsx', export: 'ComposerCaptureMenuItem' })

    // 1) Cross-vault FTS5 search (2-char CJK + ASCII) & backlinks on `read`
    await mkdir(path.join(defaultVaultDir, 'topics'), { recursive: true })
    await writeFile(
      path.join(defaultVaultDir, 'topics', 'cache-architecture.md'),
      [
        '---',
        'title: "缓存架构指南"',
        'tags: ["缓存", "架构"]',
        '---',
        '',
        'Line 6: First architecture paragraph.',
        'Line 7: Second architecture paragraph about Redis.',
        'Line 8: Third architecture paragraph.',
        '',
      ].join('\n'),
      'utf-8',
    )
    await writeFile(
      path.join(defaultVaultDir, 'topics', 'gateway-notes.md'),
      '---\ntitle: "网关鉴权设计"\ntags: ["鉴权"]\n---\n\n参见 [缓存架构指南](./cache-architecture.md)。\n',
      'utf-8',
    )
    await writeFile(
      path.join(extVaultDir, 'service-handbook.md'),
      '---\ntitle: "Service Handbook"\ntags: ["ops"]\n---\n\nSee [Cache Guide](screen:builtin:notes/library?path=topics%2Fcache-architecture.md).\n',
      'utf-8',
    )
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: extVaultDir,
      id: 'handbook',
      label: 'Handbook',
    })

    // 2-char CJK search works via hybrid LIKE + trigram
    const cjkSearch = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: '缓存',
    })) as SearchNotesResult
    assert.ok(cjkSearch.hits.some((h) => h.path === 'topics/cache-architecture.md'))

    const tagFiltered = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: '鉴权',
      tag: '鉴权',
    })) as SearchNotesResult
    assert.deepEqual(tagFiltered.hits.map((h) => h.path), ['topics/gateway-notes.md'])

    // `read` returns both same-vault and cross-vault backlinks
    const readWithBacklinks = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/cache-architecture.md',
    })) as NoteReadResult
    assert.ok(Array.isArray(readWithBacklinks.backlinks))
    const backlinkKeys = readWithBacklinks.backlinks!.map((b) => `${b.vault}:${b.path}`).sort()
    assert.deepEqual(backlinkKeys, ['default:topics/gateway-notes.md', 'handbook:service-handbook.md'])

    // 2) Context resolver supports #L<start>-L<end> line slicing (default & external vaults)
    const conv = await rt.kernel.conversations.createConversation({
      profileId: 'assistant',
      title: 'Redis Caching Discussion',
    })
    await rt.kernel.conversations.submitInput(conv.id, 'Summarize Redis caching best practices.', {
      origin: 'human',
    })
    await rt.kernel.conversations.waitForIdle(conv.id)

    const resolverEntry = rt.kernel.plugins
      .consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
      .find((entry) => entry.pluginId === NOTES_PLUGIN_ID)!
    const convSummary = rt.kernel.conversations.getConversation(conv.id)
    const sliced = await resolverEntry.impl.resolve({
      reference: {
        provider: NOTES_PLUGIN_ID,
        id: 'topics/cache-architecture.md#L6-L7',
        label: '缓存架构指南 (L6-L7)',
      },
      conversation: convSummary,
      maxBytes: 24_576,
    })
    assert.equal(
      sliced.content,
      'Line 6: First architecture paragraph.\nLine 7: Second architecture paragraph about Redis.',
    )
    assert.ok(sliced.readMoreHint?.includes('L6-L7'))

    await assertRejectsCode(
      () =>
        resolverEntry.impl.resolve({
          reference: {
            provider: NOTES_PLUGIN_ID,
            id: 'topics/cache-architecture.md#L10-L5',
            label: 'Bad Range',
          },
          conversation: convSummary,
          maxBytes: 24_576,
        }),
      'validation_error',
      400,
    )

    // 3) Silent `capture_conversation`: creates inbox note with source: helmx://conversation/<id>
    const revBeforeCapture = (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc).rev
    const captured = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'capture_conversation', {
      conversationId: conv.id,
      hint: 'Redis latency notes',
    })) as CaptureConversationResult
    assert.equal(captured.vault, 'default')
    assert.equal(captured.conversationId, conv.id)
    assert.ok(captured.path.startsWith('inbox/'))
    assert.ok(captured.target.startsWith('screen:builtin:notes/library?path='))
    const revAfterCapture = (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc).rev
    assert.ok(revAfterCapture > revBeforeCapture, 'capture_conversation must bump meta.rev')

    const capturedRead = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: captured.path,
    })) as NoteReadResult
    assert.equal(capturedRead.sourceConversation?.conversationId, conv.id)

    // Search index updated immediately on capture
    const captureSearch = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: 'p99 latency',
    })) as SearchNotesResult
    assert.ok(captureSearch.hits.some((h) => h.path === captured.path))

    // 4) Git history / init_git / read-only revision / CAS restore on external vault
    const initialHistory = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'handbook',
      path: 'service-handbook.md',
    })) as NoteHistoryResult
    assert.equal(initialHistory.gitAvailable, false)
    assert.equal(initialHistory.canInitGit, true)

    const gitInitRes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'init_git', {
      vault: 'handbook',
    })) as InitGitResult
    assert.equal(gitInitRes.initialized, true)

    await execFileAsync('git', ['config', 'user.email', 'test@helmx.local'], { cwd: extVaultDir })
    await execFileAsync('git', ['config', 'user.name', 'Helmx Tester'], { cwd: extVaultDir })
    await execFileAsync('git', ['add', 'service-handbook.md'], { cwd: extVaultDir })
    await execFileAsync('git', ['commit', '-m', 'Initial handbook'], { cwd: extVaultDir })

    const handbookRead1 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'handbook',
      path: 'service-handbook.md',
    })) as NoteReadResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'handbook',
      path: 'service-handbook.md',
      content: `${handbookRead1.content}\nSecond revision line.\n`,
      expectedSha256: handbookRead1.sha256,
    })
    await execFileAsync('git', ['add', 'service-handbook.md'], { cwd: extVaultDir })
    await execFileAsync('git', ['commit', '-m', 'Update handbook'], { cwd: extVaultDir })

    const gitHistory = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'handbook',
      path: 'service-handbook.md',
    })) as NoteHistoryResult
    assert.equal(gitHistory.gitAvailable, true)
    assert.equal(gitHistory.canInitGit, false)
    assert.equal(gitHistory.entries.length, 2)

    const olderRev = gitHistory.entries[1]!.rev
    const revRead = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'revision', {
      vault: 'handbook',
      path: 'service-handbook.md',
      rev: olderRev,
    })) as NoteRevisionResult
    assert.equal(revRead.content.includes('Second revision line.'), false)

    // 5) Inbox organizer: plan_inbox_cleanup + apply_proposal with honest 409 CAS skip
    const stubNote = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      folder: 'inbox/2026-12',
      title: 'Empty Stub',
      content: '',
    })) as NoteReadResult
    const plan = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'plan_inbox_cleanup', {})) as PlanInboxCleanupResult
    assert.ok(plan.scannedCount >= 2)
    const stubProposal = plan.proposals.find((p) => p.path === stubNote.path)
    assert.ok(stubProposal !== undefined && stubProposal.kind === 'delete')
    const capturedProposal = plan.proposals.find((p) => p.path === captured.path)
    assert.ok(capturedProposal !== undefined && capturedProposal.expectedSha256 === capturedRead.sha256)

    // Simulate concurrent user edit on captured note so its CAS hash becomes stale
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: captured.path,
      content: `${capturedRead.content}\nUser concurrent edit.`,
      expectedSha256: capturedRead.sha256,
    })

    const applied = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'apply_proposal', {
      items: [
        {
          id: stubProposal.id,
          kind: stubProposal.kind,
          summary: stubProposal.summary,
          vault: stubProposal.vault,
          path: stubProposal.path,
          expectedSha256: stubProposal.expectedSha256,
        },
        {
          id: capturedProposal.id,
          kind: capturedProposal.kind,
          summary: capturedProposal.summary,
          vault: capturedProposal.vault,
          path: capturedProposal.path,
          ...(capturedProposal.targetVault ? { targetVault: capturedProposal.targetVault } : {}),
          ...(capturedProposal.targetPath ? { targetPath: capturedProposal.targetPath } : {}),
          expectedSha256: capturedProposal.expectedSha256,
          ...(capturedProposal.newContent ? { newContent: capturedProposal.newContent } : {}),
        },
      ],
    })) as ApplyOrganizerProposalResult
    assert.deepEqual(applied.applied.map((a) => a.id), [stubProposal.id])
    assert.deepEqual(applied.skippedConflicts.map((c) => c.id), [capturedProposal.id])
    assert.equal(applied.errors.length, 0)

    // 6) `rewrite_selection`: produces { proposedText } via host completeText without mutating disk
    const beforeRewriteDisk = await readFile(path.join(defaultVaultDir, 'topics', 'cache-architecture.md'), 'utf-8')
    const rewritten = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'rewrite_selection', {
      text: 'This is a verbose paragraph with lots of extra filler words.',
      preset: 'concise',
      notePath: 'topics/cache-architecture.md',
    })) as RewriteSelectionResult
    assert.equal(rewritten.proposedText, 'Concise rewritten passage preserving facts.')
    const afterRewriteDisk = await readFile(path.join(defaultVaultDir, 'topics', 'cache-architecture.md'), 'utf-8')
    assert.equal(afterRewriteDisk, beforeRewriteDisk, 'rewrite_selection must NEVER modify disk')

    // 7) Security regression: apply_proposal (`create` & `move`) MUST reject writing through
    //    an intermediate symlink escaping the Vault (`notes_path_escape`) and oversized notes (`notes_file_too_large`).
    const outsideEscapeDir = await makeTempDir('helmx-notes-escape-target-')
    try {
      await symlink(outsideEscapeDir, path.join(defaultVaultDir, 'topics', 'escape-dir'))
      const moveSource = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
        folder: 'inbox/2026-12',
        title: 'Move Escape Source',
        content: 'Source note body.',
      })) as NoteReadResult

      const escapeResult = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'apply_proposal', {
        items: [
          {
            id: 'create-escape',
            kind: 'create',
            summary: 'Attempt create through escaping symlink',
            vault: 'default',
            path: 'topics/escape-dir/pwned.md',
            newContent: '# Pwned\n',
          },
          {
            id: 'move-escape',
            kind: 'move',
            summary: 'Attempt move through escaping symlink',
            vault: 'default',
            path: moveSource.path,
            targetVault: 'default',
            targetPath: 'topics/escape-dir/moved-pwned.md',
            expectedSha256: moveSource.sha256,
          },
          {
            id: 'create-oversized',
            kind: 'create',
            summary: 'Attempt oversized create',
            vault: 'default',
            path: 'topics/too-big.md',
            newContent: 'x'.repeat(1 * 1024 * 1024 + 64),
          },
        ],
      })) as ApplyOrganizerProposalResult

      assert.equal(escapeResult.applied.length, 0, 'no unsafe proposal item may be applied')
      assert.deepEqual(
        escapeResult.errors.map((e) => ({ id: e.id, code: e.code })),
        [
          { id: 'create-escape', code: 'notes_path_escape' },
          { id: 'move-escape', code: 'notes_path_escape' },
          { id: 'create-oversized', code: 'notes_file_too_large' },
        ],
      )
      assert.equal(existsSync(path.join(outsideEscapeDir, 'pwned.md')), false, 'nothing written outside Vault on create')
      assert.equal(existsSync(path.join(outsideEscapeDir, 'moved-pwned.md')), false, 'nothing written outside Vault on move')
      assert.equal(existsSync(path.join(defaultVaultDir, ...moveSource.path.split('/'))), true, 'source note must remain intact on failed move')
    } finally {
      await cleanupDir(outsideEscapeDir)
    }
  } finally {
    await rt.close()
    await cleanupDir(extVaultDir)
  }
})
