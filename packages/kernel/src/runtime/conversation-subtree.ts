import { createHash } from 'node:crypto'

export function conversationSubtreeRevision(rootId: number, members: Iterable<number>): string {
  const descendants = [...members].filter(id => id !== rootId).sort((a, b) => a - b)
  return descendants.length ? createHash('sha256').update(descendants.join(',')).digest('base64url') : 'empty'
}
