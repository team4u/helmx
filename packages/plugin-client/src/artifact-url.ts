/** Artifact URL recognition (pure-function module, Fast Refresh compliant). */

const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const CONTENT_URL_RE = /^\/api\/artifacts\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/content(?:\?.*)?$/

export function parseArtifactUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('artifact:')) {
    const id = trimmed.slice(9)
    return ARTIFACT_ID_RE.test(id) ? id : null
  }
  return CONTENT_URL_RE.exec(trimmed)?.[1] ?? null
}
