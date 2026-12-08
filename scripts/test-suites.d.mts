export interface SuitePartition {
  unitFiles: string[]
  integrationFiles: string[]
  allFiles: string[]
}

export interface SuiteSelection {
  label: string
  files: string[]
  passthrough: string[]
  forceIsolate: boolean
}

export declare function enumerateEntryFiles(root: string, entry: string): string[]
export declare function assertSuitePartitionInvariant(root?: string): SuitePartition
export declare function resolveSuiteSelection(rawArgs: string[], root?: string): SuiteSelection
