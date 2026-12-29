/**
 * `@helmx/platform` SkillService: bundle catalog, traversal/symlink defense, managed skill sync &
 * owner reconciliation, per-file byte budget, synchronous commit/swap/rollback/cleanup/recovery contracts.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterAll, test, vi, type TestContext } from 'vitest'
import fs, { existsSync, realpathSync } from 'node:fs'
import fsp, { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelmxError, MAX_SKILL_FILE_BYTES } from '@helmx/protocol'
import { FileNotFoundError, readTextFile } from '@helmx/env-io'
import { cleanupDir, snapshotFiles } from '@helmx/test-kit/node'
import { SkillService } from '../src/index.js'
import { captureError, isErrno, isHelmx, seedSkill } from './helpers/platform-fixtures.js'

const scratchRoot = await mkdtemp(join(tmpdir(), 'helmx-platform-skills-'))
let scratchSeq = 0
afterAll(() => cleanupDir(scratchRoot))

async function freshDataDir(): Promise<string> {
  const dir = join(scratchRoot, String(++scratchSeq))
  await mkdir(dir, { recursive: true })
  return dir
}

const RESIDUE_RE = /^\.demo\.[0-9a-f-]+\.(?:staging|previous)$/

function failFsCalls(
  t: TestContext,
  name: 'renameSync' | 'rmSync' | 'lstatSync' | 'unlinkSync',
  match: (src: string, dest?: string) => boolean,
  code = 'EIO',
): { injected: () => number; restore: () => void } {
  const real = (fs[name] as (...args: unknown[]) => unknown).bind(fs)
  let failures = 0
  const spy = vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
    if (match(String(args[0]), args[1] === undefined ? undefined : String(args[1]))) {
      failures += 1
      throw Object.assign(new Error(`${code}: injected ${name} failure`), { code })
    }
    return real(...args)
  }) as never)
  t.onTestFinished(() => spy.mockRestore())
  return { injected: () => failures, restore: () => spy.mockRestore() }
}

async function seedPreservedContent(dataDir: string): Promise<void> {
  const dir = join(dataDir, 'skills', 'demo')
  await mkdir(join(dir, '.git'), { recursive: true })
  await writeFile(join(dir, '.git', 'config'), 'hidden\n')
  await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true })
  await writeFile(join(dir, 'node_modules', 'dep', 'index.js'), '// build\n')
}

async function snapshotTree(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(dir)).sort()) {
      const full = join(dir, entry)
      const rel = prefix + entry
      const st = await lstat(full)
      if (st.isSymbolicLink()) out.push(`link ${rel} -> ${await readlink(full)}`)
      else if (st.isDirectory()) { out.push(`dir ${rel} ${st.mode & 0o7777}`); await walk(full, `${rel}/`) }
      else out.push(`file ${rel} ${st.mode & 0o7777} ${st.size} ${st.mtimeMs} ${(await readFile(full)).toString('base64')}`)
    }
  }
  await walk(root, '')
  return out
}

test('skills: list/readFile, traversal/symlink rejection, and MAX_SKILL_FILE_BYTES 413', async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/guide.md', 'references/rules/table.md'])

  const list = await skills.list()
  assert.deepEqual(list.map((s) => [s.id, s.references]), [['demo', ['references/guide.md', 'references/rules/table.md']]])
  assert.ok((await skills.readFile('demo')).includes('body text content'))
  assert.ok((await skills.readFile('demo', 'references/guide.md')).includes('see content'))
  assert.ok((await skills.readFile('demo', 'references/rules/table.md')).includes('table'))

  // Path & ID traversal rejections
  for (const [id, rel, re] of [
    ['demo', '/etc/passwd', /absolute path/],
    ['demo', 'references/../../etc/passwd', /path traversal|out of bounds|illegal/],
    ['demo', '..', /path traversal|illegal|path/],
    ['demo', 'references\\..\\secret', /backslash|illegal/],
    ['demo', '', /path cannot be empty/],
    ['../demo', undefined, /illegal skill id/],
  ] as const) {
    await assert.rejects(() => skills.readFile(id, rel), re)
  }

  // Symlink reference & skill dir escapes
  const outside = join(scratchRoot, 'outside-secret.md')
  await writeFile(outside, 'secret external content')
  await symlink(outside, join(dataDir, 'skills', 'demo', 'references', 'evil.md'))
  await assert.rejects(() => skills.readFile('demo', 'references/evil.md'), /symlink/)
  assert.ok(!(await skills.list())[0]!.references.includes('references/evil.md'))

  const evilSkill = join(scratchRoot, 'evil-skill')
  await mkdir(join(evilSkill, 'references'), { recursive: true })
  await writeFile(join(evilSkill, 'SKILL.md'), 'malicious')
  await symlink(evilSkill, join(dataDir, 'skills', 'evil-link'))
  await symlink(join(dataDir, 'skills', 'demo'), join(dataDir, 'skills', 'inner-link'))
  await assert.rejects(() => skills.readFile('evil-link'), FileNotFoundError)
  await assert.rejects(() => skills.readFile('inner-link'), FileNotFoundError)

  // Oversized file -> 413
  const bigDir = join(dataDir, 'skills', 'too-big')
  await mkdir(join(bigDir, 'references'), { recursive: true })
  await writeFile(join(bigDir, 'SKILL.md'), '---\nname: too-big\ndescription: big\n---\nbody\n')
  await writeFile(join(bigDir, 'references', 'huge.md'), 'x'.repeat(MAX_SKILL_FILE_BYTES + 1))
  await assert.rejects(() => skills.readFile('too-big', 'references/huge.md'), isHelmx('skill_file_too_large', 413))
})

test('skills: ensureSkill bootstrap, restore, skip-unchanged mtime, read-only, budget, symlink/collision defense, and owner reconciliation', async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const asset = {
    id: 'demo-asset',
    skillMd: '---\nname: demo-asset\ndescription: self-managed skill\n---\n\n# body text\n',
    references: { 'guide.md': '# guide\ncontent.\n', 'extra.md': '# additional\ncontent.\n' },
  }

  // Per-file budget checked before touching disk
  await assert.rejects(() => skills.ensureSkill({ ...asset, skillMd: 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) }), isHelmx('skill_file_too_large', 413))
  await assert.rejects(() => skills.ensureSkill({ ...asset, references: { 'guide.md': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) } }), isHelmx('skill_file_too_large', 413))
  assert.equal(existsSync(join(dataDir, 'skills')), false)

  // Bootstrap + read-only custom write guards
  await skills.ensureSkill(asset)
  assert.ok((await skills.readFile('demo-asset')).includes('self-managed skill'))
  assert.ok((await skills.readFile('demo-asset', 'references/guide.md')).includes('guide'))
  await assert.rejects(() => skills.saveCustomSkill('demo-asset', { skillMd: '---\nname: t\n---\nt\n' }), isHelmx('managed_skill_readonly', 403))
  await assert.rejects(() => skills.saveCustomSkill('demo-asset', { skillMd: '---\nname: x\n---\nx\n', references: { 'references/o.md': 't' } }), isHelmx('managed_skill_readonly', 403))
  await assert.rejects(() => skills.deleteCustomSkill('demo-asset'), isHelmx('managed_skill_readonly', 403))

  // Re-sync restores tampered/missing files; skips identical mtime
  await writeFile(join(dataDir, 'skills', 'demo-asset', 'SKILL.md'), 'tampered')
  await rm(join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md'))
  await skills.ensureSkill(asset)
  assert.equal(await readTextFile(join(dataDir, 'skills', 'demo-asset', 'SKILL.md')), asset.skillMd)
  assert.equal(await readTextFile(join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md')), asset.references['extra.md'])

  const stablePath = join(dataDir, 'skills', 'demo-asset', 'SKILL.md')
  const backdatedMs = (await lstat(stablePath)).mtimeMs - 60_000
  await utimes(stablePath, new Date(backdatedMs), new Date(backdatedMs))
  await skills.ensureSkill(asset)
  assert.ok(Math.abs((await lstat(stablePath)).mtimeMs - backdatedMs) <= 2)

  // Exact byte boundary accepted; subsequent oversize leaves file intact
  await skills.ensureSkill({ ...asset, id: 'budget-ok', references: { 'guide.md': 'x'.repeat(MAX_SKILL_FILE_BYTES) } })
  await assert.rejects(() => skills.ensureSkill({ ...asset, id: 'budget-ok', references: { 'guide.md': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1), 'late.md': '# l\n' } }), isHelmx('skill_file_too_large', 413))
  assert.deepEqual(await readdir(join(dataDir, 'skills', 'budget-ok', 'references')), ['guide.md'])

  // Symlink / dir-collision / invalid-id / invalid-ref guards
  const outside = join(scratchRoot, 'outside-target.md')
  await writeFile(outside, 'external content')
  await rm(join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md'))
  await symlink(outside, join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md'))
  await assert.rejects(() => skills.ensureSkill(asset), /not a regular file/)
  assert.equal(await readFile(outside, 'utf8'), 'external content')
  await assert.rejects(() => skills.ensureSkill({ ...asset, id: '../evil' }), /illegal skill id/)
  await assert.rejects(() => skills.ensureSkill({ ...asset, id: 'ok-id', references: { '../evil.md': 'x' } }), /path traversal|illegal/)
  assert.equal(existsSync(join(dataDir, 'skills', 'ok-id')), false)

  // Symlinked skills root + symlinked subdirs + dir-as-file collisions
  const d2 = await freshDataDir()
  const s2 = new SkillService(d2)
  const realRoot = join(d2, 'real-skills')
  await mkdir(realRoot, { recursive: true })
  await symlink(realRoot, join(d2, 'skills'))
  await s2.ensureSkill({ id: 'demo-guard', skillMd: asset.skillMd, references: { 'rules/table.md': '# r\n' } })
  assert.ok((await s2.readFile('demo-guard', 'references/rules/table.md')).includes('# r'))

  // A configured root whose canonical path differs (a symlink here, an 8.3 short name on Windows) must make the
  // saved summary identical to the one `list()` reports: configured spelling in `sourceRoot`/`origin.path`, canonical in `resolvedDirectory`.
  const viaAlias = await s2.saveCustomSkill('alias-saved', { skillMd: '---\nname: Alias\n---\nbody\n' })
  assert.deepEqual((await s2.list()).find(({ id }) => id === 'alias-saved'), viaAlias)
  assert.equal(viaAlias.sourceRoot, join(d2, 'skills'))
  assert.deepEqual([viaAlias.origin?.path, viaAlias.origin?.resolvedDirectory], [join(d2, 'skills', 'alias-saved'), realpathSync.native(join(realRoot, 'alias-saved'))])

  const evilDir = await freshDataDir()
  await symlink(evilDir, join(realRoot, 'linked-skill'))
  await assert.rejects(() => s2.ensureSkill({ ...asset, id: 'linked-skill' }), /symlink/)
  assert.deepEqual(await readdir(evilDir), [])

  await mkdir(join(realRoot, 'ref-link-skill'), { recursive: true })
  await symlink(evilDir, join(realRoot, 'ref-link-skill', 'references'))
  await assert.rejects(() => s2.ensureSkill({ ...asset, id: 'ref-link-skill' }), /symlink/)
  await assert.rejects(() => s2.ensureSkill({ ...asset, id: 'ref-link-skill', references: {} }), /symlink/)
  assert.deepEqual(await readdir(evilDir), [])

  await mkdir(join(realRoot, 'dir-as-file', 'SKILL.md'), { recursive: true })
  await assert.rejects(() => s2.ensureSkill({ ...asset, id: 'dir-as-file' }), /not a regular file/)
  await mkdir(join(realRoot, 'ref-as-dir', 'references', 'guide.md'), { recursive: true })
  await assert.rejects(() => s2.ensureSkill({ ...asset, id: 'ref-as-dir' }), /not a regular file/)

  // Owner reconciliation: prunes retired references & retired same-owner skill dirs, keeps foreign/user/sibling
  const d3 = await freshDataDir()
  const s3 = new SkillService(d3)
  const owner = 'builtin:demo-owner'
  const ownedAsset = { id: 'demo-live', skillMd: `---\nname: demo-live\ndescription: m\nmanagedByPlugin: ${owner}\n---\n# b\n`, references: { 'guide.md': '# g\n' } }
  await seedSkill(d3, 'demo-retired', ['references/old.md'], { skillMd: `---\nname: demo-retired\ndescription: stale\nmanagedByPlugin: ${owner}\n---\nold\n` })
  await seedSkill(d3, 'foreign-skill', [], { skillMd: '---\nname: foreign\nmanagedByPlugin: builtin:other-owner\n---\nf\n' })
  await seedSkill(d3, 'user-skill', ['references/notes.md'])
  await mkdir(join(d3, 'skills', 'no-frontmatter-dir', 'references'), { recursive: true })

  await s3.ensureSkill(ownedAsset)
  await writeFile(join(d3, 'skills', 'demo-live', 'references', 'retired.md'), '# r\n')
  await mkdir(join(d3, 'skills', 'demo-live', 'references', 'retired-tree'), { recursive: true })
  await writeFile(join(d3, 'skills', 'demo-live', 'references', 'retired-tree', 'n.md'), '# n\n')
  await mkdir(join(d3, 'skills', 'demo-live', 'references', 'empty-leftover'), { recursive: true })
  await mkdir(join(d3, 'skills', 'demo-live', 'outside-managed'), { recursive: true })
  await writeFile(join(d3, 'skills', 'demo-live', 'outside-managed', 'keep.txt'), 'keep\n')
  await s3.ensureSkill(ownedAsset)

  assert.ok((await s3.readFile('demo-live', 'references/guide.md')).includes('# g'))
  await assert.rejects(() => s3.readFile('demo-live', 'references/retired.md'), /ENOENT|not found/i)
  assert.equal(existsSync(join(d3, 'skills', 'demo-live', 'references', 'retired-tree')), false)
  assert.equal(existsSync(join(d3, 'skills', 'demo-live', 'references', 'empty-leftover')), false)
  assert.equal(await readFile(join(d3, 'skills', 'demo-live', 'outside-managed', 'keep.txt'), 'utf8'), 'keep\n')
  assert.equal(existsSync(join(d3, 'skills', 'demo-retired')), false)
  assert.ok(existsSync(join(d3, 'skills', 'foreign-skill', 'SKILL.md')) && existsSync(join(d3, 'skills', 'user-skill', 'SKILL.md')) && existsSync(join(d3, 'skills', 'no-frontmatter-dir')))

  await s3.ensureSkill({ id: 'demo-sibling', skillMd: `---\nname: demo-sibling\nmanagedByPlugin: ${owner}\n---\ns\n`, references: {} })
  await s3.ensureSkill(ownedAsset)
  assert.ok(existsSync(join(d3, 'skills', 'demo-sibling', 'SKILL.md')))
  await assert.rejects(() => s3.ensureSkill({ id: 'bad-fm', skillMd: '---\nname: bad\nmanagedByPlugin:\n---\nb\n', references: {} }), /managedByPlugin value is empty/)
  assert.equal(existsSync(join(d3, 'skills', 'bad-fm')), false)
})

test('skills: saveCustomSkill & deleteCustomSkill boundaries (frontmatter/managed/external/symlink/prune/preserved modes)', async () => {
  const dataDir = await freshDataDir()
  const extRoot = await freshDataDir()
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  await seedSkill(extRoot, 'shared-only', [], { direct: true })
  await seedSkill(extRoot, 'shadowed-skill', [], { direct: true, body: 'External version.' })
  await seedSkill(dataDir, 'user-skill', ['references/guide.md'])

  const skills = new SkillService(dataDir, [extRoot])
  await skills.ensureSkill({ id: 'active-managed', skillMd: '---\nname: active-managed\nmanagedByPlugin: core:host\n---\nm\n', references: {} })
  await seedSkill(dataDir, 'disabled-managed', [], { skillMd: '---\nname: disabled-managed\nmanagedByPlugin: builtin:notes\n---\nd\n' })

  await seedSkill(dataDir, 'invalid-managed', [], { skillMd: '---\nmanagedByPlugin: builtin:notes\ndisable-model-invocation: bad\n---\n' })
  await assert.rejects(() => skills.deleteCustomSkill('invalid-managed'), isHelmx('managed_skill_readonly', 403))

  // User skill untouched by ensureSkill and writable
  await skills.saveCustomSkill('user-skill', { skillMd: '---\nname: user-skill\n---\nuser can write\n', references: { 'references/extra.md': '# extra\n' } })
  assert.ok((await skills.readFile('user-skill')).includes('user can write'))

  // Create, update SKILL.md-only (preserves refs & dir inode), update with pruned refs + preserved hidden/build/modes
  const saved = await skills.saveCustomSkill('deploy-runbook', {
    skillMd: '---\nname: Deploy Runbook\ndescription: Guide\n---\n# Deploy\n',
    references: { 'references/rollback.md': '# Rollback\n', 'references/db/migrate.md': '# Migrate\n' },
  })
  assert.deepEqual(saved.references, ['references/db/migrate.md', 'references/rollback.md'])
  await seedPreservedContent(dataDir)
  await seedSkill(dataDir, 'demo', ['references/old.md'])
  const demoDir = join(dataDir, 'skills', 'demo')
  if (process.platform !== 'win32') { await chmod(demoDir, 0o700); await chmod(join(demoDir, '.git', 'config'), 0o640) }
  const inodeBefore = (await lstat(demoDir)).ino
  const mdOnly = await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\n---\nv2\n' })
  assert.equal((await lstat(demoDir)).ino, inodeBefore)
  assert.deepEqual(mdOnly.references, ['references/old.md'])

  const bundle = await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v3\n---\nv3\n', references: { 'references/new.md': '# new\n' } })
  assert.deepEqual(bundle.references, ['references/new.md'])
  assert.equal(existsSync(join(demoDir, 'references', 'old.md')), false)
  assert.equal(await readFile(join(demoDir, '.git', 'config'), 'utf8'), 'hidden\n')
  assert.equal(await readFile(join(demoDir, 'node_modules', 'dep', 'index.js'), 'utf8'), '// build\n')
  if (process.platform !== 'win32') {
    assert.equal((await lstat(demoDir)).mode & 0o777, 0o700)
    assert.equal((await lstat(join(demoDir, '.git', 'config'))).mode & 0o777, 0o640)
    assert.equal((await lstat(join(demoDir, 'references', 'new.md'))).mode & 0o777, 0o600)
  }

  const pruned = await skills.saveCustomSkill('deploy-runbook', { skillMd: '---\nname: v3\n---\nv3\n', references: { 'references/rollback.md': '# v2\n' } })
  assert.deepEqual(pruned.references, ['references/rollback.md'])
  assert.equal(existsSync(join(dataDir, 'skills', 'deploy-runbook', 'references', 'db')), false)

  // Validation / readonly / oversize rejections
  for (const [id, body, code, status] of [
    ['../evil', { skillMd: '---\nname: x\n---\nhi\n' }, 'validation_error', 400],
    ['bad:colon', { skillMd: '---\nname: x\n---\nhi\n' }, 'validation_error', 400],
    ['deploy-runbook', { skillMd: '   \n' }, 'validation_error', 400],
    ['invalid-discovery', { skillMd: '---\ndisable-model-invocation: yes\n---\n' }, 'validation_error', 400],
    ['spoof-empty', { skillMd: '---\nname: x\nmanagedByPlugin:\n---\nhi\n' }, 'validation_error', 400],
    ['spoof-owner', { skillMd: '---\nname: x\nmanagedByPlugin: core:host\n---\nhi\n' }, 'managed_skill_readonly', 403],
    ['active-managed', { skillMd: '---\nname: x\n---\nt\n' }, 'managed_skill_readonly', 403],
    ['disabled-managed', { skillMd: '---\nname: x\n---\nt\n' }, 'managed_skill_readonly', 403],
    ['oversized', { skillMd: 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) }, 'skill_file_too_large', 413],
    ['oversized-ref', { skillMd: '---\nname: ok\n---\nok\n', references: { 'references/big.md': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) } }, 'skill_file_too_large', 413],
  ] as const) {
    await assert.rejects(() => skills.saveCustomSkill(id, body), isHelmx(code, status), id)
  }
  for (const badRef of ['SKILL.md', '../escape.md', '/abs.md', '.git/config', 'references/node_modules/a.js']) {
    await assert.rejects(() => skills.saveCustomSkill('deploy-runbook', { skillMd: '---\nname: ok\n---\nok\n', references: { [badRef]: 'x' } }), isHelmx('validation_error', 400))
  }

  // Symlinked skill dir & intermediate symlinked refs dir (403 skill_path_escape) + prune unlinks dangling/dir symlinks
  const outside = await freshDataDir()
  await mkdir(join(outside, 'sub'), { recursive: true })
  await writeFile(join(outside, 'sub', 'o.md'), 'outside\n')
  await symlink(outside, join(dataDir, 'skills', 'linked-custom'))
  await assert.rejects(() => skills.saveCustomSkill('linked-custom', { skillMd: '---\nname: x\n---\nhi\n' }), isHelmx('skill_path_escape', 403))
  await assert.rejects(() => skills.deleteCustomSkill('linked-custom'), isHelmx('skill_path_escape', 403))

  await seedSkill(dataDir, 'sym-refs')
  const beforeSym = await readFile(join(dataDir, 'skills', 'sym-refs', 'SKILL.md'), 'utf8')
  const outRefs = await freshDataDir()
  await rm(join(dataDir, 'skills', 'sym-refs', 'references'), { recursive: true })
  await symlink(outRefs, join(dataDir, 'skills', 'sym-refs', 'references'))
  await assert.rejects(() => skills.saveCustomSkill('sym-refs', { skillMd: '---\nname: x\n---\nx\n', references: { 'references/e.md': 'e' } }), isHelmx('skill_path_escape', 403))
  assert.deepEqual(await readdir(outRefs), [])
  assert.equal(await readFile(join(dataDir, 'skills', 'sym-refs', 'SKILL.md'), 'utf8'), beforeSym)

  // Unrelated path prunes undeclared symlink without following it; dangling & dir symlinks unlinked cleanly
  await symlink(join(scratchRoot, 'dangling-target'), join(demoDir, 'references', 'dangling'))
  await symlink(outside, join(demoDir, 'references', 'dirlink'))
  const prunedLinks = await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v4\n---\nv4\n', references: { 'references/new.md': '# new\n' } })
  assert.deepEqual(prunedLinks.references, ['references/new.md'])
  assert.deepEqual(await readdir(join(demoDir, 'references')), ['new.md'])
  assert.deepEqual(await readdir(outside), ['sub'])

  // Delete protections & local override of external skill
  for (const [id, code, status] of [
    ['active-managed', 'managed_skill_readonly', 403],
    ['disabled-managed', 'managed_skill_readonly', 403],
    ['shared-only', 'external_skill_readonly', 403],
    ['does-not-exist', 'not_found', 404],
  ] as const) {
    await assert.rejects(() => skills.deleteCustomSkill(id), isHelmx(code, status), id)
  }
  await skills.saveCustomSkill('shadowed-skill', { skillMd: '---\nname: shadowed-skill\n---\nLocal version.\n' })
  assert.ok((await skills.readFile('shadowed-skill')).includes('Local version.'))
  await skills.deleteCustomSkill('shadowed-skill')
  assert.ok((await skills.readFile('shadowed-skill')).includes('External version.'))
  await skills.deleteCustomSkill('deploy-runbook')
  assert.equal(await skills.get('deploy-runbook'), undefined)
})

test('skills: synchronous single-turn commit, staging/swap/rollback/cleanup failures, EACCES fail-closed, and v4-only residue sweep', async (t) => {
  // 1. Single synchronous turn commit never overlaps host close scheduled at lock-turn checkpoint
  const dSync = await freshDataDir()
  await mkdir(join(dSync, 'skills'), { recursive: true })
  let writable = true; let guardCalls = 0
  const sSync = new SkillService(dSync, [], {
    assertWritable: () => {
      if (++guardCalls === 3) setImmediate(() => { writable = false })
      if (!writable) throw new HelmxError('runtime_closed', 'closing', 503)
    },
  })
  const renamesWhileClosed: string[] = []
  const realSync = fs.renameSync.bind(fs); const realAsync = fsp.rename.bind(fsp)
  const sp1 = vi.spyOn(fs, 'renameSync').mockImplementation((...a) => { if (!writable) renamesWhileClosed.push(String(a[1])); return realSync(...a) })
  const sp2 = vi.spyOn(fsp, 'rename').mockImplementation(async (...a) => { if (!writable) renamesWhileClosed.push(String(a[1])); return realAsync(...a) })
  try {
    await sSync.saveCustomSkill('demo', { skillMd: '---\nname: demo\n---\nb\n', references: { 'references/a.md': '# a\n', 'references/b.md': '# b\n' } })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual([writable, renamesWhileClosed, guardCalls], [false, [], 4])
  } finally { sp1.mockRestore(); sp2.mockRestore() }

  // 2. Staging write/prune/swap/aside/publish failures keep previous bundle byte-exact with zero residue
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/keep.md', 'references/retired.md'])
  await seedPreservedContent(dataDir)
  const before = await snapshotTree(dataDir)
  // The service renames through the canonical root; on Windows that expands `os.tmpdir()`'s 8.3 short name.
  const dir = realpathSync.native(join(dataDir, 'skills', 'demo'))
  const next = { skillMd: '---\nname: demo v2\n---\nv2\n', references: { 'references/a.md': '# a\n', 'references/b.md': '# b\n' } }

  const fWrite = failFsCalls(t, 'renameSync', (_s, d) => /[\\/]\.demo\.[0-9a-f-]+\.staging[\\/]references[\\/]b\.md$/.test(d ?? ''))
  await assert.rejects(() => skills.saveCustomSkill('demo', next), isErrno('EIO'))
  assert.equal(fWrite.injected(), 1); fWrite.restore()

  const fPrune = failFsCalls(t, 'unlinkSync', (s) => /[\\/]\.demo\.[0-9a-f-]+\.staging[\\/]references[\\/]retired\.md$/.test(s), 'EACCES')
  await assert.rejects(() => skills.saveCustomSkill('demo', next), isErrno('EACCES'))
  assert.equal(fPrune.injected(), 1); fPrune.restore()

  const fSwap = failFsCalls(t, 'renameSync', (s, d) => /[\\/]\.demo\.[0-9a-f-]+\.staging$/.test(s) && d === dir)
  await assert.rejects(() => skills.saveCustomSkill('demo', next), isErrno('EIO'))
  assert.equal(fSwap.injected(), 1); fSwap.restore()

  const fAside = failFsCalls(t, 'renameSync', (s, d) => s === dir && /[\\/]\.demo\.[0-9a-f-]+\.previous$/.test(d ?? ''))
  assert.ok(isErrno('EIO')(await captureError(skills.saveCustomSkill('demo', next))))
  assert.equal(fAside.injected(), 1); fAside.restore()

  assert.deepEqual(await snapshotTree(dataDir), before)
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'])

  const fFresh = failFsCalls(t, 'renameSync', (_s, d) => /[\\/]\.fresh\.[0-9a-f-]+\.staging[\\/]references[\\/]b\.md$/.test(d ?? ''))
  await assert.rejects(() => skills.saveCustomSkill('fresh', next), isErrno('EIO'))
  assert.equal(existsSync(join(dataDir, 'skills', 'fresh')), false)
  assert.equal(fFresh.injected(), 1); fFresh.restore()

  // 3. EACCES on lstatSync fails closed on write & read probes
  const snapBeforePerm = await snapshotFiles(dataDir)
  const fStat = failFsCalls(t, 'lstatSync', (s) => s === join(dir, 'SKILL.md'), 'EACCES')
  await assert.rejects(() => skills.saveCustomSkill('demo', { skillMd: '---\nname: x\n---\nx\n' }), isErrno('EACCES'))
  await assert.rejects(() => skills.deleteCustomSkill('demo'), isErrno('EACCES'))
  await assert.rejects(() => skills.readFile('demo'), isErrno('EACCES'))
  await assert.rejects(() => skills.get('demo'), isErrno('EACCES'))
  assert.deepEqual(await snapshotFiles(dataDir), snapBeforePerm)
  assert.equal(fStat.injected(), 4); fStat.restore()

  // 4. Cleanup failure reports skill_save_cleanup_failed while new bundle is live; next save sweeps residue
  const fClean = failFsCalls(t, 'rmSync', (s) => /[\\/]\.demo\.[0-9a-f-]+\.previous$/.test(s), 'EACCES')
  const cleanErr = await captureError(skills.saveCustomSkill('demo', next))
  assert.ok(isHelmx('skill_save_cleanup_failed', 500)(cleanErr))
  assert.equal(await skills.readFile('demo', 'references/a.md'), '# a\n')
  assert.equal(fClean.injected(), 1); fClean.restore()
  await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v3\n---\nv3\n' })
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'])

  // 5. Rollback failure keeps both copies & reports paths; deleteCustomSkill sweeps only own v4 copies (never foreign/symlinks/EACCES)
  const outside = await freshDataDir()
  await writeFile(join(outside, 'keep.txt'), 'ok\n')
  await symlink(outside, join(dir, 'outside-link'))
  const fCrash = failFsCalls(t, 'renameSync', (_s, d) => d === dir)
  const rbErr = await captureError(skills.saveCustomSkill('demo', next))
  assert.ok(isHelmx('skill_save_rollback_failed', 500)(rbErr))
  const details = (rbErr as HelmxError).details as { previous: string; staging: string }
  assert.ok(existsSync(details.previous) && existsSync(details.staging) && !existsSync(dir))
  assert.equal(fCrash.injected(), 2); fCrash.restore()

  // Residue inspection walks the canonical root (see `dir` above).
  const skillsRoot = realpathSync.native(join(dataDir, 'skills'))
  const uuid = '3b241101-e2bb-4255-8caf-4136c566a962'
  const foreign = [
    '.demo.not-a-uuid.previous', `.demox.${uuid}.previous`,
    '.demo.123e4567-e89b-12d3-a456-426614174000.previous', // v1
    '.demo.a3bb189e-8bf9-3888-9912-ace4e6543002.staging',  // v3
    '.demo.886313e1-3b8a-5372-9b90-0c9aee199e5d.previous', // v5
    '.demo.3b241101-e2bb-4255-7caf-4136c566a962.staging',  // bad variant
    '.demo.3b241101-e2bb-4255-caf6-4136c566a962.previous', // bad variant
    '.demo.3B241101-e2bb-4255-8aaf-4136c566a962.previous', // uppercase non-variant
  ]
  for (const name of foreign) await mkdir(join(skillsRoot, name), { recursive: true })
  const symLookalike = `.demo.${uuid}.staging`
  await symlink(outside, join(skillsRoot, symLookalike))
  const upperVariant = '.demo.3b241101-e2bb-4255-Aaaf-4136c566a962.staging'
  await mkdir(join(skillsRoot, upperVariant), { recursive: true })

  await skills.deleteCustomSkill('demo')
  assert.equal(existsSync(join(skillsRoot, upperVariant)), false)
  assert.deepEqual((await readdir(skillsRoot)).sort(), [...foreign, symLookalike].sort())
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'ok\n')
  await assert.rejects(() => skills.deleteCustomSkill('demo'), isHelmx('not_found', 404))

  // Staging-only residue & EACCES residue inspection failure
  const ownPrev = join(skillsRoot, `.demo.${randomUUID()}.previous`)
  await mkdir(ownPrev, { recursive: true })
  const fInspect = failFsCalls(t, 'lstatSync', (s) => s === ownPrev, 'EACCES')
  await assert.rejects(() => skills.deleteCustomSkill('demo'), isErrno('EACCES'))
  assert.equal(existsSync(ownPrev), true)
  assert.equal(fInspect.injected(), 1); fInspect.restore()
  await skills.deleteCustomSkill('demo')
  assert.equal(existsSync(ownPrev), false)

  const ownStg = join(skillsRoot, `.demo.${randomUUID()}.staging`)
  await mkdir(ownStg, { recursive: true })
  await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo\n---\nnew\n' })
  assert.equal(existsSync(ownStg), false)
})
