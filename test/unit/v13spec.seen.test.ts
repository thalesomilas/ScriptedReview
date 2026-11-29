// v1.3 spec check (DD-37): last-seen time per GitHub thread, with an in-memory KeyValueStore. No vscode import.
import { describe, it, expect } from 'vitest';
import { SeenStore, SEEN_KEY, type KeyValueStore } from '../../src/state/seenStore';

function memoryStore(): { store: KeyValueStore; raw: Map<string, unknown> } {
  const raw = new Map<string, unknown>();
  const store: KeyValueStore = {
    get<T>(key: string): T | undefined { return raw.get(key) as T | undefined; },
    async update(key: string, value: unknown): Promise<void> { raw.set(key, value); },
  };
  return { store, raw };
}

const A = 'https://github.com|acme/api#42|T1';
const B = 'https://github.com|acme/api#42|T2';
const OTHER_PR = 'https://github.com|acme/api#420|T1';

describe('SeenStore (DD-37)', () => {
  it('stores markSeen entries under the scriptedreview.seen key', async () => {
    const { store, raw } = memoryStore();
    const seen = new SeenStore(store);
    await seen.markSeen([{ key: A, at: '2026-11-20T10:00:00.000Z' }]);
    expect(seen.all()).toEqual({ [A]: '2026-11-20T10:00:00.000Z' });
    expect(raw.get(SEEN_KEY)).toEqual({ [A]: '2026-11-20T10:00:00.000Z' });
  });

  it('keeps the newer time when an older one is marked later', async () => {
    const seen = new SeenStore(memoryStore().store);
    await seen.markSeen([{ key: A, at: '2026-11-21T10:00:00.000Z' }]);
    await seen.markSeen([{ key: A, at: '2026-11-20T10:00:00.000Z' }]);
    expect(seen.all()[A]).toBe('2026-11-21T10:00:00.000Z');
  });

  it('moves to a newer time when one is marked later', async () => {
    const seen = new SeenStore(memoryStore().store);
    await seen.markSeen([{ key: A, at: '2026-11-20T10:00:00.000Z' }]);
    await seen.markSeen([{ key: A, at: '2026-11-21T10:00:00.000Z' }]);
    expect(seen.all()[A]).toBe('2026-11-21T10:00:00.000Z');
  });

  it('marks several entries in one call', async () => {
    const seen = new SeenStore(memoryStore().store);
    await seen.markSeen([
      { key: A, at: '2026-11-21T10:00:00.000Z' },
      { key: B, at: '2026-11-21T11:00:00.000Z' },
    ]);
    expect(Object.keys(seen.all()).sort()).toEqual([A, B].sort());
  });

  it('prunes by PR prefix and leaves other PRs alone (prefix ends with "|", so #4 does not match #42)', async () => {
    const seen = new SeenStore(memoryStore().store);
    await seen.markSeen([
      { key: A, at: '2026-11-21T10:00:00.000Z' },
      { key: B, at: '2026-11-21T10:00:00.000Z' },
      { key: OTHER_PR, at: '2026-11-21T10:00:00.000Z' },
    ]);
    await seen.prune(['https://github.com|acme/api#42|']);
    expect(Object.keys(seen.all())).toEqual([OTHER_PR]);
  });

  it('does not prune a PR whose number only starts with the same digits', async () => {
    const seen = new SeenStore(memoryStore().store);
    await seen.markSeen([{ key: OTHER_PR, at: '2026-11-21T10:00:00.000Z' }]);
    await seen.prune(['https://github.com|acme/api#4|']);
    expect(seen.all()[OTHER_PR]).toBeDefined();
  });

  it('keeps at most 5000 entries and drops the oldest', async () => {
    const seen = new SeenStore(memoryStore().store);
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const entries = Array.from({ length: 5001 }, (_, i) => ({
      key: `https://github.com|acme/api#${i}|t`,
      at: new Date(base + i * 60_000).toISOString(),
    }));
    await seen.markSeen(entries);
    const all = seen.all();
    expect(Object.keys(all)).toHaveLength(5000);
    expect(all['https://github.com|acme/api#0|t']).toBeUndefined();
    expect(all['https://github.com|acme/api#5000|t']).toBe(entries[5000].at);
  });

  it('returns an empty map when nothing was stored', () => {
    expect(new SeenStore(memoryStore().store).all()).toEqual({});
  });
});
