export type Kind = 'API_KEY' | 'TOKEN' | 'PASSWORD' | 'PRIVATE_KEY' | 'EMAIL' | 'PHONE' | 'ID_CARD' | 'IP' | 'CUSTOM'
export type Action = 'mask' | 'warn' | 'block' | 'ignore'

export interface Config {
  actions: Partial<Record<Kind, Action>>
  words: string[]
  prefixes: string[]
  patterns: string[]
  allow: string[]
  skipProviders: string[]
  maskProviders: string[]
}

export interface Hit {
  kind: Kind
  action: Action
  count: number
}

export interface RecordItem {
  taskId: number
  attempt: number
  at: number
  provider: string
  hits: Hit[]
}

export interface PreviewResult {
  text: string
  hits: Hit[]
}
