import type { ArchiveReview } from '@brew/core/archive';
import {
  archiveParts,
  type ArchiveSnapshot,
  type ArchiveRows,
  type ArchiveCell,
  type SnapshotLayout,
} from '@brew/core/archive-transfer';
import { createBrowserArchive, inspectBrowserArchive } from '../../../db/src/archive-browser';
import { readClientState, stageClientState } from '@brew/core/archive-client-state';
import { clientStateHttpPort } from './client';

const base = '/api/archive/staged';
const nonce = () => crypto.randomUUID().replaceAll('-', '');
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(base + path, { ...init, cache: 'no-store' }),
    value = await response.json();
  if (!response.ok) throw new Error(value.error ?? 'Could not complete this library transfer.');
  return value;
}
const write = <T>(path: string, value: unknown, signal?: AbortSignal, method = 'POST') =>
  request<T>(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
    signal,
  });
export async function reviewStagedArchive(
  file: File,
  preferences?: Record<string, string>,
  signal?: AbortSignal,
  clientProtocol?: 1,
): Promise<ArchiveReview> {
  const inspection = await inspectBrowserArchive(new Uint8Array(await file.arrayBuffer()), signal),
    id = nonce();
  try {
    const { clientState, ...manifest } = inspection.manifest;
    const clientStateRef =
      clientProtocol === 1 && clientState
        ? await stageClientState(clientStateHttpPort(signal), nonce(), clientState)
        : undefined;
    await write(
      '/upload',
      {
        id,
        manifest: clientProtocol === 1 ? manifest : inspection.manifest,
        clientProtocol,
        clientState: clientStateRef,
        preferences,
        counts: inspection.counts,
        sequences: inspection.rows.sequences.map((row) => [row.name, row.seq]),
      },
      signal,
    );
    for (const part of archiveParts(inspection.rows)) {
      if (signal?.aborted) throw new DOMException('Archive work was cancelled.', 'AbortError');
      if (part.kind === 'rows') await write('/' + id + '/rows', part, signal, 'PUT');
      else
        await write(
          '/' + id + (part.kind === 'cells' ? '/cells' : '/cell-page'),
          part,
          signal,
          'PUT',
        );
    }
    return await write<ArchiveReview>('/' + id + '/review', {}, signal);
  } catch (error) {
    // Cancellation/rejected chunks never replace personal rows. Clean only this nonce.
    void request('/' + id, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
}
function checkLayout(layout: SnapshotLayout) {
  if (
    !layout ||
    layout.version !== 1 ||
    !Array.isArray(layout.tables) ||
    layout.tables.length > 256 ||
    layout.tables.some(
      (table) =>
        !table ||
        !/^[a-z][a-z0-9_]*$/.test(table.name) ||
        !Array.isArray(table.columns) ||
        table.columns.length > 256 ||
        table.columns.some(
          (column) =>
            !column ||
            !/^[a-z][a-z0-9_]*$/.test(column.name) ||
            !['INTEGER', 'TEXT'].includes(column.type),
        ),
    )
  )
    throw new Error('The library snapshot layout is invalid.');
}
async function buildFile(snapshot: ArchiveSnapshot, signal?: AbortSignal): Promise<Blob> {
  checkLayout(snapshot.layout);
  const tables: ArchiveRows['tables'] = [];
  for (const table of snapshot.layout.tables) {
    const rows: ArchiveRows['tables'][number]['rows'] = [];
    let after = -1;
    for (;;) {
      const page = await request<Array<{ position: number; data: string }>>(
        `/${snapshot.id}/rows?table=${encodeURIComponent(table.name)}&after=${after}`,
        { signal },
      );
      if (!Array.isArray(page) || page.length > 64)
        throw new Error('The snapshot row page is invalid.');
      if (!page.length) break;
      const fields = new Map<string, ArchiveCell[]>();
      let cursor = [-1, -1, -1];
      for (;;) {
        const pieces = await request<ArchiveCell[]>(
          `/${snapshot.id}/cell-page?table=${encodeURIComponent(table.name)}&first=${page[0]!.position}&last=${page.at(-1)!.position}&afterPosition=${cursor[0]}&afterColumn=${cursor[1]}&afterPart=${cursor[2]}`,
          { signal },
        );
        if (!Array.isArray(pieces) || pieces.length > 512)
          throw new Error('The snapshot byte page is invalid.');
        if (!pieces.length) break;
        let size = 0;
        for (const piece of pieces) {
          const next = [piece.position, piece.column, piece.part];
          const follows =
            next[0]! > cursor[0]! ||
            (next[0] === cursor[0] &&
              (next[1]! > cursor[1]! || (next[1] === cursor[1] && next[2]! > cursor[2]!)));
          if (
            next.some((value) => !Number.isSafeInteger(value) || value < 0) ||
            !follows ||
            piece.position < page[0]!.position ||
            piece.position > page.at(-1)!.position ||
            table.columns[piece.column]?.type !== 'TEXT' ||
            typeof piece.hex !== 'string' ||
            !/^(?:[a-f0-9]{2})+$/i.test(piece.hex) ||
            piece.hex.length > 65536
          )
            throw new Error('The snapshot original-byte piece is invalid.');
          size += piece.hex.length / 2;
          cursor = next;
          const key = piece.position + ':' + piece.column;
          const values = fields.get(key) ?? [];
          values.push(piece);
          fields.set(key, values);
        }
        if (size > 8 * 32768) throw new Error('The snapshot byte page exceeds its bound.');
      }
      for (const stored of page) {
        if (stored.position !== after + 1) throw new Error('The snapshot row page is incomplete.');
        const descriptor: unknown = JSON.parse(stored.data);
        if (!Array.isArray(descriptor) || descriptor.length !== table.columns.length)
          throw new Error('The snapshot row is invalid.');
        const row: ArchiveRows['tables'][number]['rows'][number] = [];
        for (const [column, schema] of table.columns.entries()) {
          const value = descriptor[column];
          if (value === null || schema.type === 'INTEGER') {
            if (value !== null && !Number.isSafeInteger(value))
              throw new Error('The snapshot numeric value is invalid.');
            row.push(value as number | null);
            continue;
          }
          if (
            !Array.isArray(value) ||
            value.length !== 2 ||
            value[0] !== 'text' ||
            !Number.isSafeInteger(value[1]) ||
            value[1] < 0 ||
            value[1] > 256 * 1048576
          )
            throw new Error('The snapshot text descriptor is invalid.');
          const bytes = new Uint8Array(value[1] as number);
          let offset = 0,
            part = -1;
          const pieces = fields.get(stored.position + ':' + column) ?? [];
          fields.delete(stored.position + ':' + column);
          for (const piece of pieces) {
            if (
              piece.part !== part + 1 ||
              typeof piece.hex !== 'string' ||
              !/^(?:[a-f0-9]{2})+$/i.test(piece.hex) ||
              piece.hex.length > 65536 ||
              offset + piece.hex.length / 2 > bytes.length
            )
              throw new Error('The snapshot original-byte piece is invalid.');
            const chunk = Uint8Array.from(piece.hex.match(/../g)!, (value) => parseInt(value, 16));
            bytes.set(chunk, offset);
            offset += chunk.length;
            part = piece.part;
          }
          if (offset !== bytes.length) throw new Error('The snapshot original is incomplete.');
          row.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        }
        rows.push(row);
        after = stored.position;
      }
      if (fields.size) throw new Error('The snapshot contains unexpected byte pieces.');
    }
    tables.push({ name: table.name, columns: table.columns.map((column) => column.name), rows });
  }
  const sequences = await request<Array<[string, number]>>(`/${snapshot.id}/sequences`, { signal });
  const clientState = snapshot.clientState
    ? await readClientState(
        clientStateHttpPort(signal),
        snapshot.clientState.ref,
        snapshot.clientState.recovery,
      )
    : undefined;
  const bytes = await createBrowserArchive(
    { tables, sequences: sequences.map(([name, seq]) => ({ name, seq })) },
    {
      createdAt: snapshot.createdAt,
      source: snapshot.source,
      ...(clientState
        ? {
            clientState: {
              version: 1,
              entries: clientState.entries.filter(([scope]) => scope === 'local'),
            },
          }
        : { preferences: snapshot.preferences }),
    },
    signal,
  );
  return new Blob([bytes], { type: 'application/vnd.brew+zip' });
}
export async function exportStagedArchive(
  preferences?: Record<string, string>,
  signal?: AbortSignal,
  stateRef?: string,
) {
  return buildFile(
    await write<ArchiveSnapshot>(
      '/export',
      { id: nonce(), preferences, clientState: stateRef },
      signal,
    ),
    signal,
  );
}
export async function previousStagedArchive(id: string, signal?: AbortSignal) {
  return buildFile(await request<ArchiveSnapshot>(`/${id}/previous`, { signal }), signal);
}
