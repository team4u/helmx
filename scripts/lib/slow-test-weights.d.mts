export interface ShardSpec {
  index: number
  count: number
}

export declare const DEFAULT_TEST_WEIGHT: number
export declare const COLD_SLOW_TEST_PRIORITY: ReadonlyMap<string, number>
export declare function parseShardSpec(raw: string): ShardSpec
export declare function selectShardFiles(
  files: readonly string[],
  shard: ShardSpec,
  weights?: ReadonlyMap<string, number>,
): string[]
