/**
 * Unit & real `KernelRuntime` tests for `builtin:notes.import`:
 * UTF-8/size validation, artifact import + redaction + collision suffix, relative/absolute sourcePath,
 * mutual exclusion, Profile.restrictToCwd guard, and cross-node remote online/offline honesty.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { NOTES_MAX_FILE_BYTES, NOTES_PLUGIN_ID, type ImportNoteResult, type NoteReadResult, type SearchNotesResult } from '../src/notes/contracts.js'
import { decodeStrictUtf8NoteText } from '../src/notes/import-note.js'
import { PNG_1X1_BYTES, createSimulatedRemoteFabricFactory, openNotesTestDir, openNotesTestVault, openSimulatedRemoteKernel } from './helpers/notes-test-harness.js'
import { assertRejectsCode } from './helpers/plugin-test-env.js'

test('decodeStrictUtf8NoteText: rejects binary NUL bytes, invalid UTF-8, and >1 MiB payloads', () => {
  assert.equal(decodeStrictUtf8NoteText(new TextEncoder().encode('# 你好\n'), 'ok.md'), '# 你好\n')
  assert.equal(decodeStrictUtf8NoteText(new Uint8Array(0), 'empty.md'), '')
  for (const [bytes, code, status] of [
    [PNG_1X1_BYTES, 'validation_error', 400],
    [new Uint8Array([0x61, 0x00, 0x62]), 'validation_error', 400],
    [new Uint8Array([0xff, 0xfe]), 'validation_error', 400],
    [new Uint8Array(NOTES_MAX_FILE_BYTES + 1), 'notes_file_too_large', 413],
  ] as const) {
    assert.throws(() => decodeStrictUtf8NoteText(bytes, 'f.md'), (e: unknown) => (e as { code?: string; status?: number }).code === code && (e as { status?: number }).status === status)
  }
})

test('builtin:notes.import: artifact import, relative/absolute sourcePath, restrictToCwd, and remote node honesty', async (t) => {
  const h = await openNotesTestVault(t)
  const staging = await openNotesTestDir(t, 'helmx-notes-import-art-')
  const workDir = await openNotesTestDir(t, 'helmx-notes-import-cwd-', { 'docs/spec.md': '# Relative Spec\n\nBody.\n' })
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-import-out-', { 'outside.md': '# Outside\n' })
  const extVaultDir = await openNotesTestDir(t, 'helmx-notes-import-ext-')

  const conv = await h.kernel.conversations.createConversation({ profileId: 'assistant', title: 'Design', cwd: workDir })
  const secret = 'sk-notes-import-secret-999999'
  h.kernel.stash.addRedaction(secret)

  const artFile = path.join(staging, 'microkernel-notes.md')
  await writeFile(artFile, `# Microkernel Notes\n\nToken: ${secret}\n`, 'utf8')
  const art = await h.kernel.artifacts.register(conv.id, artFile, { name: 'microkernel-notes.md', mimeType: 'text/markdown' })

  const rev0 = h.readRev()
  const imp = await h.invoke<ImportNoteResult>('import', { artifactId: art.id }, { conversationId: conv.id })
  assert.ok(imp.sourceKind === 'artifact' && imp.title === 'microkernel-notes' && imp.path.startsWith('inbox/') && !('content' in imp) && h.readRev() > rev0)
  const saved = await h.invoke<NoteReadResult>('read', { path: imp.path })
  assert.ok(!saved.content.includes(secret) && saved.content.startsWith('# Microkernel Notes\n'))
  assert.ok((await h.invoke<SearchNotesResult>('search', { query: 'Microkernel' })).hits.some((x) => x.path === imp.path))
  assert.equal((await h.invoke<ImportNoteResult>('import', { artifactId: art.id }, { conversationId: conv.id })).title, 'microkernel-notes 2')

  const pngFile = path.join(staging, 'diagram.png')
  await writeFile(pngFile, PNG_1X1_BYTES)
  const pngArt = await h.kernel.artifacts.register(conv.id, pngFile, { name: 'diagram.png', mimeType: 'image/png' })
  await assertRejectsCode(() => h.invoke('import', { artifactId: pngArt.id }, { conversationId: conv.id }), 'validation_error', 400)

  // Mutual exclusion & validation matrix
  for (const [input, ctx] of [
    [{}, { conversationId: conv.id }], [{ sourcePath: 'docs/spec.md', artifactId: 'a1' }, { conversationId: conv.id }],
    [{ artifactId: 'a1', nodeId: 'local' }, { conversationId: conv.id }], [{ artifactId: 'a1' }, undefined], [{ sourcePath: 'docs/spec.md' }, undefined],
  ] as const) await assertRejectsCode(() => h.invoke('import', { ...input }, ctx), 'validation_error', 400)

  await h.invoke('add_vault', { path: extVaultDir, id: 'work', label: 'Work' })
  const relImp = await h.invoke<ImportNoteResult>('import', { sourcePath: 'docs/spec.md', vault: 'work', folder: 'specs', title: 'API Spec' }, { conversationId: conv.id })
  assert.deepEqual({ vault: relImp.vault, kind: relImp.sourceKind, path: relImp.path }, { vault: 'work', kind: 'file', path: 'specs/API Spec.md' })
  assert.equal(await readFile(path.join(extVaultDir, 'specs/API Spec.md'), 'utf8'), '# Relative Spec\n\nBody.\n')

  // Profile.restrictToCwd
  await h.kernel.profiles.save({ id: 'sandboxed', name: 'S', nodeId: 'local', restrictToCwd: true, cwd: workDir })
  const rConv = await h.kernel.conversations.createConversation({ profileId: 'sandboxed', cwd: workDir })
  await assertRejectsCode(() => h.invoke('import', { sourcePath: path.join(outsideDir, 'outside.md') }, { conversationId: rConv.id }), 'path_outside_workspace', 403)
  assert.equal((await h.invoke<ImportNoteResult>('import', { sourcePath: 'docs/spec.md' }, { conversationId: rConv.id })).title, 'spec')

  // Remote sourcePath online/offline
  const remoteDir = await openNotesTestDir(t, 'helmx-notes-import-rem-', { 'remote-report.md': '# Remote Report\n' })
  const dataDir = await openNotesTestDir(t, 'helmx-notes-import-rem-data-')
  await mkdir(dataDir, { recursive: true })
  const sim = createSimulatedRemoteFabricFactory([{ nodeId: 'remote-box', platform: process.platform === 'win32' ? 'win32' : 'linux', online: true }])
  const { kernel } = await openSimulatedRemoteKernel({ dataDir, simFactory: sim.factory, nodeIds: ['remote-box'] })
  t.onTestFinished(() => kernel.close())
  const rPath = path.join(remoteDir, 'remote-report.md')
  const rImp = (await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import', { sourcePath: rPath, nodeId: 'remote-box' })) as ImportNoteResult
  assert.equal(((await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'read', { path: rImp.path })) as NoteReadResult).content, '# Remote Report\n')
  sim.setOnline('remote-box', false)
  await assertRejectsCode(() => kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'import', { sourcePath: rPath, nodeId: 'remote-box' }), 'node_offline', 409)
})
