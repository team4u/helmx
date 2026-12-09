/**
 * Unit tests for `notes/markdown-links.ts` (pure standard Markdown links only —
 * zero `[[WikiLink]]` compatibility) and `notes/search-index.ts` (plugin-isolated
 * `<dataDir>/notes-index.sqlite` FTS5 trigram + CJK short-term search + backlinks).
 * Vault syncs run through the real `@helmx/envfabric` execution port: candidates come
 * from `scanVaultNotesWithFs` and note bodies from `makeNotesIndexReadNoteHook`, exactly
 * like the production `index` action wiring (the index never touches local `node:fs`).
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'vitest'
import { createEnvFabric } from '@helmx/envfabric'
import type { ScopedNodeFs } from '@helmx/protocol'
import {
  buildRelativeNoteMarkdownLink,
  extractStandardMarkdownNoteLinks,
} from '../src/notes/markdown-links.js'
import {
  NOTES_SEARCH_INDEX_FILENAME,
  NotesSearchIndex,
  makeNotesIndexReadNoteHook,
  resolveNotesIndexDbPath,
  type NotesIndexVaultSyncTarget,
} from '../src/notes/search-index.js'
import { scanVaultNotesWithFs } from '../src/notes/vault.js'
import { cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'

/** Real execution port (`ctx.host.scopedFs`) factory for vault-rooted `ScopedNodeFs` handles. */
async function openVaultFsFactory(t: TestContext): Promise<(rootPath: string) => ScopedNodeFs> {
  const fabric = createEnvFabric({})
  t.onTestFinished(async () => {
    await fabric.dispose()
  })
  return (rootPath) => fabric.execution.scopedFs({ nodeId: 'local', rootPath })
}

/** Production-shaped sync target: `scanVaultNotesWithFs` candidates + `readNote` over the same `ScopedNodeFs`. */
async function fsSyncTarget(fs: ScopedNodeFs, id: string): Promise<NotesIndexVaultSyncTarget> {
  const scan = await scanVaultNotesWithFs(fs)
  return { id, readNote: makeNotesIndexReadNoteHook(fs), scannedNotes: scan.allNotes }
}

test('markdown-links: extracts pure standard Markdown links only (strictly ignores WikiLinks, images, code blocks, external URLs, assets, and escapes)', () => {
  const md = [
    '# 架构总览',
    '',
    '标准相对链接：[核心设计](./design.md)、[上级索引](../index.md#overview) 和 [带空格](<sub/My Note (1).md> "title")。',
    '重复引用：[再次引用](./design.md#section-2)。',
    '跨库深链（默认库）：[默认库规范](screen:builtin:notes/library?path=topics%2Fspec.md)。',
    '跨库深链（外部库）：[工作文档](screen:builtin:notes/library?vault=work-docs&path=adr%2F001.md)。',
    '严禁解析 WikiLink：[[design]]、[[topics/spec|别名]]、[[work-docs:adr/001]]。',
    '忽略图片与非 md 附件：![图](../assets/arch.png)、![误标](design.md)、[PDF](../assets/spec.pdf)。',
    '忽略外部与锚点：[官网](https://example.com/a.md)、[邮件](mailto:a@b.com)、[本页](#section)、[绝对路径](/etc/passwd.md)。',
    '忽略越界与隐藏目录：[越界](../../../secret.md)、[隐藏](../.git/HEAD.md)、[隐藏目录](.obsidian/app.md)。',
    '忽略行内代码：`[代码里](ignored-inline.md)`。',
    '',
    '```markdown',
    '[代码块内链接](ignored-fence.md)',
    '[代码块跨库](screen:builtin:notes/library?vault=work-docs&path=ignored.md)',
    '```',
    '',
    '~~~md',
    '[波浪线代码块](ignored-tilde.md)',
    '~~~',
  ].join('\n')

  const links = extractStandardMarkdownNoteLinks(md, 'default', 'topics/overview.md')
  assert.deepEqual(
    links.map((l) => ({ toVault: l.toVault, toPath: l.toPath })),
    [
      { toVault: 'default', toPath: 'topics/design.md' },
      { toVault: 'default', toPath: 'index.md' },
      { toVault: 'default', toPath: 'topics/sub/My Note (1).md' },
      { toVault: 'default', toPath: 'topics/spec.md' },
      { toVault: 'work-docs', toPath: 'adr/001.md' },
    ],
  )
})

