/**
 * Hub self-update subsystem: background check/stage loop, offline shipped `CHANGELOG.md`
 * parser/slicer, and `/api/hub-update/*` product routes.
 */
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import {
  assertDistTag,
  assertHubCandidate,
  assertHubSwitch,
  requireReleaseEntry,
  isBlockedVersionActive,
  isStrictSemver,
  readBlockedRelease,
  readCurrentRelease,
  resolveBlockedCooldownMs,
} from '@helmx/env-io'
import {
  defaultHubUpdateCore,
  readUpdateReady,
  resolveRegistryUrlForEnv,
  stageHubRelease,
  writeUpdateReady,
  type HubUpdateCore,
  type UpdateReadyRecord,
} from '@helmx/env-io/hub-payload'
import { errorResponse, jsonOk, readJsonBody, type ProductRouteContext, type ProductRouteHandler } from '@helmx/hub-http'
import { errorMessageOf, BodyError, compareStrictSemver, HelmxError, isHubActivityBusy, type HubActivityCounts } from '@helmx/protocol'
import { readHubControlRecord } from './control.js'

export { isBlockedVersionActive }

export interface ChangelogSection { version: string; date: string; markdown: string }
export interface LoadedChangelog { available: boolean; sourcePath: string | null; sections: ChangelogSection[] }
export interface ChangelogSlice { sections: ChangelogSection[]; fromMatched: boolean }
export interface UpdaterConfig { root: string; channel: string; intervalMs: number; registryUrl: string }
export interface HubUpdateStatus {
  active: boolean; channel: string; intervalMs: number; currentVersion: string | null
  readyVersion: string | null; lastCheckAt: string | null; lastError: string | null
  blocked: { version: string; reason: string; at: string } | null
}
export interface HubUpdaterHandle { status(): HubUpdateStatus; triggerCheck(): Promise<void>; stop(): Promise<void> }
export interface HubUpdaterOptions {
  root?: string; pkgName: string; env: NodeJS.ProcessEnv; fetchFn?: typeof fetch; core?: HubUpdateCore
  stage?: (options: { version: string; pkgName: string }) => Promise<{ version: string; entryPath: string; releaseDir: string }>
  dataDir: string; intervalMs?: number; channel?: string; log?: (line: string) => void
}
export interface HubUpdateRoutesDeps {
  updater: HubUpdaterHandle | null
  kernel: { activitySnapshot(): HubActivityCounts; dataDir: string }
  root: string | null
  changelog: LoadedChangelog & { version: string }
  upgrade: { upgradedFrom: string | null }
  spawnHandoff?: (ready: UpdateReadyRecord, control: { endpoint: string; instanceId: string } | null) => Promise<{ pid: number }>
}

const SECTION_PATTERN = /^## v(\d+\.\d+\.\d+(?:[-+][\w.-]+)?) \((\d{4}-\d{2}-\d{2})\)\s*$/
const MAX_CHANGELOG_BYTES = 512 * 1024
const MAX_APPLY_BODY_BYTES = 64 * 1024

export function resolveChangelogPath(env: NodeJS.ProcessEnv, hubEntryDir: string): string | null {
  const explicit = env.HELMX_HUB_CHANGELOG
  if (explicit !== undefined) return explicit === '' || explicit === 'false' || explicit === '0' ? null : path.resolve(explicit)
  const probed = path.join(hubEntryDir, '..', '..', '..', 'CHANGELOG.md')
  return existsSync(probed) ? probed : null
}

export function parseChangelog(text: string): ChangelogSection[] {
  const sections: ChangelogSection[] = []
  let cur: { version: string; date: string; body: string[] } | null = null
  const flush = () => { if (cur) sections.push({ version: cur.version, date: cur.date, markdown: cur.body.join('\n').trim() }) }
  for (const line of text.split('\n')) {
    const m = SECTION_PATTERN.exec(line)
    if (m) { flush(); cur = { version: m[1]!, date: m[2]!, body: [] } }
    else if (cur) cur.body.push(line)
  }
  flush()
  return sections
}

