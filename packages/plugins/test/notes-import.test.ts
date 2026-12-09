/**
 * Unit & real `KernelRuntime` tests for `builtin:notes.import`:
 * - Lossless frontmatter merging (verbatim when no additions, merges tags/source without duplicate `---`,
 *   preserves existing `source:`, CRLF, BOM, and arbitrary YAML keys);
 * - Strict UTF-8 / binary / size-limit validation (`400 validation_error`, `413 notes_file_too_large`);
 * - Importing from conversation `artifactId` (via `ctx.host.readArtifact`) with secret redaction,
 *   FTS5 indexing, provenance link, compact return (no full `content` echo), and unique collision suffixes;
 * - Importing from `sourcePath` (relative to conversation cwd, absolute path, external Vault);
 * - Mutual exclusion validation, `Profile.restrictToCwd` boundary guard, and remote-node online/offline honesty.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import {
  NOTES_MAX_FILE_BYTES,
  NOTES_PLUGIN_ID,
  type ImportNoteResult,
  type NoteReadResult,
  type SearchNotesResult,
} from '../src/notes/contracts.js'
import { decodeStrictUtf8NoteText, mergeImportedNoteFrontmatter } from '../src/notes/import-note.js'
import {
  PNG_1X1_BYTES,
  createSimulatedRemoteFabricFactory,
  openNotesTestDir,
  openNotesTestVault,
  openSimulatedRemoteKernel,
} from './helpers/notes-test-harness.js'
import { assertRejectsCode, cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'

test('mergeImportedNoteFrontmatter: lossless behavior across plain, frontmatter, CRLF, BOM, and existing source cases', () => {
  // 1. Plain text with no extra metadata -> untouched verbatim
  const plain = '# Title\n\nBody paragraph.\n'
  assert.equal(mergeImportedNoteFrontmatter(plain), plain)

  // 2. Plain text with tags + sourceUrl -> minimal frontmatter prepended
  const withMeta = mergeImportedNoteFrontmatter(plain, {
    tags: ['design', '  arch  ', 'design'],
    sourceUrl: 'helmx://conversation/12',
  })
  assert.equal(
    withMeta,
    '---\ntags: ["design","arch"]\nsource: "helmx://conversation/12"\n---\n\n# Title\n\nBody paragraph.\n',
  )

  // 3. Existing YAML frontmatter (block tags + custom field + CRLF + BOM) -> merges cleanly without double ---
  const existing = '\uFEFF---\r\nauthor: Alice\r\ntags:\r\n  - alpha\r\n  - beta\r\n---\r\n\r\nHello world\r\n'
  const merged = mergeImportedNoteFrontmatter(existing, {
    tags: ['beta', 'gamma'],
    sourceUrl: 'helmx://conversation/9',
  })
  assert.equal(
    merged,
    '\uFEFF---\r\nauthor: Alice\r\ntags: ["alpha","beta","gamma"]\r\nsource: "helmx://conversation/9"\r\n---\r\n\r\nHello world\r\n',
  )
  assert.equal((merged.match(/^\uFEFF?---/gm) ?? []).length, 2, 'must never emit duplicate YAML frontmatter blocks')

  // 4. Existing source key is never overwritten
  const withExistingSource = '---\nsource: "https://example.com/spec"\n---\n\nSpec body\n'
  assert.equal(
    mergeImportedNoteFrontmatter(withExistingSource, { sourceUrl: 'helmx://conversation/99' }),
    withExistingSource,
  )
})

test('decodeStrictUtf8NoteText: rejects binary NUL bytes, invalid UTF-8 sequences, and payloads over 1 MiB', () => {
  assert.equal(decodeStrictUtf8NoteText(new TextEncoder().encode('# 你好\n'), 'ok.md'), '# 你好\n')
  assert.equal(decodeStrictUtf8NoteText(new Uint8Array(0), 'empty.md'), '')

  assert.throws(
    () => decodeStrictUtf8NoteText(PNG_1X1_BYTES, 'pic.png'),
    (err: unknown) => err instanceof Error && (err as { code?: string; status?: number }).code === 'validation_error' && (err as { status?: number }).status === 400,
  )
  assert.throws(
    () => decodeStrictUtf8NoteText(new Uint8Array([0x61, 0x00, 0x62]), 'nul.bin'),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'validation_error',
  )
  assert.throws(
    () => decodeStrictUtf8NoteText(new Uint8Array([0xff, 0xfe]), 'bad-utf8.md'),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'validation_error',
  )
  assert.throws(
    () => decodeStrictUtf8NoteText(new Uint8Array(NOTES_MAX_FILE_BYTES + 1), 'huge.md'),
    (err: unknown) => err instanceof Error && (err as { code?: string; status?: number }).code === 'notes_file_too_large' && (err as { status?: number }).status === 413,
  )
})

test('builtin:notes.import: imports conversation artifact losslessly, redacts secrets, indexes FTS5, and avoids echoing full content', async (t) => {
  const h = await openNotesTestVault(t)
  const stagingDir = await openNotesTestDir(t, 'helmx-notes-import-art-')
  const conv = await h.kernel.conversations.createConversation({ profileId: 'assistant', title: 'Design Session' })
  const secretValue = 'sk-notes-import-secret-999999'
  h.kernel.stash.addRedaction(secretValue)

  const artifactContent = '---\nowner: team-core\ntags: ["rfc"]\n---\n\n# Microkernel Notes\n\nToken: ' + secretValue + '\n'
  const artifactFile = path.join(stagingDir, 'microkernel-notes.md')
  await writeFile(artifactFile, artifactContent, 'utf8')
  const artifact = await h.kernel.artifacts.register(conv.id, artifactFile, {
    name: 'microkernel-notes.md',
    mimeType: 'text/markdown',
  })

  const revBefore = h.readRev()
  const imported = await h.invoke<ImportNoteResult>(
    'import',
    { artifactId: artifact.id, tags: ['rfc', 'imported'] },
    { conversationId: conv.id },
  )

  assert.equal(imported.vault, 'default')
  assert.equal(imported.nodeId, 'local')
  assert.equal(imported.sourceKind, 'artifact')
  assert.equal(imported.title, 'microkernel-notes')
  assert.ok(imported.path.startsWith('inbox/'))
  assert.ok(imported.path.endsWith('/microkernel-notes.md'))
  assert.deepEqual(imported.tags, ['rfc', 'imported'])
  assert.deepEqual(imported.sourceConversation, { conversationId: conv.id })
  assert.equal('content' in (imported as unknown as Record<string, unknown>), false, 'compact import response must not echo full content')
  assert.ok(imported.target.startsWith('screen:builtin:notes/library?path='))
  assert.ok(h.readRev() > revBefore, 'import bumps meta.rev')

  const saved = await h.invoke<NoteReadResult>('read', { path: imported.path })
  assert.ok(!saved.content.includes(secretValue), 'registered secret must be redacted before persisting')
  assert.ok(saved.content.includes('owner: team-core'), 'existing frontmatter field preserved')
  assert.ok(saved.content.includes(`source: "helmx://conversation/${conv.id}"`), 'conversation provenance added')
  assert.ok(saved.content.includes('# Microkernel Notes'))

  const hits = await h.invoke<SearchNotesResult>('search', { query: 'Microkernel', sourceConversationId: conv.id })
  assert.ok(hits.hits.some((hit) => hit.path === imported.path))

  // Second import with same artifact allocates collision-safe " 2" suffix without overwriting
  const second = await h.invoke<ImportNoteResult>(
    'import',
    { artifactId: artifact.id },
    { conversationId: conv.id },
  )
  assert.equal(second.title, 'microkernel-notes 2')
  assert.notEqual(second.path, imported.path)

  // Binary artifact rejected cleanly
  const pngFile = path.join(stagingDir, 'diagram.png')
  await writeFile(pngFile, PNG_1X1_BYTES)
  const pngArtifact = await h.kernel.artifacts.register(conv.id, pngFile, {
    name: 'diagram.png',
    mimeType: 'image/png',
  })
  await assertRejectsCode(
    () => h.invoke('import', { artifactId: pngArtifact.id }, { conversationId: conv.id }),
    'validation_error',
    400,
  )
})

test('builtin:notes.import: imports relative/absolute sourcePath, enforces mutual exclusion & Profile.restrictToCwd', async (t) => {
  const h = await openNotesTestVault(t)
  const workDir = await openNotesTestDir(t, 'helmx-notes-import-cwd-')
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-import-out-')
  const extVaultDir = await openNotesTestDir(t, 'helmx-notes-import-ext-')

  await mkdir(path.join(workDir, 'docs'), { recursive: true })
  await writeFile(path.join(workDir, 'docs', 'spec.md'), '# Relative Spec\n\nBody text.\n', 'utf8')
  await writeFile(path.join(outsideDir, 'outside.md'), '# Outside Spec\n\nSecret doc.\n', 'utf8')

  const conv = await h.kernel.conversations.createConversation({
    profileId: 'assistant',
    title: 'Workspace Session',
    cwd: workDir,
  })

  // Mutual exclusion & validation checks
  await assertRejectsCode(() => h.invoke('import', {}, { conversationId: conv.id }), 'validation_error', 400)
  await assertRejectsCode(
    () => h.invoke('import', { sourcePath: 'docs/spec.md', artifactId: 'art-1' }, { conversationId: conv.id }),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => h.invoke('import', { artifactId: 'art-1', nodeId: 'local' }, { conversationId: conv.id }),
    'validation_error',
    400,
  )
  await assertRejectsCode(() => h.invoke('import', { artifactId: 'art-1' }), 'validation_error', 400)
  await assertRejectsCode(() => h.invoke('import', { sourcePath: 'docs/spec.md' }), 'validation_error', 400)

  // Relative sourcePath resolves against conversation cwd; mounts external vault too
  await h.invoke('add_vault', { path: extVaultDir, id: 'work', label: 'Work' })
  const imported = await h.invoke<ImportNoteResult>(
    'import',
    { sourcePath: 'docs/spec.md', vault: 'work', folder: 'specs', title: 'API Spec' },
    { conversationId: conv.id },
  )
  assert.equal(imported.vault, 'work')
  assert.equal(imported.sourceKind, 'file')
  assert.equal(imported.path, 'specs/API Spec.md')
  assert.equal(imported.title, 'API Spec')
  const onDisk = await readFile(path.join(extVaultDir, 'specs', 'API Spec.md'), 'utf8')
  assert.ok(onDisk.includes('# Relative Spec'))
  assert.ok(onDisk.includes(`source: "helmx://conversation/${conv.id}"`))

  // Profile.restrictToCwd blocks outside-cwd absolute path while allowing inside-cwd file
  await h.kernel.profiles.save({
    id: 'sandboxed',
    name: 'Sandboxed',
    nodeId: 'local',
    restrictToCwd: true,
    cwd: workDir,
    system: 'Restricted profile.',
  })
  const restrictedConv = await h.kernel.conversations.createConversation({
    profileId: 'sandboxed',
    title: 'Restricted Session',
    cwd: workDir,
  })
  await assertRejectsCode(
    () => h.invoke('import', { sourcePath: path.join(outsideDir, 'outside.md') }, { conversationId: restrictedConv.id }),
    'path_outside_workspace',
    403,
  )
  const allowedInside = await h.invoke<ImportNoteResult>(
    'import',
    { sourcePath: 'docs/spec.md' },
    { conversationId: restrictedConv.id },
  )
  assert.equal(allowedInside.title, 'spec')
})

test('builtin:notes.import: cross-node remote sourcePath imports when online and fails fast with 409 node_offline when offline', async (t) => {
  const dataDir = await makeTempDir('helmx-notes-import-remote-')
  const remoteRoot = await makeTempDir('helmx-notes-import-remote-node-')
  t.onTestFinished(async () => {
    await cleanupDir(dataDir)
    await cleanupDir(remoteRoot)
  })

  const remoteReportPath = path.join(remoteRoot, 'remote-report.md')
  await writeFile(remoteReportPath, '# Remote Report\n\nCollected on linux node.\n', 'utf8')

  const sim = createSimulatedRemoteFabricFactory([
    {
      nodeId: 'remote-box',
      platform: process.platform === 'win32' ? 'win32' : 'linux',
      online: true,
    },
  ])

  const { kernel } = await openSimulatedRemoteKernel({
    dataDir,
    simFactory: sim.factory,
    nodeIds: ['remote-box'],
  })
  t.onTestFinished(async () => {
    await kernel.close()
  })

  const imported = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import', {
    sourcePath: remoteReportPath,
    nodeId: 'remote-box',
  })) as ImportNoteResult

  assert.equal(imported.sourceKind, 'file')
  assert.equal(imported.title, 'remote-report')
  const read = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: imported.path })) as NoteReadResult
  assert.equal(read.content, '# Remote Report\n\nCollected on linux node.\n')

  sim.setOnline('remote-box', false)
  await assertRejectsCode(
    () =>
      kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import', {
        sourcePath: remoteReportPath,
        nodeId: 'remote-box',
      }),
    'node_offline',
    409,
  )
})
