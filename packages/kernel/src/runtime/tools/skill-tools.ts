/**
 * Kernel `load_skill` tool: reads a skill's SKILL.md or nested reference files on demand,
 * enforcing the conversation Profile's `skills` whitelist, live plugin enablement, and Hub > node priority.
 */
import type { Context } from '@earendil-works/chord/context'
import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable'
import { obj, opt, str } from '@earendil-works/pi-schema'
import { HelmxError, formatSkillFilesIndex } from '@helmx/protocol'
import { MAX_SKILL_FILE_BYTES } from '../../services/index.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'

export const LOAD_SKILL_TOOL_NAME = 'load_skill' as const

const loadSkillParameters = obj({
  skillId: str({ minLength: 1, description: 'Skill ID to read' }),
  path: opt(
    str({
      minLength: 1,
      description:
        'Optional relative file or subdirectory path inside the skill directory (e.g. references/guide.md to read a file, or helmx/plugins/my-plugin to list files in a collapsed directory)',
    }),
  ),
})

/** Construct the foundational `load_skill` kernel tool. */
export function createLoadSkillTool(
  deps: Pick<HelmxToolDeps, 'redact' | 'loadSkillForConversation'>,
): ToolRegistration<typeof loadSkillParameters> {
  return defineTool({
    name: LOAD_SKILL_TOOL_NAME,
    description:
      "Read a skill's SKILL.md (returns available file index), read a specific relative file, or pass a relative subdirectory path to expand a collapsed directory's file list.",
    parameters: loadSkillParameters,
    outputLimits: {
      maxBytes: MAX_SKILL_FILE_BYTES + 16 * 1024,
      maxLines: 10_000,
    },
    async execute(args, api: ToolExecutionApi, context: Context) {
      if (deps.loadSkillForConversation === undefined) {
        return {
          output: [{ type: 'text', text: 'load_skill_failed: ScopedSkillService is not configured.' }],
          isError: true,
        }
      }
      throwIfToolAborted(context.abortSignal)
      try {
        const result = await deps.loadSkillForConversation(api.conversationId, {
          skillId: args.skillId,
          ...(args.path !== undefined ? { path: args.path } : {}),
        })
        throwIfToolAborted(context.abortSignal)
        const includeSkillFiles =
          (args.path === undefined || args.path === 'SKILL.md') &&
          result.references !== undefined &&
          result.references.length > 0
        const outputText = includeSkillFiles
          ? `${result.text}\n\n<skill_files>\n${formatSkillFilesIndex(result.references!)}\n</skill_files>`
          : result.text
        return {
          output: [{ type: 'text', text: deps.redact(outputText) }],
        }
      } catch (error) {
        throwIfToolAborted(context.abortSignal)
        const code = error instanceof HelmxError ? error.code : 'load_skill_failed'
        const message = error instanceof Error ? error.message : String(error)
        return {
          output: [{ type: 'text', text: `${code}: ${deps.redact(message)}` }],
          isError: true,
        }
      }
    },
  })
}
