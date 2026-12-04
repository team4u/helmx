/**
 * `@helmx/platform` SkillService: `<dataDir>/skills/<id>/` bundle catalog, traversal/symlink escape defense,
 * managed (`managedByPlugin`) skill synchronization with owner reconciliation, and host-governed custom skill
 * authoring — real filesystem semantics on isolated temp dirs.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test, type TestContext } from 'node:test'
import fs, { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HelmxError, MAX_SKILL_FILE_BYTES } from '@helmx/protocol'
import { readTextFile } from '@helmx/env-io'
import { cleanupDir, snapshotFiles } from '@helmx/test-kit/node'
import { SkillService } from '../src/index.js'

const scratchRoot = await mkdtemp(join(tmpdir(), 'helmx-platform-skills-'))
let scratchSeq = 0

after(() => cleanupDir(scratchRoot), { timeout: 60_000 })

/** Isolated temporary dataDir per test (real file semantics). */
async function freshDataDir(): Promise<string> {
  scratchSeq += 1
  const dir = join(scratchRoot, String(scratchSeq))
  await mkdir(dir, { recursive: true })
  return dir
}

async function seedSkill(dataDir: string, id: string, refs: string[] = []): Promise<void> {
  const dir = join(dataDir, 'skills', id)
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${id} skill\ndescription: used to test ${id}\n---\n\nbody text content.\n`,
  )
  for (const rel of refs) {
    const full = join(dir, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, `# ${rel}\nsee content.\n`)
  }
}

test('skills: list returns references paths; readFile defaults to SKILL.md and reads nested files', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/guide.md', 'references/rules/table.md'])

  const list = await skills.list()
  assert.equal(list.length, 1)
  assert.equal(list[0]!.id, 'demo')
  assert.deepEqual(list[0]!.references, [
    'references/guide.md',
    'references/rules/table.md',
  ])

  const main = await skills.readFile('demo')
  assert.ok(main.includes('body text content'))
  const ref = await skills.readFile('demo', 'references/guide.md')
  assert.ok(ref.includes('see content'))
  const nested = await skills.readFile('demo', 'references/rules/table.md')
  assert.ok(nested.includes('table'))
})

test('skills: strictly rejects absolute paths, .. traversal, backslashes, and symlink escapes', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/guide.md'])

  await assert.rejects(() => skills.readFile('demo', '/etc/passwd'), /absolute path/)
  await assert.rejects(() => skills.readFile('demo', 'references/../../etc/passwd'), /path traversal|out of bounds|illegal/)
  await assert.rejects(() => skills.readFile('demo', '..'), /path traversal|illegal|path/)
  await assert.rejects(() => skills.readFile('demo', 'references\\..\\secret'), /backslash|illegal/)
  await assert.rejects(() => skills.readFile('demo', ''), /path cannot be empty/)

  // Symlink escape: references/evil.md -> outside dataDir
  const outside = join(scratchRoot, 'outside-secret.md')
  await writeFile(outside, 'secret external content')
  await symlink(outside, join(dataDir, 'skills', 'demo', 'references', 'evil.md'))
  await assert.rejects(
    () => skills.readFile('demo', 'references/evil.md'),
    /symlink/,
  )
  const list = await skills.list()
  const refs = list[0]!.references
  assert.ok(!refs.includes('references/evil.md'), 'symlinks must not appear in skill catalog')

  // Symlinked skill directory pointing outside skills root rejected via two-layer realpath check
  const evilSkill = join(scratchRoot, 'evil-skill')
  await mkdir(join(evilSkill, 'references'), { recursive: true })
  await writeFile(join(evilSkill, 'SKILL.md'), 'malicious skill')
  await symlink(evilSkill, join(dataDir, 'skills', 'evil-link'))
  await assert.rejects(
    () => skills.readFile('evil-link'),
    /symlink|out of bounds/,
  )

  // Internal symlink skill directory rejected segment-by-segment despite realpath landing inside
  await symlink(join(dataDir, 'skills', 'demo'), join(dataDir, 'skills', 'inner-link'))
  await assert.rejects(
    () => skills.readFile('inner-link'),
    /symlink|out of bounds/,
  )
  await assert.rejects(() => skills.readFile('../demo'), /illegal skill id/)
})

test('skills: ensureSkill managed overrides — bootstrap, restore source on restart, fill missing files, reject symlink targets, enforce read-only', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  const skills = new SkillService(dataDir)
  const asset = {
    id: 'demo-asset',
    skillMd: '---\nname: demo-asset\ndescription: self-managed skill\n---\n\n# body text\n',
    references: {
      'guide.md': '# guide\ncontent.\n',
      'extra.md': '# additional\ncontent.\n',
    },
  }

  await skills.ensureSkill(asset)
  assert.ok((await skills.readFile('demo-asset')).includes('self-managed skill'))
  assert.ok((await skills.readFile('demo-asset', 'references/guide.md')).includes('guide'))
  assert.ok((await skills.readFile('demo-asset', 'references/extra.md')).includes('additional'))

  // Managed skills reject both custom write entries (no other write path exists on the service).
  await assert.rejects(
    () => skills.saveCustomSkill('demo-asset', { skillMd: '---\nname: tamper\n---\ntamper\n' }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'managed_skill_readonly')
      assert.equal(err.status, 403)
      return true
    },
  )
  await assert.rejects(
    () => skills.saveCustomSkill('demo-asset', { skillMd: '---\nname: x\n---\nx\n', references: { 'references/other.md': 'tamper' } }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'managed_skill_readonly')
      return true
    },
  )
  await assert.rejects(
    () => skills.deleteCustomSkill('demo-asset'),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'managed_skill_readonly')
      return true
    },
  )

  const customMd = '---\nname: demo-asset\ndescription: user modified\n---\n\nCustom body text\n'
  const customGuide = '# custom guide\n'
  await writeFile(join(dataDir, 'skills', 'demo-asset', 'SKILL.md'), customMd)
  await writeFile(join(dataDir, 'skills', 'demo-asset', 'references', 'guide.md'), customGuide)
  await skills.ensureSkill(asset)
  assert.equal(
    await readTextFile(join(dataDir, 'skills', 'demo-asset', 'SKILL.md')),
    asset.skillMd,
    're-sync must restore SKILL.md to source content',
  )
  assert.equal(
    await readTextFile(join(dataDir, 'skills', 'demo-asset', 'references', 'guide.md')),
    asset.references['guide.md']!,
    're-sync must restore reference to source content',
  )

  await rm(join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md'))
  await skills.ensureSkill(asset)
  assert.equal(
    await readTextFile(join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md')),
    asset.references['extra.md']!,
  )

  // Skip rewrite when content matches (avoids mtime churn and spurious watcher events).
  const stablePath = join(dataDir, 'skills', 'demo-asset', 'SKILL.md')
  const stableBefore = await lstat(stablePath)
  const backdatedMs = stableBefore.mtimeMs - 60_000
  const backdated = new Date(backdatedMs)
  await utimes(stablePath, backdated, backdated)
  await skills.ensureSkill(asset)
  const stableAfter = await lstat(stablePath)
  assert.ok(
    Math.abs(stableAfter.mtimeMs - backdatedMs) <= 2,
    `identical content must skip rewrite (mtime should stay ~${backdatedMs}, actual ${stableAfter.mtimeMs})`,
  )
  assert.equal(await readTextFile(stablePath), asset.skillMd)

  // Refuse overwrite if existing target is a symlink.
  const outside = join(scratchRoot, 'outside-target.md')
  await writeFile(outside, 'external content')
  await rm(join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md'))
  await symlink(outside, join(dataDir, 'skills', 'demo-asset', 'references', 'extra.md'))
  await assert.rejects(() => skills.ensureSkill(asset), /not a regular file/)
  assert.equal(await readFile(outside, 'utf8'), 'external content')

  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: '../evil' }),
    /illegal skill id/,
  )
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: 'ok-id', references: { '../evil.md': 'x' } }),
    /path traversal|illegal/,
  )
  assert.ok(!existsSync(join(dataDir, 'skills', 'ok-id')), 'invalid reference must not leave partial asset')
})