export async function loadHubChangelog(env: NodeJS.ProcessEnv, hubEntryDir: string): Promise<LoadedChangelog> {
  const sourcePath = resolveChangelogPath(env, hubEntryDir)
  if (!sourcePath) return { available: false, sourcePath: null, sections: [] }
  try {
    const st = await fsp.stat(sourcePath)
    if (!st.isFile() || st.size > MAX_CHANGELOG_BYTES) return { available: false, sourcePath, sections: [] }
    const sections = parseChangelog(await fsp.readFile(sourcePath, 'utf8'))
    return { available: sections.length > 0, sourcePath, sections }
  } catch {
    return { available: false, sourcePath, sections: [] }
  }
}

export function sliceChangelog(sections: ChangelogSection[], from?: string): ChangelogSlice {
  return !from
    ? { sections, fromMatched: true }
    : { sections: sections.filter((s) => compareStrictSemver(s.version, from) > 0), fromMatched: sections.some((s) => s.version === from) }
}

export function resolveUpdaterConfig(options: { root?: string; env: NodeJS.ProcessEnv; intervalMs?: number; channel?: string }): UpdaterConfig | null {
  const root = options.root ?? options.env.HELMX_HUB_INSTALL_ROOT
  if (!root) return null
  const rawEnv = options.env.HELMX_HUB_UPDATE_INTERVAL_MS
  const intervalMs = options.intervalMs !== undefined
    ? options.intervalMs
    : !rawEnv ? 15 * 60_000 : Number(rawEnv)
  if (!Number.isInteger(intervalMs) || intervalMs < 0) {
    throw new Error(`invalid HELMX_HUB_UPDATE_INTERVAL_MS: "${rawEnv}" (expected 0 or a positive integer)`)
  }
  if (intervalMs === 0) return null
  return {
    root,
    channel: assertDistTag(options.channel ?? (options.env.HELMX_HUB_UPDATE_TAG || 'latest'), 'HELMX_HUB_UPDATE_TAG'),
    intervalMs,
    registryUrl: resolveRegistryUrlForEnv(options.env),
  }
}

export function startHubUpdater(options: HubUpdaterOptions): HubUpdaterHandle | null {
  const config = resolveUpdaterConfig(options)
  if (!config) return null
  const core = options.core ?? defaultHubUpdateCore()
  const cooldownMs = resolveBlockedCooldownMs(options.env)
  const log = options.log ?? ((line: string) => process.stderr.write(`[hub-updater] ${line}\n`))
  const stage = options.stage ?? (({ version, pkgName }) => stageHubRelease({
    env: options.env, core, root: config.root, version, pkgName, dataDir: options.dataDir,
    registryUrl: config.registryUrl, ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
  }))

  let stopped = false
  let inFlight: Promise<void> | null = null
  let timer: NodeJS.Timeout | undefined
  const state: HubUpdateStatus = {
    active: true, channel: config.channel, intervalMs: config.intervalMs,
    currentVersion: null, readyVersion: null, lastCheckAt: null, lastError: null, blocked: null,
  }

  const oneCycle = async (): Promise<void> => {
    state.lastCheckAt = new Date().toISOString()
    try {
      const [current, blocked, ready] = await Promise.all([
        readCurrentRelease(config.root), readBlockedRelease(config.root), readUpdateReady(config.root),
      ])
      state.currentVersion = current?.version ?? null
      state.blocked = blocked
      state.readyVersion = ready?.version ?? null
      if (!current) return
      const latest = await core.fetchLatestVersion(options.pkgName, {
        registryUrl: config.registryUrl, tag: config.channel,
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      })
      if (compareStrictSemver(latest, current.version) <= 0 || isBlockedVersionActive(blocked, latest, new Date(), cooldownMs) || ready?.version === latest) {
        state.lastError = null
        return
      }
      const staged = await stage({ version: latest, pkgName: options.pkgName })
      await writeUpdateReady(config.root, { ...staged, tag: config.channel, stagedAt: new Date().toISOString() })
      state.readyVersion = staged.version
      state.lastError = null
      log(`staged ${staged.version} (from tag "${config.channel}"); apply via helmx update or the Web UI`)
    } catch (error) {
      state.lastError = errorMessageOf(error)
      log(`check/stage cycle failed: ${state.lastError}`)
    }
  }

  const enqueue = (): Promise<void> => {
    const run = (inFlight ?? Promise.resolve()).then(oneCycle).finally(() => { if (inFlight === run) inFlight = null })
    return (inFlight = run)
  }
  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(() => { timer = undefined; void enqueue().finally(schedule) }, config.intervalMs)
    timer.unref?.()
  }
  schedule()

  return {
    status: () => ({ ...state }),
    triggerCheck: enqueue,
    stop: async () => { stopped = true; if (timer) clearTimeout(timer); await inFlight?.catch(() => undefined) },
  }
}

