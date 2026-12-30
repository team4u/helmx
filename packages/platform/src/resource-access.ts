import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compileValidator, HelmxError, resourceKey, RESOURCE_TICKS, s, SCHEMA_PRIMITIVES,
  type Infer, type ResourceAccessPort, type ResourceRef, type ResourceTick,
} from '@helmx/protocol'

const roles = s.enum(['None', 'Viewer', 'Participant', 'Editor', 'Admin'])
type Role = Infer<typeof roles>
const ticks: Record<Role, readonly ResourceTick[]> = {
  None: [],
  Viewer: ['read'],
  Participant: ['read', 'send', 'run'],
  Editor: ['read', 'send', 'run', 'write', 'control'],
  Admin: RESOURCE_TICKS,
}

const part = SCHEMA_PRIMITIVES.nonWhitespaceString
const scope = s.object({ provider: part, kind: part, id: part })
const grants = s.array(s.object({ scope, role: roles }))
const groupId = s.string({ pattern: /^group:[A-Za-z0-9._-]+$/ })
export const resourceAccessPolicySchema = s.object({
  version: s.literal(1),
  groups: s.array(s.object({ id: groupId, grants })),
  subjects: s.array(s.object({
    id: s.string({ pattern: /^[a-z][a-z0-9_-]*:\S+$/ }),
    groups: s.array(groupId, { uniqueItems: true }),
    grants,
  })),
})
export type ResourceAccessPolicy = Infer<typeof resourceAccessPolicySchema>
const validator = compileValidator(resourceAccessPolicySchema)

const hub = resourceKey({ provider: 'core:hub', kind: 'hub', id: 'local' })

function trusted(subject: string): boolean {
  return subject === 'user:owner' || subject === 'service:host' || /^plugin:[A-Za-z0-9:_-]+$/.test(subject)
    || (/^agent:[1-9]\d*$/.test(subject) && Number.isSafeInteger(Number(subject.slice(6))))
}

function corrupt(reason: string): never {
  throw new HelmxError('config_corrupt', `resource-access/policy.json: ${reason}`, 500)
}

type Grants = Map<string, Role>
type Policy = Map<string, { own: Grants; groups: Grants[] }>

function byScope(entries: Infer<typeof grants>): Grants {
  const result: Grants = new Map()
  for (const grant of entries) {
    const target = resourceKey(grant.scope)
    if (result.has(target)) corrupt('duplicate scope for the same subject or group')
    result.set(target, grant.role)
  }
  return result
}

// JSON.parse keeps the last duplicate key, which could silently erase a restriction.
// Scan only syntactically valid JSON. Consume whole strings so opaque IDs never count as keys.
function rejectDuplicateKeys(json: string): void {
  const stack: Set<string>[] = []
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}]/g)) {
    if (token === '{') stack.push(new Set())
    else if (token === '}') stack.pop()
    else if (token.endsWith(':')) {
      const keys = stack.at(-1)!
      const name: string = JSON.parse(token.slice(0, -1))
      if (keys.has(name)) corrupt('duplicate JSON key')
      keys.add(name)
    }
  }
}

function compilePolicy(json: string): Policy {
  const input: unknown = JSON.parse(json)
  if (!validator.check(input)) corrupt('invalid policy schema')
  rejectDuplicateKeys(json)
  const groups = new Map<string, Grants>()
  for (const group of input.groups) {
    if (groups.has(group.id)) corrupt('duplicate group')
    groups.set(group.id, byScope(group.grants))
  }
  const subjects: Policy = new Map()
  for (const { id, groups: memberships, grants } of input.subjects) {
    if (id.startsWith('group:') || (/^(agent|plugin):/.test(id) && !trusted(id))) corrupt('invalid subject')
    if (subjects.has(id)) corrupt('duplicate subject')
    subjects.set(id, {
      own: byScope(grants),
      groups: memberships.map(group => groups.get(group) ?? corrupt('unknown group')),
    })
  }
  return subjects
}

