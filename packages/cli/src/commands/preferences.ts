/**
 * Server-persisted UI preference commands: `helmx preferences ui`.
 * Driven by `@helmx/protocol` `PREFERENCE_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import {
  createDefaultUiPreferences,
  parseUiPreferencesStrict,
  PREFERENCE_CORE_OPERATIONS,
  type UiPreferences,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { commandsFromOperations } from './from-operations.js'
import {
  assertNoExtraPositionals,
  printResult,
  repeatedValues,
  requireJsonInput,
  type CommandContext,
  type CommandSpec,
} from './shared.js'

const UI_PREFERENCES_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'string', help: 'full JSON UiPreferences payload for PUT /api/preferences/ui' },
  { name: 'pin', type: 'string', repeated: true, help: 'pin a screen (`<pluginId>/<screenId>`) to the Activity Rail (repeatable)' },
  { name: 'unpin', type: 'string', repeated: true, help: 'unpin a screen (`<pluginId>/<screenId>`) back into Views (repeatable)' },
  { name: 'order', type: 'string', help: 'comma-separated pinned Activity Rail screen order (`<pluginId>/<screenId>,...`; empty string clears custom order)' },
  { name: 'reset', type: 'boolean', help: 'reset sidebar view preferences back to plugin defaults' },
]

function parseOrderFlag(raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed === '') return []
  const items = trimmed.split(',').map((entry) => entry.trim())
  if (items.some((entry) => entry.length === 0)) {
    throw new CliError('--order must not contain empty screen keys', 'invalid_flag_value')
  }
  return items
}

async function runPreferencesUi(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 0)
  const hub = await ctx.hub()
  const hasInput = ctx.flags.has('input')
  const pins = repeatedValues(ctx.flags, 'pin')
  const unpins = repeatedValues(ctx.flags, 'unpin')
  const orderFlag = flagValue<string>(ctx.flags, 'order')
  const reset = flagValue<boolean>(ctx.flags, 'reset') === true

  const hasPatchFlags = pins.length > 0 || unpins.length > 0 || orderFlag !== undefined
  if (hasInput && (hasPatchFlags || reset)) {
    throw new CliError('--input cannot be combined with --pin, --unpin, --order, or --reset', 'invalid_flag_value')
  }
  if (reset && hasPatchFlags) {
    throw new CliError('--reset cannot be combined with --pin, --unpin, or --order', 'invalid_flag_value')
  }

  if (!hasInput && !hasPatchFlags && !reset) {
    printResult(ctx, await hub.get<UiPreferences>('/api/preferences/ui'))
    return
  }

  let next: UiPreferences
  if (hasInput) {
    next = parseUiPreferencesStrict(requireJsonInput(ctx.flags))
  } else if (reset) {
    next = createDefaultUiPreferences()
  } else {
    const current = await hub.get<UiPreferences>('/api/preferences/ui')
    const pinnedOverrides = { ...current.sidebarViews.pinnedOverrides }
    let pinnedOrder = [...current.sidebarViews.pinnedOrder]
    for (const key of pins) {
      pinnedOverrides[key] = true
      if (!pinnedOrder.includes(key)) pinnedOrder.push(key)
    }
    for (const key of unpins) {
      pinnedOverrides[key] = false
      pinnedOrder = pinnedOrder.filter((item) => item !== key)
    }
    if (orderFlag !== undefined) {
      pinnedOrder = parseOrderFlag(orderFlag)
    }
    next = parseUiPreferencesStrict({
      sidebarViews: {
        pinnedOverrides,
        pinnedOrder,
      },
    })
  }

  printResult(ctx, await hub.put<UiPreferences>('/api/preferences/ui', next))
}

export function preferencesCommands(): CommandSpec[] {
  return commandsFromOperations(PREFERENCE_CORE_OPERATIONS, {
    customHandlers: {
      'preferences ui': {
        description: 'Read or update server-persisted UI preferences (GET/PUT /api/preferences/ui)',
        flags: UI_PREFERENCES_FLAGS,
        run: runPreferencesUi,
      },
    },
  })
}
