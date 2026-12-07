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
  createEnvFabric,
  createLocalExecutionEnv,
  createReadOnlyGitHistory,
  createScopedNodeFs,
  createTargetLock,
  type EnvFabric,
  type NodeMetadata,
} from '@helmx/envfabric'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { canonicalPathForCompare } from '@helmx/test-kit/node'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  COMPOSER_MENU_SLOT,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  HelmxError,
  parseSkillFrontmatter,
  type ComposerCompletionItem,
  type ConversationActionGuardCapability,
  type PluginContextResolver,
  type PluginSearchProvider,
  type ScopedFsTarget,
  type ScopedNodeFs,
} from '@helmx/protocol'
import { extractSystemSummary, PROFILE_SUMMARY_MAX_CODEPOINTS } from '../src/mentions/catalog.js'
import { createHubHandler } from '@helmx/hub-http'
import {
  NOTES_MAX_ASSET_BYTES,
  buildRelativeAssetMarkdownLink,
  type DeleteVaultAssetResult,
  type NotesListAssetsResult,
  type WriteVaultAssetResult,
} from '../src/notes/assets.js'
import { normalizeNoteTitleSource, parseNoteMarkdown } from '../src/notes/frontmatter.js'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_META_DOC,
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
  type NoteRevisionResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NotesMetaDoc,
  type NotesVaultInfo,
  type NotesVaultsResult,
  type RewriteSelectionResult,
  type SearchNotesResult,
} from '../src/notes/contracts.js'
import { DEFAULT_NOTES_STARTERS, DEFAULT_NOTES_SYSTEM_MD } from '../src/notes/defaults.js'
import { createNotesPlugin } from '../src/notes.js'
import { createPlanPlugin } from '../src/plan.js'
import { editVaultNoteWithFs } from '../src/notes/edit.js'
import {
  extractRawMarkdownHeadings,
  formatRemainingSectionsOutline,
} from '../src/notes/markdown-headings.js'
import {
  createVaultNoteWithFs,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  saveVaultNoteWithFs,
} from '../src/notes/vault.js'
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

test('normalizeNoteTitleSource: frontmatter title is the single title source (drop only the first exactly-equal H1, preserve everything else byte-for-byte)', TIMEOUT, () => {
  // 1) Same-title leading H1 is dropped together with its trailing blank line
  const dup = '---\ntitle: "架构评审"\ntags: ["架构"]\n---\n\n# 架构评审\n\n正文第一段。\n\n# 架构评审\n'
  assert.equal(
    normalizeNoteTitleSource(dup),
    '---\ntitle: "架构评审"\ntags: ["架构"]\n---\n\n正文第一段。\n\n# 架构评审\n',
    'only the FIRST non-empty H1 equal to the frontmatter title is removed; later same-title H1s stay',
  )

  // 2) Different H1 is preserved
  const different = '---\ntitle: "架构评审"\n---\n\n# 另一个主题\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(different), different, 'a different H1 must be preserved verbatim')

  // 3) No frontmatter title -> H1 is never touched (single quotes, empty title, missing key)
  const singleQuoted = "---\ntitle: '纯标题'\n---\n\n# 纯标题\n\n正文。\n"
  assert.equal(normalizeNoteTitleSource(singleQuoted), "---\ntitle: '纯标题'\n---\n\n正文。\n")
  const emptyTitle = '---\ntitle: ""\n---\n\n# 空标题\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(emptyTitle), emptyTitle, 'empty frontmatter title must not strip H1')
  const noTitleKey = '---\ntags: ["x"]\n---\n\n# 无标题键\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(noTitleKey), noTitleKey, 'missing frontmatter title must not strip H1')
  const noFrontmatter = '# 纯 Markdown\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(noFrontmatter), noFrontmatter, 'no frontmatter at all must be untouched')

  // 4) Not an exact match (substring / case / extra text) -> preserved
  const partial = '---\ntitle: "架构"\n---\n\n# 架构评审\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(partial), partial, 'partial match must be preserved')
  const suffixText = '---\ntitle: "架构评审"\n---\n\n# 架构评审（草稿）\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(suffixText), suffixText, 'H1 with extra text must be preserved')

  // 5) Closing sequence and indentation (<= 3 spaces) are tolerated for the H1 text comparison
  const closingSeq = '---\ntitle: "标题"\n---\n\n   # 标题 ##   \n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(closingSeq), '---\ntitle: "标题"\n---\n\n正文。\n')
  const indentedCode = '---\ntitle: "标题"\n---\n\n    # 标题\n\n正文。\n'
  assert.equal(normalizeNoteTitleSource(indentedCode), indentedCode, '4-space indented line is a code block, not an H1')

  // 6) BOM and CRLF are preserved byte-for-byte around the removed line
  const crlfBom = '\uFEFF---\r\ntitle: "CRLF 标题"\r\n---\r\n\r\n# CRLF 标题\r\n\r\n正文。\r\n'
  assert.equal(
    normalizeNoteTitleSource(crlfBom),
    '\uFEFF---\r\ntitle: "CRLF 标题"\r\n---\r\n\r\n正文。\r\n',
    'BOM and CRLF line endings must survive normalization',
  )

  // 7) First non-empty line must be the H1: a paragraph before it blocks removal
  const paragraphFirst = '---\ntitle: "标题"\n---\n\n先来一段。\n\n# 标题\n'
  assert.equal(normalizeNoteTitleSource(paragraphFirst), paragraphFirst, 'H1 that is not the first non-empty line must stay')

  // 8) Degenerate inputs pass through unchanged (same reference or equal text)
  for (const raw of ['', '---\n', '---\ntitle: "x"\n', '---\ntitle: "x"\n---', 'plain text without frontmatter']) {
    assert.equal(normalizeNoteTitleSource(raw), raw)
  }
  // H1 as the very last line without trailing newline
  assert.equal(normalizeNoteTitleSource('---\ntitle: "x"\n---\n\n# x'), '---\ntitle: "x"\n---\n\n')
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
      assert.notEqual(profile.restrictToCwd, true, 'default notes profile leaves restrictToCwd unset for cross-node/cross-dir Agent parity')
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
        'capture_conversation',
        'complete_notes',
        'create',
        'delete',
        'delete_asset',
        'edit',
        'grep',
        'history',
        'import_asset',
        'index',
        'init_git',
        'list_assets',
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
      [
        'grep',
        {
          idempotent: true,
          command: ['notes', 'grep'],
          positional: [
            { field: 'path', required: true },
            { field: 'query', required: false },
          ],
        },
      ],
      ['edit', { idempotent: false, command: ['notes', 'edit'], positional: [{ field: 'path', required: true }] }],
      ['create', { idempotent: false, command: ['notes', 'create'], positional: undefined }],
      ['save', { idempotent: false, command: ['notes', 'save'], positional: [{ field: 'path', required: true }] }],
      ['delete', { idempotent: false, command: ['notes', 'delete'], positional: [{ field: 'path', required: true }] }],
      ['capture_conversation', { idempotent: false, command: ['notes', 'capture'], positional: undefined }],
      ['history', { idempotent: true, command: ['notes', 'history'], positional: [{ field: 'path', required: true }] }],
      ['revision', { idempotent: true, command: ['notes', 'revision'], positional: [{ field: 'path', required: true }] }],
      ['init_git', { idempotent: false, command: ['notes', 'init-git'], positional: undefined }],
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
    assert.deepEqual(Object.keys(idx).sort(), ['nodeId', 'notes', 'tags', 'target', 'tree', 'vault', 'vaultDir'])
    assert.equal(idx.vault, NOTES_DEFAULT_VAULT_ID)
    assert.equal(idx.nodeId, 'local')
    assert.equal(idx.target, 'screen:builtin:notes/library')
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

    // 2) read: returns single-source content + line pagination metadata (no body/rawRecord), tags, sha256; rejects traversal, hidden & escaping symlink
    const readRes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
    })) as NoteReadResult
    assert.equal(readRes.title, '新速记: 重要')
    assert.equal('body' in readRes, false, 'NoteReadResult must omit redundant body field')
    assert.equal('rawRecord' in readRes, false, 'NoteReadResult must omit redundant rawRecord field')
    assert.ok(readRes.content.includes('核心想法。'))
    assert.ok(readRes.content.includes('口述原始记录。'))
    assert.equal(readRes.startLine, 1)
    assert.equal(readRes.endLine, readRes.totalLines)
    assert.equal(readRes.hasMore, false)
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

    // 3b) Title-source contract at the save boundary (ScopedNodeFs writer): the first body H1 equal to
    // the frontmatter title is dropped, `content` in the response carries the normalized text actually
    // written, a different H1 survives, and no frontmatter title means the H1 is never touched.
    const savedDup = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
      content: '---\ntitle: "重复标题"\n---\n\n# 重复标题\n\n正文保留。\n\n# 重复标题\n',
      expectedSha256: saved.sha256,
    })) as NoteSaveResult
    assert.equal(
      savedDup.content,
      '---\ntitle: "重复标题"\n---\n\n正文保留。\n\n# 重复标题\n',
      'save must return the normalized content (first duplicate H1 removed, later H1 kept)',
    )
    assert.equal(
      await readFile(path.join(vaultDir, 'inbox', '2026-04', '20260412-1100-newer.md'), 'utf-8'),
      savedDup.content,
      'on-disk bytes must equal the returned normalized content',
    )
    const readDup = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
    })) as NoteReadResult
    assert.equal(readDup.title, '重复标题')
    assert.equal(parseNoteMarkdown(readDup.content, readDup.path).body, '正文保留。\n\n# 重复标题')

    const savedNoFmTitle = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
      content: '# 没有 Frontmatter 标题\n\n正文。\n',
      expectedSha256: savedDup.sha256,
    })) as NoteSaveResult
    assert.equal(savedNoFmTitle.content, '# 没有 Frontmatter 标题\n\n正文。\n', 'H1 without frontmatter title must survive save')

    const savedOtherH1 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: 'inbox/2026-04/20260412-1100-newer.md',
      content: '---\ntitle: "甲"\n---\n\n# 乙\n\n正文。\n',
      expectedSha256: savedNoFmTitle.sha256,
    })) as NoteSaveResult
    assert.equal(savedOtherH1.content, '---\ntitle: "甲"\n---\n\n# 乙\n\n正文。\n', 'different H1 must survive save')
    const revAfterNormalizeSaves =
      (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc)?.rev ?? 0
    assert.equal(revAfterNormalizeSaves, revAfterSave + 3, 'each normalized save bumps meta.rev exactly once')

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
    assert.equal(revAfterDelete, revAfterNormalizeSaves + 1)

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

    // create: body starting with an H1 equal to the title is normalized (the ONLY title source is frontmatter)
    const createdDupH1 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      folder: 'topics/notes',
      title: 'Dup H1 Draft',
      content: '# Dup H1 Draft\n\nBody stays.',
    })) as NoteReadResult
    assert.equal(createdDupH1.title, 'Dup H1 Draft')
    assert.equal(
      createdDupH1.content,
      `---\ntitle: "Dup H1 Draft"\ncaptured_at: ${JSON.stringify(createdDupH1.capturedAt)}\n---\n\nBody stays.`,
      'create must drop the leading H1 equal to the frontmatter title',
    )
    assert.equal('body' in createdDupH1, false, 'create NoteReadResult must omit body')
    assert.equal(parseNoteMarkdown(createdDupH1.content, createdDupH1.path).body, 'Body stays.')

    // Deterministic collision suffixing (-2, -3) via the production ScopedNodeFs writer with a fixed clock
    const fixedClock = (): Date => new Date(2026, 11, 4, 9, 30, 0)
    const directDeps = { redact: (t: string) => t, now: fixedClock }
    const vaultFs = rt.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: vaultDir })
    const c1 = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Same Title' }, directDeps)
    const c2 = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Same Title' }, directDeps)
    const c3 = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Same Title' }, directDeps)
    assert.equal(c1.path, 'projects/20261204-0930-Same-Title.md')
    assert.equal(c2.path, 'projects/20261204-0930-Same-Title-2.md')
    assert.equal(c3.path, 'projects/20261204-0930-Same-Title-3.md')

    // createVaultNoteWithFs (direct writer, no action) enforces the same title-source contract
    const cDup = await createVaultNoteWithFs(vaultFs, { folder: 'projects', title: 'Local Dup', content: '# Local Dup\n\nBody.' }, directDeps)
    assert.equal(parseNoteMarkdown(cDup.content, cDup.path).body, 'Body.', 'direct createVaultNoteWithFs must drop the duplicate leading H1')
    assert.equal(cDup.content.includes('# Local Dup'), false)

    // saveVaultNoteWithFs (direct CAS writer) enforces the same contract and returns the normalized content
    const sDup = await saveVaultNoteWithFs(
      vaultFs,
      { path: cDup.path, content: '---\ntitle: "Local Dup"\n---\n\n# Local Dup\n\nSaved body.\n' },
      directDeps,
    )
    assert.equal(sDup.content, '---\ntitle: "Local Dup"\n---\n\nSaved body.\n')
    assert.equal(await readFile(path.join(vaultDir, cDup.path), 'utf-8'), sDup.content)
    await assertRejectsCode(
      () => saveVaultNoteWithFs(vaultFs, { path: cDup.path, content: 'stale', expectedSha256: '0'.repeat(64) }, directDeps),
      'conflict',
      409,
    )
    // A missing Vault root is reported honestly as not_found (never created implicitly by save)
    const missingVaultFs = rt.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: path.join(rt.dataDir, 'missing-vault-dir') })
    await assertRejectsCode(
      () => saveVaultNoteWithFs(missingVaultFs, { path: 'topics/new.md', content: '# New' }, directDeps),
      'not_found',
      404,
    )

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

    // 6) Remote node honesty: offline non-local node MUST fail fast with 409 node_offline (never silently read local)
    const profile = (await rt.kernel.profiles.get(NOTES_PROFILE_ID))!
    await rt.kernel.profiles.save({ ...profile, nodeId: 'remote-gpu-1', cwd: '/srv/remote-notes' })
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {}),
      'node_offline',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: 'topics/design.md' }),
      'node_offline',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', { title: 'Remote note' }),
      'node_offline',
      409,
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

    // 7) Remote node honesty on HTTP routes and asset actions (409 node_offline when offline)
    const profile = (await rt.kernel.profiles.get(NOTES_PROFILE_ID))!
    await rt.kernel.profiles.save({ ...profile, nodeId: 'remote-gpu-2', cwd: '/srv/remote-notes' })

    const remotePost = await hubHandler(
      new Request(`${routeBase}?name=a.png`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
        body: PNG_1X1_BYTES,
      }),
    )
    assert.equal(remotePost.status, 409)
    assert.equal(((await remotePost.json()) as { error?: { code?: string } }).error?.code, 'node_offline')

    const remoteGet = await hubHandler(
      new Request(`${routeBase}?path=${encodeURIComponent(uploaded.path)}`, { headers: authHeaders }),
    )
    assert.equal(remoteGet.status, 409)
    assert.equal(((await remoteGet.json()) as { error?: { code?: string } }).error?.code, 'node_offline')

    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'list_assets', {}),
      'node_offline',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import_asset', { sourcePath: importSource }),
      'node_offline',
      409,
    )
    await assertRejectsCode(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'delete_asset', { path: uploaded.path }),
      'node_offline',
      409,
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

