import { CliError } from '../errors.js'
import type { CommandSpec } from './shared.js'

class Prefix {
  readonly commands: CommandSpec[] = []
  readonly children = new Map<string, Prefix>()
  command?: CommandSpec
}

/** Keep registration order for help and for the first conflict reported at any depth. */
export class CommandRegistry {
  private readonly root = new Prefix()
  readonly commands = this.root.commands

  add(cmd: CommandSpec, core?: CommandRegistry): void {
    const candidate = cmd.path
    const path = candidate.join(' ')
    const conflict = core?.lookup(candidate).match ?? this.lookup(candidate).match
    if (conflict) {
      const other = conflict.path.join(' ')
      if (core) throw new CliError(path === other
        ? `plugin action command "helmx ${path}" conflicts with existing command`
        : `plugin action command "helmx ${path}" has a path prefix conflict with existing command "helmx ${other}"`, 'command_conflict')
      const detail = path === other ? `duplicate path "${path}" (${conflict.description} and ${cmd.description})`
        : `path prefix conflict "${path}" shadows "${other}"`
      throw new CliError(`static command table internal error: ${detail}`, 'command_table_conflict')
    }
    let node = this.root
    node.commands.push(cmd)
    for (const segment of candidate) {
      const next = node.children.get(segment) ?? new Prefix()
      node.children.set(segment, next)
      next.commands.push(cmd)
      node = next
    }
    node.command = cmd
  }

  lookup(tokens: readonly string[]) {
    let node = this.root
    for (const token of tokens) {
      if (node.command) break
      const next = node.children.get(token)
      if (!next) return { partial: node === this.root ? undefined : node.commands[0], group: [] }
      node = next
    }
    const group = node === this.root || node.command ? [] : node.commands
    return { command: node.command, group, match: node.command ?? group[0] }
  }
}
