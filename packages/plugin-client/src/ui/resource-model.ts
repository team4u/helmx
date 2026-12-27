import type { ProfileResource } from '@helmx/protocol/browser'

export type WorkspaceResource = Extract<ProfileResource, { kind: 'workspace' }>

export const resourceNameKey = (name: string) => name.trim().normalize('NFC').toLowerCase()

export function suggestResourceNames(existing: readonly string[], labels: readonly string[]): string[] {
  const used = new Set(existing.map(resourceNameKey))
  return labels.map(label => {
    const title = Array.from(label.trim())
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ` (${n})`
      const name = title.slice(0, 120 - suffix.length).join('').trimEnd() + suffix
      const key = resourceNameKey(name)
      if (!used.has(key)) {
        used.add(key)
        return name
      }
    }
  })
}