test('Phase 2 Knowledge Hub: FTS5 search, backlinks, #L line-slice context refs, /capture, Git history/CAS restore, and AI selection rewrite', TIMEOUT, async () => {
  const extVaultDir = await makeTempDir('helmx-notes-hub-ext-')
  const rt = await openMinimalRuntime([createNotesPlugin()], {
    prefix: 'helmx-notes-hub-wire-',
  })
  rt.faux.setResponses([
    fauxAssistantMessage('Redis caching reduces p99 latency by 60% when TTL is tuned carefully.'),
    fauxAssistantMessage(
      JSON.stringify({
        title: 'Redis latency notes',
        tags: ['redis', 'cache'],
        // Models often echo the title as a leading H1; capture must drop it at the write boundary.
        summaryBody: '# Redis latency notes\n\nRedis caching reduces p99 latency by 60% when TTL is tuned carefully.',
      }),
    ),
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

    const libraryScreen = uiList.find(
      (u) => u.surface === 'screen' && (u.spec as Record<string, unknown>)['id'] === 'library',
    )?.spec as Record<string, unknown> | undefined
    assert.ok(libraryScreen !== undefined, 'library screen must be registered')
    assert.deepEqual(libraryScreen['workspaceTabs'], {
      keyParams: ['vault', 'path'],
      requiredKeyParams: ['path'],
      itemIcon: 'file-text',
      titleParam: 'path',
    })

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
    assert.ok(sliced.contextHint?.includes('L6-L7'), 'proper-subset #L excerpt must carry contextHint')
    assert.ok(sliced.contextHint?.includes('builtin:notes.read'))
    assert.ok(sliced.contextHint?.includes('builtin:notes.grep'))
    assert.ok(sliced.contextHint?.includes('builtin:notes.edit'))
    assert.equal(sliced.totalBytes, Buffer.byteLength(sliced.content, 'utf-8'))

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
    assert.equal(capturedRead.title, 'Redis latency notes')
    assert.equal(parseNoteMarkdown(capturedRead.content, capturedRead.path).body, 'Redis caching reduces p99 latency by 60% when TTL is tuned carefully.', 'capture must drop the leading H1 duplicating the frontmatter title')
    assert.equal(capturedRead.content.includes('# Redis latency notes'), false)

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
    assert.equal(gitHistory.entries[1]!.subject, 'notes: init vault baseline')

    const olderRev = gitHistory.entries[1]!.rev
    const revRead = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'revision', {
      vault: 'handbook',
      path: 'service-handbook.md',
      rev: olderRev,
    })) as NoteRevisionResult
    assert.equal(revRead.content.includes('Second revision line.'), false)

    // 5) `rewrite_selection`: produces { proposedText } via host completeText without mutating disk
    rt.faux.setResponses([fauxAssistantMessage('Concise rewritten passage preserving facts.')])
    const beforeRewriteDisk = await readFile(path.join(defaultVaultDir, 'topics', 'cache-architecture.md'), 'utf-8')
    const rewritten = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'rewrite_selection', {
      text: 'This is a verbose paragraph with lots of extra filler words.',
      preset: 'concise',
      notePath: 'topics/cache-architecture.md',
    })) as RewriteSelectionResult
    assert.equal(rewritten.proposedText, 'Concise rewritten passage preserving facts.')
    const afterRewriteDisk = await readFile(path.join(defaultVaultDir, 'topics', 'cache-architecture.md'), 'utf-8')
    assert.equal(afterRewriteDisk, beforeRewriteDisk, 'rewrite_selection must NEVER modify disk')
  } finally {
    await rt.close()
    await cleanupDir(extVaultDir)
  }
})

// ---------------------------------------------------------------------------
// Phase 3: Cross-Node Remote Vaults, Agent Parity, Auto-Commit & AI-Native Flows
// ---------------------------------------------------------------------------

interface SimulatedRemoteNodeSpec {
  readonly nodeId: string
  readonly platform: string
  /** Optional virtual root prefix -> real host directory (e.g. `D:\\Docs` -> tempDir for Windows remote tests). */
  readonly pathMap?: ReadonlyArray<{ readonly virtualRoot: string; readonly backingDir: string }>
  online: boolean
}

