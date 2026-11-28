/** Portable app-owned strings. Runtime transfer markers and credentials outside the library stay local. */
export type ClientStateEntry = [scope: 'local' | 'session', key: string, value: string];
export interface ArchiveClientState {
  version: 1;
  entries: ClientStateEntry[];
}
export interface ClientStateMetadata {
  bytes: number;
  entries: number;
  recovery: boolean;
  expectedEpoch?: string;
}
export interface ClientStateSnapshot extends ClientStateMetadata {
  id: string;
  ready: boolean;
  nextPart: number;
  expiresAt: string;
}
export interface ClientStatePage extends ClientStateSnapshot {
  pieces: Array<{ part: number; hex: string }>;
}
export interface ClientStatePort {
  begin(id: string, metadata: ClientStateMetadata): Promise<ClientStateSnapshot>;
  put(id: string, start: number, pieces: string[]): Promise<ClientStateSnapshot>;
  status(id: string): Promise<ClientStateSnapshot>;
  page(id: string, start?: number, limit?: number): Promise<ClientStatePage>;
}
/** The same canonical wire image is reused by all transports and by conditional Undo. */
export function* clientStateParts(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += 32768 * 8) {
    const pieces: string[] = [];
    for (let at = offset; at < Math.min(bytes.length, offset + 32768 * 8); at += 32768)
      pieces.push(
        Array.from(bytes.subarray(at, at + 32768), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join(''),
      );
    yield { start: offset / 32768, pieces };
  }
}
export async function stageClientState(
  port: ClientStatePort,
  id: string,
  state: ArchiveClientState,
  recovery = false,
) {
  const bytes = encodeClientState(state, recovery);
  const existing = await port.begin(id, {
    bytes: bytes.length,
    entries: state.entries.length,
    recovery,
  });
  for (const part of clientStateParts(bytes)) {
    if (part.start < existing.nextPart && existing.nextPart < part.start + part.pieces.length) {
      const count = existing.nextPart - part.start;
      await port.put(id, part.start, part.pieces.slice(0, count));
      await port.put(id, existing.nextPart, part.pieces.slice(count));
      continue;
    }
    await port.put(id, part.start, part.pieces);
  }
  return id;
}
export async function readClientState(port: ClientStatePort, id: string, recovery = false) {
  const snapshot = await port.status(id);
  if (
    !snapshot.ready ||
    snapshot.id !== id ||
    snapshot.recovery !== recovery ||
    !Number.isSafeInteger(snapshot.bytes) ||
    snapshot.bytes < 26 ||
    snapshot.bytes > clientStateMaxBytes ||
    snapshot.nextPart !== Math.ceil(snapshot.bytes / 32768) ||
    !Number.isSafeInteger(snapshot.entries) ||
    snapshot.entries < 0
  )
    throw new Error('The browser-data snapshot is unavailable or has the wrong scope.');
  const bytes = new Uint8Array(snapshot.bytes);
  let next = 0;
  for (let start = 0; start < snapshot.nextPart; start += 8) {
    const page = await port.page(id, start);
    if (
      !page.ready ||
      page.id !== id ||
      page.bytes !== snapshot.bytes ||
      page.entries !== snapshot.entries ||
      page.recovery !== recovery ||
      page.nextPart !== snapshot.nextPart ||
      page.pieces.length !== Math.min(8, snapshot.nextPart - start)
    )
      throw new Error('The browser-data snapshot changed during download.');
    for (const piece of page.pieces) {
      if (
        piece.part !== next ||
        piece.hex.length !== Math.min(32768, bytes.length - next * 32768) * 2 ||
        !/^(?:[a-f0-9]{2})+$/.test(piece.hex)
      )
        throw new Error('The browser-data snapshot is incomplete.');
      for (let at = 0; at < piece.hex.length; at += 2)
        bytes[next * 32768 + at / 2] = parseInt(piece.hex.slice(at, at + 2), 16);
      next++;
    }
  }
  const state = decodeClientState(bytes, recovery);
  if (state.entries.length !== snapshot.entries)
    throw new Error('The browser-data snapshot has the wrong entry count.');
  return state;
}
export const clientStateMaxBytes = 32 * 1024 * 1024;
const localKeys = new Set([
  'brew:theme',
  'brew:direct-images',
  'brew:landing',
  'brew:article-open-mode',
  'brew:mark-read-on-scroll',
  'brew:agent-mode',
  'brew:webmcp',
  'brew:reading-prefs',
  'brew:saved-searches',
  'brew:calm',
  'brew:sidebar-collapsed',
  'brew:last-brew',
  'brew:last-export',
]);
export function clientStateKey(scope: string, key: string, recovery = false) {
  if (scope === 'session') return recovery && key === 'brew:saved-search-undo';
  return (
    scope === 'local' &&
    (localKeys.has(key) ||
      /^brew:density:(?:brew|all|today|starred|search|feed|folder):(?:root|[1-9]\d{0,15})$/.test(
        key,
      ))
  );
}
function valid(value: boolean, message = 'The archive browser data is invalid.'): asserts value {
  if (!value) throw new Error(message);
}
const identity = (entry: ClientStateEntry) => entry[0] + ':' + entry[1];
export function archiveClientState(value: unknown, recovery = false): ArchiveClientState {
  valid(!!value && typeof value === 'object' && !Array.isArray(value));
  const candidate = value as Record<string, unknown>;
  valid(
    candidate.version === 1 &&
      Object.keys(candidate).every((key) => ['version', 'entries'].includes(key)) &&
      Array.isArray(candidate.entries),
  );
  const entries: ClientStateEntry[] = [];
  const seen = new Set<string>();
  let size = 0;
  for (const entry of candidate.entries) {
    valid(
      Array.isArray(entry) &&
        entry.length === 3 &&
        entry.every((item) => typeof item === 'string') &&
        clientStateKey(entry[0]!, entry[1]!, recovery),
    );
    const item = [...entry] as ClientStateEntry,
      key = identity(item);
    valid(!seen.has(key));
    seen.add(key);
    size += item[1].length + item[2].length;
    valid(size <= clientStateMaxBytes, 'The browser-data snapshot exceeds its size limit.');
    entries.push(item);
  }
  entries.sort((a, b) => (identity(a) < identity(b) ? -1 : identity(a) > identity(b) ? 1 : 0));
  const result: ArchiveClientState = { version: 1, entries };
  valid(
    new TextEncoder().encode(JSON.stringify(result)).length <= clientStateMaxBytes,
    'The browser-data snapshot exceeds its size limit.',
  );
  return result;
}
export function encodeClientState(state: ArchiveClientState, recovery = false) {
  return new TextEncoder().encode(JSON.stringify(archiveClientState(state, recovery)));
}
export function decodeClientState(bytes: Uint8Array, recovery = false) {
  valid(bytes.length <= clientStateMaxBytes, 'The browser-data snapshot exceeds its size limit.');
  return archiveClientState(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    recovery,
  );
}