test('markdown-links: buildRelativeNoteMarkdownLink builds same-vault relative links & cross-vault deep links and round-trips cleanly', () => {
  const sameVault = buildRelativeNoteMarkdownLink(
    'default',
    'inbox/2026-12/capture.md',
    'default',
    'topics/缓存 (v2) 设计.md',
    '缓存 [核心] 设计',
  )
  assert.equal(sameVault, '[缓存 \\[核心\\] 设计](../../topics/缓存%20%28v2%29%20设计.md)')

  const crossToExternal = buildRelativeNoteMarkdownLink(
    'default',
    'topics/overview.md',
    'work-docs',
    'specs/api.md',
    'API 规范',
  )
  assert.equal(
    crossToExternal,
    '[API 规范](screen:builtin:notes/library?vault=work-docs&path=specs%2Fapi.md)',
  )

  const crossToDefault = buildRelativeNoteMarkdownLink(
    'work-docs',
    'specs/api.md',
    'default',
    'topics/overview.md',
    '总览',
  )
  assert.equal(
    crossToDefault,
    '[总览](screen:builtin:notes/library?path=topics%2Foverview.md)',
  )

  const parsed1 = extractStandardMarkdownNoteLinks(
    `${sameVault}\n${crossToExternal}`,
    'default',
    'inbox/2026-12/capture.md',
  )
  assert.deepEqual(
    parsed1.map((l) => ({ toVault: l.toVault, toPath: l.toPath })),
    [
      { toVault: 'default', toPath: 'topics/缓存 (v2) 设计.md' },
      { toVault: 'work-docs', toPath: 'specs/api.md' },
    ],
  )

  const parsed2 = extractStandardMarkdownNoteLinks(
    crossToDefault,
    'work-docs',
    'specs/api.md',
  )
  assert.deepEqual(
    parsed2.map((l) => ({ toVault: l.toVault, toPath: l.toPath })),
    [{ toVault: 'default', toPath: 'topics/overview.md' }],
  )
})

test('search-index: isolates DB under dataDir/notes-index.sqlite and auto-rebuilds on schema mismatch or corruption', async () => {
  const dataDir = await makeTempDir('helmx-notes-index-rebuild')
  try {
    const dbPath = resolveNotesIndexDbPath(dataDir)
    assert.equal(path.basename(dbPath), NOTES_SEARCH_INDEX_FILENAME)

    // 1. Fresh DB creation.
    const idx1 = new NotesSearchIndex(dbPath)
    idx1.upsertSingleNote('default', {
      path: 'topics/hello.md',
      content: '---\ntitle: "Hello"\n---\n\nInitial body text.',
      modifiedAt: 1000,
      size: 45,
    })
    assert.equal(idx1.getStats().fileCount, 1)
    idx1.close()
    assert.ok(existsSync(dbPath))
    assert.ok(!existsSync(path.join(dataDir, 'state.sqlite')))

    // 2. Schema version mismatch -> auto-rebuilds cleanly with empty derived tables.
    const tamperDb = new DatabaseSync(dbPath)
    tamperDb
      .prepare("UPDATE note_index_meta SET value = '999' WHERE key = 'schema_version'")
      .run()
    tamperDb.close()

    const idx2 = new NotesSearchIndex(dbPath)
    assert.equal(idx2.wasRebuiltOnOpen, true)
    assert.equal(idx2.getStats().fileCount, 0)
    idx2.close()

    // 3. Corrupted DB bytes -> deletes corrupt DB + recreates cleanly without throwing.
    await writeFile(dbPath, Buffer.from('not-a-valid-sqlite-database-header-corrupted'))
    const idx3 = new NotesSearchIndex(dbPath)
    assert.equal(idx3.wasRebuiltOnOpen, true)
    assert.equal(idx3.getStats().fileCount, 0)
    idx3.upsertSingleNote('default', {
      path: 'topics/recovered.md',
      content: '---\ntitle: "Recovered"\n---\n\nWorks after corruption.',
      modifiedAt: 2000,
      size: 52,
    })
    assert.equal(idx3.search({ query: 'Recovered' }).length, 1)
    idx3.close()
    // Idempotent close.
    idx3.close()
  } finally {
    await cleanupDir(dataDir)
  }
})

