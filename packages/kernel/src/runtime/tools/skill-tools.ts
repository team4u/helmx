/**
 * Kernel `load_skill` tool: reads a skill's SKILL.md or nested reference files on demand,
 * enforcing the conversation Profile's `skills` whitelist, live plugin enablement, and scoped skill precedence.
 */
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import { obj, opt, str } from '@earendil-works/pi-schema'
import { errorMessageOf, HelmxError, MAX_SKILL_FILE_BYTES, formatSkillFilesIndex } from '@helmx/protocol'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { toolTextError } from './tool-target.js'

export const LOAD_SKILL_TOOL_NAME = 'load_skill' as const

const loadSkillParameters = obj({
  skillId: str({ minLength: 1, description: 'Skill ID to read' }),
  path: opt(
    str({
      minLength: 1,
      description:
        'Optional relative file or subdirectory path inside the skill directory (e.g. references/guide.md to read a file, or references/examples to list files in a collapsed directory)',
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
      "Read a skill's SKILL.md (returns available file index), read a specific relative file, or pass a relative subdirectory path to expand a collapsed directory's file list. Use skills marked disable-model-invocation: true only when explicitly requested by the user or referenced by active instructions. Do not enumerate hidden skills for automatic selection.",
    parameters: loadSkillParameters,
    outputLimits: {
      maxBytes: MAX_SKILL_FILE_BYTES + 16 * 1024,
      maxLines: 10_000,
    },
    async execute(args, api, context) {
      if (deps.loadSkillForConversation === undefined) {
        return toolTextError('load_skill_failed: ScopedSkillService is not configured.')
      }
      throwIfToolAborted(context.abortSignal)
      try {
        const { text, references } = await deps.loadSkillForConversation(api.conversationId, args)
        throwIfToolAborted(context.abortSignal)
        const index = (args.path ?? 'SKILL.md') === 'SKILL.md' && references?.length
          ? `\n\n<skill_files>\n${formatSkillFilesIndex(references)}\n</skill_files>` : ''
        return { output: [{ type: 'text', text: deps.redact(text + index) }] }
      } catch (error) {
        throwIfToolAborted(context.abortSignal)
        const code = error instanceof HelmxError ? error.code : 'load_skill_failed'
        const message = errorMessageOf(error)
        return toolTextError(`${code}: ${deps.redact(message)}`)
      }
    },
  })
}
