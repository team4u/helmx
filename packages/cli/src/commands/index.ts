/**
 * Static core command registry: aggregates coreCommands() across REST resource domains.
 */
import { CORE_CLI_COMMAND_PATHS } from '@helmx/protocol'
import { CliError } from '../errors.js'
import { apiCommands } from './api.js'
import { artifactsCommands } from './artifacts.js'
import { askCommands } from './ask.js'
import { asksCommands } from './asks.js'
import { authCommands } from './auth.js'
import { conversationsCommands } from './conversations.js'
import { doctorCommands } from './doctor.js'
import { envCommands } from './env.js'
import { modelsCommands } from './models.js'
import { nodesCommands } from './nodes.js'
import { pluginsCommands } from './plugins.js'
import { preferencesCommands } from './preferences.js'
import { profilesCommands } from './profiles.js'
import { providersCommands } from './providers.js'
import { searchCommands } from './search.js'
import { serviceCommands } from './service.js'
import type { CommandSpec } from './shared.js'
import { skillsCommands } from './skills.js'
import { startCommands } from './start.js'
import { templatesCommands } from './templates.js'

export type { CommandContext, CommandSpec } from './shared.js'

function assertCommandTableValid(commands: readonly CommandSpec[]): void {
  const seen = new Map<string, string>()
  for (const cmd of commands) {
    const key = cmd.path.join(' ')
    const dup = seen.get(key)
    if (dup !== undefined) {
      throw new CliError(`static command table internal error: duplicate path "${key}" (${dup} and ${cmd.description}), which matchCommand would silently shadow`, 'command_table_conflict')
    }
    seen.set(key, cmd.description)
  }
  for (const cmd of commands) {
    for (const other of commands) {
      if (other.path.length < cmd.path.length && other.path.every((seg, i) => seg === cmd.path[i])) {
        throw new CliError(`static command table internal error: path prefix conflict "${cmd.path.join(' ')}" shadows "${other.path.join(' ')}"`, 'command_table_conflict')
      }
    }
  }
  const expected = new Set<string>(CORE_CLI_COMMAND_PATHS)
  for (const key of seen.keys()) {
    if (!expected.has(key)) {
      throw new CliError(`static command table internal error: new command "${key}" is not registered in @helmx/protocol CORE_CLI_COMMAND_PATHS (and the built-in helmx-cli skill)`, 'command_table_conflict')
    }
  }
  for (const key of expected) {
    if (!seen.has(key)) {
      throw new CliError(`static command table internal error: "${key}" from CORE_CLI_COMMAND_PATHS is missing in coreCommands()`, 'command_table_conflict')
    }
  }
}

let cachedCoreCommands: CommandSpec[] | undefined

export function coreCommands(): CommandSpec[] {
  if (cachedCoreCommands !== undefined) return cachedCoreCommands
  const commands = [
    ...authCommands(),
    ...doctorCommands(),
    ...startCommands,
    ...serviceCommands,
    ...conversationsCommands(),
    ...askCommands(),
    ...asksCommands(),
    ...profilesCommands(),
    ...templatesCommands(),
    ...preferencesCommands(),
    ...providersCommands(),
    ...nodesCommands(),
    ...envCommands(),
    ...pluginsCommands(),
    ...artifactsCommands(),
    ...skillsCommands(),
    ...modelsCommands(),
    ...searchCommands(),
    ...apiCommands(),
  ]
  assertCommandTableValid(commands)
  cachedCoreCommands = commands
  return commands
}
