import { describe, expect, it } from 'vitest';
import { SEEN_KEY, SeenStore, type KeyValueStore } from '../../src/state/seenStore';

function memory(initial: Record<string, string> = {}): KeyValueStore & { data: Map<string, unknown>; writes: number } {
  const data = new Map<string, unknown>([[SEEN_KEY, initial]]);
  const store = {
    data,
    writes: 0,
    get<T>(key: string): T | undefined { return data.get(key) as T | undefined; },
    async update(key: string, value: unknown): Promise<void> { store.writes++; data.set(key, value); },
  };
  return store;
}

describe('SeenStore', () => {
  it('starts empty and sets times', async () => {
    const m = memory();
    const s = new SeenStore(m);
    expect(s.all()).toEqual({});
    await s.markSeen([{ key: 'k1', at: '2026-11-22T10:00:00Z' }, { key: 'k2', at: '2026-11-22T11:00:00Z' }]);
    expect(s.all()).toEqual({ k1: '2026-11-22T10:00:00Z', k2: '2026-11-22T11:00:00Z' });
  });

  it('only moves a time forward and skips the write when nothing changed', async () => {
    const m = memory({ k1: '2026-11-22T10:00:00Z' });
    const s = new SeenStore(m);
    await s.markSeen([{ key: 'k1', at: '2026-11-22T09:00:00Z' }, { key: 'k1', at: '2026-11-22T10:00:00Z' }]);
    expect(m.writes).toBe(0);
    await s.markSeen([{ key: 'k1', at: '2026-11-22T12:00:00Z' }]);
    expect(s.all().k1).toBe('2026-11-22T12:00:00Z');
  });

  it('works without a stored value', async () => {
    const m = memory();
    m.data.delete(SEEN_KEY);
    const s = new SeenStore(m);
    expect(s.all()).toEqual({});
    await s.markSeen([{ key: 'a', at: '2026-11-22T10:00:00Z' }]);
    expect(s.all()).toEqual({ a: '2026-11-22T10:00:00Z' });
  });

  it('keeps the newest 5000 entries', async () => {
    const initial: Record<string, string> = {};
    for (let i = 0; i < 5000; i++) initial[`old${i}`] = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const s = new SeenStore(memory(initial));
    await s.markSeen([{ key: 'new1', at: '2026-11-22T10:00:00Z' }, { key: 'new2', at: '2026-11-22T10:00:01Z' }]);
    const all = s.all();
    expect(Object.keys(all)).toHaveLength(5000);
    expect(all.new1).toBeDefined();
    expect(all.new2).toBeDefined();
    expect(all.old0).toBeUndefined();
    expect(all.old1).toBeUndefined();
    expect(all.old2).toBeDefined();
  });

  it('prunes by key prefix', async () => {
    const m = memory({ 'https://github.com|a/b#1|T1': 'x', 'https://github.com|a/b#1|T2': 'x', 'https://github.com|a/b#10|T1': 'x', other: 'x' });
    const s = new SeenStore(m);
    await s.prune(['https://github.com|a/b#1|']);
    expect(Object.keys(s.all()).sort()).toEqual(['https://github.com|a/b#10|T1', 'other']);
    const writes = m.writes;
    await s.prune(['nothing|']);
    await s.prune([]);
    expect(m.writes).toBe(writes);
  });
});
