import type { Guard } from './access.js'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, isJsonObject } from '@helmx/protocol'
import { assertNotSymlink, memoryTarget, projectIdOf, type ProjectMemory } from './project.js'

export interface DreamCandidate { id: string; conversationId: number; conversationTitle: string; humanText: string; assistantText?: string; collectedAt: number }
interface Batch { candidates: DreamCandidate[]; discardThrough?: number }
const PROFILE_ID_RE = /^[A-Za-z0-9-]+$/

function isCandidate(value: unknown): value is DreamCandidate {
  if (!isJsonObject(value)) return false
  const { id, conversationId, conversationTitle, humanText, assistantText, collectedAt } = value
  return typeof id === 'string' && !!id && typeof conversationId === 'number' && Number.isSafeInteger(conversationId) && conversationId > 0 &&
    typeof conversationTitle === 'string' && typeof humanText === 'string' && (assistantText === undefined || typeof assistantText === 'string') &&
    typeof collectedAt === 'number' && Number.isSafeInteger(collectedAt)
}

// The caller serializes mutations on the same MEMORY.md lock as edits and Dream commits.
export class DreamCandidates {
  constructor(
    private readonly dataDir: string,
    private readonly atomicWriteFile: (path: string, content: string) => Promise<void>,
    private readonly projects?: ProjectMemory,
    private readonly clock: { now(): number } = Date,
  ) {}

  private async directory(key: string) {
    const id = projectIdOf(key)
    if (id && this.projects) return this.projects.directory(id)
    if (!PROFILE_ID_RE.test(key)) throw new HelmxError('validation_error', 'Invalid Profile ID for Dream storage', 400)
    const root = join(this.dataDir, 'dream')
    const dir = join(root, key)
    await assertNotSymlink(root)
    await assertNotSymlink(dir)
    return dir
  }

  async profiles(): Promise<string[]> {
    const dir = join(this.dataDir, 'dream')
    await assertNotSymlink(dir)
    return readdir(dir, { withFileTypes: true })
      .then(entries => entries.filter(e => e.isDirectory() && PROFILE_ID_RE.test(e.name)).map(e => e.name).sort())
      .catch((err: unknown) => { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err })
  }

  async read(key: string): Promise<Batch> {
    const path = join(await this.directory(key), 'candidates.json')
    await assertNotSymlink(path)
    const raw = await readFile(path, 'utf8').catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    })
    if (raw === undefined) return { candidates: [] }
    const corrupt = () => new HelmxError('dream_candidates_corrupt', `candidates file of scope '${key}' is corrupt; left untouched`, 500, memoryTarget(key))
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw corrupt() }
    if (!isJsonObject(parsed)) throw corrupt()
    const { version, candidates, discardThrough } = parsed
    if (version !== 1 || !Array.isArray(candidates) || !candidates.every(isCandidate) || (discardThrough !== undefined &&
        (typeof discardThrough !== 'number' || !Number.isSafeInteger(discardThrough) || discardThrough < 0))) throw corrupt()
    return { candidates, discardThrough }
  }

  private async write(key: string, batch: Batch, check?: Guard) {
    const dir = await this.directory(key)
    const path = join(dir, 'candidates.json')
    await assertNotSymlink(path)
    await mkdir(dir, { recursive: true })
    check?.()
    await this.atomicWriteFile(path, JSON.stringify({ version: 1, ...batch }))
  }

  async updateLocked(key: string, change: (batch: Batch) => DreamCandidate[] | undefined, check?: Guard) {
    const batch = await this.read(key)
    const candidates = change(batch)
    if (candidates) await this.write(key, { ...batch, candidates }, check)
    return candidates
  }

  // An excerpt has no reliable mapping to a rule. Erase it before removing the rule,
  // and fence inputs already submitted, including the turn that asked us to forget.
  async discardForEditLocked(key: string, edit: () => Promise<void>, check?: Guard) {
    const before = await this.read(key)
    await this.write(key, { candidates: [], discardThrough: Math.max(before.discardThrough ?? 0, this.clock.now()) }, check)
    try { await edit() } catch (error) {
      await this.write(key, before)
      throw error
    }
  }
}