async function defaultSpawnHandoff(
  ready: UpdateReadyRecord,
  control: { endpoint: string; instanceId: string } | null,
  paths: { root: string; dataDir: string },
): Promise<{ pid: number }> {
  if (!control) throw new Error('the running Hub exposes no control channel; apply requires a Hub started through the payload launcher')
  const current = await readCurrentRelease(paths.root)
  await assertHubSwitch(paths.root, current, paths.dataDir)
  if (!current || compareStrictSemver(ready.version, current.version) <= 0) throw new Error('staged Hub must be newer than current.json')
  const entry = path.resolve(ready.releaseDir, ready.entryPath)
  if (entry !== path.resolve(ready.releaseDir, 'start.mjs')) throw new Error('invalid staged Hub entry')
  await assertHubCandidate(entry, ready.version)
  // The running release owns the commit boundary, even if the staged handoff uses a different protocol.
  const handoff = path.join(path.dirname(requireReleaseEntry(current, 'entryPath')), 'update-handoff.mjs')
  await fsp.access(handoff)
  const child = spawn(process.execPath, [handoff], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      HELMX_HANDOFF_ROOT: paths.root,
      HELMX_HANDOFF_TARGET: ready.version,
      HELMX_HANDOFF_ENTRY: entry,
      HELMX_HANDOFF_RELEASE_DIR: ready.releaseDir,
      HELMX_HANDOFF_DATA_DIR: paths.dataDir,
      HELMX_HANDOFF_CONTROL_ENDPOINT: control.endpoint,
      HELMX_HANDOFF_CONTROL_INSTANCE_ID: control.instanceId,
      HELMX_HANDOFF_LAUNCH_ID: randomUUID(),
    },
  })
  child.on('error', () => {})
  await once(child, 'spawn')
  child.unref()
  if (child.pid === undefined) throw new Error('update handoff process pid unavailable after spawn (internal error)')
  return { pid: child.pid }
}

