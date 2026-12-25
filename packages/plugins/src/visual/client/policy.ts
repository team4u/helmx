export type Issue = 'size' | 'syntax' | 'element' | 'attribute' | 'css' | 'svg' | 'complexity'

export class VisualError extends Error {
  constructor(readonly issue: Issue, readonly detail = '') { super(issue) }
}

export function check(ok: unknown, issue: Issue, detail?: string): asserts ok {
  if (!ok) throw new VisualError(issue, detail?.slice(0, 48))
}

export const words = (text: string) => new Set(text.trim().split(/\s+/))
