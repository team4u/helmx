import { SourceLocations } from '../diagnostics.js'
import { readProgram } from '../preflight-source.js'
import { singleStep } from '../program.js'

/** Read complete literal titles only. Pending statements never reach the renderer. */
export function pendingTitle(code: string): string | undefined {
  try {
    const { definitions } = readProgram(code, true, new SourceLocations(code))
    const root = definitions.get('root')
    if (root?.k !== 'Comp' || root.name !== 'Card') return
    const title = root.args[1]
    const literal = title?.k === 'Ref' ? definitions.get(title.n) : title
    return literal?.k === 'Str' ? literal.v.trim().slice(0, 80) : undefined
  } catch {
    // An unfinished token need not be valid yet.
    return undefined
  }
}

export function issueSummary(code?: string) {
  if (!code || ['syntax', 'parse-failed', 'no-root', 'unresolved'].includes(code)) return 'syntax'
  if (code.endsWith('_limit') || code.endsWith('_exceeded')) return 'limit'
  if (code === 'invalid_secret') return 'secret'
  if (['invalid_action', 'invalid_refresh', 'invalid_target'].includes(code)) return 'invalidAction'
  if (code.includes('binding') || code.includes('state')) return 'binding'
  return 'invalid'
}

// Never serialize the action plan, its input, event scope, status key (can include row data),
// host message or returned payload. Only @Call / @Refresh IDs are required to be literals.
const knownCodes = new Set([
  'unknown_action', 'action_not_found', 'action_not_read_only', 'plugin_disabled', 'plugin_not_found',
  'validation_error', 'node_offline', 'node_draining', 'forbidden', 'not_found', 'unauthorized',
])
export function actionDiagnostic(raw: unknown, error: unknown): string {
  let action = 'invalid_action'
  try {
    const step = singleStep(raw)
    if (step.type === 'custom_action') {
      action = `@${step.name}`
      if (step.name === 'Call' || step.name === 'Refresh') action += ` ${step.params['actionId']}`
    } else action = step.type
  } catch { return action }
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return `${action} · ${typeof code === 'string' && knownCodes.has(code) ? code : 'action_failed'}`
}

export function renderDiagnostic(message: string) {
  // A schema failure may echo a runtime value. Retain the field location only.
  const field = /^([A-Z]\w*\.(?:[\w.]+)):/u.exec(message)?.[1]
  return field ? `render_error · ${field}` : 'render_error'
}