test('skills: readFile rejects skill files exceeding MAX_SKILL_FILE_BYTES with 413 skill_file_too_large', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  const skills = new SkillService(dataDir)
  const bigDir = join(dataDir, 'skills', 'too-big')
  await mkdir(join(bigDir, 'references'), { recursive: true })
  await writeFile(join(bigDir, 'SKILL.md'), '---\nname: too-big\ndescription: too big\n---\nbody\n')
  await writeFile(join(bigDir, 'references', 'huge.md'), 'x'.repeat(MAX_SKILL_FILE_BYTES + 1))

  await assert.rejects(
    () => skills.readFile('too-big', 'references/huge.md'),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_file_too_large' && err.status === 413,
  )
})

test('skills: user-authored skills are unaffected by managed overrides (ensureSkill untouched, saveCustomSkill permitted)', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'user-skill', ['references/guide.md'])
  const before = await readTextFile(join(dataDir, 'skills', 'user-skill', 'SKILL.md'))

  await skills.ensureSkill({
    id: 'managed-asset',
    skillMd: '---\nname: managed-asset\ndescription: managed\n---\n\nbody text\n',
    references: {},
  })
  assert.equal(await readTextFile(join(dataDir, 'skills', 'user-skill', 'SKILL.md')), before)
  assert.ok(!(await skills.list()).some((s) => s.id === 'user-skill' && s.managedByPlugin), 'user skill carries no managed marker')

  await skills.saveCustomSkill('user-skill', {
    skillMd: '---\nname: user-skill\ndescription: user skill\n---\nuser can write\n',
    references: { 'references/guide.md': '# guide\n', 'references/extra.md': '# user appended\n' },
  })
  assert.ok((await skills.readFile('user-skill')).includes('user can write'))
  assert.ok((await skills.readFile('user-skill', 'references/extra.md')).includes('user appended'))
})

