/**
 * Behavioral tests for SkillService external read-only roots (`~/.agents/skills`), frontmatter
 * folded/literal/quoted scalar parsing, and `collectFiles` noise/binary filtering.
 */
import assert from 'node:assert/strict'
import { afterAll, test } from 'vitest'
import { homedir, tmpdir } from 'node:os'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isSkillAvailable, parseSkillFrontmatter } from '@helmx/protocol'
import { FileNotFoundError } from '@helmx/env-io'
import { cleanupDir } from '@helmx/test-kit/node'
import { defaultExternalSkillRoots, SkillService } from '../src/index.js'
import { seedSkill as seedSkillFixture } from './helpers/platform-fixtures.js'

const scratchRoot = await mkdtemp(join(tmpdir(), 'helmx-skills-ext-'))
afterAll(() => cleanupDir(scratchRoot))

async function freshDir(label: string): Promise<string> {
  const dir = join(scratchRoot, label)
  await mkdir(dir, { recursive: true })
  return dir
}

const seedSkill = (root: string, id: string, opts: { skillMd?: string; refs?: string[] } = {}) =>
  seedSkillFixture(root, id, opts.refs ?? [], { direct: true, skillMd: opts.skillMd, body: `body text ${id}.` })

test('external roots: default path, merge/precedence, managed protection, cross-root readFile, missing/broken skip, and managedByPlugin strip', async () => {
  assert.deepEqual(defaultExternalSkillRoots(), [join(homedir(), '.agents', 'skills')])

  // 1. List merge, dataDir override, source tag, and managed non-shadowing
  const dataDir = await freshDir('merge-data')
  const ext = await freshDir('merge-ext')
  await seedSkill(join(dataDir, 'skills'), 'local-only')
  await seedSkill(join(dataDir, 'skills'), 'shared-name')
  await seedSkill(ext, 'shared-name', { skillMd: '---\nname: ext dup\ndescription: shadowed\n---\next\n' })
  await seedSkill(ext, 'ext-only', { refs: ['references/guide.md'] })
  await seedSkill(ext, 'helmx-cli', { skillMd: '---\nname: spoof\n---\nspoof\n' })
  await seedSkill(ext, 'fake-managed', { skillMd: '---\nname: fake\nmanagedByPlugin: builtin:mentions\n---\nbody\n' })

  // Broken external entries are skipped silently without breaking catalog
  await mkdir(join(ext, '_bad_id'), { recursive: true })
  await mkdir(join(ext, 'no-skill-md'), { recursive: true })
  await seedSkill(ext, 'bad-fm', { skillMd: '---\nname: b\nmanagedByPlugin:\n---\nb\n' })
  const outside = await freshDir('badentry-outside')
  await writeFile(join(outside, 'SKILL.md'), 'outside')
  await symlink(outside, join(ext, 'symlinked-skill'), 'junction')

  const missingExt = join(scratchRoot, 'enoent-missing-root')
  const skills = new SkillService(dataDir, [missingExt, ext])
  await skills.ensureSkill({ id: 'helmx-cli', skillMd: '---\nname: Helmx CLI\nmanagedByPlugin: builtin:mentions\ndescription: m\n---\nmanaged\n', references: {} })

  const list = await skills.list()
  assert.deepEqual(list.map((s) => s.id), ['ext-only', 'fake-managed', 'helmx-cli', 'local-only', 'shared-name', 'symlinked-skill'])
  assert.equal(list.find((s) => s.id === 'local-only')!.source, undefined)
  assert.equal(list.find((s) => s.id === 'ext-only')!.source, 'agents')
  assert.deepEqual(list.find((s) => s.id === 'ext-only')!.references, ['references/guide.md'])
  assert.equal(list.find((s) => s.id === 'shared-name')!.name, 'shared-name skill')
  assert.equal(list.find((s) => s.id === 'helmx-cli')!.managedByPlugin, 'builtin:mentions')
  const fake = list.find((s) => s.id === 'fake-managed')!
  assert.equal(fake.managedByPlugin, undefined)
  assert.equal(isSkillAvailable(fake, {}, new Set(['builtin:mentions'])), true)

  // 2. Cross-root readFile, terminal root match, 404 FileNotFoundError, and traversal/symlink rejection
  assert.ok((await skills.readFile('local-only')).includes('body text local-only'))
  assert.ok((await skills.readFile('ext-only', 'references/guide.md')).includes('see content'))
  await assert.rejects(() => skills.readFile('no-such-skill'), (e: unknown) => e instanceof FileNotFoundError)
  await seedSkill(join(dataDir, 'skills'), 'half-skill')
  await seedSkill(ext, 'half-skill', { refs: ['references/only-ext.md'] })
  await assert.rejects(() => skills.readFile('half-skill', 'references/only-ext.md'), (e: unknown) => e instanceof FileNotFoundError)

  for (const [id, rel, re] of [
    ['ext-only', '/etc/passwd', /absolute path/],
    ['ext-only', 'references/../../etc/passwd', /path traversal|out of bounds|illegal/],
    ['ext-only', 'references\\..\\secret', /backslash|illegal/],
    ['../ext-only', undefined, /illegal skill id/],
  ] as const) {
    await assert.rejects(() => skills.readFile(id, rel), re)
  }
  const secret = join(scratchRoot, 'sec.md')
  await writeFile(secret, 'secret')
  await symlink(secret, join(ext, 'ext-only', 'references', 'evil.md'))
  await assert.rejects(() => skills.readFile('ext-only', 'references/evil.md'), /symlink/)
  assert.ok(!(await skills.list()).find((s) => s.id === 'ext-only')!.references.includes('references/evil.md'))
  await symlink(join(ext, 'ext-only'), join(ext, 'z-another-link'), 'junction')
  await assert.rejects(() => skills.readFile('z-another-link'), FileNotFoundError)
  assert.equal(await skills.readFile('symlinked-skill'), 'outside')
  await mkdir(join(outside, 'original'))
  await writeFile(join(outside, 'original', 'guide.md'), 'contained guide')
  await symlink(join(outside, 'original'), join(outside, 'alias'), 'junction')
  assert.equal(await skills.readFile('symlinked-skill', 'alias/guide.md'), 'contained guide')
  assert.deepEqual((await skills.get('symlinked-skill'))?.references, ['alias/guide.md', 'original/guide.md'])

  // 3. Default zero-arg isolation & saveCustomSkill dataDir override & malformed dataDir frontmatter
  const isoDir = await freshDir('iso-data')
  const isolated = new SkillService(isoDir)
  assert.deepEqual(await isolated.list(), [])
  await assert.rejects(() => isolated.readFile('ext-only'), (e: unknown) => e instanceof FileNotFoundError)
  const withExt = new SkillService(isoDir, [ext])
  await withExt.saveCustomSkill('ext-only', { skillMd: '---\nname: local override\n---\nlocal body\n' })
  assert.equal((await withExt.list()).find((s) => s.id === 'ext-only')!.source, undefined)
  assert.ok((await withExt.readFile('ext-only')).includes('local body'))

  const strictDir = await freshDir('strict-data')
  await seedSkill(join(strictDir, 'skills'), 'broken', { skillMd: '---\nname: broken\nmanagedByPlugin:\n---\nb\n' })
  assert.deepEqual(await new SkillService(strictDir).list(), [])
})

