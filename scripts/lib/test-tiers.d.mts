export type TestTier = 'unit' | 'integration'

export declare const TEST_SUFFIXES: readonly ['.test.ts', '.test.tsx']

export declare const SUITES: Readonly<{
  unit: readonly string[]
  integration: readonly string[]
}>

export declare const ALL_SUITE_ENTRIES: readonly string[]

export declare const PACKAGE_TIERS: Readonly<Record<string, TestTier>>

export declare const ISOLATED_FILES: readonly string[]