test('skills: saveCustomSkill & deleteCustomSkill enforce frontmatter/managed/external/symlink boundaries and atomic reference sync', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const extRoot = await freshDataDir()
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  await mkdir(join(extRoot, 'shared-only'), { recursive: true })
  await writeFile(
    join(extRoot, 'shared-only', 'SKILL.md'),
    '---\nname: shared-only\ndescription: External shared skill\n---\n\nExternal body.\n',
  )
  await mkdir(join(extRoot, 'shadowed-skill'), { recursive: true })
  await writeFile(
    join(extRoot, 'shadowed-skill', 'SKILL.md'),
    '---\nname: shadowed-skill\ndescription: External baseline\n---\n\nExternal version.\n',
  )

  const skills = new SkillService(dataDir, [extRoot])
  await skills.ensureSkill({
    id: 'active-managed',
    skillMd: '---\nname: active-managed\ndescription: Active managed\nmanagedByPlugin: core:host\n---\nmanaged\n',
    references: {},
  })

  // Disabled plugin's managed skill sitting on disk (not in memory managedSkillIds)
  await mkdir(join(dataDir, 'skills', 'disabled-managed'), { recursive: true })
  await writeFile(
    join(dataDir, 'skills', 'disabled-managed', 'SKILL.md'),
    '---\nname: disabled-managed\ndescription: Disabled plugin skill\nmanagedByPlugin: builtin:notes\n---\nmanaged on disk\n',
  )

  // 1. Create custom skill with nested references
  const saved = await skills.saveCustomSkill('deploy-runbook', {
    skillMd: '---\nname: Deploy Runbook\ndescription: Standard deployment guide\n---\n\n# Deploy\n',
    references: {
      'references/rollback.md': '# Rollback\n',
      'references/db/migrate.md': '# Migrate\n',
    },
  })
  assert.equal(saved.id, 'deploy-runbook')
  assert.equal(saved.name, 'Deploy Runbook')
  assert.equal(saved.description, 'Standard deployment guide')
  assert.equal(saved.managedByPlugin, undefined)
  assert.deepEqual(saved.references, ['references/db/migrate.md', 'references/rollback.md'])
  assert.equal(await skills.readFile('deploy-runbook', 'references/db/migrate.md'), '# Migrate\n')

  // 2. Updating with omitted references preserves existing reference files
  const updatedMdOnly = await skills.saveCustomSkill('deploy-runbook', {
    skillMd: '---\nname: Deploy Runbook v2\ndescription: Updated guide\n---\n\n# Deploy v2\n',
  })
  assert.equal(updatedMdOnly.name, 'Deploy Runbook v2')
  assert.deepEqual(updatedMdOnly.references, ['references/db/migrate.md', 'references/rollback.md'])

  // 3. Updating with explicit references prunes retired reference files and empty subdirs
  const pruned = await skills.saveCustomSkill('deploy-runbook', {
    skillMd: '---\nname: Deploy Runbook v3\ndescription: Pruned guide\n---\n\n# Deploy v3\n',
    references: {
      'references/rollback.md': '# Rollback v2\n',
    },
  })
  assert.deepEqual(pruned.references, ['references/rollback.md'])
  assert.equal(existsSync(join(dataDir, 'skills', 'deploy-runbook', 'references', 'db')), false)

  // 4. Rejects invalid ids, empty skillMd, malformed frontmatter, managedByPlugin spoofing, bad reference paths, oversized files
  await assert.rejects(
    () => skills.saveCustomSkill('../evil', { skillMd: '---\nname: x\n---\nhi\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )
  await assert.rejects(
    () => skills.saveCustomSkill('bad:colon', { skillMd: '---\nname: x\n---\nhi\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )
  await assert.rejects(
    () => skills.saveCustomSkill('deploy-runbook', { skillMd: '   \n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )
  await assert.rejects(
    () => skills.saveCustomSkill('spoof-empty', { skillMd: '---\nname: x\nmanagedByPlugin:\n---\nhi\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )
  await assert.rejects(
    () => skills.saveCustomSkill('spoof-owner', { skillMd: '---\nname: x\nmanagedByPlugin: core:host\n---\nhi\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'managed_skill_readonly' && err.status === 403,
  )
  await assert.rejects(
    () => skills.saveCustomSkill('active-managed', { skillMd: '---\nname: x\n---\ntamper\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'managed_skill_readonly' && err.status === 403,
  )
  await assert.rejects(
    () => skills.saveCustomSkill('disabled-managed', { skillMd: '---\nname: x\n---\ntamper\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'managed_skill_readonly' && err.status === 403,
  )
  for (const badRef of ['SKILL.md', '../escape.md', '/abs.md', '.git/config', 'references/node_modules/a.js']) {
    await assert.rejects(
      () =>
        skills.saveCustomSkill('deploy-runbook', {
          skillMd: '---\nname: ok\n---\nok\n',
          references: { [badRef]: 'x' },
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      `expected validation_error for reference path "${badRef}"`,
    )
  }
  await assert.rejects(
    () => skills.saveCustomSkill('oversized-skill', { skillMd: 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_file_too_large' && err.status === 413,
  )
  await assert.rejects(
    () =>
      skills.saveCustomSkill('oversized-ref', {
        skillMd: '---\nname: ok\n---\nok\n',
        references: { 'references/big.md': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) },
      }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_file_too_large' && err.status === 413,
  )

  // 5. Rejects symlinked skill directory on save & delete without touching outside target
  const outsideTarget = await freshDataDir()
  await symlink(outsideTarget, join(dataDir, 'skills', 'linked-custom'))
  await assert.rejects(
    () => skills.saveCustomSkill('linked-custom', { skillMd: '---\nname: x\n---\nhi\n' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_path_escape' && err.status === 403,
  )
  await assert.rejects(
    () => skills.deleteCustomSkill('linked-custom'),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_path_escape' && err.status === 403,
  )
  assert.equal(existsSync(outsideTarget), true)

  // 6. Delete protections: active managed, disabled on-disk managed, external-only read-only, missing
  await assert.rejects(
    () => skills.deleteCustomSkill('active-managed'),
    (err: unknown) => err instanceof HelmxError && err.code === 'managed_skill_readonly' && err.status === 403,
  )
  await assert.rejects(
    () => skills.deleteCustomSkill('disabled-managed'),
    (err: unknown) => err instanceof HelmxError && err.code === 'managed_skill_readonly' && err.status === 403,
  )
  await assert.rejects(
    () => skills.deleteCustomSkill('shared-only'),
    (err: unknown) => err instanceof HelmxError && err.code === 'external_skill_readonly' && err.status === 403,
  )
  assert.equal(existsSync(join(extRoot, 'shared-only', 'SKILL.md')), true, 'external root must never be modified')
  await assert.rejects(
    () => skills.deleteCustomSkill('does-not-exist'),
    (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
  )

  // 7. Local dataDir override of an external skill can be saved & deleted without touching external copy
  await skills.saveCustomSkill('shadowed-skill', {
    skillMd: '---\nname: shadowed-skill\ndescription: Local override\n---\n\nLocal version.\n',
  })
  assert.ok((await skills.readFile('shadowed-skill')).includes('Local version.'))
  await skills.deleteCustomSkill('shadowed-skill')
  assert.equal(existsSync(join(dataDir, 'skills', 'shadowed-skill')), false)
  assert.equal(existsSync(join(extRoot, 'shadowed-skill', 'SKILL.md')), true)
  assert.ok((await skills.readFile('shadowed-skill')).includes('External version.'))

  // 8. Delete custom skill removes directory and clears cache cleanly
  await skills.deleteCustomSkill('deploy-runbook')
  assert.equal(existsSync(join(dataDir, 'skills', 'deploy-runbook')), false)
  assert.equal(await skills.get('deploy-runbook'), undefined)
})

test('skills: ensureSkill rejects symlinked dirs and file/dir collisions without writing outside skills root', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const asset = {
    id: 'demo-guard',
    skillMd: '---\nname: demo-guard\ndescription: guard\n---\n\n# body text\n',
    references: { 'guide.md': '# guide\n', 'rules/table.md': '# rule\n' },
  }

  // Symlinked skills root resolves cleanly via realpath consistently with requireSkillsRoot
  const realRoot = join(dataDir, 'real-skills')
  await mkdir(realRoot, { recursive: true })
  await symlink(realRoot, join(dataDir, 'skills'))
  await skills.ensureSkill(asset)
  assert.ok((await skills.readFile('demo-guard')).includes('guard'))
  assert.ok((await skills.readFile('demo-guard', 'references/rules/table.md')).includes('rule'))

  // Symlinked skill subdir rejected without writing outside
  const evilDir = join(scratchRoot, 'evil-skill-dir')
  await rm(evilDir, { recursive: true, force: true })
  await mkdir(evilDir, { recursive: true })
  await symlink(evilDir, join(realRoot, 'linked-skill'))
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: 'linked-skill' }),
    /symlink/,
  )
  assert.deepEqual(await readdir(evilDir), [])

  // Symlinked references subdir rejected without writing outside
  const outsideRefs = join(scratchRoot, 'outside-refs')
  await rm(outsideRefs, { recursive: true, force: true })
  await mkdir(outsideRefs, { recursive: true })
  await mkdir(join(realRoot, 'ref-link-skill'), { recursive: true })
  await symlink(outsideRefs, join(realRoot, 'ref-link-skill', 'references'))
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: 'ref-link-skill' }),
    /symlink/,
  )
  assert.deepEqual(await readdir(outsideRefs), [])
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: 'ref-link-skill', references: {} }),
    /symlink/,
  )

  // Target path is a directory -> rejected cleanly
  await mkdir(join(realRoot, 'dir-as-file', 'SKILL.md'), { recursive: true })
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: 'dir-as-file' }),
    /not a regular file/,
  )

  await mkdir(join(realRoot, 'ref-as-dir', 'references', 'guide.md'), { recursive: true })
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, id: 'ref-as-dir' }),
    /not a regular file/,
  )
})

test('skills: ensureSkill reconciles to the declared asset — prunes retired references and retired same-owner skill dirs', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const owner = 'builtin:demo-owner'
  const asset = {
    id: 'demo-live',
    skillMd: `---\nname: demo-live\ndescription: managed\nmanagedByPlugin: ${owner}\n---\n\n# body\n`,
    references: { 'guide.md': '# guide\n' },
  }

  // Retired same-owner dir (rename residue, e.g. swarm-collab -> swarm), foreign-owner dir, ownerless user skill,
  // and a dir without SKILL.md coexist next to the live asset.
  await mkdir(join(dataDir, 'skills', 'demo-retired'), { recursive: true })
  await writeFile(
    join(dataDir, 'skills', 'demo-retired', 'SKILL.md'),
    `---\nname: demo-retired\ndescription: stale\nmanagedByPlugin: ${owner}\n---\n\nold body\n`,
  )
  await mkdir(join(dataDir, 'skills', 'demo-retired', 'references'), { recursive: true })
  await writeFile(join(dataDir, 'skills', 'demo-retired', 'references', 'old.md'), '# stale manual\n')
  await seedSkill(dataDir, 'foreign-skill')
  const foreignMd = await readFile(join(dataDir, 'skills', 'foreign-skill', 'SKILL.md'), 'utf8')
  await writeFile(
    join(dataDir, 'skills', 'foreign-skill', 'SKILL.md'),
    foreignMd.replace('---\n', `---\nmanagedByPlugin: builtin:other-owner\n`),
  )
  await seedSkill(dataDir, 'user-skill', ['references/notes.md'])
  await mkdir(join(dataDir, 'skills', 'no-frontmatter-dir', 'references'), { recursive: true })

  // Stale undeclared references inside the live asset: a retired file, a retired nested dir, and an empty leftover dir.
  await skills.ensureSkill(asset)
  await writeFile(join(dataDir, 'skills', 'demo-live', 'references', 'retired.md'), '# retired manual\n')
  await mkdir(join(dataDir, 'skills', 'demo-live', 'references', 'retired-tree'), { recursive: true })
  await writeFile(join(dataDir, 'skills', 'demo-live', 'references', 'retired-tree', 'nested.md'), '# nested\n')
  await mkdir(join(dataDir, 'skills', 'demo-live', 'references', 'empty-leftover'), { recursive: true })
  await mkdir(join(dataDir, 'skills', 'demo-live', 'outside-managed'), { recursive: true })
  await writeFile(join(dataDir, 'skills', 'demo-live', 'outside-managed', 'keep.txt'), 'not a reference\n')

  await skills.ensureSkill(asset)

  // Declared reference kept; retired file/nested dir/empty dir pruned; files outside the references tree untouched.
  assert.ok((await skills.readFile('demo-live', 'references/guide.md')).includes('guide'))
  await assert.rejects(() => skills.readFile('demo-live', 'references/retired.md'), /ENOENT|not found/i)
  assert.ok(!existsSync(join(dataDir, 'skills', 'demo-live', 'references', 'retired-tree')))
  assert.ok(!existsSync(join(dataDir, 'skills', 'demo-live', 'references', 'empty-leftover')))
  assert.equal(
    await readFile(join(dataDir, 'skills', 'demo-live', 'outside-managed', 'keep.txt'), 'utf8'),
    'not a reference\n',
  )

  // Retired same-owner dir removed; foreign-owner, ownerless, and frontmatter-less dirs survive.
  assert.ok(!existsSync(join(dataDir, 'skills', 'demo-retired')), 'retired same-owner dir must be swept')
  assert.ok(existsSync(join(dataDir, 'skills', 'foreign-skill', 'SKILL.md')))
  assert.ok(existsSync(join(dataDir, 'skills', 'user-skill', 'SKILL.md')))
  assert.ok(existsSync(join(dataDir, 'skills', 'no-frontmatter-dir')))

  // A second skill of the same owner stays once the owner declares it in the same session (accumulated set).
  await skills.ensureSkill({
    id: 'demo-sibling',
    skillMd: `---\nname: demo-sibling\ndescription: managed\nmanagedByPlugin: ${owner}\n---\n\n# sibling\n`,
    references: {},
  })
  await skills.ensureSkill(asset)
  assert.ok(existsSync(join(dataDir, 'skills', 'demo-sibling', 'SKILL.md')), 'sibling must survive re-ensure of the first skill')

  // Malformed frontmatter fails up front without leaving partial directories on disk.
  await assert.rejects(
    () =>
      skills.ensureSkill({
        id: 'bad-frontmatter',
        skillMd: '---\nname: bad-frontmatter\nmanagedByPlugin:\n---\nbody\n',
        references: {},
      }),
    /managedByPlugin value is empty/,
  )
  assert.ok(!existsSync(join(dataDir, 'skills', 'bad-frontmatter')), 'malformed frontmatter must not leave partial dir')
})

test('skills: saveCustomSkill refuses to write through a symlinked references directory (references -> outside): 403 skill_path_escape, outside untouched, bundle byte-identical', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo')
  const before = await readFile(join(dataDir, 'skills', 'demo', 'SKILL.md'), 'utf8')
  const escapedMd = '---\nname: demo\ndescription: escaped\n---\nbody\n'

  // `references -> outside`: the atomic primitive would follow the intermediate symlinked directory, so every
  // segment between the skills root and the target is verified before the commit.
  const outsideRefs = await freshDataDir()
  await rm(join(dataDir, 'skills', 'demo', 'references'), { recursive: true })
  await symlink(outsideRefs, join(dataDir, 'skills', 'demo', 'references'))
  await assert.rejects(
    () => skills.saveCustomSkill('demo', { skillMd: escapedMd, references: { 'references/escaped.md': 'escaped' } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_path_escape' && err.status === 403,
  )
  assert.deepEqual(await readdir(outsideRefs), [], 'nothing may land in the symlink target')
  assert.equal(await readFile(join(dataDir, 'skills', 'demo', 'SKILL.md'), 'utf8'), before, 'a rejected bundle leaves SKILL.md untouched')

  // `references` is a real directory but the nested `references/db -> outside` is a symlink.
  await rm(join(dataDir, 'skills', 'demo', 'references'))
  await mkdir(join(dataDir, 'skills', 'demo', 'references'), { recursive: true })
  const outsideDb = await freshDataDir()
  await symlink(outsideDb, join(dataDir, 'skills', 'demo', 'references', 'db'))
  await assert.rejects(
    () => skills.saveCustomSkill('demo', { skillMd: escapedMd, references: { 'references/db/migrate.md': '# migrate\n' } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_path_escape' && err.status === 403,
  )
  assert.deepEqual(await readdir(outsideDb), [], 'nothing may land in the nested symlink target')
  assert.equal(await readFile(join(dataDir, 'skills', 'demo', 'SKILL.md'), 'utf8'), before)
  assert.deepEqual((await readdir(join(dataDir, 'skills', 'demo'))).sort(), ['SKILL.md', 'references'], 'no temp file or partial bundle is left behind')

  // A symlink outside the declared paths never leaks its target into the published bundle: the staging clone copies
  // links as links (never follows them) and the prune unlinks the undeclared link itself.
  await rm(join(dataDir, 'skills', 'demo', 'references'), { recursive: true })
  await symlink(outsideRefs, join(dataDir, 'skills', 'demo', 'references'))
  const saved = await skills.saveCustomSkill('demo', { skillMd: escapedMd, references: { 'workflows/run.js': '// run\n' } })
  assert.deepEqual(saved.references, ['workflows/run.js'])
  assert.deepEqual((await readdir(join(dataDir, 'skills', 'demo'))).sort(), ['SKILL.md', 'workflows'])
  assert.deepEqual(await readdir(outsideRefs), [], 'the symlink target must not be copied into the bundle')
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'])

  // Managed bootstrap applies the same per-segment check before its synchronous commit.
  const outsideManaged = await freshDataDir()
  await mkdir(join(dataDir, 'skills', 'managed-demo'), { recursive: true })
  await symlink(outsideManaged, join(dataDir, 'skills', 'managed-demo', 'references'))
  await assert.rejects(
    () => skills.ensureSkill({ id: 'managed-demo', skillMd: '---\nname: managed-demo\n---\nbody\n', references: { 'guide.md': '# guide\n' } }),
    /symlink/,
  )
  assert.deepEqual(await readdir(outsideManaged), [], 'nothing may land in the managed symlink target')
  assert.deepEqual(await readdir(join(dataDir, 'skills', 'managed-demo')), ['references'])
})

test('skills: ensureSkill enforces the per-file byte budget before touching disk (413 skill_file_too_large, nothing written)', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const asset = {
    id: 'budget-asset',
    skillMd: '---\nname: budget-asset\ndescription: budgeted\n---\nbody\n',
    references: { 'guide.md': '# guide\n' },
  }

  // Oversized SKILL.md on a fresh dataDir: rejected before even the skills root is created.
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, skillMd: 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_file_too_large' && err.status === 413,
  )
  assert.equal(existsSync(join(dataDir, 'skills')), false, 'an oversized SKILL.md must not create the skills root')

  // Oversized reference on a fresh dataDir: same rejection, still nothing on disk.
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, references: { 'guide.md': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_file_too_large' && err.status === 413,
  )
  assert.equal(existsSync(join(dataDir, 'skills')), false, 'an oversized reference must not create the skills root')

  // A valid asset lands exactly at the budget boundary; a later oversized declaration leaves it byte-identical.
  await skills.ensureSkill({ ...asset, references: { 'guide.md': 'x'.repeat(MAX_SKILL_FILE_BYTES) } })
  assert.equal((await readFile(join(dataDir, 'skills', 'budget-asset', 'references', 'guide.md'))).length, MAX_SKILL_FILE_BYTES)
  await assert.rejects(
    () => skills.ensureSkill({ ...asset, references: { 'guide.md': 'x'.repeat(MAX_SKILL_FILE_BYTES + 1), 'late.md': '# late\n' } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'skill_file_too_large' && err.status === 413,
  )
  assert.deepEqual(await readdir(join(dataDir, 'skills', 'budget-asset', 'references')), ['guide.md'], 'the rejected declaration neither rewrites nor adds a reference')
  assert.equal((await readFile(join(dataDir, 'skills', 'budget-asset', 'references', 'guide.md'))).length, MAX_SKILL_FILE_BYTES)
})

test('skills: saveCustomSkill commits the whole bundle in one synchronous turn — a host close scheduled at the lock-turn checkpoint never overlaps an atomic rename', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  let writable = true
  let guardCalls = 0
  const skills = new SkillService(dataDir, [], {
    assertWritable: () => {
      guardCalls += 1
      // The lock-turn checkpoint is the last guard before the commit: a close scheduled from here fires during the
      // first await of an awaited multi-file commit (the former async window) and must never interleave with the commit.
      if (guardCalls === 3) setImmediate(() => { writable = false })
      if (!writable) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  })
  const renamesWhileClosed: string[] = []
  const realRenameSync = fs.renameSync.bind(fs)
  const realRename = fsp.rename.bind(fsp)
  const stubSync = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    if (!writable) renamesWhileClosed.push(String(args[1]))
    return realRenameSync(...args)
  })
  const stubAsync = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
    if (!writable) renamesWhileClosed.push(String(args[1]))
    return realRename(...args)
  })
  try {
    const saved = await skills.saveCustomSkill('demo', {
      skillMd: '---\nname: demo\ndescription: d\n---\nbody\n',
      references: { 'references/a.md': '# a\n', 'references/b.md': '# b\n' },
    })
    assert.deepEqual(saved.references, ['references/a.md', 'references/b.md'])
    // Let the scheduled close fire: it lands after the commit, never inside it.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(writable, false)
    assert.deepEqual(renamesWhileClosed, [], 'no atomic rename of the bundle may happen while the host is closed')
    // Guard sequence: entry (1) -> skills root runSync (2) -> lock-turn checkpoint (3) -> the single commit runSync (4);
    // no second guarded mutation follows the commit.
    assert.equal(guardCalls, 4)
  } finally {
    stubSync.mock.restore()
    stubAsync.mock.restore()
  }
})

/** Deterministic failure injection into the skill store's synchronous `node:fs` default-export calls (its commit
 * primitives and existence probes all go through that export): calls whose paths satisfy `match` fail with `code`,
 * every other call passes through. Returns the mock plus the number of injected failures. */
function failFsCalls(
  t: TestContext,
  name: 'renameSync' | 'rmSync' | 'lstatSync' | 'unlinkSync',
  match: (src: string, dest?: string) => boolean,
  code = 'EIO',
): { injected: () => number; restore: () => void } {
  const real = (fs[name] as (...args: unknown[]) => unknown).bind(fs)
  let failures = 0
  const mock = t.mock.method(fs, name, ((...args: unknown[]) => {
    if (match(String(args[0]), args[1] === undefined ? undefined : String(args[1]))) {
      failures += 1
      throw Object.assign(new Error(`${code}: injected ${name} failure`), { code })
    }
    return real(...args)
  }) as never)
  return { injected: () => failures, restore: () => mock.mock.restore() }
}

const isErrno = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code
/** Capture a rejection as a value (for assertions that need `await` themselves); a landing write fails the test. */
async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => new Error('write landed unexpectedly'),
    (error: unknown) => error,
  )
}
const RESIDUE_RE = /^\.demo\.[0-9a-f-]+\.(?:staging|previous)$/

/** Seed a custom bundle with content every save must preserve verbatim: a hidden entry and a build directory. */
async function seedPreservedContent(dataDir: string): Promise<void> {
  const dir = join(dataDir, 'skills', 'demo')
  await mkdir(join(dir, '.git'), { recursive: true })
  await writeFile(join(dir, '.git', 'config'), 'hidden\n')
  await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true })
  await writeFile(join(dir, 'node_modules', 'dep', 'index.js'), '// build\n')
}

/** Byte-exact snapshot with metadata (type, mode, size, mtime) of every entry under `root`: proves a failed save
 * leaves the previous bundle's bytes, references and metadata untouched. */
async function snapshotTree(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(dir)).sort()) {
      const full = join(dir, entry)
      const rel = prefix + entry
      const st = await lstat(full)
      if (st.isSymbolicLink()) out.push(`link ${rel} -> ${await readlink(full)}`)
      else if (st.isDirectory()) {
        out.push(`dir ${rel} ${st.mode & 0o7777}`)
        await walk(full, `${rel}/`)
      } else out.push(`file ${rel} ${st.mode & 0o7777} ${st.size} ${st.mtimeMs} ${(await readFile(full)).toString('base64')}`)
    }
  }
  await walk(root, '')
  return out
}