function createSimulatedRemoteFabricFactory(specs: SimulatedRemoteNodeSpec[]) {
  const byId = new Map(specs.map((s) => [s.nodeId, s]))
  const nodeListeners = new Set<(nodeId: string, online: boolean) => void>()

  const translatePath = (nodeId: string, remotePath: string): string => {
    const spec = byId.get(nodeId)
    if (spec?.pathMap === undefined) return remotePath
    const normalizedInput = remotePath.replace(/\\/g, '/')
    for (const mapping of spec.pathMap) {
      const normalizedVirtual = mapping.virtualRoot.replace(/\\/g, '/').replace(/\/+$/, '')
      if (normalizedInput.toLowerCase() === normalizedVirtual.toLowerCase()) {
        return mapping.backingDir
      }
      if (normalizedInput.toLowerCase().startsWith(`${normalizedVirtual.toLowerCase()}/`)) {
        const rel = normalizedInput.slice(normalizedVirtual.length + 1)
        return path.join(mapping.backingDir, ...rel.split('/'))
      }
    }
    return remotePath
  }

  const makeMeta = (spec: SimulatedRemoteNodeSpec): NodeMetadata =>
    Object.freeze({
      nodeId: spec.nodeId,
      platform: spec.platform,
      hostname: `${spec.nodeId}.test`,
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
      upgradeSupport: Object.freeze({ check: false, upgrade: false }),
    })

  const factory = (opts: Parameters<typeof createEnvFabric>[0]): EnvFabric => {
    const base = createEnvFabric(opts)

    const assertRemoteOnline = (nodeId: string): SimulatedRemoteNodeSpec | undefined => {
      const spec = byId.get(nodeId)
      if (spec === undefined) return undefined
      if (!spec.online) {
        throw new HelmxError('node_offline', `Node '${nodeId}' is offline`, 409, { nodeId })
      }
      return spec
    }

    const withTargetLock = createTargetLock({
      nodePlatformOf: (nodeId: string) => {
        const spec = byId.get(nodeId)
        return spec !== undefined ? (spec.online ? spec.platform : undefined) : base.execution.nodePlatformOf(nodeId)
      },
    })

    const envForSim = (nodeId: string, cwd: string) => {
      assertRemoteOnline(nodeId)
      const spec = byId.get(nodeId)
      const localEnv = createLocalExecutionEnv({ cwd: translatePath(nodeId, cwd) })
      if (spec?.pathMap === undefined) return localEnv
      const toHost = (p: string): string => translatePath(nodeId, p)
      // Why: the node side canonicalises with realpath (long names, e.g. `C:\Users\runneradmin\...`) while
      // `os.tmpdir()` may be spelled with the Windows 8.3 short name (`C:\Users\RUNNER~1\...`), so compare
      // both sides canonically; only a path missing on this host falls back to plain separator normalisation.
      const comparablePath = (p: string): string => {
        const canonical = canonicalPathForCompare(p)
        return canonical ?? p.replace(/\\/g, '/').replace(/\/+$/, '')
      }
      const toVirtual = (hostPath: string): string => {
        const normHost = comparablePath(hostPath)
        for (const m of spec.pathMap!) {
          const normBacking = comparablePath(m.backingDir)
          if (normHost === normBacking) return m.virtualRoot
          if (normHost.startsWith(`${normBacking}/`)) {
            const rel = normHost.slice(normBacking.length + 1).replace(/\//g, '\\')
            return `${m.virtualRoot.replace(/[\\/]+$/, '')}\\${rel}`
          }
        }
        return hostPath
      }
      const singlePathMethods = new Set([
        'fileInfo',
        'readFile',
        'readTextFile',
        'readBinaryFile',
        'writeFile',
        'writeTextFile',
        'writeBinaryFile',
        'openBinary',
        'openBinaryReader',
        'writeBinary',
        'mkdir',
        'delete',
        'deleteFile',
        'listDir',
        'remove',
      ])
      return new Proxy(localEnv, {
        get(target, prop) {
          if (prop === 'canonicalPath') {
            return async (p: string, ctx: unknown) => {
              const res = await target.canonicalPath(toHost(p), ctx as never)
              return res.ok ? { ok: true as const, value: toVirtual(res.value) } : res
            }
          }
          if (typeof prop === 'string' && singlePathMethods.has(prop)) {
            const fn = Reflect.get(target, prop, target) as (...args: unknown[]) => unknown
            return (p: string, ...rest: unknown[]) => fn.call(target, toHost(p), ...rest)
          }
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }

    const scopedFsForSim = (target: ScopedFsTarget) => {
      if (!byId.has(target.nodeId)) {
        return base.execution.scopedFs(target)
      }
      const delegated = createScopedNodeFs(
        {
          isOnline: (nid) => byId.get(nid)?.online ?? false,
          nodePlatformOf: (nid) => {
            const s = byId.get(nid)
            return s?.online ? s.platform : undefined
          },
          envFor: (nid, cwd) => envForSim(nid, cwd),
          scanTree: async (nid, rp, scanOpts, signal) => {
            assertRemoteOnline(nid)
            return base.execution.scanTree('local', translatePath(nid, rp), scanOpts, signal)
          },
          withTargetLock,
        },
        { nodeId: target.nodeId, rootPath: target.rootPath },
      )
      return {
        nodeId: target.nodeId,
        rootPath: target.rootPath,
        canonicalRoot: (signal?: AbortSignal) => delegated.canonicalRoot(signal),
        stat: (rel: string, signal?: AbortSignal) => delegated.stat(rel, signal),
        readText: (rel: string, o?: Parameters<typeof delegated.readText>[1]) => delegated.readText(rel, o),
        writeTextCas: (rel: string, content: string, o?: Parameters<typeof delegated.writeTextCas>[2]) =>
          delegated.writeTextCas(rel, content, o),
        createExclusive: (rel: string, content: string, o?: Parameters<typeof delegated.createExclusive>[2]) =>
          delegated.createExclusive(rel, content, o),
        writeBinary: (rel: string, bytes: Uint8Array, o?: Parameters<typeof delegated.writeBinary>[2]) =>
          delegated.writeBinary(rel, bytes, o),
        openBinaryStream: (rel: string, o?: Parameters<typeof delegated.openBinaryStream>[1]) =>
          delegated.openBinaryStream(rel, o),
        removeFile: (rel: string, o?: Parameters<typeof delegated.removeFile>[1]) => delegated.removeFile(rel, o),
        listDir: (rel?: string, signal?: AbortSignal) => delegated.listDir(rel, signal),
        scanTree: (o?: Parameters<typeof delegated.scanTree>[0], signal?: AbortSignal) =>
          delegated.scanTree(o, signal),
      }
    }

    const readOnlyGitHistory = createReadOnlyGitHistory({
      isOnline: (nodeId) => {
        const spec = byId.get(nodeId)
        return spec !== undefined ? spec.online : base.execution.isOnline(nodeId)
      },
      nodePlatformOf: (nodeId) => {
        const spec = byId.get(nodeId)
        return spec !== undefined ? (spec.online ? spec.platform : undefined) : base.execution.nodePlatformOf(nodeId)
      },
      envFor: (nodeId, cwd) => (byId.has(nodeId) ? envForSim(nodeId, cwd) : base.execution.envFor(nodeId, cwd)),
      scopedFs: scopedFsForSim,
      withTargetLock,
    })

    const execution: EnvFabric['execution'] = {
      ...base.execution,
      isOnline(nodeId) {
        const spec = byId.get(nodeId)
        return spec !== undefined ? spec.online : base.execution.isOnline(nodeId)
      },
      nodePlatformOf(nodeId) {
        const spec = byId.get(nodeId)
        return spec !== undefined ? (spec.online ? spec.platform : undefined) : base.execution.nodePlatformOf(nodeId)
      },
      envFor(nodeId, cwd) {
        return byId.has(nodeId) ? envForSim(nodeId, cwd) : base.execution.envFor(nodeId, cwd)
      },
      withTargetLock,
      async scanTree(nodeId, rootPath, scanOpts, signal) {
        if (!byId.has(nodeId)) {
          return base.execution.scanTree(nodeId, rootPath, scanOpts, signal)
        }
        assertRemoteOnline(nodeId)
        return base.execution.scanTree('local', translatePath(nodeId, rootPath), scanOpts, signal)
      },
      scopedFs: scopedFsForSim,
      readOnlyGitHistory: {
        detectRepo: (nodeId, repoRoot, signal) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.detectRepo(nodeId, translatePath(nodeId, repoRoot), signal)
            : base.execution.readOnlyGitHistory.detectRepo(nodeId, repoRoot, signal),
        initRepo: (nodeId, repoRoot, signal) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.initRepo(nodeId, translatePath(nodeId, repoRoot), signal)
            : base.execution.readOnlyGitHistory.initRepo(nodeId, repoRoot, signal),
        commitPaths: (nodeId, repoRoot, relPaths, message, optsCommit) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.commitPaths(nodeId, translatePath(nodeId, repoRoot), relPaths, message, optsCommit)
            : base.execution.readOnlyGitHistory.commitPaths(nodeId, repoRoot, relPaths, message, optsCommit),
        listFileHistory: (nodeId, repoRoot, relPath, optsHist) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.listFileHistory(nodeId, translatePath(nodeId, repoRoot), relPath, optsHist)
            : base.execution.readOnlyGitHistory.listFileHistory(nodeId, repoRoot, relPath, optsHist),
        readFileRevision: (nodeId, repoRoot, relPath, rev, optsRev) =>
          byId.has(nodeId)
            ? readOnlyGitHistory.readFileRevision(nodeId, translatePath(nodeId, repoRoot), relPath, rev, optsRev)
            : base.execution.readOnlyGitHistory.readFileRevision(nodeId, repoRoot, relPath, rev, optsRev),
      },
    }

    const control: EnvFabric['control'] = {
      ...base.control,
      get(nodeId) {
        const spec = byId.get(nodeId)
        if (spec !== undefined) return spec.online ? makeMeta(spec) : undefined
        return base.control.get(nodeId)
      },
      list() {
        const onlineSims = [...byId.values()].filter((s) => s.online).map(makeMeta)
        return [...base.control.list(), ...onlineSims]
      },
      onNodeChanged(listener) {
        nodeListeners.add(listener)
        const unsubBase = base.control.onNodeChanged(listener)
        return () => {
          nodeListeners.delete(listener)
          unsubBase()
        }
      },
    }

    return {
      execution,
      control,
      debugBaseCount: () => base.debugBaseCount(),
      debugBases: () => base.debugBases(),
      dispose: () => base.dispose(),
    }
  }

  return {
    factory,
    setOnline(nodeId: string, online: boolean): void {
      const spec = byId.get(nodeId)
      if (spec === undefined || spec.online === online) return
      spec.online = online
      for (const listener of nodeListeners) {
        listener(nodeId, online)
      }
    },
  }
}

test('remote-node vaults: cross-node CRUD/CAS, streaming GET /assets, Git history, Windows remote path, overlap rules, offline 0ms 409 node_offline, FTS5 preservation, reconnect auto-sync, and non-blocking remote boot', TIMEOUT, async () => {
  const root = await makeTempDir('helmx-notes-remote-e2e-')
  const dataDir = path.join(root, 'data')
  const remotePosixVault = path.join(root, 'remote-posix-vault')
  const remoteWinVault = path.join(root, 'remote-win-vault')
  const sharedPathDir = path.join(root, 'shared-same-path')
  await mkdir(dataDir, { recursive: true })
  await mkdir(path.join(remotePosixVault, 'topics'), { recursive: true })
  await mkdir(path.join(remoteWinVault, 'specs'), { recursive: true })
  await mkdir(sharedPathDir, { recursive: true })
  await writeFile(
    path.join(remotePosixVault, 'topics', 'cluster.md'),
    '---\ntitle: "Remote Cluster Spec"\ntags: ["remote", "infra"]\n---\n\nCluster architecture on remote-box.\n',
    'utf-8',
  )
  await writeFile(
    path.join(remoteWinVault, 'specs', 'win-note.md'),
    '---\ntitle: "Windows Remote Note"\n---\n\nStored on D:\\Docs.\n',
    'utf-8',
  )

  const sim = createSimulatedRemoteFabricFactory([
    // Why: this simulated node reaches a real host directory through native (unmapped) paths, so it must
    // report the host's own platform. A native `C:\...` path fed to a "linux" node is not POSIX-shaped and
    // the same-node overlap check (posix rules) cannot see that `topics` is nested in the vault root.
    { nodeId: 'remote-box', platform: process.platform === 'win32' ? 'win32' : 'linux', online: true },
    {
      nodeId: 'win-box',
      platform: 'win32',
      online: true,
      pathMap: [{ virtualRoot: 'D:\\Docs', backingDir: remoteWinVault }],
    },
    { nodeId: 'offline-boot-box', platform: 'linux', online: false },
  ])
  const faux = fauxProvider()
  const kernel = await KernelRuntime.open({
    execution: sim.factory,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    autoResume: false,
  })
  const cred = kernel.processTokens.createProcessToken()
  try {
    await kernel.nodes.issueNodeToken('remote-box')
    await kernel.nodes.issueNodeToken('win-box')
    await kernel.nodes.issueNodeToken('offline-boot-box')
    await kernel.plugins.register(createNotesPlugin({ autoCommitDebounceMs: 50 }))
    await kernel.start()

    // 1) Mount remote POSIX vault + cross-OS Windows remote vault (`D:\Docs`)
    const remoteVault = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      nodeId: 'remote-box',
      path: remotePosixVault,
      id: 'remote-kb',
      label: 'Remote KB',
    })) as NotesVaultInfo
    assert.equal(remoteVault.id, 'remote-kb')
    assert.equal(remoteVault.nodeId, 'remote-box')
    assert.equal(remoteVault.online, true)
    assert.equal(remoteVault.exists, true)

    const winVault = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      nodeId: 'win-box',
      path: 'D:\\Docs',
      id: 'win-docs',
      label: 'Win Docs',
    })) as NotesVaultInfo
    assert.equal(winVault.nodeId, 'win-box')
    assert.equal(winVault.path, 'D:\\Docs')
    const winRead = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'win-docs',
      path: 'specs/win-note.md',
    })) as NoteReadResult
    assert.equal(winRead.title, 'Windows Remote Note')
    assert.equal(winRead.vault, 'win-docs')
    assert.equal(winRead.nodeId, 'win-box')
    assert.equal(winRead.target, 'screen:builtin:notes/library?vault=win-docs&path=specs%2Fwin-note.md')

    // 2) Same path on two DIFFERENT nodes is ALLOWED, while overlapping path on SAME nodeId is 409 notes_vault_overlap
    await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      nodeId: 'local',
      path: sharedPathDir,
      id: 'shared-local',
    })
    await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      nodeId: 'remote-box',
      path: sharedPathDir,
      id: 'shared-remote',
    })
    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
          nodeId: 'remote-box',
          path: path.join(remotePosixVault, 'topics'),
        }),
      'notes_vault_overlap',
      409,
    )

    // 3) Full remote CRUD + CAS conflict
    const remoteIndex = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {
      vault: 'remote-kb',
    })) as NotesIndexResult
    assert.ok(remoteIndex.notes.some((n) => n.path === 'topics/cluster.md'))
    assert.equal(remoteIndex.vault, 'remote-kb')
    assert.equal(remoteIndex.nodeId, 'remote-box')
    assert.equal(remoteIndex.target, 'screen:builtin:notes/library?vault=remote-kb')

    const created = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      vault: 'remote-kb',
      folder: 'topics',
      title: 'Remote Runbook',
      content: '# Remote Runbook\n\nInitial runbook.',
    })) as NoteReadResult
    const expectedRemoteTarget = `screen:builtin:notes/library?vault=remote-kb&path=${encodeURIComponent(created.path)}`
    assert.equal(created.vault, 'remote-kb')
    assert.equal(created.nodeId, 'remote-box')
    assert.equal(created.target, expectedRemoteTarget)
    assert.equal(parseNoteMarkdown(created.content, created.path).body, 'Initial runbook.', 'remote create must drop the leading H1 equal to the frontmatter title')
    const saved = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'remote-kb',
      path: created.path,
      content: `---\ntitle: "Remote Runbook"\n---\n\n# Remote Runbook\n\nStep 2.\n`,
      expectedSha256: created.sha256,
    })) as NoteSaveResult
    assert.equal(saved.vault, 'remote-kb')
    assert.equal(saved.nodeId, 'remote-box')
    assert.equal(saved.target, expectedRemoteTarget)
    assert.notEqual(saved.sha256, created.sha256)
    assert.equal(
      await readFile(path.join(remotePosixVault, created.path), 'utf-8'),
      saved.content,
      'remote save must persist exactly the returned normalized content',
    )
    assert.equal(saved.content, '---\ntitle: "Remote Runbook"\n---\n\nStep 2.\n', 'remote save must drop the duplicate H1 and keep the rest')
    const edited = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
      vault: 'remote-kb',
      path: created.path,
      append: 'Step 3.',
      expectedSha256: saved.sha256,
    })) as EditNoteResult
    assert.equal(edited.vault, 'remote-kb')
    assert.equal(edited.nodeId, 'remote-box')
    assert.equal(edited.target, expectedRemoteTarget)

    // Verify search & complete_notes return identical canonical target + nodeId for remote and default local vaults
    const remoteSearch = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: 'Remote Runbook',
      vault: 'remote-kb',
    })) as SearchNotesResult
    const matchedHit = remoteSearch.hits.find((h) => h.path === created.path)
    assert.ok(matchedHit !== undefined, 'search must find newly created remote note')
    assert.equal(matchedHit.vault, 'remote-kb')
    assert.equal(matchedHit.nodeId, 'remote-box')
    assert.equal(matchedHit.target, expectedRemoteTarget)

    const completed = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'complete_notes', {
      query: 'Remote Runbook',
    })) as { items: ComposerCompletionItem[] }
    const completedItem = completed.items.find((item) => item.reference?.target === expectedRemoteTarget)
    assert.ok(completedItem !== undefined, 'complete_notes reference.target must match action target verbatim')

    const localCreated = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      title: '本地速记',
      content: '默认库直链校验',
    })) as NoteReadResult
    assert.equal(localCreated.vault, NOTES_DEFAULT_VAULT_ID)
    assert.equal(localCreated.nodeId, 'local')
    assert.equal(
      localCreated.target,
      `screen:builtin:notes/library?path=${encodeURIComponent(localCreated.path)}`,
    )
    const localIndex = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {})) as NotesIndexResult
    assert.equal(localIndex.vault, NOTES_DEFAULT_VAULT_ID)
    assert.equal(localIndex.nodeId, 'local')
    assert.equal(localIndex.target, 'screen:builtin:notes/library')
    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
          vault: 'remote-kb',
          path: created.path,
          content: 'Stale write',
          expectedSha256: created.sha256,
        }),
      'conflict',
      409,
    )

    // 4) Remote streaming POST/GET /assets (ETag, 304, forced attachment on SVG)
    const hubHandler = createHubHandler({
      auth: {
        verifyToken: async (token: string) => token === cred.token,
        status: async () => ({ configured: true }),
        setup: async () => {
          throw new Error('unused')
        },
        login: async () => {
          throw new Error('unused')
        },
      },
      plugins: kernel.plugins,
      stash: kernel.stash,
    } as unknown as Parameters<typeof createHubHandler>[0])
    const authHeaders = { authorization: `Bearer ${cred.token}` }
    const routeBase = `http://localhost/api/plugins/${encodeURIComponent(NOTES_PLUGIN_ID)}/routes/assets`
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>', 'utf-8')
    const upRes = await hubHandler(
      new Request(`${routeBase}?vault=remote-kb&name=diagram.svg`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'image/svg+xml' },
        body: svgBytes,
      }),
    )
    assert.equal(upRes.status, 201)
    const uploaded = (await upRes.json()) as WriteVaultAssetResult
    assert.ok(uploaded.path.startsWith('assets/'))

    const getRes = await hubHandler(
      new Request(`${routeBase}?vault=remote-kb&path=${encodeURIComponent(uploaded.path)}`, { headers: authHeaders }),
    )
    assert.equal(getRes.status, 200)
    assert.ok(getRes.headers.get('content-disposition')?.startsWith('attachment;'), 'SVG must force attachment download')
    const etag = getRes.headers.get('etag')
    assert.ok(etag !== null && etag.length > 0)
    assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), svgBytes)

    const notModRes = await hubHandler(
      new Request(`${routeBase}?vault=remote-kb&path=${encodeURIComponent(uploaded.path)}`, {
        headers: { ...authHeaders, 'if-none-match': etag },
      }),
    )
    assert.equal(notModRes.status, 304)

    // 5) Remote Git history + init_git baseline + revision
    const initGit = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'init_git', {
      vault: 'remote-kb',
    })) as InitGitResult
    assert.equal(initGit.initialized, true)
    const hist = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'remote-kb',
      path: 'topics/cluster.md',
    })) as NoteHistoryResult
    assert.equal(hist.gitAvailable, true)
    assert.equal(hist.entries.length, 1)
    assert.equal(hist.entries[0]!.subject, 'notes: init vault baseline')
    const rev = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'revision', {
      vault: 'remote-kb',
      path: 'topics/cluster.md',
      rev: hist.entries[0]!.rev,
    })) as NoteRevisionResult
    assert.ok(rev.content.includes('Cluster architecture on remote-box.'))

    // 6) Remote @ context-resolver & FTS5 search
    const conv = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Remote Ref' })
    const resolver = kernel.plugins
      .consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
      .find((entry) => entry.pluginId === NOTES_PLUGIN_ID)!
    const convSummary = kernel.conversations.getConversation(conv.id)
    const resolvedOnline = await resolver.impl.resolve({
      reference: { provider: NOTES_PLUGIN_ID, id: 'remote-kb:topics/cluster.md', label: 'Remote Cluster Spec' },
      conversation: convSummary,
      maxBytes: 24_576,
    })
    assert.ok(resolvedOnline.content.includes('Cluster architecture on remote-box.'))

    // Index local note too so we can verify online vaults keep working while remote-box is offline
    await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      folder: 'topics',
      title: 'Local Cluster Anchor',
      content: 'Cluster architecture on local.',
    })
    const searchBeforeOffline = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: 'Cluster architecture',
    })) as SearchNotesResult
    assert.ok(searchBeforeOffline.hits.some((h) => h.vault === 'remote-kb'))
    assert.ok(searchBeforeOffline.hits.some((h) => h.vault === 'default'))

    // 7) Toggle remote-box OFFLINE: 0ms 409 node_offline on single-vault ops & @ resolver,
    //    complete_notes & search skip offline cleanly, FTS5 preserves rows until reconnect!
    sim.setOnline('remote-box', false)

    const vaultsOffline = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'vaults', {})) as NotesVaultsResult
    assert.equal(vaultsOffline.vaults.find((v) => v.id === 'remote-kb')?.online, false)

    const t0 = Date.now()
    await assertRejectsCode(
      () => kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { vault: 'remote-kb', path: 'topics/cluster.md' }),
      'node_offline',
      409,
    )
    assert.ok(Date.now() - t0 < 2_000, 'offline remote vault must fail fast in 0ms without waiting')
    await assertRejectsCode(
      () =>
        resolver.impl.resolve({
          reference: { provider: NOTES_PLUGIN_ID, id: 'remote-kb:topics/cluster.md', label: 'Remote Cluster Spec' },
          conversation: convSummary,
          maxBytes: 24_576,
        }),
      'node_offline',
      409,
    )
    const offlineAssetRes = await hubHandler(
      new Request(`${routeBase}?vault=remote-kb&path=${encodeURIComponent(uploaded.path)}`, { headers: authHeaders }),
    )
    assert.equal(offlineAssetRes.status, 409)

    // complete_notes skips offline remote-box without blocking default or win-docs!
    const completionOffline = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'complete_notes', {
      query: 'Cluster',
    })) as { items: ComposerCompletionItem[] }
    assert.ok(completionOffline.items.some((i) => i.label === 'Local Cluster Anchor'))
    assert.equal(completionOffline.items.some((i) => i.id.startsWith('remote-kb:')), false)

    // Single-vault search targeting offline remote-kb fails fast with 409 node_offline
    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
          vault: 'remote-kb',
          query: 'Cluster architecture',
        }),
      'node_offline',
      409,
    )

    // helmx.search (Omnibox) skips offline remote-box without blocking online vaults
    const searchProvider = kernel.plugins
      .consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
      .find((entry) => entry.pluginId === NOTES_PLUGIN_ID)!
    const omniboxOffline = await searchProvider.impl.search(
      { query: 'Cluster architecture', limit: 10 },
      new AbortController().signal,
    )
    assert.ok(omniboxOffline.some((item) => item.title === 'Local Cluster Anchor'))
    assert.equal(
      omniboxOffline.some((item) => item.target.includes('vault=remote-kb')),
      false,
      'Omnibox helmx.search must skip offline remote vaults',
    )

    // All-vaults FTS5 index preserves offline remote-kb rows (NEVER wiped when temporarily offline!)
    const ftsPreserved = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: 'Cluster architecture',
    })) as SearchNotesResult
    assert.ok(ftsPreserved.hits.some((h) => h.vault === 'default'))
    assert.ok(
      ftsPreserved.hits.some((h) => h.vault === 'remote-kb' && h.path === 'topics/cluster.md'),
      'FTS5 rows for temporarily offline remote vaults must be preserved (never wiped)',
    )

    // 8) Write a fresh file on remote-box while offline, then reconnect -> node.changed auto-syncs it!
    await writeFile(
      path.join(remotePosixVault, 'topics', 'reconnected.md'),
      '---\ntitle: "Reconnected Sync Note"\n---\n\nArrived after reconnect.\n',
      'utf-8',
    )
    sim.setOnline('remote-box', true)
    await waitFor(
      async () => {
        const omniboxOnline = await searchProvider.impl.search(
          { query: 'Reconnected Sync', limit: 10 },
          new AbortController().signal,
        )
        return omniboxOnline.some((item) => item.title === 'Reconnected Sync Note')
      },
      { timeoutMs: 5_000, intervalMs: 25, message: 'node.changed reconnect must auto-sync remote-box into FTS5 & Omnibox' },
    )

    // 9) Non-blocking startup when default notes profile points to an OFFLINE remote node!
    const notesProfile = (await kernel.profiles.get(NOTES_PROFILE_ID))!
    await kernel.profiles.save({ ...notesProfile, nodeId: 'offline-boot-box', cwd: '/srv/offline-notes' })
  } finally {
    cred.dispose()
    await kernel.close()
  }

  // Reopen runtime against same dataDir where notes profile points to offline-boot-box -> start() MUST NOT hang or throw!
  const kernelReboot = await KernelRuntime.open({
    execution: sim.factory,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    autoResume: false,
  })
  try {
    await kernelReboot.plugins.register(createNotesPlugin({ autoCommitDebounceMs: 50 }))
    const bootStart = Date.now()
    await kernelReboot.start()
    assert.ok(Date.now() - bootStart < 5_000, 'Hub boot must never block on offline remote default vault')
    await assertRejectsCode(
      () => kernelReboot.plugins.invokeAction(NOTES_PLUGIN_ID, 'index', {}),
      'node_offline',
      409,
    )
  } finally {
    await kernelReboot.close()
    await cleanupDir(root)
  }
})

