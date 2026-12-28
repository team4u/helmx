import { performance } from 'node:perf_hooks'
import { RE2JS } from 're2js'

const MAX_PROGRAM_SIZE = 1024
const MAX_TEXT_LENGTH = 256 * 1024
const MAX_SEARCH_WORK = 32 * 1024 * 1024
const SCAN_BUDGET_MS = 500

// RE2JS 2.12.0 instruction IDs. An assertion can only narrow an empty path, so
// treat every zero-width assertion as passable when checking for such paths.
const ALT = 1
const ALT_MATCH = 2
const CAPTURE = 3
const EMPTY_WIDTH = 4
const MATCH = 6
const NOP = 7

function canConsumeNothing(pattern: RE2JS): boolean {
  const { start, inst } = pattern.re2().prog as {
    start: number
    inst: ReadonlyArray<{ op: number; out: number; arg: number }>
  }
  const pending = [start]
  const seen = new Set<number>()
  for (let pc = pending.pop(); pc !== undefined; pc = pending.pop()) {
    if (seen.has(pc)) continue
    seen.add(pc)
    const instruction = inst[pc]!
    switch (instruction.op) {
      case MATCH:
        return true
      case ALT:
      case ALT_MATCH:
        pending.push(instruction.arg)
        // These instructions have two outgoing edges.
        pending.push(instruction.out)
        break
      case CAPTURE:
      case EMPTY_WIDTH:
      case NOP:
        pending.push(instruction.out)
        break
    }
  }
  return false
}

export function compilePatterns(sources: readonly string[]): RE2JS[] {
  return sources.map((source, index) => {
    const label = `Invalid privacy config: patterns[${index}]`
    let pattern: RE2JS
    try {
      pattern = RE2JS.compile(source)
    } catch {
      // RE2 error messages can contain the pattern or other configuration text.
      throw new Error(`${label} must use valid RE2 syntax`)
    }
    if (pattern.programSize() > MAX_PROGRAM_SIZE) throw new Error(`${label} exceeds the program size limit`)
    if (canConsumeNothing(pattern)) throw new Error(`${label} must consume text in every branch`)
    return pattern
  })
}

export function scanPatterns(patterns: readonly RE2JS[], text: string, add: (start: number, end: number) => void): void {
  if (patterns.length === 0) return
  if (text.length > MAX_TEXT_LENGTH) throw new Error('Privacy pattern input exceeds the length limit')
  const instructions = patterns.reduce((sum, pattern) => sum + pattern.programSize(), 0)
  if (instructions * text.length > MAX_SEARCH_WORK) throw new Error('Privacy pattern input exceeds the work limit')
  const deadline = performance.now() + SCAN_BUDGET_MS
  for (const pattern of patterns) {
    const matcher = pattern.matcher(text)
    // RE2 bounds each search. A series of searches can still revisit the same
    // suffix when a preferred branch fails after scanning past the match.
    for (;;) {
      let found: boolean
      try {
        found = matcher.find()
      } catch {
        throw new Error('Privacy pattern scan failed')
      }
      if (performance.now() > deadline) throw new Error('Privacy pattern scan exceeds the time limit')
      if (!found) break
      const start = matcher.start()
      const end = matcher.end()
      if (end <= start) throw new Error('Privacy pattern matched empty text')
      add(start, end)
    }
  }
}