test('skills: saveCustomSkill never exposes a half-updated bundle — a failed staging write or prune leaves the previous bundle byte-for-byte and metadata identical, no residue', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/keep.md', 'references/retired.md'])
  await seedPreservedContent(dataDir)
  const before = await snapshotTree(dataDir)
  const next = {
    skillMd: '---\nname: demo v2\ndescription: must not land\n---\nv2\n',
    references: { 'references/a.md': '# a\n', 'references/b.md': '# b\n' },
  }

  // The second declared reference fails to commit inside the hidden staging copy (SKILL.md and the first one landed there).
  const write = failFsCalls(t, 'renameSync', (_src, dest) => /[\\/]\.demo\.[0-9a-f-]+\.staging[\\/]references[\\/]b\.md$/.test(dest ?? ''))
  await assert.rejects(() => skills.saveCustomSkill('demo', next), isErrno('EIO'))
  assert.equal(write.injected(), 1, 'the failure happens after SKILL.md and the first reference were already written in staging')
  write.restore()

  // The prune of an undeclared reference inside the staging copy fails (every file of the new bundle was written already).
  const prune = failFsCalls(t, 'unlinkSync', (src) => /[\\/]\.demo\.[0-9a-f-]+\.staging[\\/]references[\\/]retired\.md$/.test(src), 'EACCES')
  await assert.rejects(() => skills.saveCustomSkill('demo', next), isErrno('EACCES'))
  assert.equal(prune.injected(), 1)
  prune.restore()

  assert.deepEqual(await snapshotTree(dataDir), before, 'the previous bundle keeps its bytes, references and metadata (no new SKILL.md, no partial reference, nothing pruned)')
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'], 'the staging copy is removed after every failure')
  assert.equal(await skills.readFile('demo'), await readFile(join(dataDir, 'skills', 'demo', 'SKILL.md'), 'utf8'))

  // A brand-new skill whose second reference fails is never published: no directory, no residue.
  const freshWrite = failFsCalls(t, 'renameSync', (_src, dest) => /[\\/]\.fresh\.[0-9a-f-]+\.staging[\\/]references[\\/]b\.md$/.test(dest ?? ''))
  await assert.rejects(() => skills.saveCustomSkill('fresh', next), isErrno('EIO'))
  assert.equal(existsSync(join(dataDir, 'skills', 'fresh')), false, 'no half-built bundle is left behind')
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'])
})