test('agent parity & explicit Profile.restrictToCwd guard: unrestricted notes assistant mounts cross-node vaults while sandboxed profile blocks cross-node & out-of-cwd with 403 path_outside_workspace', TIMEOUT, async () => {
  const root = await makeTempDir('helmx-notes-parity-')
  const dataDir = path.join(root, 'data')
  const sandboxCwd = path.join(root, 'sandbox')
  const outsideLocalDir = path.join(root, 'outside-local')
  const remoteDir = path.join(root, 'remote-notes')
  await mkdir(dataDir, { recursive: true })
  await mkdir(path.join(sandboxCwd, 'inside-vault'), { recursive: true })
  await mkdir(outsideLocalDir, { recursive: true })
  await mkdir(remoteDir, { recursive: true })

  const sim = createSimulatedRemoteFabricFactory([{ nodeId: 'remote-dev', platform: 'linux', online: true }])
  const faux = fauxProvider()
  const kernel = await KernelRuntime.open({
    execution: sim.factory,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    autoResume: false,
  })
  try {
    await kernel.nodes.issueNodeToken('remote-dev')
    await kernel.plugins.register(createNotesPlugin())
    await kernel.start()

    // 1) Default bootstrapped `notes` profile has restrictToCwd unset -> full cross-dir & cross-node Agent parity!
    const notesConv = await kernel.conversations.createConversation({
      profileId: NOTES_PROFILE_ID,
      title: 'Notes Agent Parity',
    })
    const mountedLocal = (await kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'add_vault',
      { path: outsideLocalDir, id: 'outside-local' },
      { conversationId: notesConv.id },
    )) as NotesVaultInfo
    assert.equal(mountedLocal.id, 'outside-local')

    const mountedRemote = (await kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'add_vault',
      { nodeId: 'remote-dev', path: remoteDir, id: 'remote-dev-kb' },
      { conversationId: notesConv.id },
    )) as NotesVaultInfo
    assert.equal(mountedRemote.nodeId, 'remote-dev')

    // 2) Explicitly sandboxed profile (`restrictToCwd: true`) strictly enforces BOTH same-node AND path containment!
    await kernel.profiles.save({
      id: 'sandboxed-worker',
      name: 'Sandboxed Worker',
      nodeId: 'local',
      cwd: sandboxCwd,
      restrictToCwd: true,
    })
    const sandboxConv = await kernel.conversations.createConversation({
      profileId: 'sandboxed-worker',
      nodeId: 'local',
      cwd: sandboxCwd,
    })

    // Cross-node add_vault blocked with 403 path_outside_workspace
    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(
          NOTES_PLUGIN_ID,
          'add_vault',
          { nodeId: 'remote-dev', path: remoteDir, id: 'blocked-remote' },
          { conversationId: sandboxConv.id },
        ),
      'path_outside_workspace',
      403,
    )
    // Out-of-cwd local add_vault blocked with 403 path_outside_workspace
    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(
          NOTES_PLUGIN_ID,
          'add_vault',
          { path: root, id: 'blocked-parent' },
          { conversationId: sandboxConv.id },
        ),
      'path_outside_workspace',
      403,
    )
    // Inside-cwd same-node add_vault succeeds
    const allowedInside = (await kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'add_vault',
      { path: path.join(sandboxCwd, 'inside-vault'), id: 'allowed-inside' },
      { conversationId: sandboxConv.id },
    )) as NotesVaultInfo
    assert.equal(allowedInside.id, 'allowed-inside')
  } finally {
    await kernel.close()
    await cleanupDir(root)
  }
})

