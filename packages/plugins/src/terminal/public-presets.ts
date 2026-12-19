import type { TerminalPresetsDoc, TerminalPublicPreset } from './contracts.js'

// Shared with the browser before the first presets doc arrives.
export const BUILTIN_DEFAULT_PRESETS: readonly TerminalPublicPreset[] = Object.freeze([
  Object.freeze({ id: 'shell', name: 'Shell', icon: 'terminal', statusStrategy: 'shell' as const, builtin: true }),
  Object.freeze({
    id: 'agy', name: 'Agy', icon: 'sparkles', probeBinary: 'agy',
    statusStrategy: 'agent-heuristic' as const,
    blockedPatterns: ['Do you want to proceed?', '(y/n)', '[y/N]', '[Y/n]'],
    workingPatterns: ['esc to interrupt'], modelFlag: '--model',
    models: [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    ],
    builtin: true,
  }),
  Object.freeze({
    id: 'claude', name: 'Claude Code', icon: 'bot', probeBinary: 'claude',
    statusStrategy: 'agent-hook' as const,
    blockedPatterns: ['Do you want to proceed?', 'Yes, allow', 'Allow once', '(y/n)'],
    workingPatterns: ['esc to interrupt'], modelFlag: '--model', defaultModel: 'claude-sonnet-4-6',
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'sonnet', label: 'Sonnet (Alias)' },
      { id: 'opus', label: 'Opus (Alias)' },
      { id: 'haiku', label: 'Haiku (Alias)' },
    ],
    builtin: true,
  }),
  Object.freeze({
    id: 'codex', name: 'Codex', icon: 'code', probeBinary: 'codex',
    statusStrategy: 'agent-heuristic' as const,
    blockedPatterns: ['Allow command?', '(y/n)', '[y/N]'],
    workingPatterns: ['esc to interrupt'], modelFlag: '--model', defaultModel: 'gpt-5.4',
    models: [
      { id: 'gpt-5.4', label: 'GPT-5.4' },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
      { id: 'o3', label: 'o3' },
      { id: 'o4-mini', label: 'o4-mini' },
    ],
    builtin: true,
  }),
])

export const isBuiltinPreset = (id: string): boolean => BUILTIN_DEFAULT_PRESETS.some((preset) => preset.id === id)

export function resolvePublicPresets({ items, hiddenBuiltinIds = [] }: TerminalPresetsDoc): TerminalPublicPreset[] {
  const presets = new Map(BUILTIN_DEFAULT_PRESETS.map((preset) => [preset.id, preset]))
  for (const item of items) presets.set(item.id, { ...item, builtin: isBuiltinPreset(item.id) })
  for (const id of hiddenBuiltinIds) if (isBuiltinPreset(id)) presets.delete(id)
  return [...presets.values()].map(toPublicPreset)
}

export function toPublicPreset(preset: TerminalPublicPreset): TerminalPublicPreset {
  const { id, name, icon, probeBinary, statusStrategy, blockedPatterns, workingPatterns, modelFlag, defaultModel, models, builtin } = preset
  return {
    id, name,
    ...(icon !== undefined ? { icon } : {}),
    ...(probeBinary !== undefined ? { probeBinary } : {}),
    ...(statusStrategy !== undefined ? { statusStrategy } : {}),
    ...(blockedPatterns !== undefined ? { blockedPatterns: [...blockedPatterns] } : {}),
    ...(workingPatterns !== undefined ? { workingPatterns: [...workingPatterns] } : {}),
    ...(modelFlag !== undefined ? { modelFlag } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(models !== undefined ? { models: models.map(({ id, label }) => ({ id, label })) } : {}),
    ...(builtin !== undefined ? { builtin } : {}),
  }
}
