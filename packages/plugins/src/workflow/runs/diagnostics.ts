import { HelmxError, errorMessageOf } from '@helmx/protocol'

export function safeRedactDiagnostic(redact: (text: string) => string, message: string, fallback = 'internal error'): string {
  try {
    return redact(message)
  } catch {
    return fallback
  }
}

export function writeRedactedStderr(
  redact: (text: string) => string,
  prefix: string,
  error: unknown,
  fallbackLabel = 'diagnostic error',
): string {
  const fallback = error instanceof HelmxError && error.code !== '' ? `${fallbackLabel} (${error.code})` : fallbackLabel
  const safeMsg = safeRedactDiagnostic(redact, errorMessageOf(error), fallback)
  process.stderr.write(`${prefix}: ${safeMsg}\n`)
  return safeMsg
}
