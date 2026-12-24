/**
 * Filesystem, streaming reader, and `/proc` path-usage RPC handlers for `NodeEnvRpcServer`.
 */
import { isAbsolute, join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { FileError, Result as SdkResult } from '@earendil-works/pi-durable/env';
import { FILE_REVISION_RE, createNodePathUsageIo, readLocalScopedFile, scanLocalDirectoryTree, scanPathUsage, validateScanTreeOptions } from '@helmx/env-io';
import type { EnvScanTreeResult, NodeEnvRpcFunctions, NodePathUsage, RpcResult } from '@helmx/protocol';
import { invalidInput, isRecord, rpcFail } from './env-rpc-shared.js';
import type { ReaderHandle, ReaderOf, ReaderRegistry } from './env-rpc-readers.js';
import type { LocalExecutionEnv, StandardPathFileOps } from './local-env.js';

export const MAX_BINARY_TRANSFER_BYTES = 64 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil(MAX_BINARY_TRANSFER_BYTES / 3) * 4;

const readerNotFound = <T>(readerId: string): RpcResult<T> => ({
  ok: false,
  error: { code: 'not_found', message: `Unknown reader: ${readerId}` },
});

const decodeTransferPayload = (content: string, encoding: 'utf8' | 'base64' | undefined): RpcResult<string | Uint8Array> => {
  if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64') return invalidInput(`Invalid content encoding: ${String(encoding)}`);
  if (typeof content !== 'string') return invalidInput('content must be a string');
  let payload: string | Uint8Array;
  if (encoding === 'base64') {
    if (content.length > MAX_BASE64_LEN) return invalidInput(`content exceeds the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`);
    if (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) return invalidInput('content is not valid base64 (standard alphabet)');
    const decodedBytes = (content.length / 4) * 3 - (content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0);
    if (decodedBytes > MAX_BINARY_TRANSFER_BYTES) return invalidInput(`content exceeds the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit (decoded size ~${decodedBytes})`);
    payload = Buffer.from(content, 'base64');
  } else {
    payload = content;
  }
  const size = typeof payload === 'string' ? Buffer.byteLength(payload, 'utf8') : payload.byteLength;
  if (size > MAX_BINARY_TRANSFER_BYTES) return invalidInput(`content is ${size} bytes, exceeding the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`);
  return { ok: true, value: payload };
};

const unwrap = async <T, R = T extends void ? null : T>(
  promise: Promise<{ ok: true; value: T } | { ok: false; error: unknown }>,
): Promise<RpcResult<R>> => {
  const result = await promise;
  return result.ok ? { ok: true, value: (result.value ?? null) as R } : rpcFail(result.error);
};

export type FileAndReaderRpcMethods = Required<
  Pick<
    NodeEnvRpcFunctions,
    | 'envAbsolutePath' | 'envJoinPath' | 'envReadTextFile' | 'envReadScopedFile' | 'envReadTextLines' | 'envReadBinaryFile'
    | 'envWriteFile' | 'envWriteFileCas' | 'envAppendFile' | 'envFlushFile' | 'envFlushDir' | 'envTruncateFile' | 'envRenameFile'
    | 'envFileInfo' | 'envListDir' | 'envListFiles' | 'envScanTree' | 'envCanonicalPath' | 'envExists'
    | 'envPathUsage' | 'envCreateDir' | 'envRemove' | 'envCreateTempDir' | 'envCreateTempFile'
    | 'envOpenTextLineReader' | 'envTextReaderRead' | 'envTextReaderClose'
    | 'envOpenBinaryReader' | 'envBinaryReaderInfo' | 'envBinaryReaderRead' | 'envBinaryReaderScanLines' | 'envBinaryReaderClose'
    | 'envOpenDirReader' | 'envDirReaderNext' | 'envDirReaderClose'
  >
>;

export interface FileRpcDeps {
  envFor: (cwd?: string) => LocalExecutionEnv;
  readers: ReaderRegistry;
  pathUsage?: { procRoot?: string; platform?: () => string };
}

export function createFileRpcMethods({ envFor, readers, pathUsage }: FileRpcDeps): FileAndReaderRpcMethods {
  const onPath = <T, R = T extends void ? null : T>(
    cwd: string | undefined,
    target: string,
    fn: (resolved: string, ops: StandardPathFileOps) => Promise<SdkResult<T, FileError>>,
  ): Promise<RpcResult<R>> => unwrap(envFor(cwd).withResolvedPath(target, fn));

  const openReader = async <K extends ReaderHandle['kind']>(
    kind: K,
    opened: Promise<SdkResult<ReaderOf<K>, FileError>>,
  ): Promise<RpcResult<{ readerId: string }>> => {
    const res = await opened;
    if (!res.ok) return rpcFail(res.error);
    return { ok: true, value: { readerId: await readers.putReader({ kind, reader: res.value } as ReaderHandle) } };
  };

  const withReader = async <K extends ReaderHandle['kind'], T>(
    readerId: string,
    kind: K,
    fn: (reader: ReaderOf<K>) => Promise<RpcResult<T>>,
  ): Promise<RpcResult<T>> => {
    const reader = readers.getReader(readerId, kind);
    return reader === undefined ? readerNotFound(readerId) : fn(reader);
  };

  const closeReader = async ({ readerId }: { readerId: string }): Promise<RpcResult<null>> => {
    await readers.closeReader(readerId);
    return { ok: true, value: null };
  };

  return {
    envAbsolutePath: ({ path: target, cwd }) => unwrap(envFor(cwd).absolutePath(target)),
    envJoinPath: async ({ parts }) => ({ ok: true, value: join(...parts) }),

    async envReadTextFile({ path: target, cwd }) {
      const limitMsg = `readTextFile result exceeds the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`;
      const env = envFor(cwd);
      const info = await env.withResolvedPath(target, (p, ops) => ops.fileInfo(p, BACKGROUND_CONTEXT));
      if (info.ok && info.value.size > MAX_BINARY_TRANSFER_BYTES) return invalidInput(limitMsg);
      const res = await env.withResolvedPath(target, (p, ops) => ops.readTextFile(p, BACKGROUND_CONTEXT));
      if (!res.ok) return rpcFail(res.error);
      return Buffer.byteLength(res.value, 'utf8') > MAX_BINARY_TRANSFER_BYTES ? invalidInput(limitMsg) : { ok: true, value: res.value };
    },
    async envReadScopedFile(input) {
      if (!isRecord(input)) return invalidInput('Scoped file read requires an object');
      const { path, withinDir, maxBytes, requireCanonicalRoot, rejectSymlinks, rejectBinary } = input;
      if (typeof path !== 'string' || !isAbsolute(path) || typeof withinDir !== 'string' || !isAbsolute(withinDir)) {
        return invalidInput('Scoped file read requires absolute file and directory paths');
      }
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= MAX_BINARY_TRANSFER_BYTES) {
        return invalidInput('Scoped file read exceeds the transfer limit');
      }
      if ([requireCanonicalRoot, rejectSymlinks, rejectBinary].some((flag) => flag !== undefined && typeof flag !== 'boolean')) {
        return invalidInput('Scoped file read flags must be boolean');
      }
      return { ok: true, value: readLocalScopedFile(path, input, new TextDecoder('utf-8')) };
    },
    envReadTextLines: async ({ path: target, maxLines, cwd }) =>
      maxLines !== undefined && maxLines <= 0
        ? { ok: true, value: [] }
        : onPath(cwd, target, (p, ops) => ops.readTextLines(p, { maxLines }, BACKGROUND_CONTEXT)),
    async envReadBinaryFile({ path: target, cwd }) {
      const opened = await envFor(cwd).openBinaryReader(target, {});
      if (!opened.ok) return rpcFail(opened.error);
      const reader = opened.value;
      const limitMsg = `readBinaryFile result exceeds the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`;
      try {
        const info = await reader.info(BACKGROUND_CONTEXT);
        if (!info.ok) return rpcFail(info.error);
        if (info.value.size > MAX_BINARY_TRANSFER_BYTES) return invalidInput(limitMsg);
        const res = await reader.read(0, MAX_BINARY_TRANSFER_BYTES + 1, BACKGROUND_CONTEXT);
        if (!res.ok) return rpcFail(res.error);
        if (res.value.byteLength > MAX_BINARY_TRANSFER_BYTES) return invalidInput(limitMsg);
        return { ok: true, value: { base64: Buffer.from(res.value).toString('base64') } };
      } finally {
        await reader.close(BACKGROUND_CONTEXT);
      }
    },

    async envWriteFile({ path: target, content, encoding, cwd }) {
      const decoded = decodeTransferPayload(content, encoding);
      return decoded.ok ? unwrap(envFor(cwd).writeFile(target, decoded.value)) : decoded;
    },
    async envWriteFileCas({ path: target, content, encoding, expectedSha256, cwd }) {
      if (typeof expectedSha256 !== 'string' || !FILE_REVISION_RE.test(expectedSha256)) {
        return invalidInput('expectedSha256 must be 64 lowercase hexadecimal characters');
      }
      const decoded = decodeTransferPayload(content, encoding);
      return decoded.ok ? unwrap(envFor(cwd).writeFileCas(target, decoded.value, expectedSha256)) : decoded;
    },
    async envAppendFile({ path: target, content, encoding, cwd }) {
      const decoded = decodeTransferPayload(content, encoding);
      return decoded.ok ? onPath(cwd, target, (p, ops) => ops.appendFile(p, decoded.value, BACKGROUND_CONTEXT)) : decoded;
    },
    envFlushFile: ({ path: target, cwd }) => onPath(cwd, target, (p, ops) => ops.flushFile(p, BACKGROUND_CONTEXT)),
    envFlushDir: ({ path: target, cwd }) => onPath(cwd, target, (p, ops) => ops.flushDir(p, BACKGROUND_CONTEXT)),
    envTruncateFile: ({ path: target, size, cwd }) => onPath(cwd, target, (p, ops) => ops.truncateFile(p, size, BACKGROUND_CONTEXT)),
    envRenameFile: ({ sourcePath, destinationPath, cwd }) => unwrap(envFor(cwd).renameFile(sourcePath, destinationPath)),
    envFileInfo: ({ path: target, cwd }) => onPath(cwd, target, (p, ops) => ops.fileInfo(p, BACKGROUND_CONTEXT)),
    envListDir: ({ path: target, cwd }) => unwrap(envFor(cwd).listDir(target)),
    envListFiles: async (input) =>
      typeof input.path !== 'string'
        ? invalidInput('envListFiles path must be a string')
        : { ok: false, error: { code: 'not_supported', message: 'listFiles is not available on this environment' } },
    async envScanTree(raw: unknown): Promise<RpcResult<EnvScanTreeResult>> {
      if (!isRecord(raw) || Array.isArray(raw)) return invalidInput('envScanTree input must be a plain object');
      const validated = validateScanTreeOptions(raw['path'], raw, { label: 'envScanTree', rootFieldName: 'path', rejectUnknownKeys: true });
      if (!validated.ok) return invalidInput(validated.message);
      const { rootPath, ignoreDirs, ignoreHidden, extensions, includeDirs, maxEntries } = validated.value;
      const resolved = await envFor().absolutePath(rootPath);
      if (!resolved.ok) return rpcFail(resolved.error);
      const scanned = await scanLocalDirectoryTree(resolved.value, {
        ...(ignoreDirs === undefined ? {} : { ignoreDirs }),
        ignoreHidden,
        ...(extensions === undefined ? {} : { extensions }),
        ...(includeDirs ? { includeDirs: true } : {}),
        maxEntries,
      });
      return scanned.ok ? { ok: true, value: scanned.value } : { ok: false, error: { code: scanned.error.code, message: scanned.error.message } };
    },
    envCanonicalPath: ({ path: target, cwd }) => onPath(cwd, target, (p, ops) => ops.canonicalPath(p, BACKGROUND_CONTEXT)),
    envExists: ({ path: target, cwd }) => onPath(cwd, target, (p, ops) => ops.exists(p, BACKGROUND_CONTEXT)),
    async envPathUsage(raw: unknown): Promise<RpcResult<NodePathUsage>> {
      if (!isRecord(raw) || Array.isArray(raw)) return invalidInput('envPathUsage input must be a plain object');
      const unknownFields = Object.keys(raw).filter((k) => k !== 'path');
      if (unknownFields.length > 0) return invalidInput(`envPathUsage rejects unknown field(s): ${unknownFields.join(', ')}`);
      const target = (raw as { path?: unknown }).path;
      if (typeof target !== 'string' || target.length === 0 || target.length > 4096 || target.includes('\u0000')) {
        return invalidInput('envPathUsage path must be a non-empty string without NUL, at most 4096 chars');
      }
      const procRoot = pathUsage?.procRoot ?? '/proc';
      const result = await scanPathUsage(target, {
        io: createNodePathUsageIo(),
        platform: pathUsage?.platform?.() ?? process.platform,
        ...(procRoot === '/proc' ? {} : { procRoot }),
      });
      return result.ok ? { ok: true, value: result.value } : { ok: false, error: { code: result.error.code, message: result.error.message } };
    },
    envCreateDir: ({ path: target, recursive, cwd }) => onPath(cwd, target, (p, ops) => ops.createDir(p, { recursive }, BACKGROUND_CONTEXT)),
    envRemove: ({ path: target, recursive, force, cwd }) => onPath(cwd, target, (p, ops) => ops.remove(p, { recursive, force }, BACKGROUND_CONTEXT)),
    envCreateTempDir: ({ prefix, cwd }) => unwrap(envFor(cwd).createTempDir(prefix)),
    envCreateTempFile: ({ prefix, suffix, cwd }) => unwrap(envFor(cwd).createTempFile({ prefix, suffix })),

    envOpenTextLineReader: ({ path: target, cwd }) => openReader('text', envFor(cwd).withResolvedPath(target, (p, ops) => ops.openTextLineReader(p, BACKGROUND_CONTEXT))),
    envTextReaderRead: ({ readerId }) => withReader(readerId, 'text', (r) => unwrap(r.readLine(BACKGROUND_CONTEXT))),
    envTextReaderClose: closeReader,

    envOpenBinaryReader: ({ path: target, noFollow, cwd }) => openReader('binary', envFor(cwd).openBinaryReader(target, { noFollow })),
    envBinaryReaderInfo: ({ readerId }) => withReader(readerId, 'binary', (r) => unwrap(r.info(BACKGROUND_CONTEXT))),
    envBinaryReaderRead: ({ readerId, offset, length }) =>
      withReader(readerId, 'binary', async (r) => {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > MAX_BINARY_TRANSFER_BYTES) {
          return invalidInput(`length must be a safe integer no greater than ${MAX_BINARY_TRANSFER_BYTES}`);
        }
        const res = await r.read(offset, length, BACKGROUND_CONTEXT);
        if (!res.ok) return rpcFail(res.error);
        if (res.value.byteLength > MAX_BINARY_TRANSFER_BYTES) {
          return invalidInput(`binary reader chunk is ${res.value.byteLength} bytes, exceeding the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`);
        }
        return { ok: true, value: { base64: Buffer.from(res.value).toString('base64'), byteLength: res.value.byteLength } };
      }),
    envBinaryReaderScanLines: ({ readerId, startLine, endLine }) =>
      withReader(
        readerId,
        'binary',
        (r) => unwrap(r.scanLines({ startLine, ...(endLine === undefined ? {} : { endLine }) }, BACKGROUND_CONTEXT)),
      ),
    envBinaryReaderClose: closeReader,

    envOpenDirReader: ({ path: target, cwd }) => openReader('dir', envFor(cwd).openDirReader(target)),
    envDirReaderNext: ({ readerId, maxEntries }) =>
      withReader(
        readerId,
        'dir',
        (r) => unwrap(r.next(maxEntries, BACKGROUND_CONTEXT)),
      ),
    envDirReaderClose: closeReader,
  };
}