test('vault-level .md-only autoCommit: default always on, external opt-in/off/cancel/unlink, parent-repo guard, update_vault validation, and history metadata', TIMEOUT, async () => {
  const extVaultDir = await makeTempDir('helmx-notes-autocommit-ext-')
  const extVault2Dir = await makeTempDir('helmx-notes-autocommit-ext2-')
  const parentRepoRoot = await makeTempDir('helmx-notes-autocommit-parent-')
  const nestedVaultDir = path.join(parentRepoRoot, 'nested-notes')
  const rt = await openMinimalRuntime([createNotesPlugin({ autoCommitDebounceMs: 60 })], {
    prefix: 'helmx-notes-autocommit-',
  })
  const cred = rt.kernel.processTokens.createProcessToken()
  try {
    const defaultVaultDir = path.join(rt.dataDir, 'notes')
    const manifest = rt.kernel.plugins.getManifest(NOTES_PLUGIN_ID)
    assert.deepEqual(
      manifest.configFields?.map((f) => f.key),
      ['vaultDir'],
      'plugin-level autoCommit config field must be removed',
    )

    const initialVaults = (await rt.kernel.plugins.invokeAction(
      NOTES_PLUGIN_ID,
      'vaults',
      {},
    )) as { vaults: NotesVaultInfo[] }
    assert.equal(initialVaults.vaults[0]?.id, 'default')
    assert.equal(initialVaults.vaults[0]?.autoCommit, true)

    // 1) Default vault fresh bootstrap auto-initializes Git; creating a .md note auto-commits after debounce
    const note = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      folder: 'topics',
      title: 'Auto Commit Note',
      content: 'First version.',
    })) as NoteReadResult

    await waitFor(
      async () => {
        const h = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
          path: note.path,
        })) as NoteHistoryResult
        return h.gitAvailable && h.isOwnRepo && h.autoCommit && h.entries.length >= 1
      },
      { timeoutMs: 5_000, intervalMs: 30, message: 'default vault .md write must auto-commit after debounce' },
    )

    // 2) Uploading an asset under assets/ MUST NEVER be auto-committed
    const hubHandler = createHubHandler({
      auth: {
        verifyToken: async (token: string) => token === cred.token,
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
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const upRes = await hubHandler(
      new Request(`${routeBase}?name=shot.png`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cred.token}`, 'content-type': 'image/png' },
        body: pngBytes,
      }),
    )
    assert.equal(upRes.status, 201)
    const uploaded = (await upRes.json()) as WriteVaultAssetResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      path: note.path,
      content: `${note.content}\nSecond version referencing ![](${uploaded.path}).\n`,
      expectedSha256: note.sha256,
    })
    await waitFor(
      async () => {
        const h = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
          path: note.path,
        })) as NoteHistoryResult
        return h.entries.length >= 2
      },
      { timeoutMs: 5_000, intervalMs: 30, message: 'second .md edit must auto-commit' },
    )
    const trackedFiles = (await execFileAsync('git', ['ls-files'], { cwd: defaultVaultDir })).stdout
    assert.equal(trackedFiles.includes(uploaded.path), false, 'assets/ binary MUST NEVER be committed by autoCommit')

    // 3) External vault defaults to autoCommit: false; init_git does not flip it on
    await writeFile(path.join(extVaultDir, 'ext.md'), '# External\n', 'utf-8')
    const addedExt = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: extVaultDir,
      id: 'ext-git',
      label: 'External Git',
    })) as NotesVaultInfo
    assert.equal(addedExt.autoCommit, false)

    const preInitHist = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'ext-git',
      path: 'ext.md',
    })) as NoteHistoryResult
    assert.equal(preInitHist.gitAvailable, false)
    assert.equal(preInitHist.isOwnRepo, false)
    assert.equal(preInitHist.autoCommit, false)

    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'init_git', { vault: 'ext-git' })
    const extRead = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'ext-git',
      path: 'ext.md',
    })) as NoteReadResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'ext-git',
      path: 'ext.md',
      content: '# External Updated While Off\n',
      expectedSha256: extRead.sha256,
    })
    await new Promise((r) => setTimeout(r, 150))
    const extHistOff = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'ext-git',
      path: 'ext.md',
    })) as NoteHistoryResult
    assert.equal(extHistOff.gitAvailable, true)
    assert.equal(extHistOff.isOwnRepo, true)
    assert.equal(extHistOff.autoCommit, false)
    assert.equal(extHistOff.entries.length, 1, 'external vault with autoCommit=false must not auto-commit beyond baseline')

    // 4) update_vault validation: missing both label & autoCommit or targeting default rejects with 400
    await assert.rejects(
      () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'update_vault', { id: 'ext-git' }),
      (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
    )
    await assert.rejects(
      () =>
        rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'update_vault', {
          id: 'default',
          autoCommit: false,
        }),
      (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
    )

    // 5) Enabling autoCommit on external vault preserves label and commits subsequent Notes writes (ignoring external-editor files)
    const enabledExt = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'update_vault', {
      id: 'ext-git',
      autoCommit: true,
    })) as NotesVaultInfo
    assert.equal(enabledExt.label, 'External Git')
    assert.equal(enabledExt.autoCommit, true)

    await writeFile(path.join(extVaultDir, 'external-editor.md'), '# Untracked External Editor File\n', 'utf-8')
    const extRead2 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'ext-git',
      path: 'ext.md',
    })) as NoteReadResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'ext-git',
      path: 'ext.md',
      content: '# External Updated While On\n',
      expectedSha256: extRead2.sha256,
    })
    await waitFor(
      async () => {
        const h = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
          vault: 'ext-git',
          path: 'ext.md',
        })) as NoteHistoryResult
        return h.autoCommit && h.entries.length >= 2
      },
      { timeoutMs: 5_000, intervalMs: 30, message: 'enabled external vault must auto-commit .md writes' },
    )
    const extTracked = (await execFileAsync('git', ['ls-files'], { cwd: extVaultDir })).stdout
    assert.equal(
      extTracked.includes('external-editor.md'),
      false,
      'external-editor .md files must never be committed by Notes auto-commit',
    )

    // 6) Disabling autoCommit immediately cancels pending debounced commit and stops future auto-commits
    const extRead3 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'ext-git',
      path: 'ext.md',
    })) as NoteReadResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'ext-git',
      path: 'ext.md',
      content: '# External Pending Then Cancelled\n',
      expectedSha256: extRead3.sha256,
    })
    const disabledExt = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'update_vault', {
      id: 'ext-git',
      autoCommit: false,
    })) as NotesVaultInfo
    assert.equal(disabledExt.autoCommit, false)
    await new Promise((r) => setTimeout(r, 150))
    const extHistCancelled = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'ext-git',
      path: 'ext.md',
    })) as NoteHistoryResult
    assert.equal(extHistCancelled.entries.length, 2, 'disabling autoCommit must cancel pending debounced commit')

    // 7) add_vault with autoCommit: true + remove_vault cancels pending debounced commit cleanly
    await writeFile(path.join(extVault2Dir, 'two.md'), '# Two\n', 'utf-8')
    const addedExt2 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: extVault2Dir,
      id: 'ext-git-2',
      autoCommit: true,
    })) as NotesVaultInfo
    assert.equal(addedExt2.autoCommit, true)
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'init_git', { vault: 'ext-git-2' })
    const ext2Read = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'ext-git-2',
      path: 'two.md',
    })) as NoteReadResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'ext-git-2',
      path: 'two.md',
      content: '# Two Pending Before Unlink\n',
      expectedSha256: ext2Read.sha256,
    })
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'remove_vault', { id: 'ext-git-2' })
    await new Promise((r) => setTimeout(r, 150))
    const ext2Log = (await execFileAsync('git', ['rev-list', '--count', 'HEAD'], { cwd: extVault2Dir })).stdout.trim()
    assert.equal(ext2Log, '1', 'remove_vault must cancel pending debounced commit')

    // 8) Vault inside a parent Git repo reports isOwnRepo: false and never auto-commits even when autoCommit: true
    await execFileAsync('git', ['init'], { cwd: parentRepoRoot })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: parentRepoRoot })
    await execFileAsync('git', ['config', 'user.name', 'Tester'], { cwd: parentRepoRoot })
    await mkdir(nestedVaultDir, { recursive: true })
    await writeFile(path.join(nestedVaultDir, 'nested.md'), '# Nested\n', 'utf-8')
    await execFileAsync('git', ['add', 'nested-notes/nested.md'], { cwd: parentRepoRoot })
    await execFileAsync('git', ['commit', '-m', 'parent init'], { cwd: parentRepoRoot })

    const addedNested = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: nestedVaultDir,
      id: 'nested-git',
      autoCommit: true,
    })) as NotesVaultInfo
    assert.equal(addedNested.autoCommit, true)
    const nestedRead = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      vault: 'nested-git',
      path: 'nested.md',
    })) as NoteReadResult
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', {
      vault: 'nested-git',
      path: 'nested.md',
      content: '# Nested Updated\n',
      expectedSha256: nestedRead.sha256,
    })
    await new Promise((r) => setTimeout(r, 150))
    const nestedHist = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'history', {
      vault: 'nested-git',
      path: 'nested.md',
    })) as NoteHistoryResult
    assert.equal(nestedHist.gitAvailable, true)
    assert.equal(nestedHist.isOwnRepo, false)
    assert.equal(nestedHist.autoCommit, true)
    assert.equal(nestedHist.entries.length, 1, 'vault inside parent Git repo must never auto-commit')
  } finally {
    cred.dispose()
    await rt.close()
    await cleanupDir(extVaultDir)
    await cleanupDir(extVault2Dir)
    await cleanupDir(parentRepoRoot)
  }
})

test('AI-native capture_conversation & rewrite_selection: explicit 409 model_not_configured without silent fallback', TIMEOUT, async () => {
  // Explicit 409 model_not_configured when NO model is configured (no silent deterministic fallback!)
  const noModelDir = await makeTempDir('helmx-notes-no-model-')
  let seededConvId = 0
  // First seed a real conversation turn, then reopen with zero providers/models.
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
  try {
    await noModelKernel.plugins.register(createNotesPlugin())
    await noModelKernel.start()
    await assertRejectsCode(
      () => noModelKernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'capture_conversation', { conversationId: seededConvId }),
      'model_not_configured',
      409,
    )
    await assertRejectsCode(
      () => noModelKernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'rewrite_selection', { text: 'hello', preset: 'concise' }),
      'model_not_configured',
      409,
    )
  } finally {
    await noModelKernel.close()
    await cleanupDir(noModelDir)
  }
})

test('builtin:notes.read pagination, verbatim roundtrip invariant, empty file, out-of-range, and validation', TIMEOUT, async () => {
  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-read-page-' })
  try {
    const vaultDir = path.join(rt.dataDir, 'notes')
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })

    // 1) Verbatim BOM + CRLF + trailing newline preserved when offset & limit omitted
    const rawCrlf = '\uFEFF---\r\ntitle: "CRLF Note"\r\ntags: ["crlf"]\r\n---\r\n\r\nLine 6\r\nLine 7\r\nLine 8\r\n'
    await writeFile(path.join(vaultDir, 'topics', 'crlf.md'), rawCrlf, 'utf-8')
    await writeFile(path.join(vaultDir, 'topics', 'empty.md'), '', 'utf-8')

    const full = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/crlf.md',
    })) as NoteReadResult
    assert.equal(full.content, rawCrlf, 'full read without offset/limit must preserve BOM, CRLF, and trailing newline byte-for-byte')
    assert.equal('body' in full, false)
    assert.equal('rawRecord' in full, false)
    assert.equal(full.totalLines, 8)
    assert.equal(full.startLine, 1)
    assert.equal(full.endLine, 8)
    assert.equal(full.hasMore, false)

    // 2) Empty file -> totalLines: 0, startLine: 0, endLine: 0, hasMore: false
    const emptyFull = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/empty.md',
    })) as NoteReadResult
    assert.equal(emptyFull.content, '')
    assert.equal(emptyFull.totalLines, 0)
    assert.equal(emptyFull.startLine, 0)
    assert.equal(emptyFull.endLine, 0)
    assert.equal(emptyFull.hasMore, false)

    // 3) 1-based pagination slices raw lines (including frontmatter) while keeping full-file metadata
    const page1 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/crlf.md',
      offset: 1,
      limit: 5,
    })) as NoteReadResult
    assert.equal(page1.startLine, 1)
    assert.equal(page1.endLine, 5)
    assert.equal(page1.totalLines, 8)
    assert.equal(page1.hasMore, true)
    assert.equal(page1.title, 'CRLF Note')
    assert.deepEqual(page1.tags, ['crlf'])
    assert.equal(page1.size, full.size)
    assert.equal(page1.sha256, full.sha256)

    const page2 = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/crlf.md',
      offset: 6,
      limit: 5,
    })) as NoteReadResult
    assert.equal(page2.content, 'Line 6\nLine 7\nLine 8')
    assert.equal(page2.startLine, 6)
    assert.equal(page2.endLine, 8)
    assert.equal(page2.totalLines, 8)
    assert.equal(page2.hasMore, false)

    const limitOnly = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/crlf.md',
      limit: 2,
    })) as NoteReadResult
    assert.equal(limitOnly.startLine, 1)
    assert.equal(limitOnly.endLine, 2)
    assert.equal(limitOnly.hasMore, true)

    const offsetOnly = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/crlf.md',
      offset: 7,
    })) as NoteReadResult
    assert.equal(offsetOnly.content, 'Line 7\nLine 8')
    assert.equal(offsetOnly.startLine, 7)
    assert.equal(offsetOnly.endLine, 8)
    assert.equal(offsetOnly.hasMore, false)

    // 4) offset > totalLines -> empty content, 0/0, hasMore: false
    const pastEnd = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/crlf.md',
      offset: 50,
      limit: 10,
    })) as NoteReadResult
    assert.equal(pastEnd.content, '')
    assert.equal(pastEnd.totalLines, 8)
    assert.equal(pastEnd.startLine, 0)
    assert.equal(pastEnd.endLine, 0)
    assert.equal(pastEnd.hasMore, false)

    // 5) Invalid offset / limit rejected with 400 validation_error
    for (const bad of [
      { path: 'topics/crlf.md', offset: 0 },
      { path: 'topics/crlf.md', offset: -2 },
      { path: 'topics/crlf.md', offset: 1.5 },
      { path: 'topics/crlf.md', limit: 0 },
      { path: 'topics/crlf.md', limit: -1 },
      { path: 'topics/crlf.md', limit: 2.3 },
    ]) {
      await assertRejectsCode(
        () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', bad),
        'validation_error',
        400,
      )
    }
  } finally {
    await rt.close()
  }
})

test('@ note context references: line-aligned truncation, bounded H1-H3 remaining outline, short note no comment, honest #L contextHint, and oversized #L truncation', TIMEOUT, async () => {
  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-ctx-opt-' })
  const capturedPrompts: string[] = []
  rt.faux.setResponses([
    (ctx) => {
      const messages = ctx.messages as Array<{ role?: string; content?: unknown }>
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role !== 'user') continue
        const c = messages[i]!.content
        capturedPrompts.push(
          typeof c === 'string'
            ? c
            : Array.isArray(c)
              ? (c as Array<{ type?: string; text?: string }>).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('')
              : '',
        )
        break
      }
      return fauxAssistantMessage('ok')
    },
    (ctx) => {
      const messages = ctx.messages as Array<{ role?: string; content?: unknown }>
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role !== 'user') continue
        const c = messages[i]!.content
        capturedPrompts.push(
          typeof c === 'string'
            ? c
            : Array.isArray(c)
              ? (c as Array<{ type?: string; text?: string }>).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('')
              : '',
        )
        break
      }
      return fauxAssistantMessage('ok')
    },
  ])

  try {
    const vaultDir = path.join(rt.dataDir, 'notes')
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })

    // Build a long note (> 24 KiB) with frontmatter, fenced code blocks containing fake `#` headings, and > 12 remaining H1-H3 headings
    const longLines: string[] = [
      '---',
      'title: "Long Architecture Spec"',
      'tags: ["arch"]',
      '---',
      '',
      '# Intro Section',
    ]
    for (let i = 1; i <= 320; i += 1) {
      longLines.push(`Paragraph line ${String(i).padStart(3, '0')}: ${'alpha-beta-gamma-delta '.repeat(4)}END_${i}`)
    }
    longLines.push('```bash')
    longLines.push('# Fake bash heading inside backtick fence')
    longLines.push('## Fake H2 inside backtick fence')
    longLines.push('```')
    longLines.push('~~~md')
    longLines.push('### Fake H3 inside tilde fence')
    longLines.push('~~~')
    longLines.push('#### Ignored H4 Heading')
    for (let s = 1; s <= 15; s += 1) {
      const level = s % 3 === 1 ? '#' : s % 3 === 2 ? '##' : '###'
      longLines.push(`${level} Section ${s} 主题`)
      longLines.push(`Body of section ${s}.`)
    }
    const longContent = `${longLines.join('\n')}\n`
    await writeFile(path.join(vaultDir, 'topics', 'long.md'), longContent, 'utf-8')

    const shortContent = '---\ntitle: "Short Note"\n---\n\nLine 5 A\nLine 6 B\nLine 7 C\n'
    await writeFile(path.join(vaultDir, 'topics', 'short.md'), shortContent, 'utf-8')

    // Single gigantic line (> maxBytes) to verify UTF-8 codepoint-safe partial line fallback
    const giantLineContent = `${'汉'.repeat(3000)}\nSecond line\n`
    await writeFile(path.join(vaultDir, 'topics', 'giant-line.md'), giantLineContent, 'utf-8')

    // Pure heading extractor unit checks
    const extracted = extractRawMarkdownHeadings(longContent, { minLevel: 1, maxLevel: 3 })
    assert.ok(!extracted.some((h) => h.text.includes('Fake')), 'fenced code block headings must be ignored')
    assert.ok(!extracted.some((h) => h.text.includes('Ignored H4')), 'H4 headings must be excluded from H1-H3 outline')
    assert.equal(extracted[0]!.line, 6, '1-based line number must include YAML frontmatter')
    const outlineStr = formatRemainingSectionsOutline(extracted, 200)
    assert.ok(outlineStr.startsWith('Remaining sections: '))
    assert.ok(outlineStr.includes('(+'), 'more than 12 remaining headings must emit (+N more)')
    assert.ok(Buffer.byteLength(outlineStr, 'utf-8') <= 512, 'remaining outline must stay <= 512 UTF-8 bytes')

    const resolver = rt.kernel.plugins
      .consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
      .find((entry) => entry.pluginId === NOTES_PLUGIN_ID)!.impl

    const conv = await rt.kernel.conversations.createConversation({ profileId: 'assistant', title: 'ctx-test' })
    const convSummary = rt.kernel.conversations.getConversation(conv.id)

    // 1) End-to-end turn with short whole note + #L excerpt + long whole note
    await rt.kernel.conversations.submitInput(conv.id, 'inspect all three', {
      origin: 'human',
      references: [
        { provider: NOTES_PLUGIN_ID, id: 'topics/short.md', label: 'Short Note' },
        { provider: NOTES_PLUGIN_ID, id: 'topics/short.md#L5-L6', label: 'Short Excerpt' },
        { provider: NOTES_PLUGIN_ID, id: 'topics/long.md', label: 'Long Spec' },
      ],
    })
    await rt.kernel.conversations.waitForIdle(conv.id)

    const prompt1 = capturedPrompts[0]!
    // Short whole note: truncated="false" and NO extra XML comment
    const shortBlock = prompt1.match(/<context_reference[^>]*id="topics\/short\.md"[^>]*>([\s\S]*?)<\/context_reference>/)
    assert.ok(shortBlock !== null)
    assert.ok(shortBlock[0]!.includes('truncated="false"'))
    assert.ok(!shortBlock[1]!.includes('<!--'), 'short whole note must emit no extra comment')

    // #L5-L6 proper-subset excerpt: truncated="false" + neutral contextHint comment
    const excerptBlock = prompt1.match(/<context_reference[^>]*id="topics\/short\.md#L5-L6"[^>]*>([\s\S]*?)<\/context_reference>/)
    assert.ok(excerptBlock !== null)
    assert.ok(excerptBlock[0]!.includes('truncated="false"'), '#L excerpt must NOT masquerade as truncated="true"')
    assert.ok(excerptBlock[1]!.includes('<!-- Excerpt L5-L6 of 7 lines from topics/short.md.'))
    assert.ok(excerptBlock[1]!.includes('builtin:notes.read'))
    assert.ok(excerptBlock[1]!.includes('builtin:notes.grep'))
    assert.ok(excerptBlock[1]!.includes('builtin:notes.edit'))

    // Long note: truncated="true", line-aligned (last injected line ends cleanly with END_k), exact continuation offset, bounded Remaining sections
    const longBlock = prompt1.match(/<context_reference[^>]*id="topics\/long\.md"[^>]*>([\s\S]*?)<\/context_reference>/)
    assert.ok(longBlock !== null)
    assert.ok(longBlock[0]!.includes('truncated="true"'))
    const hintMatch = longBlock[1]!.match(/<!-- ([\s\S]*?) -->/)
    assert.ok(hintMatch !== null)
    const hintText = hintMatch[1]!
    const rangeMatch = hintText.match(/Injected lines 1-(\d+) of (\d+)\./)
    assert.ok(rangeMatch !== null, `expected Injected lines 1-N of M in hint: ${hintText}`)
    const injectedEnd = Number(rangeMatch[1])
    const reportedTotal = Number(rangeMatch[2])
    assert.equal(reportedTotal, longLines.length)
    assert.ok(hintText.includes(`"offset":${injectedEnd + 1}`), 'continuation offset must be endLine + 1')
    assert.ok(hintText.includes('Remaining sections: '))
    assert.ok(!hintText.includes('Fake bash heading'), 'outline must skip fenced code blocks')
    assert.ok(!hintText.includes('Ignored H4'), 'outline must skip H4')

    // Verify zero half-line loss: last injected line is complete and notes.read(offset: endLine + 1) starts at the exact next line!
    const contentBeforeComment = longBlock[1]!.replace(/^\n/, '').split('\n<!-- ')[0]!
    const injectedLines = contentBeforeComment.split('\n')
    assert.equal(injectedLines.length, injectedEnd)
    assert.equal(injectedLines[injectedLines.length - 1], longLines[injectedEnd - 1])
    const resumed = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', {
      path: 'topics/long.md',
      offset: injectedEnd + 1,
      limit: 1,
    })) as NoteReadResult
    assert.equal(resumed.content, longLines[injectedEnd])

    // 2) Full-range #L1-L7 on 7-line note -> truncated="false", NO contextHint needed
    const fullRange = await resolver.resolve({
      reference: { provider: NOTES_PLUGIN_ID, id: 'topics/short.md#L1-L7', label: 'All Lines' },
      conversation: convSummary,
      maxBytes: 24_576,
    })
    assert.equal(fullRange.contextHint, undefined, 'full-file #L range should not emit redundant contextHint')

    // 3) Extreme single-line overflow -> UTF-8 safe cut and offset: 1
    const giantResolved = await resolver.resolve({
      reference: { provider: NOTES_PLUGIN_ID, id: 'topics/giant-line.md', label: 'Giant Line' },
      conversation: convSummary,
      maxBytes: 100,
    })
    assert.ok(Buffer.byteLength(giantResolved.content, 'utf-8') <= 100)
    assert.ok(!giantResolved.content.includes('\uFFFD'))
    assert.ok(giantResolved.readMoreHint?.includes('"offset":1'))

    // 4) Oversized #L excerpt exceeding maxBytes -> line-aligned truncation + truncated="true"
    const oversizedExcerpt = await resolver.resolve({
      reference: { provider: NOTES_PLUGIN_ID, id: 'topics/long.md#L10-L200', label: 'Long Excerpt' },
      conversation: convSummary,
      maxBytes: 1024,
    })
    assert.ok(Buffer.byteLength(oversizedExcerpt.content, 'utf-8') <= 1024)
    assert.ok((oversizedExcerpt.totalBytes ?? 0) > Buffer.byteLength(oversizedExcerpt.content, 'utf-8'))
    assert.ok(oversizedExcerpt.readMoreHint?.includes('excerpt L10-L200'))
    assert.equal(oversizedExcerpt.contextHint, undefined)
    const excerptLines = oversizedExcerpt.content.split('\n')
    assert.equal(excerptLines[0], longLines[9])
    assert.equal(excerptLines[excerptLines.length - 1], longLines[9 + excerptLines.length - 1])
    assert.ok(oversizedExcerpt.readMoreHint?.includes(`"offset":${10 + excerptLines.length}`))
  } finally {
    await rt.close()
  }
})