test('search-index: hybrid CJK + ASCII FTS5 trigram & short-term LIKE search, injection safety, tier ranking, and snippets', async () => {
  const dataDir = await makeTempDir('helmx-notes-index-search')
  try {
    const idx = new NotesSearchIndex(resolveNotesIndexDbPath(dataDir))
    try {
      idx.upsertSingleNote('default', {
        path: 'topics/缓存.md',
        content: '---\ntags: ["性能"]\n---\n\n关于系统优化的说明。',
        modifiedAt: 1_000,
        size: 60,
      })
      idx.upsertSingleNote('default', {
        path: 'topics/缓存穿透防护方案.md',
        content: '---\ntags: ["高并发"]\n---\n\n使用布隆过滤器拦截非法请求。',
        modifiedAt: 2_000,
        size: 90,
      })
      idx.upsertSingleNote('default', {
        path: 'topics/微服务架构中的缓存策略.md',
        content: '---\ntags: ["架构"]\n---\n\n结合本地与分布式策略。',
        modifiedAt: 3_000,
        size: 95,
      })
      idx.upsertSingleNote('default', {
        path: 'topics/接口限流.md',
        content: '---\ntags: ["缓存", "网关"]\n---\n\n令牌桶算法实现细节。',
        modifiedAt: 4_000,
        size: 80,
      })
      idx.upsertSingleNote('default', {
        path: '缓存/容量评估.md',
        content: '---\ntags: ["运维"]\n---\n\n常规内存预算估算。',
        modifiedAt: 5_000,
        size: 70,
      })
      idx.upsertSingleNote('default', {
        path: 'topics/鉴权网关设计.md',
        content: [
          '---',
          'tags: ["安全"]',
          'source: "helmx://conversation/42"',
          '---',
          '',
          '这是一段较长的前导说明用于测试摘要窗口截取逻辑，确保在长文本中能够准确居中定位目标关键词，避免把用户关心的上下文截断在窗口之外。',
          '在核心鉴权路径里我们引入了多级缓存与令牌签名校验机制，同时处理 100%_wildcard 特殊字符测试。',
        ].join('\n'),
        modifiedAt: 6_000,
        size: 240,
      })
      idx.upsertSingleNote('work-docs', {
        path: 'adr/Microservice Auth ADR.md',
        content:
          '---\ntags: ["security", "微服务"]\n---\n\nJWT token validation and 鉴权 gateway design for 微服务架构.',
        modifiedAt: 7_000,
        size: 130,
      })

      // 1. 2-char Chinese word `缓存` -> strict tier ranking:
      //    title exact > title prefix > title match > tag match > path match > body match.
      const cacheHits = idx.search({ query: '缓存' })
      assert.deepEqual(
        cacheHits.map((h) => h.path),
        [
          'topics/缓存.md',
          'topics/缓存穿透防护方案.md',
          'topics/微服务架构中的缓存策略.md',
          'topics/接口限流.md',
          '缓存/容量评估.md',
          'topics/鉴权网关设计.md',
        ],
      )

      // 2. 3+ char Chinese substring via FTS5 trigram (`微服务架构`).
      const trigramHits = idx.search({ query: '微服务架构' })
      assert.deepEqual(
        trigramHits.map((h) => `${h.vault}:${h.path}`),
        ['default:topics/微服务架构中的缓存策略.md', 'work-docs:adr/Microservice Auth ADR.md'],
      )

      // 3. Mixed >=3 char + 2-char CJK AND query (`微服务架构 鉴权`).
      const mixedHits = idx.search({ query: '微服务架构 鉴权' })
      assert.deepEqual(
        mixedHits.map((h) => `${h.vault}:${h.path}`),
        ['work-docs:adr/Microservice Auth ADR.md'],
      )

      // 4. Vault filter & tag filter & sourceConversationId surfacing.
      const bodyOnlyHits = idx.search({ query: '鉴权', vault: 'default', tag: '安全' })
      assert.equal(bodyOnlyHits.length, 1)
      assert.equal(bodyOnlyHits[0]!.path, 'topics/鉴权网关设计.md')
      assert.equal(bodyOnlyHits[0]!.sourceConversationId, 42)

      // 5. Snippet centered around match in long body (bounded ~140 chars).
      const snippetHits = idx.search({ query: '多级缓存' })
      assert.equal(snippetHits.length, 1)
      assert.ok(snippetHits[0]!.snippet.includes('多级缓存'))
      assert.ok(snippetHits[0]!.snippet.length <= 150)

      // 6. LIKE wildcard literal safety (`100%_wildcard` should not match arbitrary text).
      const wildcardHit = idx.search({ query: '100%_' })
      assert.deepEqual(
        wildcardHit.map((h) => h.path),
        ['topics/鉴权网关设计.md'],
      )
      assert.equal(idx.search({ query: '%' }).length, 1)

      // 7. FTS5 syntax injection & NUL-byte safety: never throws.
      assert.doesNotThrow(() => {
        idx.search({ query: '"broken" OR NOT (title:*) \0 --' })
      })

      // 8. Path-only >=3 char query (`adr/Microservice`).
      const pathHits = idx.search({ query: 'adr/Microservice' })
      assert.deepEqual(
        pathHits.map((h) => `${h.vault}:${h.path}`),
        ['work-docs:adr/Microservice Auth ADR.md'],
      )

      // 9. Empty query returns recent notes ordered by modifiedAt DESC.
      const recent = idx.search({ query: '', limit: 2 })
      assert.deepEqual(
        recent.map((h) => `${h.vault}:${h.path}`),
        ['work-docs:adr/Microservice Auth ADR.md', 'default:topics/鉴权网关设计.md'],
      )
    } finally {
      idx.close()
    }
  } finally {
    await cleanupDir(dataDir)
  }
})