test('skills: saveCustomSkill — a failed swap restores the previous bundle (bytes, references and metadata) and leaves no residue', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/keep.md', 'references/retired.md'])
  await seedPreservedContent(dataDir)
  const before = await snapshotTree(dataDir)
  const dir = join(dataDir, 'skills', 'demo')
  // The live bundle moved aside, but publishing the staged copy fails; the previous bundle must be renamed back.
  const failing = failFsCalls(t, 'renameSync', (src, dest) => /[\\/]\.demo\.[0-9a-f-]+\.staging$/.test(src) && dest === dir)

  await assert.rejects(
    () => skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\n---\nv2\n', references: { 'references/a.md': '# a\n' } }),
    isErrno('EIO'),
  )
  assert.equal(failing.injected(), 1)
  assert.deepEqual(await snapshotTree(dataDir), before, 'the restored previous bundle is byte-for-byte and metadata identical (undeclared references included)')
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'], 'neither the staging nor the previous copy remains')
  failing.restore()

  // Moving the live bundle aside fails: nothing was renamed, the staged copy is discarded.
  const aside = failFsCalls(t, 'renameSync', (src, dest) => src === dir && /[\\/]\.demo\.[0-9a-f-]+\.previous$/.test(dest ?? ''))
  assert.ok(isErrno('EIO')(await rejection(() => skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\n---\nv2\n', references: {} }))))
  assert.equal(aside.injected(), 1)
  assert.deepEqual(await snapshotTree(dataDir), before)
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'], 'the staged copy is discarded when the live bundle cannot move aside')
  aside.restore()

  // Publishing a brand-new skill fails: no empty directory is left behind.
  const fresh = join(dataDir, 'skills', 'fresh')
  const publish = failFsCalls(t, 'renameSync', (src, dest) => /[\\/]\.fresh\.[0-9a-f-]+\.staging$/.test(src) && dest === fresh)
  assert.ok(isErrno('EIO')(await rejection(() => skills.saveCustomSkill('fresh', { skillMd: '---\nname: fresh\n---\nfresh\n' }))))
  assert.equal(publish.injected(), 1)
  assert.equal(existsSync(fresh), false)
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'])
})

test('skills: saveCustomSkill — when even the rollback fails, both copies are kept and every path is reported; the next save sweeps the residue', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/keep.md'])
  const dir = join(dataDir, 'skills', 'demo')
  const oldMd = await readFile(join(dir, 'SKILL.md'), 'utf8')
  // Publishing the staged copy and renaming the previous bundle back both fail.
  const failing = failFsCalls(t, 'renameSync', (_src, dest) => dest === dir)

  const err = await rejection(() =>
    skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\n---\nv2\n', references: { 'references/a.md': '# a\n' } }),
  )
  assert.ok(err instanceof HelmxError && err.code === 'skill_save_rollback_failed' && err.status === 500, String(err))
  const details = err.details as { previous: string; staging: string; rollbackError: string }
  assert.match(err.message, /restoring the previous bundle failed/)
  assert.match(details.rollbackError, /EIO: injected renameSync failure/)
  assert.equal(existsSync(details.previous), true, 'the previous bundle is kept for recovery')
  assert.equal(await readFile(join(details.previous, 'SKILL.md'), 'utf8'), oldMd)
  assert.equal(existsSync(details.staging), true, 'the new bundle is kept for recovery')
  assert.equal(await readFile(join(details.staging, 'SKILL.md'), 'utf8'), '---\nname: demo v2\n---\nv2\n')
  assert.equal(failing.injected(), 2)
  assert.equal(existsSync(dir), false, 'the live bundle is missing, exactly as reported')
  assert.deepEqual((await readdir(join(dataDir, 'skills'))).map((entry) => RESIDUE_RE.test(entry)), [true, true])

  failing.restore()
  const saved = await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v3\n---\nv3\n', references: { 'references/a.md': '# a\n' } })
  assert.deepEqual(saved.references, ['references/a.md'])
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'], 'the next save under the same lock sweeps the crash residue')
})

test('skills: saveCustomSkill — a failed cleanup after the swap is reported, the complete new bundle is visible, and the residue is swept later', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/keep.md'])
  const dir = join(dataDir, 'skills', 'demo')
  const failing = failFsCalls(t, 'rmSync', (src) => /[\\/]\.demo\.[0-9a-f-]+\.previous$/.test(src), 'EACCES')

  const err = await rejection(() =>
    skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\n---\nv2\n', references: { 'references/a.md': '# a\n' } }),
  )
  assert.ok(err instanceof HelmxError && err.code === 'skill_save_cleanup_failed' && err.status === 500, String(err))
  assert.match(err.message, /committed but cleanup failed: removing the replaced bundle '.*\.previous' failed: EACCES/)
  assert.equal(failing.injected(), 1)
  assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), '---\nname: demo v2\n---\nv2\n', 'the new bundle is complete and visible')
  assert.equal(await skills.readFile('demo', 'references/a.md'), '# a\n')
  assert.ok(!existsSync(join(dir, 'references', 'keep.md')), 'the replaced references were pruned')
  assert.deepEqual((await readdir(join(dataDir, 'skills'))).sort().map((entry) => RESIDUE_RE.test(entry)), [true, false], 'the replaced bundle stays as hidden residue (dot-prefixed names sort first)')

  failing.restore()
  await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v3\n---\nv3\n' })
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'], 'the next save sweeps the leftover copy')
})

