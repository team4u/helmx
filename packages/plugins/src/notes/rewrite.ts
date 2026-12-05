/**
 * Stateless AI rewrite of a selected Markdown passage (`rewrite_selection`):
 * prompt + preset instructions, instruction resolution, and defensive unwrapping of an
 * accidental outer code fence in the model reply. Never touches disk.
 */
import { HelmxError } from '@helmx/protocol'
import type { RewriteSelectionInput, RewriteSelectionPreset } from './contracts.js'

export const REWRITE_MAX_INPUT_CHARS = 32_000
export const REWRITE_MAX_TOKENS = 2_048

export const REWRITE_SYSTEM_PROMPT = [
  'You are a precise Markdown editor helping a user revise a selected passage inside their personal notes.',
  'Return ONLY the rewritten Markdown replacement text for the selected passage.',
  'Do NOT wrap the response in outer code fences, greetings, commentary, or explanations.',
  'Preserve existing Markdown links, code spans, factual accuracy, and the language of the original text unless explicitly asked to change it.',
].join('\n')

const REWRITE_PRESET_INSTRUCTIONS: Readonly<Record<RewriteSelectionPreset, string>> = {
  concise: 'Make this passage significantly more concise by removing filler and redundancy while keeping every key fact.',
  polish: 'Polish this passage into clear, natural, direct prose with zero AI cliches or marketing fluff.',
  bullets: 'Restructure this passage into a clean, scannable Markdown bullet list preserving all key points.',
}

/** Combine an optional preset with an optional free-text instruction; at least one is required. */
export function resolveRewriteInstruction(input: RewriteSelectionInput): string {
  const presetText =
    input.preset !== undefined ? REWRITE_PRESET_INSTRUCTIONS[input.preset] : undefined
  const customText = typeof input.instruction === 'string' ? input.instruction.trim() : ''
  if (presetText !== undefined && customText !== '') {
    return `${presetText}\nAdditional instruction: ${customText}`
  }
  if (presetText !== undefined) return presetText
  if (customText !== '') return customText
  throw new HelmxError(
    'validation_error',
    'Either "preset" or a non-empty "instruction" is required for rewrite_selection',
    400,
  )
}

/** Drop a single accidental outer ```` ```markdown ```` fence some models add despite the prompt. */
export function stripAccidentalOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  const fenceMatch = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
  if (fenceMatch !== null) {
    return fenceMatch[1]!.trim()
  }
  return trimmed
}
