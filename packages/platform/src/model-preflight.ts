/**
 * Shared model-preset preflight for user/action mutations of Profiles and templates
 * (both carry optional `provider/model` presets, Profiles also on their starters): a disabled model
 * binding must be rejected (`409 model_disabled`) before anything is persisted. Empty / absent
 * presets and values without a usable first-slash split are not gateway bindings and are skipped.
 */
import type { ProfileStarterPrompt } from '@helmx/protocol'

/** Host hook supplied by the kernel (`409 model_disabled`); omitted in pure-service tests. */
export type AssertModelEnabled = (providerId: string, modelId: string) => void

/**
 * Assert `model` is enabled when it carries a `provider/model` split and the hook is present. Empty / absent
 * values and values without a usable first-slash split are left to the kernel runtime's own model resolution
 * — never rejected by a guess here.
 */
export function assertModelPresetEnabled(model: string | undefined, assertModelEnabled: AssertModelEnabled | undefined): void {
  if (model === undefined || model === '' || assertModelEnabled === undefined) return
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return
  assertModelEnabled(model.slice(0, slash), model.slice(slash + 1))
}

/** Same preflight for every starter preset on a Profile (only when starters are actually being written). */
export function assertStarterModelsEnabled(
  starters: ReadonlyArray<ProfileStarterPrompt> | undefined,
  assertModelEnabled: AssertModelEnabled | undefined,
): void {
  if (starters === undefined || assertModelEnabled === undefined) return
  for (const starter of starters) {
    assertModelPresetEnabled(starter.model, assertModelEnabled)
  }
}