export function createHubUpdateRoutes(deps: HubUpdateRoutesDeps): ProductRouteHandler {
  let applyInFlight = false
  return async (request: Request, context?: ProductRouteContext): Promise<Response | undefined> => {
    const redactor = context?.redactor
    const url = new URL(request.url)
    const normalized = url.pathname.replace(/\/+$/, '')

    if (normalized === '/api/hub-update/changelog') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return errorResponse(redactor, 405, 'method_not_allowed', 'changelog is read-only; use GET')
      }
      const from = url.searchParams.get('from') ?? undefined
      if (from !== undefined && !isStrictSemver(from)) {
        return errorResponse(redactor, 400, 'invalid_from', 'from must be a strict SemVer version such as 1.2.3')
      }
      if (!deps.changelog.available) return jsonOk(redactor, { available: false, version: deps.changelog.version })
      const sliced = sliceChangelog(deps.changelog.sections, from)
      return jsonOk(redactor, {
        available: true, version: deps.changelog.version,
        ...(from !== undefined ? { from, fromMatched: sliced.fromMatched } : {}),
        sections: sliced.sections satisfies ChangelogSection[],
      })
    }

    if (normalized === '/api/hub-update/status') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return errorResponse(redactor, 405, 'method_not_allowed', 'use GET for status and POST for apply')
      }
      const [ready, blocked] = deps.root ? await Promise.all([readUpdateReady(deps.root), readBlockedRelease(deps.root)]) : [null, null]
      const st = deps.updater?.status() ?? null
      return jsonOk(redactor, {
        active: deps.root !== null && st !== null,
        ...(st ? { channel: st.channel, intervalMs: st.intervalMs, lastCheckAt: st.lastCheckAt, lastError: st.lastError } : {}),
        currentVersion: st?.currentVersion ?? deps.changelog.version,
        readyVersion: st?.readyVersion ?? ready?.version ?? null,
        blocked,
        upgradedFrom: deps.upgrade.upgradedFrom,
        changelogAvailable: deps.changelog.available,
      })
    }

    if (normalized !== '/api/hub-update/apply') return undefined
    if (request.method !== 'POST') return errorResponse(redactor, 405, 'method_not_allowed', 'use GET for status and POST for apply')
    if (context?.assertProcessAuth) {
      try { await context.assertProcessAuth('allow', { pluginId: 'core:hub-update', actionId: 'apply', idempotent: false }) } catch (error) {
        if (error instanceof HelmxError) return errorResponse(redactor, error.status, error.code, error.message, error.details)
        throw error
      }
    }
    if (!deps.root || !deps.updater) {
      return errorResponse(redactor, 409, 'hub_update_unmanaged', 'this Hub is not running from a payload-managed install root; update it the way it was deployed (e.g. rebuild the image, or helmx update from the host)')
    }
    if (applyInFlight) return errorResponse(redactor, 409, 'hub_update_in_progress', 'another Hub update apply request is already in progress')
    applyInFlight = true
    try {
      let force = false
      if ((request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '') === 'application/json' && request.body !== null) {
        let parsed: Record<string, unknown>
        try { parsed = await readJsonBody(request, MAX_APPLY_BODY_BYTES) } catch (error) {
          if (error instanceof BodyError) return errorResponse(redactor, error.status, error.code, error.message)
          throw error
        }
        if (parsed['force'] !== undefined && typeof parsed['force'] !== 'boolean') {
          return errorResponse(redactor, 400, 'invalid_body', 'force must be a boolean')
        }
        force = parsed['force'] === true
      }
      const ready = await readUpdateReady(deps.root)
      if (!ready) return errorResponse(redactor, 409, 'no_staged_update', 'no staged update is waiting; run helmx update (or wait for the background check) first')
      const blocked = await readBlockedRelease(deps.root)
      if (isBlockedVersionActive(blocked, ready.version, new Date(), resolveBlockedCooldownMs())) {
        return errorResponse(redactor, 409, 'update_blocked_cooldown', `version ${ready.version} is blocked (${blocked!.reason}) and inside the retry cooldown`)
      }
      const counts = deps.kernel.activitySnapshot()
      if (!force && isHubActivityBusy(counts)) {
        return errorResponse(redactor, 409, 'hub_busy', 'the Hub has live work (conversations, tools, compaction, or queued input); retry when idle or pass force', { counts })
      }
      const control = await readHubControlRecord(deps.kernel.dataDir)
      try {
        const handoffControl = control ? { endpoint: control.endpoint, instanceId: control.instanceId } : null
        const spawned = deps.spawnHandoff
          ? await deps.spawnHandoff(ready, handoffControl)
          : await defaultSpawnHandoff(ready, handoffControl, { root: deps.root, dataDir: deps.kernel.dataDir })
        return jsonOk(redactor, { ok: true, switching: true, targetVersion: ready.version, handoffPid: spawned.pid }, { status: 202 })
      } catch (error) {
        return errorResponse(redactor, 500, 'handoff_spawn_failed', errorMessageOf(error))
      }
    } finally {
      applyInFlight = false
    }
  }
}
