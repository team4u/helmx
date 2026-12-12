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
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  parseStringListFlag,
  printResult,
  repeatedValues,
  requireJsonInput,
} from './shared.js'

const UI_PREFERENCES_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'string', help: 'full JSON UiPreferences payload for PUT /api/preferences/ui' },
  {
    name: 'pin',
    type: 'string',
    repeated: true,
    help: 'pin a screen (`<pluginId>/<screenId>`) to the Activity Rail (repeatable)',
  },
  {
    name: 'unpin',
    type: 'string',
    repeated: true,
    help: 'unpin a screen (`<pluginId>/<screenId>`) back into Views (repeatable)',
  },
  {
    name: 'order',
    type: 'string',
    help: 'comma-separated pinned Activity Rail screen order (`<pluginId>/<screenId>,...`; empty string clears custom order)',
  },
  { name: 'reset', type: 'boolean', help: 'reset sidebar view preferences back to plugin defaults' },
]

async function runPreferencesUi(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 0)
  const hasInput = ctx.flags.has('input')
  const pins = repeatedValues(ctx.flags, 'pin')
  const unpins = repeatedValues(ctx.flags, 'unpin')
  const orderFlag = flagValue<string>(ctx.flags, 'order')
  const reset = flagValue<boolean>(ctx.flags, 'reset') === true
  const hasPatch = pins.length > 0 || unpins.length > 0 || orderFlag !== undefined
  if (hasInput && (hasPatch || reset)) {
    throw new CliError('--input cannot be combined with --pin, --unpin, --order, or --reset', 'invalid_flag_value')
  }
  if (reset && hasPatch) {
    throw new CliError('--reset cannot be combined with --pin, --unpin, or --order', 'invalid_flag_value')
  }
  const hub = await ctx.hub()
  if (!hasInput && !hasPatch && !reset) {
    printResult(ctx, await requestCoreRoute<UiPreferences>(hub, 'preferences.ui_get'))
    return
  }
  let next: UiPreferences
  if (hasInput) {
    next = parseUiPreferencesStrict(requireJsonInput(ctx.flags))
  } else if (reset) {
    next = createDefaultUiPreferences()
  } else {
    const current = await requestCoreRoute<UiPreferences>(hub, 'preferences.ui_get')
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
      pinnedOrder =
        orderFlag.trim() === ''
          ? []
          : parseStringListFlag(orderFlag, 'order', { strictNonEmpty: true, allowJson: false })
    }
    next = parseUiPreferencesStrict({ sidebarViews: { pinnedOverrides, pinnedOrder } })
  }
  printResult(ctx, await requestCoreRoute<UiPreferences>(hub, 'preferences.ui_update', { ...next }))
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
