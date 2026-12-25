export function nameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase()
}

export function suggestResourceNames(existing: readonly string[], labels: readonly string[]): string[] {
  const used = new Set(existing.map(nameKey))
  return labels.map(label => {
    const title = Array.from(label.trim())
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ` (${n})`
      const name = title.slice(0, 120 - suffix.length).join('').trimEnd() + suffix
      const key = nameKey(name)
      if (!used.has(key)) {
        used.add(key)
        return name
      }
    }
  })
}