test('builtin:notes.grep: literal single/multi-keyword search, case sensitivity, 1-based frontmatter line numbers, context lines, redaction, caps, and validation', TIMEOUT, async () => {
  const rt = await openMinimalRuntime([createNotesPlugin()], { prefix: 'helmx-notes-grep-' })
  try {
    const secret = 'sk-notes-grep-secret-999'
    rt.kernel.stash.addRedaction(secret)
    const vaultDir = path.join(rt.dataDir, 'notes')
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })

    const veryLongLine = `prefix-keyword ${'x'.repeat(650)} tail`
    const noteLines = [
      '---',
      'title: "Grep Target"',
      'tags: ["search"]',
      '---',
      '',
      'Alpha line one',
      'Regex chars [a-z]+.*($foo) literally here',
      `Line with secret ${secret} and marker`,
      'BETA line uppercase',
      veryLongLine,
      'Closing line',
    ]
    await writeFile(path.join(vaultDir, 'topics', 'grep-target.md'), `${noteLines.join('\n')}\n`, 'utf-8')

    // 1) Default case-insensitive literal search with context lines & 1-based line numbers including frontmatter
    const singleHit = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/grep-target.md',
      query: 'beta',
    })) as GrepNoteResult
    assert.equal(singleHit.path, 'topics/grep-target.md')
    assert.equal(singleHit.totalLines, 11)
    assert.equal(singleHit.truncated, false)
    assert.equal(singleHit.matches.length, 1)
    assert.equal(singleHit.matches[0]!.line, 9)
    assert.equal(singleHit.matches[0]!.text, 'BETA line uppercase')
    assert.equal(singleHit.matches[0]!.before?.length, 2)
    assert.ok(!singleHit.matches[0]!.before![1]!.includes(secret), 'before context must redact registered secrets')
    assert.equal(singleHit.matches[0]!.after?.length, 2)
    assert.ok(singleHit.matches[0]!.after![0]!.length <= 500 && singleHit.matches[0]!.after![0]!.endsWith('...'))

    // 2) Case-sensitive search (`ignoreCase: false`)
    const caseSensitiveMiss = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/grep-target.md',
      query: 'beta',
      ignoreCase: false,
    })) as GrepNoteResult
    assert.equal(caseSensitiveMiss.matches.length, 0)

    // 3) Literal regex metacharacters matched without RegExp + multi-keyword OR (`queries`)
    const multiHit = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/grep-target.md',
      queries: ['[a-z]+.*($foo)', 'prefix-keyword'],
      contextLines: 0,
    })) as GrepNoteResult
    assert.deepEqual(
      multiHit.matches.map((m) => m.line),
      [7, 10],
    )
    assert.equal(multiHit.matches[0]!.before, undefined)
    assert.equal(multiHit.matches[0]!.after, undefined)
    assert.ok(multiHit.matches[1]!.text.length <= 500 && multiHit.matches[1]!.text.endsWith('...'))

    // 4) Secret query returns empty hits (never leaks secret presence) & matching line redacts secret
    const secretQuery = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/grep-target.md',
      query: secret,
    })) as GrepNoteResult
    assert.deepEqual(secretQuery.matches, [])

    const markerHit = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/grep-target.md',
      query: 'marker',
      contextLines: 0,
    })) as GrepNoteResult
    assert.equal(markerHit.matches.length, 1)
    assert.equal(markerHit.matches[0]!.line, 8)
    assert.equal(markerHit.matches[0]!.text.includes(secret), false)
    assert.ok(markerHit.matches[0]!.text.includes('[REDACTED]'))

    // 5) maxMatches truncation AND 32 KiB output byte cap truncation
    const manyLines = Array.from({ length: 120 }, (_, i) => `hit-${i + 1} ${'z'.repeat(420)}`).join('\n')
    await writeFile(path.join(vaultDir, 'topics', 'many.md'), `${manyLines}\n`, 'utf-8')

    const byCount = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/many.md',
      query: 'hit-',
      contextLines: 0,
      maxMatches: 5,
    })) as GrepNoteResult
    assert.equal(byCount.matches.length, 5)
    assert.equal(byCount.truncated, true)

    const byBytes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', {
      path: 'topics/many.md',
      query: 'hit-',
      contextLines: 2,
      maxMatches: 100,
    })) as GrepNoteResult
    assert.equal(byBytes.truncated, true)
    assert.ok(byBytes.matches.length < 100)
    assert.ok(Buffer.byteLength(JSON.stringify(byBytes.matches), 'utf-8') <= 32 * 1024)

    // 6) Validation errors: mutually exclusive query/queries, empty, out-of-range, illegal path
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
      await assertRejectsCode(
        () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'grep', bad),
        'validation_error',
        400,
      )
    }
  } finally {
    await rt.close()
  }
})

