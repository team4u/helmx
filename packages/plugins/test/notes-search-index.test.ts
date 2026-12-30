/**
 * Unit tests for `notes/markdown-links.ts` (standard Markdown links only — zero WikiLinks)
 * and `notes/search-index.ts` (isolated `<dataDir>/notes-index.sqlite` FTS5 trigram + CJK search + backlinks).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vitest'
import { HelmxError, type ScopedNodeFs } from '@helmx/protocol'
import { extractStandardMarkdownNoteLinks, rewriteRelativeNoteLinksByMap } from '../src/notes/markdown-links.js'
import {
  NOTES_SEARCH_INDEX_FILENAME, NotesSearchIndex, createNotesIndexSync, resolveNotesIndexDbPath, toSectionCompletionItems,
} from '../src/notes/search-index.js'
import { buildMarkdownSections } from '../src/notes/markdown-headings.js'
import { buildNoteDeepLinkTarget } from '../src/notes/sources.js'
import { deferred } from './helpers/plugin-test-env.js'
import { createNotesVaultSync } from '../src/notes/vault-sync.js'
import { FS_CONCURRENT_READS, scanVaultTreeEntriesWithFs } from '../src/notes/vault.js'
import { openNotesFsHost, openNotesTestDir, writeTestFiles } from './helpers/notes-test-harness.js'

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

async function fsSyncTarget(fs: ScopedNodeFs, id: string) {
  return { id, fs, tree: await scanVaultTreeEntriesWithFs(fs) }
}

test('markdown-links: extracts standard links only (zero WikiLinks) and rewrites renamed deep links', () => {
  const md = [
    '# 架构总览', '',
    '[核心设计](./design.md)、[上级索引](../index.md#overview)、[带空格](<sub/My Note (1).md> "title")、[再次引用](./design.md#section-2)。',
    '[默认库](screen:builtin:notes/library?path=topics%2Fspec.md)、[外部库](screen:builtin:notes/library?vault=work-docs&path=adr%2F001.md)。',
    '严禁 WikiLink：[[design]]、[[topics/spec|别名]]、[[work-docs:adr/001]]。',
    '忽略图片/非md/外部/锚点/越界/隐藏：![图](../assets/arch.png) ![误标](design.md) [PDF](../assets/spec.pdf) [官](https://example.com/a.md) [邮](mailto:a@b.com) [本](#s) [绝](/etc/passwd.md) [越](../../../secret.md) [隐](../.git/HEAD.md) [藏](.obsidian/app.md)。',
    '`[代码里](ignored-inline.md)`',
    '```markdown', '[代码块](ignored-fence.md)', '[跨库](screen:builtin:notes/library?vault=work-docs&path=ignored.md)', '```',
    '~~~md', '[波浪](ignored-tilde.md)', '~~~',
  ].join('\n')
  assert.deepEqual(extractStandardMarkdownNoteLinks(md, 'default', 'topics/overview.md').map((l) => `${l.toVault}:${l.toPath}`), [
    'default:topics/design.md', 'default:index.md', 'default:topics/sub/My Note (1).md', 'default:topics/spec.md', 'work-docs:adr/001.md',
  ])

  // A same-vault rename re-points a deep link and carries its location params verbatim; other-vault deep links are left alone.
  const rev = sha256Hex('x')
  const located = `[核心](screen:builtin:notes/library?path=topics%2Fdesign.md&anchor=L7-L9&revision=${rev})`
  const renamed = rewriteRelativeNoteLinksByMap(located, 'default', 'topics/overview.md', new Map([['topics/design.md', 'topics/design-v2.md']]))
  assert.equal(renamed.updatedCount, 1)
  assert.equal(renamed.markdown, `[核心](screen:builtin:notes/library?path=topics%2Fdesign-v2.md&anchor=L7-L9&revision=${rev})`)
  const otherVault = `[核心](screen:builtin:notes/library?vault=work-docs&path=topics%2Fdesign.md&anchor=L7)`
  assert.deepEqual(rewriteRelativeNoteLinksByMap(otherVault, 'default', 'topics/overview.md', new Map([['topics/design.md', 'topics/design-v2.md']])), { markdown: otherVault, updatedCount: 0 })
})

test('search-index: isolates DB, auto-rebuilds on schema mismatch/corruption, and ranks hybrid CJK + ASCII FTS5/LIKE safely', async (t) => {
  const dataDir = await openNotesTestDir(t, 'helmx-notes-index-search-')
  const dbPath = resolveNotesIndexDbPath(dataDir)
  assert.equal(path.basename(dbPath), NOTES_SEARCH_INDEX_FILENAME)

  const idx1 = new NotesSearchIndex(dbPath)
  idx1.upsertSingleNote('default', { path: 'topics/hello.md', content: 'Initial body.', modifiedAt: 1000, size: 13 })
  assert.equal(idx1.getStats().fileCount, 1)
  idx1.close()
  assert.ok(existsSync(dbPath) && !existsSync(path.join(dataDir, 'state.sqlite')))

  const tamperDb = new DatabaseSync(dbPath)
  tamperDb.prepare("UPDATE note_index_meta SET value = '999' WHERE key = 'schema_version'").run()
  tamperDb.close()
  const idx2 = new NotesSearchIndex(dbPath)
  assert.deepEqual({ rebuilt: idx2.wasRebuiltOnOpen, count: idx2.getStats().fileCount }, { rebuilt: true, count: 0 })
  idx2.close()

  await writeFile(dbPath, Buffer.from('not-a-valid-sqlite-header'))
  const idx = new NotesSearchIndex(dbPath)
  t.onTestFinished(() => idx.close())
  assert.equal(idx.wasRebuiltOnOpen, true)

  for (const [vault, p, content, mtime] of [
    ['default', 'topics/缓存.md', '---\ntags: ["性能"]\n---\n\n关于系统优化的说明。', 1_000],
    ['default', 'topics/缓存穿透防护方案.md', '---\ntags: ["高并发"]\n---\n\n使用布隆过滤器拦截非法请求。', 2_000],
    ['default', 'topics/微服务架构中的缓存策略.md', '结合本地与分布式策略。', 3_000],
    ['default', 'topics/接口限流.md', '令牌桶算法实现细节，支持配合缓存降级。', 4_000],
    ['default', '缓存/容量评估.md', '常规内存预算估算。', 5_000],
    ['default', 'topics/鉴权网关设计.md', '这是一段较长的前导说明用于测试摘要窗口截取逻辑，确保在长文本中能够准确居中定位目标关键词，避免把用户关心的上下文截断在窗口之外。\n在核心鉴权路径里我们引入了多级缓存与令牌签名校验机制，同时处理 100%_wildcard 特殊字符测试。', 6_000],
    ['work-docs', 'adr/Microservice Auth ADR.md', 'JWT token validation and 鉴权 gateway design for 微服务架构.', 7_000],
  ] as const) idx.upsertSingleNote(vault, { path: p, content, modifiedAt: mtime, size: Buffer.byteLength(content, 'utf8') })

  assert.deepEqual(idx.search({ query: '缓存' }).map((h) => h.path), [
    'topics/缓存.md', 'topics/缓存穿透防护方案.md', 'topics/微服务架构中的缓存策略.md', '缓存/容量评估.md', 'topics/鉴权网关设计.md', 'topics/接口限流.md',
  ])
  assert.deepEqual(idx.search({ query: '微服务架构' }).map((h) => `${h.vault}:${h.path}`), ['default:topics/微服务架构中的缓存策略.md', 'work-docs:adr/Microservice Auth ADR.md'])
  assert.deepEqual(idx.search({ query: '微服务架构 鉴权' }).map((h) => `${h.vault}:${h.path}`), ['work-docs:adr/Microservice Auth ADR.md'])
  assert.deepEqual(idx.search({ query: '鉴权', vault: 'default' }).map((h) => h.path), ['topics/鉴权网关设计.md'])
  const snip = idx.search({ query: '多级缓存' })[0]!.snippet
  assert.ok(snip.includes('多级缓存') && snip.length <= 150)
  assert.deepEqual(idx.search({ query: '100%_' }).map((h) => h.path), ['topics/鉴权网关设计.md'])
  assert.equal(idx.search({ query: '%' }).length, 1)
  assert.doesNotThrow(() => idx.search({ query: '"broken" OR NOT (title:*) \0 --' }))
  assert.deepEqual(idx.search({ query: 'adr/Microservice' }).map((h) => `${h.vault}:${h.path}`), ['work-docs:adr/Microservice Auth ADR.md'])
  assert.deepEqual(idx.search({ query: '', limit: 2 }).map((h) => `${h.vault}:${h.path}`), ['work-docs:adr/Microservice Auth ADR.md', 'default:topics/鉴权网关设计.md'])

  // Hit line = raw file line of the first matching term in the Markdown source (leading blank line + frontmatter counted,
  // BOM/CRLF neutral, case-insensitive, code fences included); title/path-only hits carry no line; empty query lists carry none.
  const readFileSyncLineMapContent = '\uFEFF\r\n---\r\ntags: ["x"]\r\n---\r\n\r\n# Redis 标题\r\n\r\n正文第一段。\r\n\r\n缓存关键字出现在这里 Redis。\r\n'
  idx.upsertSingleNote('default', { path: 'topics/line-map.md', modifiedAt: 8_000, size: 120, content: readFileSyncLineMapContent })
  idx.upsertSingleNote('default', { path: 'topics/only-in-filename.md', content: '正文没有任何相关词。', modifiedAt: 8_100, size: 30 })
  const hitOf = (query: string) => idx.search({ query, vault: 'default' }).find((h) => h.path === 'topics/line-map.md' || h.path === 'topics/only-in-filename.md')
  assert.deepEqual([hitOf('缓存关键字')?.line, hitOf('缓存关键字')?.endLine], [10, undefined])
  assert.deepEqual([hitOf('redis')?.line, hitOf('正文第一段')?.line, hitOf('line-map')?.line], [6, 8, undefined])
  assert.deepEqual([hitOf('only-in-filename')?.line, idx.search({ query: '', vault: 'default' })[0]?.line], [undefined, undefined])
  assert.deepEqual(idx.searchPage({ vault: 'default', query: '缓存关键字', limit: 1 }).hits.map((h) => [h.path, h.line]), [['topics/line-map.md', 10]])
  // The hit carries the indexed content revision (note_files.sha256), also for empty-query browsing.
  assert.equal(hitOf('缓存关键字')?.revision, sha256Hex(readFileSyncLineMapContent))
  assert.equal(idx.search({ query: '', vault: 'default' }).find((h) => h.path === 'topics/line-map.md')?.revision, sha256Hex(readFileSyncLineMapContent))
})

test('search-index: incremental syncAllVaults/syncVault, cross-vault backlinks, preserveVaultIds, vaultIds filter, and searchPage pagination', async (t) => {
  const host = await openNotesFsHost(t)
  const rootDir = await openNotesTestDir(t, 'helmx-notes-index-sync-', {
    'vault-default/topics/core.md': 'Self link excluded: [Self](./core.md).\nLocal Redis notes.\n',
    'vault-default/topics/guide.md': 'See [Core](./core.md) for boundaries.\n',
    'vault-work/specs/api.md': 'Depends on [Core](screen:builtin:notes/library?path=topics%2Fcore.md).\nRemote Redis cluster.\n',
  })
  const defaultVault = path.join(rootDir, 'vault-default')
  const workVault = path.join(rootDir, 'vault-work')
  await utimes(path.join(defaultVault, 'topics/core.md'), new Date(1_700_000_001_000), new Date(1_700_000_001_000))
  await utimes(path.join(defaultVault, 'topics/guide.md'), new Date(1_700_000_002_000), new Date(1_700_000_002_000))
  await utimes(path.join(workVault, 'specs/api.md'), new Date(1_700_000_005_000), new Date(1_700_000_005_000))

  const idx = new NotesSearchIndex(resolveNotesIndexDbPath(path.join(rootDir, 'data')))
  t.onTestFinished(() => idx.close())
  const defaultTarget = await fsSyncTarget(host.fsFor(defaultVault), 'default')
  const workTarget = await fsSyncTarget(host.fsFor(workVault), 'work-docs')

  assert.deepEqual(await idx.syncAllVaults([defaultTarget, workTarget]), { syncedVaults: 2, updatedNotes: 3, skippedNotes: 0, removedNotes: 0, removedVaults: 0 })
  assert.ok(idx.search({ query: 'Self link' }).some((h) => h.path === 'topics/core.md'))
  assert.equal((await idx.syncAllVaults([defaultTarget, workTarget])).skippedNotes, 3)
  const rescan = ({ id, fs }: Awaited<ReturnType<typeof fsSyncTarget>>) => ({ id, fs })
  assert.equal((await idx.syncAllVaults([rescan(defaultTarget), rescan(workTarget)])).skippedNotes, 3)
  assert.deepEqual(idx.getBacklinks('default', 'topics/core.md').map((b) => `${b.vault}:${b.path}`), ['work-docs:specs/api.md', 'default:topics/guide.md'])

  // preserveVaultIds preserves offline rows/backlinks while vaultIds filters online-only search
  assert.equal((await idx.syncAllVaults([defaultTarget], { preserveVaultIds: ['work-docs'] })).removedVaults, 0)
  assert.equal(idx.search({ query: 'Redis' }).length, 2)
  assert.equal(idx.getBacklinks('default', 'topics/core.md').length, 2)
  assert.deepEqual(idx.search({ query: 'Redis', vaultIds: ['default'] }).map((h) => `${h.vault}:${h.path}`), ['default:topics/core.md'])
  assert.deepEqual(idx.search({ query: 'Redis', vaultIds: [] }), [])

  // Unmounting work-docs purges its notes & backlinks; removeSingleNote clears backlink immediately
  assert.equal((await idx.syncAllVaults([defaultTarget])).removedVaults, 1)
  assert.deepEqual(idx.getBacklinks('default', 'topics/core.md').map((b) => `${b.vault}:${b.path}`), ['default:topics/guide.md'])
  idx.removeSingleNote('default', 'topics/guide.md')
  assert.deepEqual(idx.getBacklinks('default', 'topics/core.md'), [])

  // searchPage folder prefix & offset/hasMore pagination
  idx.upsertSingleNote('default', { path: 'inbox/2026-12/captured.md', title: 'Captured', content: 'FTS5 captured body.', modifiedAt: 1005, size: 19 })
  idx.upsertSingleNote('default', { path: 'topics/second.md', title: 'Topic', content: 'FTS5 topic body.', modifiedAt: 1004, size: 16 })
  assert.deepEqual(idx.searchPage({ query: 'FTS5', folder: 'inbox' }).hits.map((h) => h.path), ['inbox/2026-12/captured.md'])
  const p1 = idx.searchPage({ vault: 'default', query: 'FTS5', limit: 1, offset: 0 })
  const p2 = idx.searchPage({ vault: 'default', query: 'FTS5', limit: 1, offset: 1 })
  assert.ok(p1.hasMore && !p2.hasMore && p1.hits[0]?.path !== p2.hits[0]?.path)

  // Incremental syncVault skips unchanged files with 0 readNote calls and serves multi-line preview
  const files = new Map([
    ['inbox/a.md', { content: '# a\n\n第一行\n\n- 要点 1\n- 要点 2\n', mtimeMs: 1000 }],
    ['topics/b.md', { content: '---\ntags: ["arch"]\n---\n\n架构设计概述。\n', mtimeMs: 2000 }],
  ])
  const readCalls: string[] = []
  const fs = host.fsFor(defaultVault)
  fs.readText = async path => {
    readCalls.push(path)
    const file = files.get(path)!
    return { ...file, canonicalPath: path, size: Buffer.byteLength(file.content), sha256: `sha-${path}` }
  }
  const sync = async () => {
    const entries = [...files].map(([relPath, file]) => ({ relPath, mtimeMs: file.mtimeMs, size: Buffer.byteLength(file.content) }))
    return (await idx.syncVault({ id: 'v2', fs, tree: { entries, complete: true, vaultDir: defaultVault, dirs: [] } })).summary
  }
  assert.deepEqual(await sync(), { vaultId: 'v2', updated: 2, skipped: 0, removed: 0 })
  assert.equal(idx.listVaultSummaries('v2')[1]!.preview, '第一行\n\n- 要点 1\n- 要点 2')
  readCalls.length = 0
  assert.deepEqual(await sync(), { vaultId: 'v2', updated: 0, skipped: 2, removed: 0 })
  assert.deepEqual(readCalls, [])
  files.set('inbox/a.md', { content: '更新后的多行正文\n\n- 新要点\n', mtimeMs: 3000 })
  files.delete('topics/b.md')
  assert.deepEqual(await sync(), { vaultId: 'v2', updated: 1, skipped: 0, removed: 1 })
  assert.deepEqual(readCalls, ['inbox/a.md'])
  assert.equal(idx.listVaultSummaries('v2')[0]!.preview, '更新后的多行正文\n\n- 新要点')

  // Missing files outside a watch hint are unknown. Only an explicitly checked path may disappear.
  const partial = (p: string) => idx.syncVault({ id: 'v2', fs, tree: {
    entries: [], dirs: [], vaultDir: defaultVault, complete: true, onlyPaths: new Set([p]),
  } })
  assert.deepEqual((await partial('topics/b.md')).removedPaths, [])
  assert.deepEqual((await partial('inbox/a.md')).removedPaths, ['inbox/a.md'])
})

test('search-index: backlinks keep every reference occurrence with its Markdown source line range, actual excerpt and owning heading across vaults and renames', async (t) => {
  const host = await openNotesFsHost(t)
  const longLead = '很长的前导说明'.repeat(40)
  const guide = [
    '[顶部引用](./core.md) 出现在任何标题之前。',
    '',
    '# 指南',
    '',
    '## 安装',
    `先看 ${longLead}[核心](./core.md) 以及后续说明。`,
    '```md',
    '[代码块里的链接](./core.md)',
    '```',
    '## 细节',
    `- 第二次提及 \`code\` 与 [核心 二](<./core.md#intro> "标题")，以及跨行 [多行`,
    `标签](./core.md)。`,
    '### 子节',
    '内层 [core](./core.md) 引用；[越界](../../core.md)、[外链](https://example.com/core.md) 与 ![图](./core.md) 忽略。',
  ].join('\n')
  const rootDir = await openNotesTestDir(t, 'helmx-notes-backlinks-')
  const defaultVault = path.join(rootDir, 'vault-default')
  const workVault = path.join(rootDir, 'vault-work')
  await writeTestFiles(defaultVault, { 'topics/guide.md': guide, 'topics/core.md': '# Core\nSelf [link](./core.md) excluded.\n' })
  await writeTestFiles(workVault, { 'specs/api.md': '# API 规范\n\n## 依赖\nDepends on [Core](screen:builtin:notes/library?path=topics%2Fcore.md).\n' })
  await Promise.all([
    utimes(path.join(defaultVault, 'topics/guide.md'), new Date(1_700_000_002_000), new Date(1_700_000_002_000)),
    utimes(path.join(defaultVault, 'topics/core.md'), new Date(1_700_000_001_000), new Date(1_700_000_001_000)),
    utimes(path.join(workVault, 'specs/api.md'), new Date(1_700_000_005_000), new Date(1_700_000_005_000)),
  ])
  const idx = new NotesSearchIndex(resolveNotesIndexDbPath(path.join(rootDir, 'data')))
  t.onTestFinished(() => idx.close())
  const defaultTarget = await fsSyncTarget(host.fsFor(defaultVault), 'default')
  const workTarget = await fsSyncTarget(host.fsFor(workVault), 'work-docs')
  await idx.syncAllVaults([defaultTarget, workTarget])

  const pick = (b: { vault: string; path: string; line: number; endLine?: number }) => `${b.vault}:${b.path}#${b.line}${b.endLine !== undefined ? `-${b.endLine}` : ''}`
  const withoutRevision = <T extends { revision?: string }>({ revision, ...rest }: T): Omit<T, 'revision'> => { assert.match(revision ?? '', /^[0-9a-f]{64}$/); return rest }
  const back = idx.getBacklinks('default', 'topics/core.md')
  assert.deepEqual(back.map(pick), [
    'work-docs:specs/api.md#4', 'default:topics/guide.md#1', 'default:topics/guide.md#6', 'default:topics/guide.md#11', 'default:topics/guide.md#11-12', 'default:topics/guide.md#14',
  ])
  assert.deepEqual(withoutRevision(back[0]!), { vault: 'work-docs', path: 'specs/api.md', title: 'api', line: 4, heading: '依赖', excerpt: 'Depends on [Core](screen:builtin:notes/library?path=topics%2Fcore.md).' })
  assert.deepEqual(withoutRevision(back[1]!), { vault: 'default', path: 'topics/guide.md', title: 'guide', line: 1, excerpt: '[顶部引用](./core.md) 出现在任何标题之前。' })
  assert.deepEqual(withoutRevision(back[3]!), {
    vault: 'default', path: 'topics/guide.md', title: 'guide', line: 11, heading: '细节',
    excerpt: `- 第二次提及 \`code\` 与 [核心 二](<./core.md#intro> "标题")，以及跨行 [多行`,
  })
  assert.deepEqual(withoutRevision(back[4]!), {
    vault: 'default', path: 'topics/guide.md', title: 'guide', line: 11, endLine: 12, heading: '细节',
    excerpt: '- 第二次提及 `code` 与 [核心 二](<./core.md#intro> "标题")，以及跨行 [多行\n标签](./core.md)。',
  })
  assert.deepEqual(withoutRevision(back[5]!), {
    vault: 'default', path: 'topics/guide.md', title: 'guide', line: 14, heading: '子节',
    excerpt: '内层 [core](./core.md) 引用；[越界](../../core.md)、[外链](https://example.com/core.md) 与 ![图](./core.md) 忽略。',
  })
  const windowed = back[2]!
  assert.ok(windowed.heading === '安装' && windowed.line === 6 && windowed.endLine === undefined)
  assert.ok(windowed.excerpt.startsWith('…') && windowed.excerpt.includes('[核心](./core.md)') && windowed.excerpt.length <= 242, windowed.excerpt)
  assert.deepEqual(idx.getBacklinks('work-docs', 'specs/api.md'), [])
  assert.ok(back[0]!.revision === sha256Hex('# API 规范\n\n## 依赖\nDepends on [Core](screen:builtin:notes/library?path=topics%2Fcore.md).\n') && back[1]!.revision === sha256Hex(guide))

  // Renaming the referencing note moves its occurrences (same source lines); rewriting the target's incoming links re-points them.
  const fixGuideMtime = (name: string) => utimes(path.join(defaultVault, 'topics', name), new Date(1_700_000_002_000), new Date(1_700_000_002_000))
  const resyncDefault = () => idx.syncVault({ id: defaultTarget.id, fs: defaultTarget.fs })
  await rm(path.join(defaultVault, 'topics/guide.md'))
  await writeTestFiles(defaultVault, { 'topics/guide-renamed.md': guide.replace('[顶部引用](./core.md)', '[顶部引用](./core.md) ') })
  await fixGuideMtime('guide-renamed.md')
  await resyncDefault()
  assert.deepEqual(idx.getBacklinks('default', 'topics/core.md').map(pick), [
    'work-docs:specs/api.md#4', 'default:topics/guide-renamed.md#1', 'default:topics/guide-renamed.md#6', 'default:topics/guide-renamed.md#11', 'default:topics/guide-renamed.md#11-12', 'default:topics/guide-renamed.md#14',
  ])
  await rm(path.join(defaultVault, 'topics/core.md'))
  const rewritten = guide.replaceAll('./core.md', './kernel.md')
  await writeTestFiles(defaultVault, { 'topics/kernel.md': '# Kernel\n', 'topics/guide-renamed.md': rewritten })
  await fixGuideMtime('guide-renamed.md')
  await resyncDefault()
  const moved = idx.getBacklinks('default', 'topics/kernel.md')
  assert.deepEqual(moved.map(pick), ['default:topics/guide-renamed.md#1', 'default:topics/guide-renamed.md#6', 'default:topics/guide-renamed.md#11', 'default:topics/guide-renamed.md#11-12', 'default:topics/guide-renamed.md#14'])
  // The cross-vault deep link in api.md is not rewritten by a same-vault rename (existing behaviour): it keeps pointing at the old path.
  assert.deepEqual(idx.getBacklinks('default', 'topics/core.md').map(pick), ['work-docs:specs/api.md#4'])
  assert.ok(moved[0]!.excerpt === '[顶部引用](./kernel.md) 出现在任何标题之前。' && moved[2]!.heading === '细节' && moved[2]!.excerpt.includes('[核心 二](<./kernel.md#intro>') && moved[3]!.excerpt.includes('[多行\n标签](./kernel.md)'))

  // Direct upsert/remove (edit, rename, delete actions) rebuild or drop occurrences immediately.
  idx.upsertSingleNote('default', { path: 'topics/guide-renamed.md', content: '# 指南\n只保留一次 [核心](./kernel.md)。\n', modifiedAt: 9_000, size: 40 })
  assert.deepEqual(idx.getBacklinks('default', 'topics/kernel.md').map((b) => [b.path, b.line, b.heading, b.excerpt]), [['topics/guide-renamed.md', 2, '指南', '只保留一次 [核心](./kernel.md)。']])
  idx.removeSingleNote('default', 'topics/guide-renamed.md')
  assert.deepEqual(idx.getBacklinks('default', 'topics/kernel.md'), [])
})

test('markdown sections and @note#section completion: nested ranges end before the next same-or-higher heading, frontmatter comments are not headings', () => {
  const md = ['---', '# tags comment', 'tags: ["a"]', '---', '', '# Top', 'intro', '## Sub', '### Deep', 'deep body', '', '## Sub2', '```md', '# not a heading', '```', 'x', ''].join('\n')
  assert.deepEqual(buildMarkdownSections(md), [
    { level: 1, text: 'Top', line: 6, endLine: 16 },
    { level: 2, text: 'Sub', line: 8, endLine: 10 },
    { level: 3, text: 'Deep', line: 9, endLine: 10 },
    { level: 2, text: 'Sub2', line: 12, endLine: 16 },
  ])
  assert.deepEqual(buildMarkdownSections('---\n---\n# Real\n'), [{ level: 1, text: 'Real', line: 3, endLine: 3 }])
  assert.deepEqual(buildMarkdownSections('no headings\n'), [])

  const hit = { vault: 'work-docs', path: 'specs/api.md', title: 'api', excerpt: '', snippet: '', modifiedAt: 1, score: 900, line: 6 }
  const bindingId = '1'.repeat(32)
  const vaultMap = new Map([['work-docs', { bindingId, id: 'work-docs', label: 'Handbook', nodeId: 'local', path: '/x', isDefault: false, exists: true, online: true }]])
  const items = toSectionCompletionItems(hit, buildMarkdownSections(md).filter((s) => s.text.toLowerCase().includes('sub')), vaultMap, (s) => s, 50, sha256Hex(md))
  assert.ok(items.every(({ reference }) => reference.expectedRevision === sha256Hex(md)))
  assert.deepEqual(items.map((i) => [i.label, i.reference.range, i.reference.label, i.reference.target]), [
    ['Sub', { startLine: 8, endLine: 10 }, 'api#Sub', 'screen:builtin:notes/library?vault=work-docs&path=specs%2Fapi.md&anchor=L8-L10&revision=' + sha256Hex(md) + '&binding=' + bindingId],
    ['Sub2', { startLine: 12, endLine: 16 }, 'api#Sub2', 'screen:builtin:notes/library?vault=work-docs&path=specs%2Fapi.md&anchor=L12-L16&revision=' + sha256Hex(md) + '&binding=' + bindingId],
  ])
  assert.deepEqual(items.map((i) => i.reference?.hint), ['Handbook · specs/api.md#L8-L10', 'Handbook · specs/api.md#L12-L16'])
  assert.equal(items[0]!.insertText, '')
  assert.equal(buildNoteDeepLinkTarget('topics/a.md', 'default', { line: 12, endLine: 12 }), 'screen:builtin:notes/library?path=topics%2Fa.md&anchor=L12')
  assert.equal(buildNoteDeepLinkTarget('topics/a.md', 'default', { line: 0 }), 'screen:builtin:notes/library?path=topics%2Fa.md')
  assert.equal(buildNoteDeepLinkTarget('topics/a.md', 'default', undefined, sha256Hex('x')), 'screen:builtin:notes/library?path=topics%2Fa.md&revision=' + sha256Hex('x'))
  assert.equal(buildNoteDeepLinkTarget('topics/a.md', 'default', { line: 3, endLine: 9 }, sha256Hex('x')), `screen:builtin:notes/library?path=topics%2Fa.md&anchor=L3-L9&revision=${sha256Hex('x')}`)
  assert.equal(buildNoteDeepLinkTarget('topics/a.md', 'default', { line: 3 }, 'not-a-sha'), 'screen:builtin:notes/library?path=topics%2Fa.md&anchor=L3')
  const withRevision = toSectionCompletionItems(hit, buildMarkdownSections(md).slice(0, 1), vaultMap, (s) => s, 5, sha256Hex('x'))[0]!
  assert.equal(withRevision.reference?.target, 'screen:builtin:notes/library?vault=work-docs&path=specs%2Fapi.md&anchor=L6-L16&revision=' + sha256Hex('x') + '&binding=' + bindingId)
  assert.equal(toSectionCompletionItems(hit, buildMarkdownSections(md), vaultMap, (s) => s, 1, sha256Hex(md)).length, 1)
})

test('vault sync reconciles explicit paths, empty directories, equal metadata, partial scans and unwatched queries', async t => {
  const host = await openNotesFsHost(t)
  const root = await openNotesTestDir(t, 'helmx-vault-sync-', { 'a.md': '# Alpha', 'sub/b.md': '# Bravo' })
  const dataDir = await openNotesTestDir(t, 'helmx-vault-sync-db-', {})
  const fs = host.fsFor(root)
  const target = { id: 'default', nodeId: 'local', fs }
  let scans = 0
  let truncated = false
  let failed = false
  const originalScan = fs.scanTree.bind(fs)
  const originalRead = fs.readText.bind(fs)
  fs.scanTree = async (opts, signal) => {
    scans++
    const tree = await originalScan(opts, signal)
    return truncated ? { ...tree, entries: [], truncated: true } : tree
  }
  fs.readText = async (p, opts) => {
    if (failed) throw new Error('transient read failure')
    return originalRead(p, opts)
  }
  const index = createNotesIndexSync({
    dataDir, host: { scopedFs: () => fs, isClosing: false },
    resolveDefaultVaultCoordinates: async () => ({ nodeId: 'local', vaultDir: root }),
    listAllVaults: async () => [{
      id: 'default', bindingId: '1'.repeat(32), label: 'Notes', path: root, nodeId: 'local', online: true, exists: true, isDefault: true,
    }],
  })
  t.onTestFinished(() => index.stop())
  let watched = true
  const sync = createNotesVaultSync(index, () => watched)
  const file = path.join(root, 'a.md')
  const fixed = new Date('2025-01-01')
  await utimes(file, fixed, fixed)
  await sync.sync(target, null)
  assert.equal(sync.snapshot(target)?.notes.length, 2)
  assert.deepEqual(sync.snapshot(target, 'sub')?.notes.map(n => n.path), ['sub/b.md'])
  await writeFile(file, '# Other')
  await utimes(file, fixed, fixed)
  assert.deepEqual((await sync.sync(target, ['a.md', 'a.md'])).paths, ['a.md'])
  assert.deepEqual((await sync.sync(target, ['a.md'])).paths, [])
  assert.equal(scans, 1)
  assert.equal(index.get().search({ query: 'Other' }).length, 1)
  await writeFile(file, '# Mixed')
  await utimes(file, fixed, fixed)
  assert.deepEqual((await sync.sync(target, ['a.md', 'file.txt'])).paths, ['a.md'])
  assert.equal(index.get().search({ query: 'Mixed' }).length, 1)
  await mkdir(path.join(root, 'empty'))
  assert.equal((await sync.sync(target, ['empty'])).tree, true)
  assert.ok(sync.snapshot(target)?.tree.some(n => n.path === 'empty'))
  await rm(file)
  truncated = true
  assert.deepEqual((await sync.sync(target, null)).paths, [])
  truncated = false
  failed = true
  assert.deepEqual((await sync.sync(target, null)).paths, [])
  assert.equal(sync.snapshot(target)?.notes.length, 2)
  // A failed read of b cannot invalidate a confirmed absence of a, or extend a watched TTL.
  assert.deepEqual((await sync.sync(target, ['a.md', 'sub/b.md'])).paths, ['a.md'])
  failed = false
  const beforeRetry = scans
  await index.syncAllVaults()
  assert.equal(scans, beforeRetry + 1)
  assert.deepEqual((await sync.sync(target, ['a.md'])).paths, [])
  assert.deepEqual(sync.snapshot(target)?.notes.map(n => n.path), ['sub/b.md'])
  const count = scans
  await index.syncAllVaults()
  assert.equal(scans, count)
  sync.release(target.id)
  assert.equal(sync.snapshot(target), undefined)
  await writeFile(file, '# Unwatched [link](./sub/b.md)')
  await index.syncAllVaults()
  assert.equal(index.get().getBacklinks('default', 'sub/b.md').length, 1)
  assert.equal(sync.snapshot(target), undefined)

  const entered = deferred()
  const resume = deferred()
  const first = index.run(async () => {
    entered.resolve()
    await resume.promise
  })
  await entered.promise
  const pending = sync.sync(target, null)
  sync.release(target.id)
  resume.resolve()
  await Promise.all([first, pending])
  assert.equal(sync.snapshot(target), undefined)
  const controller = new AbortController()
  controller.abort()
  watched = false
  await sync.sync(target, null)
  assert.equal(sync.snapshot(target)?.notes.length, 2)
  // Let the scheduled eviction run while the next scan is still queued. An aborted
  // trailing request must not prevent eviction once the queue drains.
  const barrier = index.run(() => new Promise<void>(resolve => setImmediate(resolve)))
  await Promise.all([
    barrier, sync.sync(target, null),
    assert.rejects(sync.sync(target, null, controller.signal), { name: 'AbortError' }),
  ])
  assert.equal(sync.snapshot(target)?.notes.length, 2)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sync.snapshot(target), undefined)
})

test('incomplete single and forced scans discard a previously fresh remote TTL', async t => {
  const dataDir = await openNotesTestDir(t)
  const root = await openNotesTestDir(t, 'notes-ttl-', { 'a.md': '# Alpha' })
  const fs = (await openNotesFsHost(t)).fsFor(root)
  const vault = { id: 'default', bindingId: '1'.repeat(32), label: 'Notes', path: root, nodeId: 'remote', online: true, exists: true, isDefault: true }
  const index = createNotesIndexSync({
    dataDir, host: { scopedFs: () => fs, isClosing: false },
    resolveDefaultVaultCoordinates: async () => ({ nodeId: vault.nodeId, vaultDir: root }),
    listAllVaults: async () => [vault],
  })
  t.onTestFinished(() => index.stop())
  const scan = fs.scanTree.bind(fs)
  let scans = 0
  let truncated = false
  fs.scanTree = async (...args) => {
    scans++
    const tree = await scan(...args)
    return truncated ? { ...tree, entries: [], truncated: true } : tree
  }
  await index.syncVault(vault)
  await index.syncAllVaults()
  assert.equal(scans, 1)
  for (const sync of [() => index.syncVault(vault), () => index.syncAllVaults(undefined, { force: true })]) {
    const before: number = scans
    truncated = true
    await sync()
    truncated = false
    await index.syncAllVaults()
    assert.equal(scans, before + 2)
  }
})

test('renaming rewrites prose after inline and fenced code without touching code or CRLF', () => {
  const link = '[target](old.md#intro)'
  const moved = '[target](new.md#intro)'
  const code = ['```md', link, '```', `\`${link}\``].join('\r\n')
  const result = rewriteRelativeNoteLinksByMap(`${code} ${link}\r\n`, 'default', 'index.md', new Map([['old.md', 'new.md']]))
  assert.deepEqual(result, { markdown: `${code} ${moved}\r\n`, updatedCount: 1 })
})

test('failed index sync stops admission and drains outstanding reads before releasing the vault', async t => {
  const host = await openNotesFsHost(t)
  const root = await openNotesTestDir(t, 'helmx-index-drain-')
  const fs = host.fsFor(root)
  const index = new NotesSearchIndex(':memory:')
  t.onTestFinished(() => index.close())
  const entries = Array.from({ length: FS_CONCURRENT_READS * 2 }, (_, i) => ({ relPath: `${i}.md`, mtimeMs: 1, size: 1 }))
  const release = deferred<void>()
  let reads = 0, settled = false
  fs.readText = async path => {
    reads++
    if (path === '0.md') throw new HelmxError('node_offline', 'offline', 409)
    await release.promise
    return { canonicalPath: path, content: 'x', sha256: 'x', size: 1, mtimeMs: 1 }
  }
  const sync = index.syncVault({ id: 'default', fs, tree: { entries, dirs: [], vaultDir: root, complete: true } })
  const rejected = assert.rejects(sync.finally(() => { settled = true }), { code: 'node_offline' })
  await new Promise(resolve => setImmediate(resolve))
  const settledEarly = settled
  release.resolve()
  await rejected
  assert.equal(settledEarly, false)
  assert.equal(reads, FS_CONCURRENT_READS)
  assert.equal(index.getStats().fileCount, 0)
})
