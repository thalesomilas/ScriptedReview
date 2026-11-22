import { describe, expect, it } from 'vitest';
import { ageText, buildInbox, isNewReply, linkKey, seenKey } from '../../src/core/inbox';
import type { InboxSnapshot, LocalReviewInfo, PrLink, RemotePr, RemoteThreadSummary } from '../../src/core/types';

const NOW = new Date('2026-11-22T12:00:00Z');
const SERVER = 'https://github.com';
const link = (n: number): PrLink => ({ server: SERVER, owner: 'acme', repo: 'widgets', number: n });
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 3600_000).toISOString();

function remote(n: number, over: Partial<RemotePr> = {}): RemotePr {
  return {
    link: link(n), title: `Title ${n}`, url: `https://github.com/acme/widgets/pull/${n}`, author: 'carol', isDraft: false, state: 'OPEN',
    headSha: `head${n}`.padEnd(40, '0'), baseRef: 'main', headRef: `feat/${n}`, updatedAt: hoursAgo(3), additions: 1, deletions: 1,
    reviewRequested: false, threads: [], threadsTruncated: false, ...over,
  };
}

function local(n: number | undefined, over: Partial<LocalReviewInfo> = {}): LocalReviewInfo {
  return {
    recordId: `rec-${n ?? 'b'}`, key: n ? `pr-${n}@1a2b3c4` : 'feature-x@1a2b3c4', file: '/x/review.json', title: n ? `Walk ${n}` : 'Walk branch',
    link: n ? link(n) : undefined, headSha: '1a2b3c4'.padEnd(40, 'e'), status: 'completed', updatedAt: hoursAgo(30), judged: 3, total: 3,
    submissions: [], legacy: false, ...over,
  };
}

function snap(over: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return { viewer: 'me', fetchedAt: NOW.toISOString(), requested: [], reviewed: [], states: [], ...over };
}

const thread = (over: Partial<RemoteThreadSummary> = {}): RemoteThreadSummary => ({
  id: 'T1', isResolved: false, isOutdated: false, path: 'a.ts', line: 1, viewerTookPart: true,
  newest: { author: 'bob', at: '2026-11-22T10:00:00Z', byViewer: false }, ...over,
});

const build = (input: Partial<Parameters<typeof buildInbox>[0]>) => buildInbox({ local: [], seen: {}, now: NOW, ...input });

describe('keys', () => {
  it('lower-cases owner and repo and trims the server slash', () => {
    expect(linkKey({ server: 'https://GitHub.com/', owner: 'Acme', repo: 'Widgets', number: 4 })).toBe('https://github.com|acme/widgets#4');
    expect(seenKey(link(4), 'T9')).toBe('https://github.com|acme/widgets#4|T9');
  });
});

describe('isNewReply (DD-37)', () => {
  it('is new when unresolved, the viewer took part, someone else wrote last and it is newer than seen', () => {
    expect(isNewReply(thread(), undefined)).toBe(true);
    expect(isNewReply(thread(), '2026-11-22T09:00:00Z')).toBe(true);
    expect(isNewReply(thread(), '2026-11-22T10:00:00Z')).toBe(false);
    expect(isNewReply(thread(), '2026-11-23T10:00:00Z')).toBe(false);
  });

  it('is not new when resolved, the viewer did not take part, or the viewer wrote last', () => {
    expect(isNewReply(thread({ isResolved: true }), undefined)).toBe(false);
    expect(isNewReply(thread({ viewerTookPart: false }), undefined)).toBe(false);
    expect(isNewReply(thread({ newest: { author: 'me', at: '2026-11-22T10:00:00Z', byViewer: true } }), undefined)).toBe(false);
    expect(isNewReply(thread({ newest: undefined }), undefined)).toBe(false);
  });
});

describe('ageText', () => {
  it('uses m, h, d, w, mo', () => {
    expect(ageText(hoursAgo(0), NOW)).toBe('now');
    expect(ageText(new Date(NOW.getTime() - 5 * 60_000).toISOString(), NOW)).toBe('5m');
    expect(ageText(hoursAgo(3), NOW)).toBe('3h');
    expect(ageText(hoursAgo(48), NOW)).toBe('2d');
    expect(ageText(hoursAgo(24 * 28), NOW)).toBe('4w');
    expect(ageText(hoursAgo(24 * 90), NOW)).toBe('3mo');
    expect(ageText(undefined, NOW)).toBe('');
  });
});

