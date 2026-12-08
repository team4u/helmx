import type { CollectFilesOptions } from './fs-hash.mjs';

export declare const SHARED_CAS_SCHEMA_VERSION: number;

export declare function resolveGitCommonDir(repoRoot: string): string | null;
export declare function resolveSharedCacheRoot(repoRoot: string, env?: NodeJS.ProcessEnv): string | null;
export declare function resolveSharedCasRoot(repoRoot: string, env?: NodeJS.ProcessEnv): string | null;

export interface CasFileRecord {
  path: string;
  size: number;
  sha256: string;
}

export declare function saveFileToCas(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  srcFile: string;
  extra?: Record<string, unknown>;
  maxEntries?: number;
}): boolean;

export declare function restoreFileFromCas(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  destFile: string;
}): { size: number; sha256: string; extra: Record<string, unknown> } | null;

export declare function saveMultiDirToCas(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  dirs: Record<string, string>;
  extra?: Record<string, unknown>;
  maxEntries?: number;
  collectOptions?: CollectFilesOptions;
}): boolean;

export declare function restoreMultiDirFromCas(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  dirs: Record<string, string>;
  replace?: boolean;
}): { slots: Record<string, CasFileRecord[]>; extra: Record<string, unknown> } | null;

export declare function saveDirectoryToCas(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  srcDir: string;
  extra?: Record<string, unknown>;
  maxEntries?: number;
  collectOptions?: CollectFilesOptions;
}): boolean;

export declare function restoreDirectoryFromCas(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  destDir: string;
  replace?: boolean;
}): { files: CasFileRecord[]; extra: Record<string, unknown> } | null;

export declare function writeCasJson(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
  value: unknown;
  maxEntries?: number;
}): boolean;

export declare function readCasJson(opts: {
  casRoot: string | null;
  namespace: string;
  key: string;
}): unknown;