test('skills: saveCustomSkill publishes the complete bundle verbatim — hidden/build entries and modes preserved, undeclared files pruned, no residue; a SKILL.md-only update keeps the directory in place', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/old.md'])
  await seedPreservedContent(dataDir)
  const dir = join(dataDir, 'skills', 'demo')
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700)
    await chmod(join(dir, '.git', 'config'), 0o640)
  }
  const inodeBefore = (await lstat(dir)).ino

  // SKILL.md-only update: one atomic file replacement, the directory (and everything else) stays in place.
  const mdOnly = await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\ndescription: md only\n---\nv2\n' })
  assert.equal((await lstat(dir)).ino, inodeBefore, 'a SKILL.md-only update must not swap the directory')
  assert.deepEqual(mdOnly.references, ['references/old.md'])
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'])

  // Bundle update: the complete new bundle replaces the old one in one visible step.
  const saved = await skills.saveCustomSkill('demo', {
    skillMd: '---\nname: demo v3\ndescription: bundle\n---\nv3\n',
    references: { 'references/new.md': '# new\n' },
  })
  assert.deepEqual(saved.references, ['references/new.md'])
  assert.equal(await skills.readFile('demo'), '---\nname: demo v3\ndescription: bundle\n---\nv3\n')
  assert.equal(await skills.readFile('demo', 'references/new.md'), '# new\n')
  assert.ok(!existsSync(join(dir, 'references', 'old.md')), 'undeclared reference files are pruned')
  assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), 'hidden\n', 'hidden entries are preserved')
  assert.equal(await readFile(join(dir, 'node_modules', 'dep', 'index.js'), 'utf8'), '// build\n', 'build directories are preserved')
  if (process.platform !== 'win32') {
    assert.equal((await lstat(dir)).mode & 0o777, 0o700, 'the bundle directory keeps its mode')
    assert.equal((await lstat(join(dir, '.git', 'config'))).mode & 0o777, 0o640, 'preserved files keep their modes')
    assert.equal((await lstat(join(dir, 'references', 'new.md'))).mode & 0o777, 0o600, 'new files are written with the atomic 0600 default')
  }
  assert.deepEqual(await readdir(join(dataDir, 'skills')), ['demo'], 'no staging or previous copy remains')

  // A brand-new skill with references is published by a single rename.
  await skills.saveCustomSkill('fresh', { skillMd: '---\nname: fresh\n---\nfresh\n', references: { 'references/a.md': '# a\n' } })
  assert.equal(await skills.readFile('fresh', 'references/a.md'), '# a\n')
  assert.deepEqual((await readdir(join(dataDir, 'skills'))).sort(), ['demo', 'fresh'])
})

