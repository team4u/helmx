/**
 * Filesystem, streaming reader, and `/proc` path-usage RPC handlers for `NodeEnvRpcServer`.
 */
import { isAbsolute, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { FileError, err, type Result as SdkResult } from '@earendil-works/pi-durable/env';
import { FILE_REVISION_RE, createNodePathUsageIo, readLocalScopedFile, scanLocalDirectoryTree, scanPathUsage, validateScanTreeOptions } from '@helmx/env-io';
import type { NodeEnvRpcFunctions, RpcResult } from '@helmx/protocol';
import { invalidInput, rpcFail } from './env-rpc-shared.js';
import type { ReaderHandle, ReaderOf, ReaderRegistry } from './env-rpc-readers.js';
import type { LocalExecutionEnv, StandardPathFileOps } from './local-env.js';

export const MAX_BINARY_TRANSFER_BYTES = 64 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil(MAX_BINARY_TRANSFER_BYTES / 3) * 4;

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

type Wire<T> = T extends void ? null : T;

type Method<I, T> = (input: I) => Promise<RpcResult<T>>;
type PathInput = Parameters<NodeEnvRpcFunctions['envAbsolutePath']>[0];
type WriteInput = Parameters<NodeEnvRpcFunctions['envWriteFile']>[0];
type FileMethod = Exclude<Extract<keyof NodeEnvRpcFunctions, `env${string}`>,
  'envExec' | 'envAbortExec' | 'envCleanup' | 'envWatchOpen' | 'envWatchStop'>;
type FileAndReaderRpcMethods = Required<Pick<NodeEnvRpcFunctions, FileMethod>>;

interface FileRpcDeps {
  guardRpc<I, T>(fn: Method<I, T>): Method<I, T>;
  envFor: (cwd?: string) => LocalExecutionEnv;
  readers: ReaderRegistry;
  pathUsage?: { procRoot?: string; platform?: () => string };
}

export function createFileRpcMethods({ guardRpc, envFor, readers, pathUsage }: FileRpcDeps): FileAndReaderRpcMethods {
  // SDK errors have extra fields and undefined does not survive JSON (including text EOF).
  const file = <I, T>(fn: Method<I, T>): Method<I, Wire<T>> => guardRpc(async (input: I) => {
    const result = await fn(input);
    return result.ok ? { ok: true, value: (result.value ?? null) as Wire<T> } : rpcFail(result.error);
  });

  const onPath = <I extends PathInput, T>(fn: (ops: StandardPathFileOps, path: string, input: I) => Promise<SdkResult<T, FileError>>) =>
    file((input: I) => envFor(input.cwd).withResolvedPath(input.path, (p, ops) => fn(ops, p, input)));

  const write = <I extends WriteInput, T>(
    fn: (env: LocalExecutionEnv, path: string, data: string | Uint8Array, input: I) => Promise<RpcResult<T>>,
    validate?: (input: I) => string | undefined,
  ) => file(async (input: I) => {
    const message = validate?.(input);
    if (message) return invalidInput(message);
    const decoded = decodeTransferPayload(input.content, input.encoding);
    return decoded.ok ? fn(envFor(input.cwd), input.path, decoded.value, input) : decoded;
  });

  const openReader = <K extends ReaderHandle['kind'], I extends PathInput>(
    kind: K, open: (env: LocalExecutionEnv, input: I) => Promise<SdkResult<ReaderOf<K>, FileError>>,
  ) => file(async (input: I) => {
    const result = await open(envFor(input.cwd), input);
    if (!result.ok) return result;
    const readerId = await readers.putReader({ kind, reader: result.value } as ReaderHandle);
    return { ok: true, value: { readerId } };
  });

  const withReader = <K extends ReaderHandle['kind'], I extends { readerId: string }, T>(
    kind: K, fn: (reader: ReaderOf<K>, input: I) => Promise<RpcResult<T>>,
  ) => file(async (input: I) => {
    const reader = readers.getReader(input.readerId, kind);
    if (!reader) return { ok: false, error: { code: 'not_found', message: `Unknown reader: ${input.readerId}` } };
    return fn(reader, input);
  });

  const closeReader = file(async ({ readerId }: { readerId: string }) => {
    await readers.closeReader(readerId);
    return { ok: true, value: null };
  });

  return {
    envAbsolutePath: file(({ path, cwd }) => envFor(cwd).absolutePath(path)),
    envJoinPath: file(async ({ parts }) => ({ ok: true, value: join(...parts) })),
    envReadTextFile: onPath(async (ops, path) => {
      const tooLarge = () => err<string, FileError>(new FileError('invalid', `readTextFile result exceeds the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`));
      const info = await ops.fileInfo(path, ctx);
      if (info.ok && info.value.size > MAX_BINARY_TRANSFER_BYTES) return tooLarge();
      const result = await ops.readTextFile(path, ctx);
      return result.ok && Buffer.byteLength(result.value, 'utf8') > MAX_BINARY_TRANSFER_BYTES ? tooLarge() : result;
    }),
    envReadScopedFile: file(async (input) => {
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
    }),
    envReadTextLines: file(async ({ path, maxLines, cwd }) => maxLines !== undefined && maxLines <= 0
      ? { ok: true, value: [] }
      : envFor(cwd).withResolvedPath(path, (p, ops) => ops.readTextLines(p, { maxLines }, ctx))),
    envReadBinaryFile: file(async ({ path, cwd }) => {
      const opened = await envFor(cwd).openBinaryReader(path, {});
      if (!opened.ok) return opened;
      const reader = opened.value;
      const limitMsg = `readBinaryFile result exceeds the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`;
      try {
        const info = await reader.info(ctx);
        if (!info.ok) return info;
        if (info.value.size > MAX_BINARY_TRANSFER_BYTES) return invalidInput(limitMsg);
        const res = await reader.read(0, MAX_BINARY_TRANSFER_BYTES + 1, ctx);
        if (!res.ok) return res;
        if (res.value.byteLength > MAX_BINARY_TRANSFER_BYTES) return invalidInput(limitMsg);
        return { ok: true, value: { base64: Buffer.from(res.value).toString('base64') } };
      } finally {
        await reader.close(ctx);
      }
    }),

    envWriteFile: write((env, path, data) => env.writeFile(path, data)),
    envAppendFile: write((env, path, data) => env.withResolvedPath(path, (p, ops) => ops.appendFile(p, data, ctx))),
    envWriteFileCas: write(
      (env, path, data, { expectedSha256 }) => env.writeFileCas(path, data, expectedSha256),
      ({ expectedSha256 }) => typeof expectedSha256 === 'string' && FILE_REVISION_RE.test(expectedSha256)
        ? undefined : 'expectedSha256 must be 64 lowercase hexadecimal characters',
    ),
    envFlushFile: onPath((ops, path) => ops.flushFile(path, ctx)),
    envFlushDir: onPath((ops, path) => ops.flushDir(path, ctx)),
    envTruncateFile: onPath((ops, path, { size }) => ops.truncateFile(path, size, ctx)),
    envRenameFile: file(({ sourcePath, destinationPath, cwd }) => envFor(cwd).renameFile(sourcePath, destinationPath)),
    envFileInfo: onPath((ops, path) => ops.fileInfo(path, ctx)),
    envListDir: file(({ path, cwd }) => envFor(cwd).listDir(path)),
    envListFiles: file(async (input) => typeof input.path !== 'string'
      ? invalidInput('envListFiles path must be a string')
      : { ok: false, error: { code: 'not_supported', message: 'listFiles is not available on this environment' } }),
    envScanTree: file(async (raw) => {
      const validated = validateScanTreeOptions(raw['path'], raw, { label: 'envScanTree', rootFieldName: 'path', rejectUnknownKeys: true });
      if (!validated.ok) return invalidInput(validated.message);
      const resolved = await envFor().absolutePath(validated.value.rootPath);
      if (!resolved.ok) return resolved;
      return scanLocalDirectoryTree(resolved.value, validated.value);
    }),
    envCanonicalPath: onPath((ops, path) => ops.canonicalPath(path, ctx)),
    envExists: onPath((ops, path) => ops.exists(path, ctx)),
    envPathUsage: file(async (raw) => {
      const unknownFields = Object.keys(raw).filter((k) => k !== 'path');
      if (unknownFields.length > 0) return invalidInput(`envPathUsage rejects unknown field(s): ${unknownFields.join(', ')}`);
      const target = raw.path;
      if (typeof target !== 'string' || target.length === 0 || target.length > 4096 || target.includes('\u0000')) {
        return invalidInput('envPathUsage path must be a non-empty string without NUL, at most 4096 chars');
      }
      return scanPathUsage(target, {
        io: createNodePathUsageIo(),
        platform: pathUsage?.platform?.() ?? process.platform,
        procRoot: pathUsage?.procRoot,
      });
    }),
    envCreateDir: onPath((ops, path, { recursive }) => ops.createDir(path, { recursive }, ctx)),
    envRemove: onPath((ops, path, { recursive, force }) => ops.remove(path, { recursive, force }, ctx)),
    envCreateTempDir: file(({ prefix, cwd }) => envFor(cwd).session.createTempDir(prefix, ctx)),
    envCreateTempFile: file(({ prefix, suffix, cwd }) => envFor(cwd).session.createTempFile({ prefix, suffix }, ctx)),

    envOpenTextLineReader: openReader('text', (env, { path }) => env.withResolvedPath(path, (p, ops) => ops.openTextLineReader(p, ctx))),
    envTextReaderRead: withReader('text', (reader) => reader.readLine(ctx)),
    envTextReaderClose: closeReader,
    envOpenBinaryReader: openReader('binary', (env, { path, noFollow }) => env.openBinaryReader(path, { noFollow })),
    envBinaryReaderInfo: withReader('binary', (reader) => reader.info(ctx)),
    envBinaryReaderRead: withReader('binary', async (reader, { offset, length }) => {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > MAX_BINARY_TRANSFER_BYTES) {
        return invalidInput(`length must be a safe integer no greater than ${MAX_BINARY_TRANSFER_BYTES}`);
      }
      const res = await reader.read(offset, length, ctx);
      if (!res.ok) return res;
      if (res.value.byteLength > MAX_BINARY_TRANSFER_BYTES) {
        return invalidInput(`binary reader chunk is ${res.value.byteLength} bytes, exceeding the ${MAX_BINARY_TRANSFER_BYTES} byte transfer limit`);
      }
      return { ok: true, value: { base64: Buffer.from(res.value).toString('base64'), byteLength: res.value.byteLength } };
    }),
    envBinaryReaderScanLines: withReader('binary', (reader, { startLine, endLine }) =>
      reader.scanLines({ startLine, ...(endLine === undefined ? {} : { endLine }) }, ctx)),
    envBinaryReaderClose: closeReader,
    envOpenDirReader: openReader('dir', (env, { path }) => env.openDirReader(path)),
    envDirReaderNext: withReader('dir', (reader, { maxEntries }) => reader.next(maxEntries, ctx)),
    envDirReaderClose: closeReader,
  };
}
