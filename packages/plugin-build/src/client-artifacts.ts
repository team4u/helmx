/**
 * Prebuilt client artifact files (entry `.mjs` + `.gz`, split chunks `<stem>.chunk.<name>.js` + `.gz`)
 * shared by `dist-client/` builds, source-compile cache, and standalone bundles.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gzipSync } from 'node:zlib';
import { atomicWriteFile } from '@helmx/env-io';
import { prebuiltChunkFileName, type PrebuiltClientModuleEntry } from '@helmx/protocol';

const gzipAsync = promisify(gzip);
const ASYNC_GZIP_THRESHOLD_BYTES = 32 * 1024;

export const compressAsset = async (bytes: Buffer): Promise<Uint8Array> =>
  bytes.byteLength >= ASYNC_GZIP_THRESHOLD_BYTES ? await gzipAsync(bytes) : gzipSync(bytes);

export interface ArtifactWriteOptions {
  beforeRename?: () => void;
}

export const writeBundleFile = (
  filePath: string,
  content: string | Uint8Array,
  options?: ArtifactWriteOptions,
): Promise<void> =>
  atomicWriteFile(filePath, content, {
    mode: 0o644,
    ...(options?.beforeRename !== undefined ? { beforeRename: options.beforeRename } : {}),
  });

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
  await Promise.all([writeBundleFile(join(dir, fileName), code, options), writeBundleFile(join(dir, `${fileName}.gz`), gz, options)]);
  return { files: [fileName, `${fileName}.gz`], bytes: codeBytes.byteLength + gz.byteLength };
}

export async function writePrebuiltModuleArtifacts(params: {
  dir: string;
  pluginId: string;
  entryFile: string;
  contentHash: string;
  mainJs: string;
  exports: ReadonlyArray<string>;
  chunks: Readonly<Record<string, { code: string; gzipped?: Uint8Array }>>;
  emitGzip: boolean;
  beforeRename?: () => void;
}): Promise<{ entry: PrebuiltClientModuleEntry; files: string[]; bytes: number }> {
  const { dir, pluginId, entryFile, contentHash, mainJs, exports, chunks, emitGzip, beforeRename } = params;
  mkdirSync(dir, { recursive: true });
  const options = beforeRename !== undefined ? { beforeRename } : undefined;
  const chunkNames = Object.keys(chunks).sort();
  const written = [await writeCodeArtifact(dir, entryFile, mainJs, emitGzip, options)];
  for (const chunkName of chunkNames) {
    const chunk = chunks[chunkName]!;
    written.push(
      await writeCodeArtifact(dir, prebuiltChunkFileName(entryFile, chunkName, pluginId), chunk.code, emitGzip, options, chunk.gzipped),
    );
  }
  return {
    entry: { entryFile, contentHash, exports: [...exports], ...(chunkNames.length > 0 ? { chunks: chunkNames } : {}) },
    files: written.flatMap((i) => i.files),
    bytes: written.reduce((sum, i) => sum + i.bytes, 0),
  };
}