test('search-index: incremental syncVault/syncAllVaults skips unchanged files, prunes deleted files & unmounted vaults, and maintains cross-vault backlinks', async (t) => {
  const rootDir = await makeTempDir('helmx-notes-index-sync')
  const vaultFs = await openVaultFsFactory(t)
  try {
    const dataDir = path.join(rootDir, 'data')
    const defaultVault = path.join(rootDir, 'vault-default')
    const workVault = path.join(rootDir, 'vault-work')
    await mkdir(path.join(defaultVault, 'topics'), { recursive: true })
    await mkdir(path.join(workVault, 'specs'), { recursive: true })

    const targetPath = path.join(defaultVault, 'topics/core.md')
    const siblingPath = path.join(defaultVault, 'topics/guide.md')
    const workNotePath = path.join(workVault, 'specs/api.md')

    await writeFile(
      targetPath,
      [
        '---',
        'title: "Core Architecture"',
        '---',
        '',
        'Self link must be excluded from backlinks: [Self](./core.md).',
      ].join('\n'),
    )
    await writeFile(
      siblingPath,
      [
        '---',
        'title: "Developer Guide"',
        'source: "helmx://conversation/9#entry-12"',
        '---',
        '',
        'See [Core Architecture](./core.md) for boundaries.',
      ].join('\n'),
    )
    await writeFile(
      workNotePath,
      [
        '---',
        'title: "API Spec"',
        '---',
        '',
        'Depends on [Core](screen:builtin:notes/library?path=topics%2Fcore.md).',
      ].join('\n'),
    )

    // Deterministic mtimes so backlink ordering by modified_at DESC is exact.
    await utimes(targetPath, new Date(1_700_000_001_000), new Date(1_700_000_001_000))
    await utimes(siblingPath, new Date(1_700_000_002_000), new Date(1_700_000_002_000))
    await utimes(workNotePath, new Date(1_700_000_005_000), new Date(1_700_000_005_000))

    const idx = new NotesSearchIndex(resolveNotesIndexDbPath(dataDir))
    try {
      const defaultTarget = await fsSyncTarget(vaultFs(defaultVault), 'default')
      const workTarget = await fsSyncTarget(vaultFs(workVault), 'work-docs')

      // Initial sync indexes all 3 notes (bodies read through the readNote hook).
      const first = await idx.syncAllVaults([defaultTarget, workTarget])
      assert.equal(first.updatedNotes, 3)
      assert.equal(first.skippedNotes, 0)
      assert.equal(first.removedNotes, 0)
      const coreHit = idx.search({ query: 'Self link' }).find((h) => h.path === 'topics/core.md')
      assert.ok(coreHit !== undefined, 'note body must be indexed from the readNote hook, not from local disk')

      // Second sync with identical (mtime_ms, size) skips everything — with scannedNotes supplied
      // (index action) and with only the candidate lister (createNotesIndexSync path).
      const second = await idx.syncAllVaults([defaultTarget, workTarget])
      assert.equal(second.updatedNotes, 0)
      assert.equal(second.skippedNotes, 3)
      const listerOnly = (target: NotesIndexVaultSyncTarget): NotesIndexVaultSyncTarget => ({
        id: target.id,
        readNote: target.readNote,
        listCandidates: async () => target.scannedNotes ?? [],
      })
      const third = await idx.syncAllVaults([listerOnly(defaultTarget), listerOnly(workTarget)])
      assert.equal(third.updatedNotes, 0)
      assert.equal(third.skippedNotes, 3)

      // Backlinks to default:topics/core.md include work-docs (newer) then default:topics/guide.md, excluding self-link.
      const backlinks = idx.getBacklinks('default', 'topics/core.md')
      assert.deepEqual(
        backlinks.map((b) => ({ vault: b.vault, path: b.path, title: b.title })),
        [
          { vault: 'work-docs', path: 'specs/api.md', title: 'api' },
          { vault: 'default', path: 'topics/guide.md', title: 'guide' },
        ],
      )

      // Unmount work-docs -> pruned cleanly along with its outgoing backlinks.
      const afterUnmount = await idx.syncAllVaults([defaultTarget])
      assert.equal(afterUnmount.removedVaults, 1)
      const backlinksAfterUnmount = idx.getBacklinks('default', 'topics/core.md')
      assert.deepEqual(
        backlinksAfterUnmount.map((b) => `${b.vault}:${b.path}`),
        ['default:topics/guide.md'],
      )

      // 0ms single-note remove clears backlink immediately.
      idx.removeSingleNote('default', 'topics/guide.md')
      assert.deepEqual(idx.getBacklinks('default', 'topics/core.md'), [])
    } finally {
      idx.close()
    }
  } finally {
    await cleanupDir(rootDir)
  }
})

