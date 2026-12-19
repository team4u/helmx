import type { ResolvedTarget } from './types.js'

export function screenDocumentQuery(
  { params }: Extract<ResolvedTarget, { kind: 'screen' }>,
  spec?: { readonly keyParams: readonly string[]; readonly requiredKeyParams?: readonly string[] },
): string | undefined {
  if (!spec || !params) return undefined
  const nonEmpty = (key: string): boolean => typeof params[key] === 'string' && params[key] !== ''
  const required = spec.requiredKeyParams?.length ? spec.requiredKeyParams : spec.keyParams
  if (required.length === 0 || !required.every(nonEmpty)) return undefined
  const keys = spec.keyParams.filter(nonEmpty).sort()
  return keys.length > 0
    ? keys.map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key]!)}`).join('&')
    : undefined
}