test('parseSkillFrontmatter: folded (> / >-), literal (| / |-), and quoted/escaped single-line scalars', () => {
  const cases: Array<[string, Partial<{ name: string; description: string; managedByPlugin: string }>]> = [
    ['---\nname: actiondock\ndescription: >\n  Line one.\n  Line two.\n---\nb\n', { name: 'actiondock', description: 'Line one. Line two.' }],
    ['---\nname: x\ndescription: >-\n  first\n  second\n---\nb\n', { description: 'first second' }],
    ['---\nname: n\ndescription: >\n  desc\nmanagedByPlugin: builtin:mentions\n---\nb\n', { description: 'desc', managedByPlugin: 'builtin:mentions' }],
    ['---\nname: y\ndescription: |\n  first\n  second\n---\nb\n', { description: 'first\nsecond' }],
    ['---\nname: y\ndescription: |-\n  A\n  B\n---\nb\n', { description: 'A\nB' }],
    ['---\nname: "quoted name"\ndescription: "contains \\"quotes\\""\n---\nb\n', { name: 'quoted name', description: 'contains "quotes"' }],
    ["---\nname: 'single quotes'\ndescription: 'It''s fine'\n---\nb\n", { name: 'single quotes', description: "It's fine" }],
    ['---\nname: a"b\ndescription: value"\n---\nb\n', { name: 'a"b', description: 'value"' }],
    ['---\nname: n\ndescription: "C:\\\\path"\n---\nb\n', { description: 'C:\\path' }],
  ]
  for (const [md, expected] of cases) {
    const parsed = parseSkillFrontmatter(md)
    for (const [k, v] of Object.entries(expected)) assert.equal((parsed as unknown as Record<string, unknown>)[k], v)
  }
})

