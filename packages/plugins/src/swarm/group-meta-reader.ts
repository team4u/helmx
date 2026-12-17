import { createReadStream } from 'node:fs'
import { MAX_GROUP_META_BYTES } from './group-catalog.js'

/** Stream the members array separately, keeping the rest of the JSON document bounded. */
export async function readGroupMetaFields(path: string, onMember: (value: unknown) => void): Promise<unknown> {
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  const chunks = stream[Symbol.asyncIterator]()
  let chunk = '', position = 0
  const peek = async (): Promise<string> => {
    if (position < chunk.length) return chunk[position]!
    const next = await chunks.next()
    chunk = next.done ? '' : next.value as string
    position = 0
    return chunk[0] ?? ''
  }
  const skipSpace = async (): Promise<void> => {
    while (/^[\t\r\n ]$/.test(await peek())) position += 1
  }
  const consume = async (char: string): Promise<void> => {
    await skipSpace()
    if (await peek() !== char) throw new Error(`meta.json 期望 '${char}'`)
    position += 1
  }
  const value = async (): Promise<{ raw: string; parsed: unknown }> => {
    await skipSpace()
    let raw = '', depth = 0, quoted = false, escaped = false
    for (;;) {
      const ch = position < chunk.length ? chunk[position]! : await peek()
      if (ch === '' || (!quoted && depth === 0 && ',]}:'.includes(ch))) break
      raw += ch; position += 1
      if (raw.length > MAX_GROUP_META_BYTES) throw new Error('meta.json 单个字段超过大小上限')
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quoted = false
      } else if (ch === '"') quoted = true
      else if (ch === '{' || ch === '[') depth += 1
      else if (ch === '}' || ch === ']') depth -= 1
    }
    return { raw, parsed: JSON.parse(raw) as unknown }
  }
  const record: Record<string, unknown> = Object.create(null)
  let bytes = 0
  try {
    await consume('{')
    for (;;) {
      const key = await value()
      if (typeof key.parsed !== 'string' || key.parsed in record) throw new Error('meta.json 属性名非法或重复')
      await consume(':')
      bytes += Buffer.byteLength(key.raw)
      if (key.parsed === 'members') {
        await consume('[')
        await skipSpace()
        if (await peek() !== ']') {
          for (;;) {
            onMember((await value()).parsed)
            if (await peek() === ']') break
            await consume(',')
          }
        }
        await consume(']')
        record.members = []
      } else {
        const field = await value()
        bytes += Buffer.byteLength(field.raw)
        record[key.parsed] = field.parsed
      }
      if (bytes > MAX_GROUP_META_BYTES) throw new Error('meta.json 非成员字段超过大小上限')
      if (await peek() === '}') break
      await consume(',')
    }
    await consume('}')
    await skipSpace()
    if (await peek() !== '') throw new Error('meta.json 末尾存在多余内容')
    return record
  } finally { stream.destroy() }
}
