/**
 * Prebuilt client artifact files (the single on-disk artifact format shared by `dist-client/` builds,
 * the source-compile cache and standalone bundles): entry `.mjs` (+ `.gz`), split chunks
 * `<entry stem>.chunk.<name>.js` (+ `.gz`), and the `manifest.json` entry that references them.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gzipSync } from 'node:zlib';
import { atomicWriteFile } from '@helmx/env-io';
import { prebuiltChunkFileName, type PrebuiltClientModuleEntry } from '@helmx/protocol';

const gzipAsync = promisify(gzip);
const ASYNC_GZIP_THRESHOLD_BYTES = 32 * 1024;

export async function compressAsset(bytes: Buffer): Promise<Uint8Array> {
  return bytes.byteLength >= ASYNC_GZIP_THRESHOLD_BYTES ? await gzipAsync(bytes) : gzipSync(bytes);
}

export interface ArtifactWriteOptions {
  /**
   * Final-commit guard of the atomic writer: invoked after the temp sibling is written and fsynced, right
   * before the rename that publishes it (once per artifact file). Throwing aborts that file untouched.
   */
  beforeRename?: () => void
}

/**
 * Publishes one artifact file atomically (temp sibling + fsync + rename, world-readable 0644). The source
 * compile cache republishes into a live directory that lock-free readers validate through `deps.json`:
 * a reader may hold a valid manifest for the very paths being rewritten, so files must never be truncated
 * in place.
 */
export function writeBundleFile(filePath: string, content: string | Uint8Array, options?: ArtifactWriteOptions): Promise<void> {
  return atomicWriteFile(filePath, content, { mode: 0o644, ...(options?.beforeRename !== undefined ? { beforeRename: options.beforeRename } : {}) });
}

/** Files written for one artifact (plaintext, plus its `.gz` sibling when `emitGzip` is true). */
async function writeCodeArtifact(
  dir: string,
  fileName: string,
  code: string,
  emitGzip: boolean,
  options: ArtifactWriteOptions | undefined,
  gzipped?: Uint8Array,
): Promise<{ files: string[]; bytes: number }> {
  const codeBytes = Buffer.from(code, 'utf8');
  if (!emitGzip) {
    await writeBundleFile(join(dir, fileName), code, options);
    return { files: [fileName], bytes: codeBytes.byteLength };
  }
  const gz = gzipped ?? (await compressAsset(codeBytes));
  await Promise.all([
    writeBundleFile(join(dir, fileName), code, options),
    writeBundleFile(join(dir, `${fileName}.gz`), gz, options),
  ]);
  return { files: [fileName, `${fileName}.gz`], bytes: codeBytes.byteLength + gz.byteLength };
}

/**
 * Writes one compiled module into `dir` in the prebuilt layout and returns its manifest entry together with
 * the written file names and bytes. `manifest.json` is left to the caller (one per prebuilt directory).
 */
export async function writePrebuiltModuleArtifacts(params: {
  dir: string;
  pluginId: string;
  entryFile: string;
  contentHash: string;
  mainJs: string;
  exports: ReadonlyArray<string>;
  chunks: Readonly<Record<string, { code: string; gzipped?: Uint8Array }>>;
  emitGzip: boolean;
  /** Optional final-commit guard, invoked once per artifact file right before its publishing rename. */
  beforeRename?: () => void;
}): Promise<{ entry: PrebuiltClientModuleEntry; files: string[]; bytes: number }> {
  const { dir, pluginId, entryFile, contentHash, mainJs, exports, chunks, emitGzip, beforeRename } = params;
  mkdirSync(dir, { recursive: true });
  const options = beforeRename !== undefined ? { beforeRename } : undefined;
  const chunkNames = Object.keys(chunks).sort();
  const written = [await writeCodeArtifact(dir, entryFile, mainJs, emitGzip, options)];
  for (const chunkName of chunkNames) {
    const chunk = chunks[chunkName]!;
    written.push(await writeCodeArtifact(dir, prebuiltChunkFileName(entryFile, chunkName, pluginId), chunk.code, emitGzip, options, chunk.gzipped));
  }
  return {
    entry: { entryFile, contentHash, exports: [...exports], ...(chunkNames.length > 0 ? { chunks: chunkNames } : {}) },
    files: written.flatMap((item) => item.files),
    bytes: written.reduce((sum, item) => sum + item.bytes, 0),
  };
}