test('skills: existence probes treat only ENOENT as missing — an EACCES on a protection or read probe rejects explicitly instead of permitting or skipping', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await seedSkill(dataDir, 'demo', ['references/keep.md'])
  const before = await snapshotFiles(dataDir)
  const failing = failFsCalls(t, 'lstatSync', (src) => src === join(dataDir, 'skills', 'demo', 'SKILL.md'), 'EACCES')

  // The managed-owner probe inside the write entries must fail closed: the write is rejected, never permitted.
  await assert.rejects(() => skills.saveCustomSkill('demo', { skillMd: '---\nname: x\n---\nx\n' }), isErrno('EACCES'))
  await assert.rejects(() => skills.deleteCustomSkill('demo'), isErrno('EACCES'))
  // Read probes surface the error as well: no 404, no silent skip to another root.
  await assert.rejects(() => skills.readFile('demo'), isErrno('EACCES'))
  await assert.rejects(() => skills.get('demo'), isErrno('EACCES'))
  assert.ok(failing.injected() >= 4)
  assert.deepEqual(await snapshotFiles(dataDir), before)
})

test('skills: prune unlinks undeclared symlinks by name — a dangling link and a link to a directory are removed, never followed (custom save and managed bootstrap)', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const outside = await freshDataDir()
  await mkdir(join(outside, 'sub'), { recursive: true })
  await writeFile(join(outside, 'sub', 'o.md'), 'outside\n')

  // Custom bundle: the undeclared links sit beside the declared reference; `rmSync` would throw EISDIR on the
  // directory link and silently keep the dangling one.
  await seedSkill(dataDir, 'demo', ['references/keep.md'])
  await symlink(join(scratchRoot, 'does-not-exist'), join(dataDir, 'skills', 'demo', 'references', 'dangling'))
  await symlink(outside, join(dataDir, 'skills', 'demo', 'references', 'dirlink'))
  const saved = await skills.saveCustomSkill('demo', {
    skillMd: '---\nname: demo\ndescription: pruned\n---\nbody\n',
    references: { 'references/keep.md': '# keep\n' },
  })
  assert.deepEqual(saved.references, ['references/keep.md'])
  assert.deepEqual(await readdir(join(dataDir, 'skills', 'demo', 'references')), ['keep.md'])
  assert.deepEqual(await readdir(outside), ['sub'], 'the directory link target is untouched')

  // Managed bundle: the same prune semantics apply to retired references.
  const asset = {
    id: 'managed-prune',
    skillMd: '---\nname: managed-prune\ndescription: managed\n---\nbody\n',
    references: { 'guide.md': '# guide\n' },
  }
  await skills.ensureSkill(asset)
  const refsDir = join(dataDir, 'skills', 'managed-prune', 'references')
  await symlink(join(scratchRoot, 'does-not-exist-either'), join(refsDir, 'dangling'))
  await symlink(outside, join(refsDir, 'dirlink'))
  await skills.ensureSkill(asset)
  assert.deepEqual(await readdir(refsDir), ['guide.md'])
  assert.deepEqual(await readdir(outside), ['sub'])
})

test('skills: deleteCustomSkill honors the commit-recovery contract — from the crash state (live renamed aside, publication failed) it removes exactly the id\'s own copies, counts as deleted and touches no outside path', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const outside = await freshDataDir()
  await mkdir(join(outside, 'sub'), { recursive: true })
  await writeFile(join(outside, 'sub', 'o.md'), 'outside\n')
  const dir = join(dataDir, 'skills', 'demo')
  await seedSkill(dataDir, 'demo', ['references/keep.md'])
  // An in-bundle link to outside content travels with the previous copy when the live bundle is renamed aside.
  await symlink(outside, join(dir, 'outside-link'))

  // Produce the exact crash state through the real save: publication fails and the rollback fails too.
  const crash = failFsCalls(t, 'renameSync', (_src, dest) => dest === dir)
  const err = await rejection(() => skills.saveCustomSkill('demo', { skillMd: '---\nname: demo v2\n---\nv2\n', references: { 'references/a.md': '# a\n' } }))
  assert.ok(err instanceof HelmxError && err.code === 'skill_save_rollback_failed', String(err))
  crash.restore()
  assert.equal(existsSync(dir), false)
  assert.deepEqual((await readdir(join(dataDir, 'skills'))).map((entry) => RESIDUE_RE.test(entry)), [true, true])

  // Lookalikes are not ours: a malformed token, another id's copy and a symlink carrying our naming stay untouched.
  const uuid = '3b241101-e2bb-4255-8caf-4136c566a962'
  const lookalikes = [`.demo.not-a-uuid.previous`, `.demox.${uuid}.previous`, `.demo.${uuid}.staging`]
  await mkdir(join(dataDir, 'skills', lookalikes[0]!), { recursive: true })
  await mkdir(join(dataDir, 'skills', lookalikes[1]!), { recursive: true })
  await symlink(outside, join(dataDir, 'skills', lookalikes[2]!))

  await skills.deleteCustomSkill('demo')

  const remaining = (await readdir(join(dataDir, 'skills'))).sort()
  assert.deepEqual(remaining.filter((entry) => RESIDUE_RE.test(entry)), [`.demo.${uuid}.staging`], "the id's own real copies (uuid-tokened .previous/.staging) are gone; the symlink carrying our naming is not ours and stays")
  assert.deepEqual(remaining, [...lookalikes].sort(), 'unknown directories and other ids\' copies are left alone')
  assert.equal(await readFile(join(outside, 'sub', 'o.md'), 'utf8'), 'outside\n', 'no external path is touched through the links')
  assert.equal(await skills.get('demo'), undefined)
  await assert.rejects(
    () => skills.deleteCustomSkill('demo'),
    (error: unknown) => error instanceof HelmxError && error.code === 'not_found' && error.status === 404,
    'a skill that owns nothing under the skills root is 404 again',
  )
})

