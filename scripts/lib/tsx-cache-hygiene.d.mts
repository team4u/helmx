export declare const TSX_CACHE_FILE_RE: RegExp
export declare const TSX_PIPE_FILE_RE: RegExp
export declare const V8_COMPILE_CACHE_FILE_RE: RegExp
export declare const DEFAULT_MAX_TSX_CACHE_ENTRIES: number
export declare const DEFAULT_MAX_TSX_PIPE_AGE_MS: number
export declare const DEFAULT_MAX_V8_COMPILE_CACHE_ENTRIES: number

export declare function resolveTsxCacheDir(tmpDir?: string): string
export declare function resolveV8CompileCacheDir(repoRoot?: string): string

export declare function pruneTsxCacheIfBloated(options?: {
  cacheDir?: string
  maxEntries?: number
  maxPipeAgeMs?: number
  nowMs?: number
  platform?: NodeJS.Platform
  isPidAlive?: (pid: number) => boolean
}): {
  cacheDir: string
  total: number
  pruned: number
  pipesPruned: number
}

export declare function pruneV8CompileCacheIfBloated(options?: {
  cacheDir?: string
  maxEntries?: number
}): {
  cacheDir: string
  total: number
  pruned: number
}
