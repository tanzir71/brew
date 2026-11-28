import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { WasmArchives } from './wasm-archive.js';
import type { ArchiveRows } from './archive-sql.js';
import type { ArchiveMetadata } from '../../core/src/archive.js';
import { migrations } from './wasm-migrations.js';
declare const self: {
  onmessage: (event: MessageEvent) => void;
  postMessage(value: unknown, transfer?: Transferable[]): void;
};
let archives: Promise<WasmArchives> | undefined;
self.onmessage = async ({
  data,
}: MessageEvent<
  | { kind: 'inspect'; bytes: Uint8Array }
  | { kind: 'create'; rows: ArchiveRows; metadata: Omit<ArchiveMetadata, 'migrations'> }
>) => {
  try {
    const service = await (archives ??= sqlite3InitModule().then(
      (sqlite) =>
        new WasmArchives(sqlite, migrations, Intl.DateTimeFormat().resolvedOptions().timeZone),
    ));
    const value =
      data.kind === 'inspect'
        ? await service.inspect(data.bytes)
        : await service.create(data.rows, data.metadata);
    self.postMessage({ ok: true, value }, value instanceof Uint8Array ? [value.buffer] : []);
  } catch (error) {
    self.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : 'Could not read this Brew archive.',
    });
  }
};