test('search-index: preserves offline vault FTS5 rows & backlinks via preserveVaultIds and supports vaultIds filter', async (t) => {
  const rootDir = await makeTempDir('helmx-notes-index-offline-preserve-')
  const vaultFs = await openVaultFsFactory(t)
  try {
    const dataDir = path.join(rootDir, 'data')
    const defaultVault = path.join(rootDir, 'vault-default')
    const remoteVault = path.join(rootDir, 'vault-remote')
    await mkdir(path.join(defaultVault, 'topics'), { recursive: true })
    await mkdir(path.join(remoteVault, 'specs'), { recursive: true })

    await writeFile(
      path.join(defaultVault, 'topics', 'local.md'),
      '---\ntitle: "Local Cache"\n---\n\nLocal Redis notes.\n',
    )
    await writeFile(
      path.join(remoteVault, 'specs', 'remote.md'),
      '---\ntitle: "Remote Cluster"\n---\n\nRemote Redis cluster linking [Local](screen:builtin:notes/library?path=topics%2Flocal.md).\n',
    )

    const idx = new NotesSearchIndex(resolveNotesIndexDbPath(dataDir))
    try {
      const defaultTarget = await fsSyncTarget(vaultFs(defaultVault), 'default')
      const remoteTarget = await fsSyncTarget(vaultFs(remoteVault), 'remote-box')

      // Both vaults online initially
      await idx.syncAllVaults([defaultTarget, remoteTarget])
      assert.equal(idx.search({ query: 'Redis' }).length, 2)
      assert.equal(idx.getBacklinks('default', 'topics/local.md').length, 1)

      // Remote vault goes offline -> syncAllVaults preserves its FTS5 & backlink rows!
      const offlineSync = await idx.syncAllVaults([defaultTarget], { preserveVaultIds: ['remote-box'] })
      assert.equal(offlineSync.removedVaults, 0)
      assert.equal(idx.search({ query: 'Redis' }).length, 2, 'offline vault rows must remain in FTS5')
      assert.equal(idx.getBacklinks('default', 'topics/local.md').length, 1, 'offline vault backlinks must remain')

      // Online-only search (e.g. Omnibox / complete_notes) filters via vaultIds whitelist cleanly
      const onlineOnly = idx.search({ query: 'Redis', vaultIds: ['default'] })
      assert.deepEqual(
        onlineOnly.map((h) => `${h.vault}:${h.path}`),
        ['default:topics/local.md'],
      )
      assert.deepEqual(idx.search({ query: 'Redis', vaultIds: [] }), [])

      // Explicitly unmounting remote-box omits it from preserveVaultIds -> purges its rows cleanly
      const unmountedSync = await idx.syncAllVaults([defaultTarget])
      assert.equal(unmountedSync.removedVaults, 1)
      assert.deepEqual(
        idx.search({ query: 'Redis' }).map((h) => `${h.vault}:${h.path}`),
        ['default:topics/local.md'],
      )
      assert.deepEqual(idx.getBacklinks('default', 'topics/local.md'), [])
    } finally {
      idx.close()
    }
  } finally {
    await cleanupDir(rootDir)
  }
})

