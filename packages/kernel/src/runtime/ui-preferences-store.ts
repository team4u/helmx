/**
 * Kernel-owned server-side UI preferences store backed by `<dataDir>/config.json` (`uiPreferences` key).
 *
 * Keeps an in-memory mirror populated at `initialize()` and refreshed on writes or external
 * `config.json` reloads (`AssetReloader`) so `EventHub.snapshot()` can emit `uiPreferences`
 * synchronously with zero disk I/O per SSE connection, and broadcasts `ui_preferences.changed`
 * only when the effective preferences actually change.
 */
import {
  areUiPreferencesEqual,
  cloneUiPreferences,
  createDefaultUiPreferences,
  HelmxError,
  parseUiPreferencesStrict, parseUiPreferencesUpdate,
  type UiPreferences,
  type UiPreferencesChangedEvent,
} from '@helmx/protocol'
import type { ConfigStorePort } from '../platform-ports.js'

export interface UiPreferencesEventPublisher {
  publish(type: 'ui_preferences.changed', payload: UiPreferencesChangedEvent): unknown
}

export interface UiPreferencesStoreOptions {
  readonly config: ConfigStorePort
  readonly assertWritable: () => void
  readonly assertHomeConversation: (conversationId: number) => void
  readonly events?: UiPreferencesEventPublisher
}

export class UiPreferencesStore {
  private current: UiPreferences = createDefaultUiPreferences()

  constructor(private readonly options: UiPreferencesStoreOptions) {}

  /** Synchronous read of the in-memory mirror for `EventHub.snapshot()` and read queries. */
  getSnapshot(): UiPreferences {
    return cloneUiPreferences(this.current)
  }

  /** Reload `config.json.uiPreferences` into the in-memory mirror; optionally publish on actual diff. */
  async load(opts?: { emitOnChange?: boolean }): Promise<UiPreferences> {
    const rawConfig = await this.options.config.get()
    const rawPrefs = rawConfig['uiPreferences']
    let next: UiPreferences
    if (rawPrefs === undefined) {
      next = createDefaultUiPreferences()
    } else {
      try {
        next = parseUiPreferencesStrict(rawPrefs)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new HelmxError('config_corrupt', `config.json.uiPreferences is invalid: ${message}`, 500)
      }
    }
    const changed = !areUiPreferencesEqual(this.current, next)
    this.current = cloneUiPreferences(next)
    if (opts?.emitOnChange === true && changed) {
      this.options.events?.publish('ui_preferences.changed', {
        type: 'ui_preferences.changed',
        preferences: cloneUiPreferences(next),
      })
    }
    return cloneUiPreferences(next)
  }

  /** Validate, atomically persist `config.json.uiPreferences`, update mirror, and publish `ui_preferences.changed`. */
  async update(input: unknown): Promise<UiPreferences> {
    this.options.assertWritable()
    const parsed = parseUiPreferencesUpdate(input)
    const validated = cloneUiPreferences(parsed)
    await this.options.config.updateBy((currentConfig) => {
      const prior = currentConfig.uiPreferences === undefined ? createDefaultUiPreferences() : parseUiPreferencesStrict(currentConfig.uiPreferences)
      if ('expected' in parsed && !areUiPreferencesEqual(prior, parsed.expected)) {
        throw new HelmxError('ui_preferences_conflict', 'UI preferences changed. Reload the current preferences before editing.', 409, { current: prior })
      }
      const id = validated.assistantHomeConversationId
      if (id !== undefined && id !== prior.assistantHomeConversationId) this.options.assertHomeConversation(id)
      const nextConfig = { ...currentConfig }
      if (!areUiPreferencesEqual(validated, createDefaultUiPreferences())) {
        nextConfig['uiPreferences'] = cloneUiPreferences(validated)
      } else {
        delete nextConfig['uiPreferences']
      }
      return nextConfig
    })
    const changed = !areUiPreferencesEqual(this.current, validated)
    this.current = cloneUiPreferences(validated)
    if (changed) {
      this.options.events?.publish('ui_preferences.changed', {
        type: 'ui_preferences.changed',
        preferences: cloneUiPreferences(validated),
      })
    }
    return cloneUiPreferences(validated)
  }
}
