/**
 * Bootstrap of the managed `notes` Profile whose cwd is the default Vault.
 *
 * First run creates the Vault subdirs (+ Git baseline on a brand-new directory) and saves the
 * managed profile with default starters; an existing managed profile only gets its (possibly
 * remote) Vault subdirs ensured when the node is online; a user-created profile named `notes`
 * is never overwritten (warning notification instead). Every step is best-effort and never
 * fails Hub boot.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { HelmxHostApi } from '@helmx/protocol'
import type { VaultAutoCommit } from './auto-commit.js'
import { NOTES_PLUGIN_ID, NOTES_PROFILE_ID } from './contracts.js'
import {
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
} from './defaults.js'
import type { VaultRegistry } from './vault-registry.js'

export interface NotesProfileBootstrapDeps {
  readonly host: Pick<HelmxHostApi, 'profiles' | 'readOnlyGitHistory' | 'emitEvent'>
  readonly registry: Pick<
    VaultRegistry,
    'resolveDefaultVaultDir' | 'ensureLocalVaultSubdirs' | 'ensureDefaultVaultSubdirsIfOnline' | 'isNodeOnline'
  >
  readonly autoCommit: Pick<VaultAutoCommit, 'commitBaseline'>
}

export async function bootstrapNotesProfile(deps: NotesProfileBootstrapDeps): Promise<void> {
  const { host, registry, autoCommit } = deps
  const defaultVaultDir = await registry.resolveDefaultVaultDir()
  const existing = await host.profiles.get(NOTES_PROFILE_ID)

  if (existing === undefined) {
    const isBrandNewDir = !existsSync(defaultVaultDir)
    await registry.ensureLocalVaultSubdirs(defaultVaultDir)
    if (isBrandNewDir) {
      try {
        await host.readOnlyGitHistory.initRepo('local', defaultVaultDir)
        await autoCommit.commitBaseline('local', defaultVaultDir)
      } catch {
        // Best-effort only: missing git or init failure must never block plugin startup.
      }
    }
    // Leave restrictToCwd unset/false (same as assistant) for full cross-directory & cross-node parity.
    await host.profiles.save({
      id: NOTES_PROFILE_ID,
      name: DEFAULT_NOTES_PROFILE_NAME,
      nodeId: 'local',
      cwd: defaultVaultDir,
      managedByPlugin: NOTES_PLUGIN_ID,
      starters: DEFAULT_NOTES_STARTERS.map((s) => ({ ...s })),
      system: DEFAULT_NOTES_SYSTEM_MD,
    })
    return
  }

  if (existing.managedByPlugin === NOTES_PLUGIN_ID) {
    const existingNodeId = existing.nodeId?.trim() || 'local'
    const effectiveCwd = existing.cwd?.trim()
    if (existingNodeId === 'local') {
      if (
        effectiveCwd === undefined ||
        effectiveCwd === '' ||
        path.resolve(effectiveCwd) === path.resolve(defaultVaultDir)
      ) {
        await registry.ensureLocalVaultSubdirs(defaultVaultDir)
      }
    } else if (effectiveCwd !== undefined && effectiveCwd !== '' && registry.isNodeOnline(existingNodeId)) {
      // Non-blocking startup: only ensure remote subdirs when the remote node is already online.
      try {
        await registry.ensureDefaultVaultSubdirsIfOnline(existingNodeId, effectiveCwd)
      } catch {
        // Best-effort: never fail Hub boot on remote subdir check.
      }
    }
    return
  }

  // Anti-preemption guard: never overwrite a user-created custom profile named 'notes'.
  const warningTitle = 'Notes profile bootstrap skipped'
  const warningBody = `A custom profile named '${NOTES_PROFILE_ID}' already exists (not managed by ${NOTES_PLUGIN_ID}); builtin:notes kept your existing profile untouched.`
  console.warn(`[builtin:notes] ${warningBody}`)
  try {
    await host.emitEvent('notification', {
      type: 'notification',
      level: 'warning',
      title: warningTitle,
      body: warningBody,
    })
  } catch {
    // Notification delivery failure must never fail plugin startup.
  }
}
