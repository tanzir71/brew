import { expect, it } from 'vitest';
import {
  captureClientState,
  applyClientState,
  ClientStateApplyError,
} from '../src/archiveClientState.js';

class MemoryStorage {
  values = new Map<string, string>();
  reads = 0;
  failRead = false;
  writeFailure: (key: string, value?: string) => boolean = () => false;
  get length() {
    return this.values.size;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    if (this.failRead) throw new Error('Storage is unavailable');
    this.reads++;
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.writeFailure(key, value))
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    this.values.set(key, value);
  }
  removeItem(key: string) {
    if (this.writeFailure(key)) throw new Error('Storage write denied');
    this.values.delete(key);
  }
}
function fixture() {
  const local = new MemoryStorage(),
    session = new MemoryStorage();
  local.setItem('brew:theme', 'dark');
  local.setItem(
    'brew:saved-searches',
    JSON.stringify([{ id: 'saved', name: '私の検索', query: 'a\0λ😀\\"'.repeat(40000) }]),
  );
  local.setItem('brew:reading-prefs', '{"width":"wide","futureProperty":"keep"}');
  local.setItem('brew:density:feed:42', 'title');
  local.setItem('brew:sidebar-collapsed', 'true');
  local.setItem('brew:last-brew', '17');
  local.setItem('brew:calm', 'true');
  local.setItem('brew:client-transfer', 'private-runtime-marker');
  local.setItem('brew:relay-token', 'private-token');
  local.setItem('unrelated-app', 'unrelated');
  session.setItem('brew:saved-search-undo', '{"expiresAt":123,"search":"recover"}');
  session.setItem('unrelated-session', 'private');
  return { local, session };
}
it('captures and applies every owned raw local value without truncation, excludes runtime credentials and keeps session Undo local', () => {
  const source = fixture(),
    snapshot = captureClientState(source),
    target = fixture();
  expect(
    snapshot.entries.find((entry) => entry[1] === 'brew:saved-searches')![2].length,
  ).toBeGreaterThan(65536);
  expect(snapshot.entries.some((entry) => entry[0] === 'session')).toBe(false);
  expect(
    snapshot.entries.some(
      (entry) => entry[1] === 'brew:client-transfer' || entry[1] === 'brew:relay-token',
    ),
  ).toBe(false);
  target.local.setItem('brew:density:folder:99', 'list');
  target.local.setItem('brew:theme', 'light');
  applyClientState(target, snapshot);
  expect(captureClientState(target)).toEqual(snapshot);
  expect(target.local.getItem('brew:density:folder:99')).toBeNull();
  expect(target.local.getItem('brew:relay-token')).toBe('private-token');
  expect(target.local.getItem('unrelated-app')).toBe('unrelated');
  expect(target.session.getItem('brew:saved-search-undo')).toContain('recover');
  applyClientState(target, { version: 1, entries: [] });
  expect(captureClientState(target).entries).toEqual([]);
  expect(target.local.getItem('brew:client-transfer')).toBe('private-runtime-marker');
});
it('retains session Undo in recovery snapshots and restores exact prior values after a partial write failure', () => {
  const stores = fixture(),
    before = captureClientState(stores, true);
  let failure = true;
  stores.local.writeFailure = (key, value) =>
    value !== undefined && key === 'brew:theme' && failure && ((failure = false), true);
  let caught: unknown;
  try {
    applyClientState(
      stores,
      {
        version: 1,
        entries: [
          ['local', 'brew:calm', 'false'],
          ['local', 'brew:theme', 'light'],
        ],
      },
      true,
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ClientStateApplyError);
  expect((caught as ClientStateApplyError).rollbackFailure).toBeUndefined();
  expect(captureClientState(stores, true)).toEqual(before);
  applyClientState(stores, { version: 1, entries: [] }, true);
  expect(stores.session.getItem('brew:saved-search-undo')).toBeNull();
  expect(stores.session.getItem('unrelated-session')).toBe('private');
});
it('fails explicitly on unavailable or changing storage and retains the recovery data when rollback also fails', () => {
  const stores = fixture(),
    before = captureClientState(stores, true);
  stores.local.failRead = true;
  expect(() => captureClientState(stores)).toThrow(/unavailable/);
  stores.local.failRead = false;
  stores.local.writeFailure = () => true;
  try {
    applyClientState(stores, { version: 1, entries: [] }, true);
    throw new Error('Expected failure');
  } catch (error) {
    expect(error).toBeInstanceOf(ClientStateApplyError);
    expect((error as ClientStateApplyError).previous).toEqual(before);
    expect((error as ClientStateApplyError).rollbackFailure).toBeDefined();
  }
  expect(() => captureClientState({ local: stores.local }, true)).toThrow(/Session storage/);
  stores.local.failRead = false;
  let flip = false;
  const changed = {
    ...stores,
    local: {
      get length() {
        return 1;
      },
      key: () => 'brew:theme',
      getItem: () => {
        flip = !flip;
        return flip ? 'dark' : 'light';
      },
      setItem: () => {},
      removeItem: () => {},
    },
  };
  expect(() => captureClientState(changed)).toThrow(/changed/);
});