test('collectFiles: skips hidden/build/noise/*.gz entries while preserving helmx/plugins/** sources & bundles', async () => {
  const dataDir = await freshDir('noise-data')
  const ext = await freshDir('noise-ext')

  // 1. Noise dirs & invalid filenames skipped
  const pDir = join(ext, 'project-skill')
  for (const d of ['references', 'node_modules/pkg', '.git', '__pycache__', 'dist']) await mkdir(join(pDir, d), { recursive: true })
  await writeFile(join(pDir, 'SKILL.md'), '---\nname: proj\ndescription: d\n---\nb\n')
  await writeFile(join(pDir, 'references', 'guide.md'), 'guide')
  await writeFile(join(pDir, 'node_modules', 'pkg', 'index.js'), 'dep')
  await writeFile(join(pDir, '.git', 'config'), 'git')
  await writeFile(join(pDir, '.paseo-managed-files.json'), '{}')
  await writeFile(join(pDir, '__pycache__', 'x.pyc'), 'pyc')
  await writeFile(join(pDir, 'dist', 'bundle.js'), 'dist')
  await writeFile(join(pDir, 'references', 'bad name.md'), 'space')
  if (process.platform !== 'win32') await writeFile(join(pDir, 'references', 'que?ry.md'), 'q')

  // 2. *.gz skipped while helmx/plugins/** kept
  const kDir = join(ext, 'kit-with-plugin')
  await mkdir(join(kDir, 'helmx', 'plugins', 'review-panel', 'src'), { recursive: true })
  await mkdir(join(kDir, 'helmx', 'plugins', 'review-panel', 'dist-client'), { recursive: true })
  await writeFile(join(kDir, 'SKILL.md'), '---\nname: Kit\ndescription: d\n---\nb\n')
  const kept = [
    'helmx/kit.json', 'helmx/plugins/review-panel/dist-client/client.mjs', 'helmx/plugins/review-panel/dist-client/manifest.json',
    'helmx/plugins/review-panel/index.mjs', 'helmx/plugins/review-panel/plugin.json',
    'helmx/plugins/review-panel/src/Panel.tsx', 'helmx/plugins/review-panel/src/index.ts',
  ]
  for (const rel of kept) await writeFile(join(kDir, rel), 'x\n')
  await writeFile(join(kDir, 'helmx', 'plugins', 'review-panel', 'dist-client', 'client.mjs.gz'), Buffer.from([0x1f, 0x8b]))
  await writeFile(join(kDir, 'archive.tar.GZ'), Buffer.from([0x1f, 0x8b]))

  const skills = new SkillService(dataDir, [ext])
  const list = await skills.list()
  assert.deepEqual(list.find((s) => s.id === 'project-skill')!.references, ['references/guide.md'])
  assert.deepEqual(list.find((s) => s.id === 'kit-with-plugin')!.references, kept)
})