test('builtin:notes.edit: single/batch atomic replace, 0/multi-hit line diagnostics, 3-segment raw-record append, BOM/CRLF preservation, CAS retry, pipeline, and Plan Mode guard', TIMEOUT, async () => {
  const rt = await openMinimalRuntime([createNotesPlugin(), createPlanPlugin()], { prefix: 'helmx-notes-edit-' })
  try {
    const secret = 'sk-notes-edit-secret-777'
    rt.kernel.stash.addRedaction(secret)
    const vaultDir = path.join(rt.dataDir, 'notes')
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })

    // 1) BOM + CRLF preservation + single replacement + compact return (no content) + meta.rev + FTS5 update
    const crlfPath = path.join(vaultDir, 'topics', 'editable.md')
    const initialCrlf = '\uFEFF---\r\ntitle: "Editable"\r\ntags: ["doc"]\r\n---\r\n\r\nFirst line.\r\nUnique target line.\r\nRepeated token.\r\nMiddle.\r\nRepeated token.\r\n'
    await writeFile(crlfPath, initialCrlf, 'utf-8')
    const revBefore = (rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc).rev

    const singleRes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
      path: 'topics/editable.md',
      oldText: 'Unique target line.',
      newText: `Updated line with ${secret} and uniquefuzzytoken.`,
    })) as EditNoteResult
    assert.equal('content' in singleRes, false, 'notes.edit must NOT echo full content')
    assert.equal(singleRes.path, 'topics/editable.md')
    assert.equal(singleRes.appliedEdits, 1)
    assert.equal(singleRes.totalLines, 10)
    assert.equal(singleRes.sha256.length, 64)

    const afterSingleDisk = await readFile(crlfPath, 'utf-8')
    assert.ok(afterSingleDisk.startsWith('\uFEFF'), 'BOM must be preserved')
    assert.ok(afterSingleDisk.includes('First line.\r\nUpdated line with [REDACTED] and uniquefuzzytoken.\r\n'), 'CRLF and redaction must be enforced')
    assert.equal(afterSingleDisk.includes(secret), false)
    assert.equal((rt.kernel.plugins.getPublicDoc(NOTES_PLUGIN_ID, NOTES_META_DOC).value as NotesMetaDoc).rev, revBefore + 1)

    const searchAfterEdit = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'search', {
      query: 'uniquefuzzytoken',
    })) as SearchNotesResult
    assert.ok(searchAfterEdit.hits.some((h) => h.path === 'topics/editable.md'), 'FTS5 index must refresh after notes.edit')

    // 2) 0-match -> 400 notes_edit_not_found; multi-match -> 409 notes_edit_ambiguous with exact 1-based lines
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
          path: 'topics/editable.md',
          oldText: 'Non-existent snippet',
          newText: 'Replacement',
        }),
      'notes_edit_not_found',
      400,
    )

    let ambiguousErr: HelmxError | undefined
    try {
      await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
        path: 'topics/editable.md',
        oldText: 'Repeated token.',
        newText: 'Disambiguated',
      })
    } catch (err) {
      if (err instanceof HelmxError) ambiguousErr = err
    }
    assert.ok(ambiguousErr !== undefined)
    assert.equal(ambiguousErr.code, 'notes_edit_ambiguous')
    assert.equal(ambiguousErr.status, 409)
    assert.deepEqual((ambiguousErr.details as Record<string, unknown> | undefined)?.['lines'], [8, 10])
    assert.ok(ambiguousErr.message.includes('8, 10'))

    // 3) Atomic batch rollback: 1st edit valid, 2nd edit fails -> disk untouched!
    const beforeBatchDisk = await readFile(crlfPath, 'utf-8')
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
          path: 'topics/editable.md',
          edits: [
            { oldText: 'First line.', newText: 'Should rollback.' },
            { oldText: 'Missing second target', newText: 'Never applied' },
          ],
        }),
      'notes_edit_not_found',
      400,
    )
    assert.equal(await readFile(crlfPath, 'utf-8'), beforeBatchDisk, 'failed batch edit must not write partial changes')

    // Valid batch succeeds atomically
    const batchRes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
      path: 'topics/editable.md',
      edits: [
        { oldText: 'First line.', newText: 'First line v2.' },
        { oldText: 'Middle.', newText: 'Middle v2.' },
      ],
    })) as EditNoteResult
    assert.equal(batchRes.appliedEdits, 2)
    const afterBatchDisk = await readFile(crlfPath, 'utf-8')
    assert.ok(afterBatchDisk.includes('First line v2.\r\n'))
    assert.ok(afterBatchDisk.includes('Middle v2.\r\n'))

    // 4) Explicit expectedSha256 conflict -> 409 conflict
    await assertRejectsCode(
      () =>
        rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
          path: 'topics/editable.md',
          oldText: 'Middle v2.',
          newText: 'Middle v3.',
          expectedSha256: '0'.repeat(64),
        }),
      'conflict',
      409,
    )

    // 5) Three-segment-aware `append`: inserts before `\n---\n\n### 原始记录\n` (LF & CRLF), never inside raw record
    const rawRecNotePath = path.join(vaultDir, 'topics', 'with-raw-record.md')
    const rawRecInitial = [
      '---',
      'title: "Spoken Capture"',
      '---',
      '',
      'Summary paragraph.',
      '',
      '---',
      '',
      '### 原始记录',
      '',
      'Original verbatim transcript.',
      '',
    ].join('\n')
    await writeFile(rawRecNotePath, rawRecInitial, 'utf-8')

    const appendRawRes = (await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
      path: 'topics/with-raw-record.md',
      append: '## Follow-up\n\nAppended insight.',
    })) as EditNoteResult
    assert.equal(appendRawRes.appliedEdits, 1)

    const rawRecAfter = await readFile(rawRecNotePath, 'utf-8')
    const parsedAfterAppend = parseNoteMarkdown(rawRecAfter, 'topics/with-raw-record.md')
    assert.equal(
      parsedAfterAppend.body,
      'Summary paragraph.\n\n## Follow-up\n\nAppended insight.',
      'append must land at the end of body BEFORE ### 原始记录',
    )
    assert.equal(
      parsedAfterAppend.rawRecord,
      'Original verbatim transcript.',
      '### 原始记录 must stay untouched verbatim',
    )

    // Ordinary CRLF note without raw record preserves CRLF on append
    const plainCrlfPath = path.join(vaultDir, 'topics', 'plain-crlf.md')
    await writeFile(plainCrlfPath, '---\r\ntitle: "Plain"\r\n---\r\n\r\nParagraph 1.\r\n', 'utf-8')
    await rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', {
      path: 'topics/plain-crlf.md',
      append: 'Paragraph 2.\nLine 2b.',
    })
    assert.equal(
      await readFile(plainCrlfPath, 'utf-8'),
      '---\r\ntitle: "Plain"\r\n---\r\n\r\nParagraph 1.\r\n\r\nParagraph 2.\r\nLine 2b.\r\n',
    )

    // 6) Implicit CAS retry on concurrent write conflict: 1st write conflicts, 2nd re-read + replay succeeds!
    const casPath = path.join(vaultDir, 'topics', 'cas-retry.md')
    await writeFile(casPath, '---\ntitle: "CAS"\n---\n\nAlpha\nBeta\n', 'utf-8')
    const realFs = rt.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: vaultDir })
    let injectedRace = false
    const racingFs: ScopedNodeFs = {
      ...realFs,
      async writeTextCas(relPath, content, options) {
        if (!injectedRace) {
          injectedRace = true
          // Simulate concurrent external writer adding a line to the note before our CAS write lands
          await writeFile(casPath, '---\ntitle: "CAS"\n---\n\nAlpha\nBeta\nExternal line\n', 'utf-8')
        }
        return realFs.writeTextCas(relPath, content, options)
      },
    }
    const retried = await editVaultNoteWithFs(
      racingFs,
      { path: 'topics/cas-retry.md', oldText: 'Beta', newText: 'Beta Updated' },
      {
        redact: (t) => t,
        withTargetLock: (ref, fn, opts) => rt.kernel.envFabric.withTargetLock(ref, fn, opts),
      },
    )
    assert.equal(injectedRace, true)
    assert.equal(retried.appliedEdits, 1)
    assert.equal(
      await readFile(casPath, 'utf-8'),
      '---\ntitle: "CAS"\n---\n\nAlpha\nBeta Updated\nExternal line\n',
      'implicit CAS retry must preserve concurrent external edit while applying ours cleanly',
    )

    // 7) Mutually exclusive / invalid mode combinations rejected with 400 validation_error
    for (const bad of [
      { path: 'topics/editable.md' },
      { path: 'topics/editable.md', oldText: 'only old' },
      { path: 'topics/editable.md', newText: 'only new' },
      { path: 'topics/editable.md', oldText: 'same', newText: 'same' },
      { path: 'topics/editable.md', oldText: 'a', newText: 'b', append: 'c' },
      { path: 'topics/editable.md', edits: [{ oldText: 'a', newText: 'b' }], append: 'c' },
      { path: 'topics/editable.md', edits: [] },
      { path: 'topics/editable.md', append: '   ' },
    ]) {
      await assertRejectsCode(
        () => rt.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'edit', bad),
        'validation_error',
        400,
      )
    }

    // 8) Real Plan Mode (`builtin:plan`) blocks non-idempotent `notes.edit` with 403 action_read_only_violation while allowing idempotent `notes.grep` / `notes.read`
    const conv = await rt.kernel.conversations.createConversation({ profileId: 'assistant', title: 'plan-guard' })
    await rt.kernel.plugins.invokeAction('builtin:plan', 'set_mode', {
      conversationId: conv.id,
      mode: 'planning',
    })
    const guards = rt.kernel.plugins.consumeCapability<ConversationActionGuardCapability>(
      CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
    )
    assert.ok(guards.length >= 1, 'builtin:plan must provide CONVERSATION_ACTION_GUARD_CAPABILITY_ID')
    const assertGuards = (actionId: string, input: Record<string, unknown>): void => {
      const prepared = rt.kernel.plugins.prepareAction(
        NOTES_PLUGIN_ID,
        actionId,
        input,
        { conversationId: conv.id },
        { surface: 'run_action' },
      )
      for (const provider of guards) {
        provider.impl.assertActionAllowed({
          conversationId: conv.id,
          pluginId: NOTES_PLUGIN_ID,
          actionId,
          idempotent: prepared.idempotent,
          surface: 'run_action',
        })
      }
    }
    assertGuards('grep', { path: 'topics/editable.md', query: 'First line' })
    assertGuards('read', { path: 'topics/editable.md', offset: 1, limit: 3 })
    assert.throws(
      () => assertGuards('edit', { path: 'topics/editable.md', append: 'blocked in plan mode' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'action_read_only_violation' && err.status === 403,
    )
  } finally {
    await rt.close()
  }
})
