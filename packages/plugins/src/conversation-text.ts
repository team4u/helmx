import { isJsonObject } from '@helmx/protocol'

/** Preserve whitespace between blocks until the caller applies its redaction and size limits. */
export function textBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const block of content) {
    if (isJsonObject(block) && block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
      texts.push(block['text'])
    }
  }
  return texts
}
