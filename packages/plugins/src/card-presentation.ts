import { createHash } from 'node:crypto'
import { HelmxError, s, type HelmxPluginContext, type Infer } from '@helmx/protocol'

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
    id: 'present', visibility: 'public', idempotent: true, readOnly: true, exposeToPrompt: false,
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
    id: 'present', actionId: 'present', toolNames: [options.tool], replaceRow: true, placement: 'answer',
    client: { module: 'index.tsx', export: 'CardAnswer' },
  })
}
