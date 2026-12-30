import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HelmxError, s, type HelmxPluginContext, type Infer, type LocalizedText, type PluginDefinition, type Schema } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'

type ListActions = HelmxPluginContext['host']['listActions']

const readOnly = { visibility: 'public', idempotent: true, readOnly: true, exposeToPrompt: false } as const
const client = (name: string) => ({ module: 'index.tsx', export: name })

interface Diagnostic {
  code: string
  message: string
  severity: 'error' | 'warning'
  line?: number
  column?: number
  suggestion?: string
  path?: string
}

function describe(issue: Diagnostic) {
  const location = issue.line ? `L${issue.line}${issue.column ? `:${issue.column}` : ''}` : issue.path
  return [location, issue.code, issue.message, issue.suggestion].filter(Boolean).join(' · ').slice(0, 600)
}

/** The successful call already owns the source in history. A small receipt keeps it out of the model's result. */
export function registerCardPresentation<L extends string>(ctx: HelmxPluginContext, options: {
  languages: readonly [L, ...L[]]
  tool: string
  description: string
  validate: (source: { language: L; code: string }) => { ok: boolean; issues: readonly Diagnostic[] }
}) {
  const language = s.enum(options.languages)
  const input = s.object({ language, code: s.string({ minLength: 1, maxLength: 512 * 1024, description: 'Complete source without Markdown fences' }) })
  const receipt = s.object({
    accepted: s.literal(true), language,
    inputSha256: s.string({ pattern: '^[0-9a-f]{64}$', description: 'SHA-256 of the UTF-8 JSON input with fields ordered code, language' }),
    warnings: s.array(s.string()), instruction: s.string(),
  })
  ctx.action<Infer<typeof input>, Infer<typeof receipt>>({
    id: 'present', ...readOnly,
    description: `${options.description} The Web answer uses this exact input on success. Fix diagnostics before retrying. Never repeat a successful card as a fence.`,
    exposeAsTool: { name: options.tool, replay: 'safe' },
    inputSchema: input, outputSchema: receipt, presentationMetaSchema: receipt,
    projectPresentationMeta: (_, result) => result,
    handler(source) {
      if (ctx.host.redact(source.code) !== source.code) {
        throw new HelmxError('card_invalid', 'Card rejected. Remove secrets so the source can be preserved exactly.', 400)
      }
      const result = options.validate(source)
      if (!result.ok) {
        const errors = result.issues.filter(issue => issue.severity === 'error').slice(0, 3)
        throw new HelmxError('card_invalid', `Card rejected. Fix the source and retry. ${errors.map(describe).join('\n')}`, 400, { issues: errors })
      }
      return {
        accepted: true, language: source.language,
        inputSha256: createHash('sha256').update(JSON.stringify({ code: source.code, language: source.language })).digest('hex'),
        warnings: result.issues.filter(issue => issue.severity === 'warning').slice(0, 3).map(describe),
        instruction: 'Card accepted. Give the takeaway in prose. Do not repeat the code. No embedded action was executed.',
      }
    },
  })
  ctx.ui.toolView({
    id: 'present', actionId: 'present', toolNames: [options.tool], placement: 'answer',
    client: client('CardAnswer'),
  })
}

/** A presentation may support additional languages that the static validation action does not accept. */
export function cardPlugin<L extends string, Input, Output extends { ok: boolean; issues: readonly Diagnostic[] }>(spec: {
  dir: string
  name: LocalizedText
  icon: string
  description: LocalizedText
  dependencies: string[]
  languages: readonly [L, ...L[]]
  block: { id: string; component: string }
  panel: { id: string; component: string; order: number }
  presentation: {
    tool: string
    description: string
    validate: (input: { code: string; language: L }, listActions: ListActions) => { ok: boolean; issues: readonly Diagnostic[] }
  }
  skill: { id: string; files?: string[]; references: () => Record<string, string> }
  validator: { id: string; description: string; cli: string; inputSchema: Schema<Input>; outputSchema: Schema<Output> }
  validate: (input: Input, listActions: ListActions) => Output
}): PluginDefinition {
  const { dir, name, icon, description, languages, block, panel, skill, validator } = spec
  const id = `builtin:${dir}`
  const assets = resolvePluginClientAssets(id, dir, `${dir}_client_missing`)
  const pkg = dirname(dirname(fileURLToPath(import.meta.url)))
  return {
    id, name, icon, description, version: '0.1.0', ...assets,
    ...(!assets.prebuiltClientDir && { npmDependencies: Object.fromEntries(spec.dependencies.map(dep => [dep, pkg])) }),
    definePlugin(ctx) {
      // Validators may inspect the current catalog. Dispatch belongs to a later user gesture.
      const listActions = () => ctx.host.listActions()
      registerCardPresentation(ctx, { ...spec.presentation, languages, validate: input => spec.presentation.validate(input, listActions) })
      ctx.ui.markdownCodeBlock({ id: block.id, languages: [...languages], client: client(block.component) })
      ctx.ui.workbenchPanel({ id: panel.id, label: name, icon, order: panel.order, client: client(panel.component) })
      const { cli, ...action } = validator
      ctx.action<Input, Output>({
        ...action, ...readOnly, handler: input => spec.validate(input, listActions),
        cli: { command: [dir, 'validate'], description: cli, positional: [{ field: 'code', required: true }] },
      })
      ctx.service({
        id: `${skill.id}-skill`,
        async start() {
          const asset = loadManagedSkillAsset({
            pluginId: id, skillId: skill.id, relativeDir: `${dir}/skill`, references: skill.files, missingErrorCode: `${dir}_skill_missing`,
          })
          await ctx.host.skills.ensureSkill({ ...asset, references: { ...asset.references, ...skill.references() } })
        },
        async stop() {},
      })
    },
  }
}