test('skills: deleteCustomSkill removes the staging-only residue of an interrupted first create and counts as deleted; no live and no residue is 404', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  await mkdir(join(dataDir, 'skills'), { recursive: true })
  // A process killed while staging a brand-new skill leaves a partial hidden copy and no live directory.
  const staging = join(dataDir, 'skills', '.fresh.3b241101-e2bb-4255-8caf-4136c566a962.staging')
  await mkdir(join(staging, 'references'), { recursive: true })
  await writeFile(join(staging, 'SKILL.md'), '---\nname: fresh\n---\npartial\n')

  await skills.deleteCustomSkill('fresh')
  assert.deepEqual(await readdir(join(dataDir, 'skills')), [])
  assert.equal(await skills.get('fresh'), undefined)
  await assert.rejects(
    () => skills.deleteCustomSkill('never-there'),
    (error: unknown) => error instanceof HelmxError && error.code === 'not_found' && error.status === 404,
  )
  await assert.rejects(
    () => skills.deleteCustomSkill('fresh'),
    (error: unknown) => error instanceof HelmxError && error.code === 'not_found' && error.status === 404,
  )
})

test('skills: deleteCustomSkill fails explicitly when residue cannot be inspected (EACCES is never "no residue") and removes nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const previous = join(dataDir, 'skills', '.demo.3b241101-e2bb-4255-8caf-4136c566a962.previous')
  await mkdir(join(previous, 'references'), { recursive: true })
  await writeFile(join(previous, 'SKILL.md'), '---\nname: demo\n---\nold\n')
  const before = await snapshotTree(dataDir)

  const failing = failFsCalls(t, 'lstatSync', (src) => src === previous, 'EACCES')
  await assert.rejects(() => skills.deleteCustomSkill('demo'), isErrno('EACCES'))
  assert.equal(failing.injected(), 1)
  assert.deepEqual(await snapshotTree(dataDir), before, 'nothing is removed when the residue cannot be confirmed')
})

test('skills: residue sweeping recognizes only v4 tokens — UUID-shaped names of another version, another variant or an uppercase non-variant nibble are foreign directories that neither delete nor save ever removes', { timeout: 60_000 }, async () => {
  const dataDir = await freshDataDir()
  const skills = new SkillService(dataDir)
  const skillsRoot = join(dataDir, 'skills')
  await mkdir(skillsRoot, { recursive: true })
  // Foreign lookalikes: every token has the exact 8-4-4-4-12 shape yet is something `randomUUID` never emits, so these
  // directories are not this service's residue even though they sit beside a bundle of the same id.
  const foreign = [
    '.demo.123e4567-e89b-12d3-a456-426614174000.previous', // v1
    '.demo.a3bb189e-8bf9-3888-9912-ace4e6543002.staging', // v3
    '.demo.886313e1-3b8a-5372-9b90-0c9aee199e5d.previous', // v5
    '.demo.3b241101-e2bb-4255-7caf-4136c566a962.staging', // v4, variant nibble just below the RFC 4122 range
    '.demo.3b241101-e2bb-4255-caf6-4136c566a962.previous', // v4, variant nibble just above the RFC 4122 range
    '.demo.3B241101-e2bb-4255-8aaf-4136c566a962.previous', // uppercase outside the variant nibble is not produced by randomUUID
  ]
  const foreignMd = '---\nname: foreign\n---\nuser bytes\n'
  for (const name of foreign) {
    await mkdir(join(skillsRoot, name), { recursive: true })
    await writeFile(join(skillsRoot, name, 'SKILL.md'), foreignMd)
  }
  const assertForeignUntouched = async () => {
    assert.deepEqual((await readdir(skillsRoot)).sort().filter((entry) => entry !== 'demo'), [...foreign].sort(), 'exactly the foreign lookalikes remain')
    for (const name of foreign) {
      assert.equal(await readFile(join(skillsRoot, name, 'SKILL.md'), 'utf8'), foreignMd, `${name} keeps its bytes`)
    }
  }

  const uppercaseVariant = '.demo.3b241101-e2bb-4255-Aaaf-4136c566a962.staging'
  await mkdir(join(skillsRoot, uppercaseVariant), { recursive: true })
  await writeFile(join(skillsRoot, uppercaseVariant, 'SKILL.md'), foreignMd)

  // Delete path (live bundle missing): a genuine `randomUUID` copy of the id is swept and counts as deleted.
  // The variant nibble accepts uppercase A/B as well, matching the explicitly required matcher contract.
  await skills.deleteCustomSkill('demo')
  assert.equal(existsSync(join(skillsRoot, uppercaseVariant)), false, 'uppercase A/B variant nibble is recognized')
  await assertForeignUntouched()

  // A fresh real copy is also removed by the save-path sweep.
  const ownPrevious = `.demo.${randomUUID()}.previous`
  await mkdir(join(skillsRoot, ownPrevious), { recursive: true })
  await writeFile(join(skillsRoot, ownPrevious, 'SKILL.md'), '---\nname: demo\n---\nold\n')
  await skills.deleteCustomSkill('demo')
  assert.equal(existsSync(join(skillsRoot, ownPrevious)), false, 'a genuine randomUUID copy of the id is removed')
  await assertForeignUntouched()

  // Save path (post-commit sweep): the staged copy an interrupted first create left behind goes the same way.
  const ownStaging = `.demo.${randomUUID()}.staging`
  await mkdir(join(skillsRoot, ownStaging), { recursive: true })
  await writeFile(join(skillsRoot, ownStaging, 'SKILL.md'), '---\nname: demo\n---\npartial\n')
  const saved = await skills.saveCustomSkill('demo', { skillMd: '---\nname: demo\n---\nnew\n' })
  assert.equal(saved.id, 'demo')
  assert.equal(existsSync(join(skillsRoot, ownStaging)), false, 'the post-commit sweep removes the genuine randomUUID copy too')
  await assertForeignUntouched()
})