function allowed(policy: Policy, subject: string, chain: readonly ResourceRef[], tick: ResourceTick): boolean {
  if (typeof subject !== 'string' || !Array.isArray(chain) || !chain.length) return false
  const scopes = new Set<string>()
  for (const ref of chain) {
    const target = resourceKey(ref)
    if (scopes.has(target) || scopes.has(hub)) return false
    scopes.add(target)
  }
  scopes.add(hub)

  // An explicit entry suppresses personal-mode trust even after its last grant is removed.
  const entry = policy.get(subject)
  if (!entry) return trusted(subject) && ticks.Admin.includes(tick)
  let decision: boolean | undefined
  for (const target of scopes) {
    const own = entry.own.get(target)
    if (own === 'None') return false
    let groupDecision: boolean | undefined
    for (const group of entry.groups) {
      const role = group.get(target)
      if (role === 'None') return false
      if (role) groupDecision ||= ticks[role].includes(tick)
    }
    // A more distant scope can still veto the nearest positive rule.
    decision ??= own ? ticks[own].includes(tick) : groupDecision
  }
  return decision === true
}

/** Synchronous so a commit guard can re-check the current policy without yielding. */
export class ResourceAccessService implements ResourceAccessPort {
  private readonly directory: string
  private readonly file: string
  private generation = 0
  private policy: Policy = new Map()
  private readSnapshot?: Policy
  private configured = false
  private source?: { stamp: string; bytes: Buffer }

  constructor(dataDir: string) {
    this.directory = join(dataDir, 'resource-access')
    this.file = join(this.directory, 'policy.json')
    this.refresh()
  }

  get revision(): number {
    this.refresh()
    return this.generation
  }

  readView(subjects: readonly string[]) {
    this.refresh()
    const policy = this.policy
    const actors = [...new Set(subjects)]
    if (!actors.length) throw new HelmxError('resource_forbidden', 'Missing invocation identity', 403)
    return {
      revision: this.generation,
      unrestricted: actors.every(subject => !policy.has(subject) && trusted(subject)),
      canRead: (chain: readonly ResourceRef[]) => actors.every(subject => allowed(policy, subject, chain, 'read')),
    }
  }

  withReadSnapshot<T>(read: () => T): T {
    if (this.readSnapshot) return read()
    const revision = this.revision
    this.readSnapshot = this.policy
    let value: T
    try { value = read() } finally { this.readSnapshot = undefined }
    if (revision !== this.revision) throw new HelmxError('resource_forbidden', 'Resource policy changed during disclosure', 403)
    return value
  }

  assertAccess(subject: string, chain: readonly ResourceRef[], tick: ResourceTick): void {
    const snapshot = tick === 'read' ? this.readSnapshot : undefined
    if (!snapshot) this.refresh()
    if (!allowed(snapshot ?? this.policy, subject, chain, tick)) {
      throw new HelmxError('resource_forbidden', 'Resource operation denied', 403)
    }
  }

  private refresh(): void {
    try {
      const dir = lstatSync(this.directory, { throwIfNoEntry: false })
      if (!dir && !this.configured) return
      this.configured = true
      if (!dir?.isDirectory()) corrupt('missing or invalid policy directory')
      const file = lstatSync(this.file, { bigint: true })
      if (!file.isFile() || file.size > 1024 * 1024) corrupt('expected a regular file up to 1 MiB')
      // Include file identity for A → B → A replacements and bytes for coarse filesystem clocks.
      const stamp = `${file.dev}:${file.ino}:${file.ctimeNs}:${file.mtimeNs}`
      const bytes = readFileSync(this.file)
      if (this.source?.stamp === stamp && this.source.bytes.equals(bytes)) return
      this.policy = compilePolicy(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      this.source = { stamp, bytes }
      this.generation++
    } catch (error) {
      this.configured = true
      this.source = undefined
      if (error instanceof HelmxError) {
        if (error.code === 'invalid_resource') corrupt('invalid grant scope')
        throw error
      }
      corrupt(error instanceof SyntaxError || error instanceof TypeError ? 'invalid UTF-8 JSON' : 'cannot read policy file')
    }
  }
}
