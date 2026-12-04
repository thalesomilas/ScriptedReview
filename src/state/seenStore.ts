// v1.3 (DD-37): last-seen time per GitHub thread. Storage-agnostic (the UI passes globalState). No 'vscode' import.
import type { SeenMap } from '../core/types';

export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export const SEEN_KEY = 'scriptedreview.seen';
const MAX_ENTRIES = 5000;

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
};

export class SeenStore {
  constructor(private readonly store: KeyValueStore) {}

  all(): SeenMap { return this.store.get<Record<string, string>>(SEEN_KEY) ?? {}; }

  /** Sets key → at only if `at` is newer than the stored value. Drops the oldest entries above 5000. */
  async markSeen(entries: Array<{ key: string; at: string }>): Promise<void> {
    const map: Record<string, string> = { ...this.all() };
    let changed = false;
    for (const e of entries) {
      const prev = map[e.key];
      if (prev !== undefined && time(prev) >= time(e.at)) continue;
      map[e.key] = e.at;
      changed = true;
    }
    if (!changed) return;
    const keys = Object.keys(map);
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => time(map[a]) - time(map[b]));
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[k];
    }
    await this.store.update(SEEN_KEY, map);
  }

  /** Removes every entry whose key starts with one of the prefixes (a PrLinkKey + "|"). */
  async prune(prefixes: string[]): Promise<void> {
    if (prefixes.length === 0) return;
    const map: Record<string, string> = { ...this.all() };
    let changed = false;
    for (const k of Object.keys(map)) {
      if (prefixes.some((p) => k.startsWith(p))) { delete map[k]; changed = true; }
    }
    if (changed) await this.store.update(SEEN_KEY, map);
  }
}
