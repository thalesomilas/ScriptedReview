// v1.3 spec check (DD-38, DD-39): thread placement at the pinned head, posted-item matching, and the thread event.
// Written from the design text. No vscode import, no network.
import { describe, it, expect } from 'vitest';
import { matchPosted, placeThreads, postedIds, threadEventComments, type PostableItem } from '../../src/core/conversation';
import type { PrLink, PrThreads, RemoteComment, RemoteThread, ReviewRecord, Note, Tour } from '../../src/core/types';

const PINNED = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const OLD_HEAD = 'c'.repeat(40);
const link: PrLink = { server: 'https://github.com', owner: 'acme', repo: 'api', number: 42 };
const NOW_ISO = '2026-11-22T12:00:00.000Z';

function comment(over: Partial<RemoteComment> = {}): RemoteComment {
  return {
    id: 'PRRC_1',
    databaseId: 1001,
    author: 'bob',
    byViewer: false,
    body: 'Why three retries?',
    createdAt: '2026-11-22T10:00:00.000Z',
    url: 'https://github.com/acme/api/pull/42#discussion_r1001',
    ...over,
  };
}

function thread(over: Partial<RemoteThread> = {}): RemoteThread {
  return {
    id: 'T1',
    path: 'src/sync.ts',
    line: 40,
    side: 'head',
    isResolved: false,
    isOutdated: false,
    comments: [comment()],
    url: 'https://github.com/acme/api/pull/42#discussion_r1001',
    ...over,
  };
}

function threads(headSha: string, list: RemoteThread[]): PrThreads {
  return { headSha, viewer: 'me', threads: list, truncated: false };
}

const place = (t: PrThreads, posted = new Map<string, number>(), seen: Record<string, string> = {}) =>
  placeThreads({ threads: t, pinnedHead: PINNED, link, seen, posted });

describe('placeThreads (DD-39 placement at the pinned head)', () => {
  it('places at the line when GitHub\'s head equals the pinned head', () => {
    const [p] = place(threads(PINNED, [thread({ line: 12 })]));
    expect(p.placement).toEqual({ kind: 'line', side: 'head', line: 12 });
  });

  it('uses originalLine when the thread\'s original commit is the pinned head and the line moved away', () => {
    const [p] = place(threads(NEW_HEAD, [thread({ line: undefined, originalLine: 7, originalCommit: PINNED, isOutdated: true })]));
    expect(p.placement).toEqual({ kind: 'line', side: 'head', line: 7 });
  });

  it('is outdated when neither the head nor the original commit is the pinned head', () => {
    const [p] = place(threads(NEW_HEAD, [thread({ line: undefined, originalLine: 7, originalCommit: OLD_HEAD, isOutdated: true })]));
    expect(p.placement).toEqual({ kind: 'outdated' });
  });

  it('keeps the side of the thread for a line placement', () => {
    const [p] = place(threads(PINNED, [thread({ side: 'base', line: 3 })]));
    expect(p.placement).toEqual({ kind: 'line', side: 'base', line: 3 });
  });

  it('marks postedFrom when the first comment is a posted item', () => {
    const posted = new Map([['s3', 555]]);
    const [p] = place(threads(PINNED, [thread({ comments: [comment({ databaseId: 555 })] })]), posted);
    expect(p.postedFrom).toBe('s3');
  });

  it('leaves postedFrom undefined for a thread that was not posted from this record', () => {
    const posted = new Map([['s3', 555]]);
    const [p] = place(threads(PINNED, [thread()]), posted);
    expect(p.postedFrom).toBeUndefined();
  });

  it('sets isNew by the DD-37 rule on the full thread', () => {
    const t = thread({
      comments: [
        comment({ id: 'PRRC_me', databaseId: 1, author: 'me', byViewer: true, body: 'Please check this', createdAt: '2026-11-22T09:00:00.000Z' }),
        comment({ id: 'PRRC_bob', databaseId: 2, author: 'bob', byViewer: false, body: 'Fixed', createdAt: '2026-11-22T11:00:00.000Z' }),
      ],
    });
    const [fresh] = place(threads(PINNED, [t]));
    expect(fresh.isNew).toBe(true);

    const [seenLater] = place(threads(PINNED, [t]), new Map(), { [`https://github.com|acme/api#42|T1`]: '2026-11-22T11:30:00.000Z' });
    expect(seenLater.isNew).toBe(false);
  });

  it('is not new when the viewer did not take part', () => {
    const [p] = place(threads(PINNED, [thread({ comments: [comment({ author: 'dan' }), comment({ id: 'x', databaseId: 2, author: 'bob' })] })]));
    expect(p.isNew).toBe(false);
  });

  it('lists unresolved threads first (new first), then resolved ones, then by path and line', () => {
    const resolved = thread({ id: 'R', path: 'a.ts', line: 1, isResolved: true });
    const plain = thread({ id: 'P', path: 'a.ts', line: 9 });
    const fresh = thread({
      id: 'N',
      path: 'z.ts',
      line: 5,
      comments: [
        comment({ id: 'me', databaseId: 7, author: 'me', byViewer: true }),
        comment({ id: 'bob', databaseId: 8, author: 'bob', createdAt: '2026-11-22T11:00:00.000Z' }),
      ],
    });
    const out = place(threads(PINNED, [resolved, plain, fresh]));
    expect(out.map((p) => p.thread.id)).toEqual(['N', 'P', 'R']);
  });
});

