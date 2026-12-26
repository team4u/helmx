/** Static core command registry across REST resource domains. */
import { CORE_CLI_COMMAND_PATHS, CORE_OPERATIONS } from '@helmx/protocol'
import { conversationsWatchCommand, eventsWatchCommand } from './conversations-watch.js'
import { commandsFromOperations } from './from-operations.js'
import { CliError } from '../errors.js'
import { apiCommand } from './api.js'
import { artifactTransfers } from './artifacts.js'
import { askCommand } from './ask.js'
import { asks } from './asks.js'
import { auth } from './auth.js'
import { conversations, conversationFiles } from './conversations.js'
import { doctorCommand } from './doctor.js'
import { envCommand } from './env.js'
import { models } from './models.js'
import { nodes, nodesLocal } from './nodes.js'
import { plugins, pluginsLocal } from './plugins.js'
import { preferences } from './preferences.js'
import { profiles } from './profiles.js'
import { providers } from './providers.js'
import { search } from './search.js'
import { serviceCommand } from './service.js'
import type { CommandSpec } from './shared.js'
import { CommandRegistry } from './registry.js'
import { skills } from './skills.js'
import { startCommands } from './start.js'
import { templates } from './templates.js'

export type { CommandContext, CommandSpec } from './shared.js'

let cached: CommandRegistry | undefined

export function coreRegistry(): CommandRegistry {
  if (cached) return cached
  // Compile all operations together, including the ones exposed outside their REST domain.
  const commands = commandsFromOperations(CORE_OPERATIONS, {
    ...auth, ...conversations, ...asks, ...profiles, ...templates, ...preferences, ...providers,
    ...nodes, ...plugins, ...skills, ...models, ...search,
  })
  // Only presentation order belongs to the CLI. Keep turn commands ahead of the event stream.
  const turns = new Set(['rewrite', 'continue', 'withdraw', 'promote', 'reset', 'compact', 'fork'])
  const order = [
    'status', 'setup', 'login', 'doctor', 'update', 'start', 'stop', 'restart', 'service',
    'turns', 'events', 'conversations', 'ask', 'asks', 'profiles', 'templates', 'preferences', 'providers',
    'credentials', 'nodes', 'env', 'plugins', 'actions', 'artifacts', 'skills', 'models', 'search', 'omnibox', 'api',
  ]
  const rank = ({ path: [head = '', sub = ''] }: CommandSpec) => {
    const turn = head === 'send' || head === 'abort' || (head === 'conversations' && turns.has(sub))
    return order.indexOf(turn ? 'turns' : head)
  }
  commands.push(doctorCommand, ...startCommands, serviceCommand, eventsWatchCommand, ...conversationFiles,
    conversationsWatchCommand, askCommand, ...nodesLocal, envCommand, ...pluginsLocal, ...artifactTransfers, apiCommand)
  const registry = new CommandRegistry()
  const missing = new Set<string>(CORE_CLI_COMMAND_PATHS)
  for (const command of commands.sort((a, b) => rank(a) - rank(b))) {
    registry.add(command)
    const key = command.path.join(' ')
    if (!missing.delete(key)) throw new CliError(`static command table internal error: new command "${key}" is not registered in CORE_CLI_COMMAND_PATHS`, 'command_table_conflict')
  }
  for (const key of missing) {
    throw new CliError(`static command table internal error: "${key}" from CORE_CLI_COMMAND_PATHS is missing in coreCommands()`, 'command_table_conflict')
  }
  return cached = registry
}

export const coreCommands = () => coreRegistry().commands