describe('buildInbox grouping', () => {
  it('puts a requested PR in needsReview with author and age', () => {
    const m = build({ snapshot: snap({ requested: [remote(57, { reviewRequested: true, updatedAt: hoursAgo(3) })] }) });
    expect(m.needsReview).toHaveLength(1);
    const it = m.needsReview[0];
    expect(it).toMatchObject({ id: 'https://github.com|acme/widgets#57', group: 'needsReview', label: '#57 Title 57', description: 'carol · 3h', icon: 'pr', newReplies: 0 });
    expect(m.attention).toEqual({ requests: 1, replies: 0 });
  });

  it('uses the draft icon and shows local progress', () => {
    const m = build({
      snapshot: snap({ requested: [remote(61, { reviewRequested: true, isDraft: true, author: 'dependabot', updatedAt: hoursAgo(24) })] }),
      local: [local(61, { status: 'open', judged: 1, total: 3 })],
    });
    expect(m.needsReview[0]).toMatchObject({ icon: 'pr-draft', description: 'dependabot · 1d · in progress 1/3' });
    expect(m.attention.requests).toBe(0); // a local review exists
  });

  it('describes a re-request with the earlier review', () => {
    const m = build({
      snapshot: snap({ requested: [remote(42, { reviewRequested: true, myReview: { state: 'CHANGES_REQUESTED', at: hoursAgo(50), commitSha: '1a2b3c4dddddddd' } })] }),
      local: [local(42)],
    });
    expect(m.needsReview[0].description).toBe('carol · 3h · re-requested (you reviewed @1a2b3c4)');
  });

  it('lists each PR once even when it is in both lists and has several local reviews', () => {
    const m = build({
      snapshot: snap({
        requested: [remote(57, { reviewRequested: true })],
        reviewed: [remote(57), remote(42, { myReview: { state: 'APPROVED', at: hoursAgo(5) } })],
      }),
      local: [local(57), local(42), local(42, { recordId: 'rec-42b', key: 'pr-42@2b3c4d5', headSha: 'f'.repeat(40), updatedAt: hoursAgo(2) })],
    });
    const all = [...m.needsReview, ...m.mine, ...m.archive];
    expect(all.map((i) => i.id).sort()).toEqual(['https://github.com|acme/widgets#42', 'https://github.com|acme/widgets#57']);
    expect(m.needsReview.map((i) => i.link?.number)).toEqual([57]);
    const mine = m.mine[0];
    expect(mine.reviews.map((r) => r.recordId)).toEqual(['rec-42b', 'rec-42']); // newest first
  });

  it('shows my reviews with the GitHub state and new commits', () => {
    const base = { snapshot: snap({ reviewed: [remote(42, { headSha: '9'.repeat(40), myReview: { state: 'CHANGES_REQUESTED', at: hoursAgo(50) } })] }), local: [local(42)] };
    expect(build({ ...base, newCommits: new Map([[linkKey(link(42)), 2]]) }).mine[0].description).toBe('changes requested · 2 new commits');
    expect(build({ ...base, newCommits: new Map([[linkKey(link(42)), 1]]) }).mine[0]).toMatchObject({ description: 'changes requested · 1 new commit', newCommits: 1 });
    expect(build(base).mine[0].description).toBe('changes requested · new commits'); // heads differ, count unknown
    const same = build({ snapshot: snap({ reviewed: [remote(42, { headSha: local(42).headSha, myReview: { state: 'APPROVED', at: hoursAgo(1) } })] }), local: [local(42)] });
    expect(same.mine[0].description).toBe('approved');
  });

  it('local in-progress wins over the remote state', () => {
    const m = build({
      snapshot: snap({ reviewed: [remote(42, { headSha: local(42).headSha, myReview: { state: 'COMMENTED', at: hoursAgo(5) } })] }),
      local: [local(42, { status: 'open', judged: 3, total: 6 })],
    });
    expect(m.mine[0].description).toBe('in progress 3/6');
  });

  it('describes completed, commented and last-submission states', () => {
    const r = (over: Partial<RemotePr>) => remote(7, { headSha: local(7).headSha, ...over });
    expect(build({ local: [local(7)] }).mine[0].description).toBe('completed');
    expect(build({ snapshot: snap({ reviewed: [r({ myReview: { state: 'COMMENTED', at: hoursAgo(1) } })] }), local: [local(7)] }).mine[0].description).toBe('commented');
    const sub = local(7, { submissions: [{ event: 'APPROVE', url: 'u', at: 'x' }] });
    expect(build({ local: [sub] }).mine[0].description).toBe('approved');
    expect(build({ local: [local(7, { status: 'open', judged: 0, total: 0 })] }).mine[0].description).toBe('in progress');
  });

  it('keeps local GitHub reviews without remote data in mine', () => {
    const m = build({ local: [local(42)] });
    expect(m.mine.map((i) => i.link?.number)).toEqual([42]);
    expect(m.mine[0].label).toBe('#42 Walk 42');
    expect(m.mine[0].remote).toBeUndefined();
  });

  it('archives merged and closed PRs that have a local review, from states or lists', () => {
    const m = build({
      snapshot: snap({
        reviewed: [remote(50, { state: 'CLOSED', closedAt: hoursAgo(24 * 14), myReview: { state: 'APPROVED', at: hoursAgo(24 * 20) } })],
        states: [{ link: link(30), state: 'MERGED', headSha: 'x', mergedAt: hoursAgo(24 * 4) }],
      }),
      local: [local(30), local(50)],
    });
    expect(m.archive.map((i) => [i.link?.number, i.description, i.icon])).toEqual([
      [30, 'merged 4d · completed', 'merged'],
      [50, 'closed 2w · approved', 'closed'],
    ]);
    expect(m.mine).toEqual([]);
  });

  it('ignores merged PRs without a local review', () => {
    const m = build({ snapshot: snap({ states: [{ link: link(30), state: 'MERGED', headSha: 'x' }] }) });
    expect(m.archive).toEqual([]);
  });

  it('puts a PR with only a GitHub thread of mine in mine, but not a stranger PR', () => {
    const m = build({ snapshot: snap({ reviewed: [remote(9, { threads: [thread()] })] }) });
    expect(m.mine.map((i) => i.link?.number)).toEqual([9]);
    expect(build({ snapshot: snap({ reviewed: [remote(9, { threads: [thread({ viewerTookPart: false })] })] }) }).mine).toEqual([]);
  });

  it('handles branch reviews, merged branches and several records of one branch', () => {
    const b1 = local(undefined, { branch: 'feature-x', title: 'Walk one' });
    const b2 = local(undefined, { recordId: 'rec-b2', key: 'feature-x@9', branch: 'feature-x', updatedAt: hoursAgo(1) });
    const m = build({ local: [b1, b2, local(undefined, { recordId: 'rec-o', key: 'old@1', branch: 'old', status: 'open', judged: 3, total: 6 })], mergedBranches: new Set(['branch:old']) });
    expect(m.mine.map((i) => [i.id, i.label, i.icon, i.description])).toEqual([['branch:feature-x', 'feature-x', 'branch', 'completed']]);
    expect(m.mine[0].reviews).toHaveLength(2);
    expect(m.archive.map((i) => [i.id, i.description])).toEqual([['branch:old', 'merged · in progress 3/6']]);
  });

  it('counts new replies per PR and shows them in attention', () => {
    const t1 = thread({ id: 'A' });
    const t2 = thread({ id: 'B' });
    const input = { snapshot: snap({ reviewed: [remote(42, { threads: [t1, t2, thread({ id: 'C', isResolved: true })] })] }), local: [local(42)] };
    const m = build({ ...input, seen: { [seenKey(link(42), 'A')]: '2026-11-22T11:00:00Z' } });
    expect(m.mine[0].newReplies).toBe(1);
    expect(m.attention).toEqual({ requests: 0, replies: 1 });
    expect(m.mine[0].tooltip).toContain('3 threads · 2 open · 1 new reply');
    expect(build({ ...input, seen: { [seenKey(link(42), 'A')]: '2026-11-22T11:00:00Z', [seenKey(link(42), 'B')]: '2026-11-22T11:00:00Z' } }).attention.replies).toBe(0);
  });

  it('sorts needsReview by update time, mine with new replies first, archive by merge time', () => {
    const m = build({
      snapshot: snap({
        requested: [remote(1, { reviewRequested: true, updatedAt: hoursAgo(10) }), remote(2, { reviewRequested: true, updatedAt: hoursAgo(1) })],
        reviewed: [remote(3, { updatedAt: hoursAgo(5) }), remote(4, { updatedAt: hoursAgo(20), threads: [thread()] }), remote(5, { updatedAt: hoursAgo(2) })],
        states: [{ link: link(6), state: 'MERGED', headSha: 'x', mergedAt: hoursAgo(100) }, { link: link(7), state: 'CLOSED', headSha: 'x', closedAt: hoursAgo(50) }],
      }),
      local: [local(3), local(4), local(5), local(6), local(7)],
    });
    expect(m.needsReview.map((i) => i.link?.number)).toEqual([2, 1]);
    expect(m.mine.map((i) => i.link?.number)).toEqual([4, 5, 3]);
    expect(m.archive.map((i) => i.link?.number)).toEqual([7, 6]);
  });

  it('is empty and safe with nothing', () => {
    expect(build({})).toEqual({ needsReview: [], mine: [], archive: [], attention: { requests: 0, replies: 0 } });
  });

  it('writes a markdown tooltip with author, branches and my reviews', () => {
    const m = build({ snapshot: snap({ reviewed: [remote(42, { myReview: { state: 'APPROVED', at: hoursAgo(5) } })] }), local: [local(42)] });
    const t = m.mine[0].tooltip;
    expect(t).toContain('**#42 Title 42**');
    expect(t).toContain('carol · updated 3h ago');
    expect(t).toContain('main ← feat/42');
    expect(t).toContain('Your review @1a2b3c4 · completed');
  });
});