test('SP-6c: NotesSearchIndex keeps FTS5 schema v1, backlink graph, and preserveVaultIds consistent across upserts', async () => {
  const dir = await makeTempDir('helmx-notes-sp6c-')
  try {
    const idx = new NotesSearchIndex(resolveNotesIndexDbPath(dir))
    try {
      const targetContent = '# Target Note\n\nCore architecture note about FTS5 indexing.'
      idx.upsertSingleNote('default', {
        path: 'docs/target.md',
        title: 'Target Note',
        tags: ['arch'],
        content: targetContent,
        modifiedAt: 1000,
        size: Buffer.byteLength(targetContent, 'utf8'),
      })
      const sourceContent = '# Source Note\n\nReferences [Target](./target.md) directly.'
      idx.upsertSingleNote('default', {
        path: 'docs/source.md',
        title: 'Source Note',
        tags: [],
        content: sourceContent,
        modifiedAt: 1001,
        size: Buffer.byteLength(sourceContent, 'utf8'),
      })
      const hits = idx.search({ vault: 'default', query: 'FTS5', limit: 10 })
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.path, 'docs/target.md')
      const backlinks = idx.getBacklinks('default', 'docs/target.md')
      assert.equal(backlinks.length, 1)
      assert.equal(backlinks[0]?.path, 'docs/source.md')

      // Temporarily offline remote vault rows MUST be preserved when listed in preserveVaultIds
      idx.upsertSingleNote('remote-v1', {
        path: 'offline.md',
        title: 'Offline Cached Note',
        tags: ['remote'],
        content: '# Offline Cached Note\n\nCached before node disconnect.',
        modifiedAt: 1002,
        size: 54,
      })
      await idx.syncAllVaults([], { preserveVaultIds: ['remote-v1'] })
      const preservedHits = idx.search({ vault: 'remote-v1', query: 'Disconnected', limit: 10 })
      const preservedTitleHits = idx.search({ vault: 'remote-v1', query: 'Offline', limit: 10 })
      assert.equal(preservedHits.length, 0)
      assert.equal(preservedTitleHits.length, 1)
      assert.equal(preservedTitleHits[0]?.path, 'offline.md')

      // searchPage: folder prefix, sourceConversationId filter, and offset + hasMore pagination.
      const captured = '---\ntitle: "Captured Note"\nsource: "helmx://conversation/42"\n---\n\nFTS5 captured note body.'
      idx.upsertSingleNote('default', {
        path: 'inbox/2026-12/captured.md',
        title: 'Captured Note',
        tags: ['capture'],
        content: captured,
        modifiedAt: 1005,
        size: Buffer.byteLength(captured, 'utf8'),
      })
      const secondNote = '---\ntitle: "Topic Note"\n---\n\nFTS5 topic note body.'
      idx.upsertSingleNote('default', {
        path: 'topics/second.md',
        title: 'Topic Note',
        tags: ['arch'],
        content: secondNote,
        modifiedAt: 1004,
        size: Buffer.byteLength(secondNote, 'utf8'),
      })
      const thirdNote = '---\ntitle: "Project Note"\n---\n\nOther project content.'
      idx.upsertSingleNote('default', {
        path: 'projects/third.md',
        title: 'Project Note',
        tags: [],
        content: thirdNote,
        modifiedAt: 1003,
        size: Buffer.byteLength(thirdNote, 'utf8'),
      })
      const bySource = idx.searchPage({ query: '', sourceConversationId: 42 })
      assert.equal(bySource.hasMore, false)
      assert.deepEqual(bySource.hits.map((h) => h.path), ['inbox/2026-12/captured.md'])

      const byFolder = idx.searchPage({ query: 'FTS5', folder: 'inbox' })
      assert.equal(byFolder.hasMore, false)
      assert.deepEqual(byFolder.hits.map((h) => h.path), ['inbox/2026-12/captured.md'])

      const ftsPage1 = idx.searchPage({ vault: 'default', query: 'FTS5', limit: 1, offset: 0 })
      const ftsPage2 = idx.searchPage({ vault: 'default', query: 'FTS5', limit: 1, offset: 1 })
      assert.equal(ftsPage1.hits.length, 1)
      assert.equal(ftsPage1.hasMore, true)
      assert.equal(ftsPage2.hits.length, 1)
      assert.equal(ftsPage2.hasMore, false)
      assert.notEqual(ftsPage1.hits[0]?.path, ftsPage2.hits[0]?.path)

      const emptyPage1 = idx.searchPage({ vault: 'default', query: '', limit: 2, offset: 0 })
      const emptyPage2 = idx.searchPage({ vault: 'default', query: '', limit: 2, offset: 2 })
      assert.equal(emptyPage1.hits.length, 2)
      assert.equal(emptyPage1.hasMore, true)
      assert.equal(emptyPage2.hits.length, 1)
      assert.equal(emptyPage2.hasMore, false)
    } finally {
      idx.close()
    }
  } finally {
    await cleanupDir(dir)
  }
})

