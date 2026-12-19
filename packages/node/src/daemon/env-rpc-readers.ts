/**
 * Bounded, idle-TTL-swept reader handle registry for `NodeEnvRpcServer` (`text`, `binary`, `dir`).
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { BinaryReader, DirReader, TextLineReader } from '@earendil-works/pi-durable/env';

interface Readers {
  text: TextLineReader;
  binary: BinaryReader;
  dir: DirReader;
}

type ReaderKind = keyof Readers;
export type ReaderOf<K extends ReaderKind> = Readers[K];
export type ReaderHandle = { [K in ReaderKind]: { kind: K; reader: ReaderOf<K> } }[ReaderKind];

export interface ReaderRegistryOptions {
  maxOpenReaders: number;
  readerIdleTtlMs: number;
  isDisposed: () => boolean;
}

export interface ReaderRegistry {
  putReader(handle: ReaderHandle): Promise<string>;
  getReader<K extends ReaderHandle['kind']>(readerId: string, kind: K): ReaderOf<K> | undefined;
  closeReader(readerId: string): Promise<void>;
  stopSweeper(): void;
  getOpenReaderCount(): number;
  closeAll(): Promise<PromiseSettledResult<void>[]>;
}

export function createReaderRegistry({ maxOpenReaders, readerIdleTtlMs, isDisposed }: ReaderRegistryOptions): ReaderRegistry {
  const readers = new Map<string, { handle: ReaderHandle; lastUsedAt: number }>();
  let readerSeq = 0;
  let sweeper: NodeJS.Timeout | undefined;

  const stopSweeper = (): void => {
    if (sweeper !== undefined) { clearInterval(sweeper); sweeper = undefined; }
  };

  const closeReader = async (readerId: string): Promise<void> => {
    const entry = readers.get(readerId);
    if (entry === undefined) return;
    readers.delete(readerId);
    if (readers.size === 0) stopSweeper();
    await entry.handle.reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
  };

  const sweepExpiredReaders = (now = Date.now()): void => {
    for (const [id, entry] of readers) {
      if (now - entry.lastUsedAt >= readerIdleTtlMs) void closeReader(id);
    }
  };

  return {
    async putReader(handle) {
      if (isDisposed()) {
        await handle.reader.close(BACKGROUND_CONTEXT);
        throw Object.assign(new Error('server disposed'), { code: 'aborted' });
      }
      const now = Date.now();
      sweepExpiredReaders(now);
      if (readers.size >= maxOpenReaders) {
        await handle.reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
        throw Object.assign(new Error(`Too many open readers on node (limit: ${maxOpenReaders})`), { code: 'invalid' });
      }
      const id = `r${++readerSeq}`;
      readers.set(id, { handle, lastUsedAt: now });
      if (sweeper === undefined && !isDisposed()) {
        sweeper = setInterval(() => sweepExpiredReaders(), Math.min(30_000, Math.max(25, Math.floor(readerIdleTtlMs / 2))));
        sweeper.unref();
      }
      return id;
    },

    getReader<K extends ReaderHandle['kind']>(readerId: string, kind: K): ReaderOf<K> | undefined {
      const entry = readers.get(readerId);
      if (entry === undefined) return undefined;
      const now = Date.now();
      if (now - entry.lastUsedAt >= readerIdleTtlMs) {
        void closeReader(readerId);
        return undefined;
      }
      if (entry.handle.kind !== kind) return undefined;
      entry.lastUsedAt = now;
      return entry.handle.reader as ReaderOf<K>;
    },

    closeReader,
    stopSweeper,
    getOpenReaderCount: () => { sweepExpiredReaders(); return readers.size; },
    async closeAll() {
      stopSweeper();
      const entries = [...readers.values()];
      readers.clear();
      return Promise.allSettled(entries.map((e) => e.handle.reader.close(BACKGROUND_CONTEXT)));
    },
  };
}
