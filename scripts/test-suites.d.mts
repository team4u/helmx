import type { ShardSpec } from './lib/slow-test-weights.mjs'

export interface SuitePartition {
  unitFiles: string[]
  integrationFiles: string[]
  allFiles: string[]
}

export interface SuiteSelection {
  mode: 'unit' | 'integration' | 'all' | 'package' | 'files'
  label: string
  files: string[]
  vitestArgs: string[]
  passthrough: string[]
  forceIsolate: boolean
  useDist: boolean
  shard: ShardSpec | null
}

export declare function enumerateEntryFiles(root: string, entry: string): string[]
export declare function assertSuitePartitionInvariant(root?: string): SuitePartition
export declare function resolveSuiteSelection(rawArgs: string[], root?: string): SuiteSelection