test('NotesSearchIndex: incremental syncVault skips unchanged (mtimeMs, size) files and listVaultSummaries serves multi-line preview', async () => {
  const dir = await makeTempDir()
  try {
    const idx = new NotesSearchIndex(path.join(dir, NOTES_SEARCH_INDEX_FILENAME))
    try {
      const files = new Map<string, { content: string; mtimeMs: number }>([
        ['inbox/a.md', { content: '# a\n\n第一行\n\n- 要点 1\n- 要点 2\n', mtimeMs: 1000 }],
        ['topics/b.md', { content: '---\ntags: ["arch"]\n---\n\n架构设计概述。\n', mtimeMs: 2000 }],
      ])
      const readCalls: string[] = []
      const makeHooks = () => ({
        async readNote(relPath: string) {
          readCalls.push(relPath)
          const item = files.get(relPath)
          if (!item) return null
          return {
            content: item.content,
            size: Buffer.byteLength(item.content, 'utf8'),
            modifiedAt: item.mtimeMs,
            sha256: `sha-${relPath}-${item.mtimeMs}`,
          }
        },
      })
      const makeCandidates = () =>
        [...files.entries()].map(([p, v]) => ({
          path: p,
          modifiedAt: v.mtimeMs,
          mtimeMs: v.mtimeMs,
          size: Buffer.byteLength(v.content, 'utf8'),
        }))

      // 1) Initial sync reads both files and stores multi-line preview
      const first = await idx.syncVault('default', makeHooks(), makeCandidates())
      assert.deepEqual(first, { vaultId: 'default', updated: 2, skipped: 0, removed: 0 })
      assert.equal(readCalls.length, 2)

      const summaries1 = idx.listVaultSummaries('default')
      assert.deepEqual(summaries1.map((s) => s.path), ['topics/b.md', 'inbox/a.md'])
      assert.equal(summaries1[1]!.preview, '第一行\n\n• 要点 1\n• 要点 2')

      // 2) Second sync with identical (mtimeMs, size) performs ZERO readNote calls
      readCalls.length = 0
      const second = await idx.syncVault('default', makeHooks(), makeCandidates())
      assert.deepEqual(second, { vaultId: 'default', updated: 0, skipped: 2, removed: 0 })
      assert.deepEqual(readCalls, [])

      // 3) Modifying only inbox/a.md and deleting topics/b.md reads ONLY inbox/a.md and prunes topics/b.md
      files.set('inbox/a.md', { content: '更新后的多行正文\n\n- 新要点\n', mtimeMs: 3000 })
      files.delete('topics/b.md')
      const third = await idx.syncVault('default', makeHooks(), makeCandidates())
      assert.deepEqual(third, { vaultId: 'default', updated: 1, skipped: 0, removed: 1 })
      assert.deepEqual(readCalls, ['inbox/a.md'])

      const summaries2 = idx.listVaultSummaries('default')
      assert.deepEqual(summaries2.map((s) => s.path), ['inbox/a.md'])
      assert.equal(summaries2[0]!.preview, '更新后的多行正文\n\n• 新要点')
    } finally {
      idx.close()
    }
  } finally {
    await cleanupDir(dir)
  }
})
