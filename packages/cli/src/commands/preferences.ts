/** Server-persisted UI preference commands: `helmx preferences ui`. */
import { createDefaultUiPreferences, parseUiPreferencesStrict, parseUiPreferencesUpdate, type CoreRpcInput } from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { type OperationCommands, requestCoreRoute } from './from-operations.js'
import type { CommandContext } from './shared.js'
import { assertNoExtraPositionals, parseStringListFlag, printResult, repeatedValues, requireJsonInput } from './shared.js'

const UI_PREFERENCES_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'string', help: 'full JSON UiPreferences payload for PUT /api/preferences/ui' },
  { name: 'pin', type: 'string', repeated: true, help: 'pin a screen (`<pluginId>/<screenId>`) (repeatable)' },
  { name: 'unpin', type: 'string', repeated: true, help: 'unpin a screen (`<pluginId>/<screenId>`) (repeatable)' },
  { name: 'order', type: 'string', help: 'comma-separated pinned Activity Rail screen order (empty string clears)' },
  { name: 'assistant-home', type: 'string', help: 'default conversation ID for My assistant, or none to open the most recently updated personal conversation' },
  { name: 'reset', type: 'boolean', help: 'reset sidebar view preferences back to plugin defaults' },
]

async function runPreferencesUi(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 0)
  const hasInput = ctx.flags.has('input')
  const pins = repeatedValues(ctx.flags, 'pin')
  const unpins = repeatedValues(ctx.flags, 'unpin')
  const orderFlag = flagValue<string>(ctx.flags, 'order')
  const reset = flagValue<boolean>(ctx.flags, 'reset') === true
  const assistant = flagValue<string>(ctx.flags, 'assistant-home')
  if (assistant !== undefined && assistant !== 'none' && !/^[1-9]\d*$/.test(assistant)) throw new CliError('--assistant-home requires a positive conversation ID or none', 'invalid_flag_value')
  const hasPatch = assistant !== undefined || pins.length > 0 || unpins.length > 0 || orderFlag !== undefined
  if (hasInput && (hasPatch || reset)) throw new CliError('--input cannot be combined with --assistant-home, --pin, --unpin, --order, or --reset', 'invalid_flag_value')
  if (reset && hasPatch) throw new CliError('--reset cannot be combined with --assistant-home, --pin, --unpin, or --order', 'invalid_flag_value')
  const hub = await ctx.hub()
  if (!hasInput && !hasPatch && !reset) return printResult(ctx, await requestCoreRoute(hub, 'preferences.ui_get'))
  let next: CoreRpcInput<'preferences.ui_update'>
  if (hasInput) next = parseUiPreferencesUpdate(requireJsonInput(ctx.flags))
  else {
    const expected = await requestCoreRoute(hub, 'preferences.ui_get')
    const current = { ...expected }
    const views = reset ? createDefaultUiPreferences().sidebarViews : current.sidebarViews
    if (assistant === 'none') delete current.assistantHomeConversationId
    else if (assistant !== undefined) current.assistantHomeConversationId = Number(assistant)
    const pinnedOverrides = { ...views.pinnedOverrides }
    let pinnedOrder = [...views.pinnedOrder]
    for (const key of pins) { pinnedOverrides[key] = true; if (!pinnedOrder.includes(key)) pinnedOrder.push(key) }
    for (const key of unpins) { pinnedOverrides[key] = false; pinnedOrder = pinnedOrder.filter((item) => item !== key) }
    if (orderFlag !== undefined) {
      pinnedOrder = orderFlag.trim() === '' ? [] : parseStringListFlag(orderFlag, 'order', { strictNonEmpty: true, allowJson: false })
    }
    next = { ...parseUiPreferencesStrict({ ...current, sidebarViews: { pinnedOverrides, pinnedOrder } }), expected }
  }
  printResult(ctx, await requestCoreRoute(hub, 'preferences.ui_update', { ...next }))
}

export const preferences = {
  'preferences.ui_get': { description: 'Read or update server-persisted UI preferences (GET/PUT /api/preferences/ui)', flags: UI_PREFERENCES_FLAGS, run: runPreferencesUi },
} satisfies OperationCommands