export interface ClientStateStream {
  phase:
    | 'prefix'
    | 'entry'
    | 'scope'
    | 'scope-end'
    | 'key-open'
    | 'key'
    | 'key-end'
    | 'value-open'
    | 'value'
    | 'escape'
    | 'unicode'
    | 'value-end'
    | 'after'
    | 'end'
    | 'done';
  at: number;
  token: string;
  scope: string;
  key: string;
  previous: string;
  entries: number;
  bytes: number;
  unicode: number;
  unicodeValue: number;
  pendingHigh: boolean;
  continuation: number;
  min: number;
  max: number;
  recovery: boolean;
}
export const newClientStateStream = (recovery = false): ClientStateStream => ({
  phase: 'prefix',
  at: 0,
  token: '',
  scope: '',
  key: '',
  previous: '',
  entries: 0,
  bytes: 0,
  unicode: 0,
  unicodeValue: 0,
  pendingHigh: false,
  continuation: 0,
  min: 128,
  max: 191,
  recovery,
});
const prefix = '{"version":1,"entries":[';
/** Constant-memory admission of the canonical state wire format, including split UTF-8/JSON escapes. */
export function consumeClientState(
  previous: ClientStateStream,
  bytes: Uint8Array,
): ClientStateStream {
  const state = { ...previous };
  valid(
    state.bytes + bytes.length <= clientStateMaxBytes,
    'The browser-data snapshot exceeds its size limit.',
  );
  for (const byte of bytes) {
    state.bytes++;
    if (state.continuation) {
      valid(byte >= state.min && byte <= state.max && state.phase === 'value');
      state.continuation--;
      state.min = 128;
      state.max = 191;
      continue;
    }
    if (byte >= 128) {
      valid(state.phase === 'value');
      state.pendingHigh = false;
      if (byte >= 194 && byte <= 223) state.continuation = 1;
      else if (byte >= 224 && byte <= 239) {
        state.continuation = 2;
        state.min = byte === 224 ? 160 : 128;
        state.max = byte === 237 ? 159 : 191;
      } else if (byte >= 240 && byte <= 244) {
        state.continuation = 3;
        state.min = byte === 240 ? 144 : 128;
        state.max = byte === 244 ? 143 : 191;
      } else valid(false);
      continue;
    }
    const char = String.fromCharCode(byte);
    switch (state.phase) {
      case 'prefix':
        valid(char === prefix[state.at++]);
        if (state.at === prefix.length) {
          state.phase = 'entry';
          state.at = 0;
        }
        break;
      case 'entry':
        if (char === ']' && state.entries === 0) state.phase = 'end';
        else {
          valid(char === '[');
          state.phase = 'scope';
          state.token = '';
          state.at = 0;
        }
        break;
      case 'scope':
        if (state.at === 0) {
          valid(char === '"');
          state.at = 1;
        } else if (char === '"') {
          valid(state.token === 'local' || (state.recovery && state.token === 'session'));
          state.scope = state.token;
          state.phase = 'scope-end';
        } else {
          valid(/^[a-z]$/.test(char) && state.token.length < 7);
          state.token += char;
        }
        break;
      case 'scope-end':
        valid(char === ',');
        state.phase = 'key-open';
        break;
      case 'key-open':
        valid(char === '"');
        state.phase = 'key';
        state.key = '';
        break;
      case 'key':
        if (char === '"') {
          valid(clientStateKey(state.scope, state.key, state.recovery));
          const key = state.scope + ':' + state.key;
          valid(key > state.previous);
          state.previous = key;
          state.phase = 'key-end';
        } else {
          valid(/^[a-zA-Z0-9:-]$/.test(char) && state.key.length < 128);
          state.key += char;
        }
        break;
      case 'key-end':
        valid(char === ',');
        state.phase = 'value-open';
        break;
      case 'value-open':
        valid(char === '"');
        state.phase = 'value';
        state.pendingHigh = false;
        break;
      case 'value':
        if (char === '"') state.phase = 'value-end';
        else if (char === '\\') state.phase = 'escape';
        else {
          valid(byte >= 32);
          state.pendingHigh = false;
        }
        break;
      case 'escape':
        valid('"\\bfnrtu'.includes(char));
        if (char === 'u') {
          state.unicode = 4;
          state.unicodeValue = 0;
          state.phase = 'unicode';
        } else {
          state.phase = 'value';
          state.pendingHigh = false;
        }
        break;
      case 'unicode':
        valid(/^[0-9a-f]$/.test(char));
        state.unicodeValue = state.unicodeValue * 16 + parseInt(char, 16);
        if (--state.unicode === 0) {
          const code = state.unicodeValue;
          valid(
            (code < 32 && ![8, 9, 10, 12, 13].includes(code)) || (code >= 0xd800 && code <= 0xdfff),
          );
          valid(!(state.pendingHigh && code >= 0xdc00 && code <= 0xdfff));
          state.pendingHigh = code >= 0xd800 && code <= 0xdbff;
          state.phase = 'value';
        }
        break;
      case 'value-end':
        valid(char === ']');
        state.entries++;
        state.phase = 'after';
        break;
      case 'after':
        if (char === ',') state.phase = 'entry';
        else {
          valid(char === ']');
          state.phase = 'end';
        }
        break;
      case 'end':
        valid(char === '}');
        state.phase = 'done';
        break;
      case 'done':
        valid(false);
        break;
    }
  }
  return state;
}
export function finishClientState(
  state: ClientStateStream,
  expected: { bytes: number; entries: number },
) {
  valid(
    state.phase === 'done' &&
      state.continuation === 0 &&
      state.bytes === expected.bytes &&
      state.entries === expected.entries,
    'The browser-data snapshot is incomplete.',
  );
}