describe('postedIds (DD-38)', () => {
  it('maps step and note ids to the GitHub comment ids of the posted items only', () => {
    const rec = {
      tour: {
        steps: [
          { id: 's1', posted: { commentId: 11, url: 'u1' } },
          { id: 's2' },
        ],
      } as unknown as Tour,
      notes: [{ id: 'n1', posted: { commentId: 22, url: 'u2' } } as Note, { id: 'n2' } as Note],
    };
    expect(postedIds(rec)).toEqual(new Map([['s1', 11], ['n1', 22]]));
  });

  it('works for a record without a walk (DD-35)', () => {
    const rec = { notes: [{ id: 'n1', posted: { commentId: 5, url: 'u' } } as Note] } as Pick<ReviewRecord, 'tour' | 'notes'>;
    expect(postedIds(rec)).toEqual(new Map([['n1', 5]]));
  });
});

describe('matchPosted (DD-38 read-back matching)', () => {
  const item = (over: Partial<PostableItem> = {}): PostableItem => ({
    id: 's1', path: 'src/sync.ts', line: 40, side: 'RIGHT', body: '**major · bug** — Null check\nThe parser returns null.', ...over,
  });
  const c = (over: Partial<{ id: number; path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string }> = {}) => ({
    id: 901, path: 'src/sync.ts', line: 40, side: 'RIGHT' as const, body: '**major · bug** — Null check\nThe parser returns null.', ...over,
  });

  it('matches an item to the comment with the same path, line, side and body', () => {
    const m = matchPosted([item()], [c()]);
    expect(m.get('s1')?.id).toBe(901);
    expect(m.size).toBe(1);
  });

  it('ignores whitespace differences in the body', () => {
    const m = matchPosted([item({ body: 'Null   check\n\n  parser returns null.' })], [c({ body: 'Null check parser returns null.' })]);
    expect(m.get('s1')?.id).toBe(901);
  });

  it('does not match a different line, path or side', () => {
    expect(matchPosted([item()], [c({ line: 41 })]).size).toBe(0);
    expect(matchPosted([item()], [c({ path: 'other.ts' })]).size).toBe(0);
    expect(matchPosted([item()], [c({ side: 'LEFT' })]).size).toBe(0);
  });

  it('does not match a different body', () => {
    expect(matchPosted([item()], [c({ body: 'Something else entirely' })]).size).toBe(0);
  });

  it('lets each comment match at most one item', () => {
    const m = matchPosted([item({ id: 's1' }), item({ id: 's2' })], [c()]);
    expect(m.size).toBe(1);
  });
});

describe('threadEventComments (DD-39 thread event)', () => {
  it('labels the viewer as "you", keeps the newest six and caps each body at 400 characters', () => {
    const many: RemoteComment[] = Array.from({ length: 8 }, (_, i) =>
      comment({
        id: `C${i}`,
        databaseId: i,
        author: i === 7 ? 'me' : `user${i}`,
        byViewer: i === 7,
        body: i === 7 ? 'y'.repeat(900) : `reply ${i}`,
        createdAt: `2026-11-22T10:0${i}:00.000Z`,
      }),
    );
    const out = threadEventComments(thread({ comments: many }));
    expect(out).toHaveLength(6);
    expect(out.map((c) => c.body.slice(0, 7))).toEqual(['reply 2', 'reply 3', 'reply 4', 'reply 5', 'reply 6', 'yyyyyyy']);
    expect(out[5].author).toBe('you');
    expect(out[5].body.length).toBeLessThanOrEqual(400);
    expect(out[5].body.length).toBeGreaterThan(300);
  });
});
