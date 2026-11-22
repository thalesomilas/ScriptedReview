// v1.3 spec check (DD-36, DD-37): inbox grouping and the new-reply rule, written from the design text.
// No vscode import, no network. Fixtures are full objects that match core/types.ts.
import { describe, it, expect } from 'vitest';
import { buildInbox, isNewReply, linkKey, seenKey, type BuildInboxInput } from '../../src/core/inbox';
import type { LocalReviewInfo, PrLink, RemotePr, RemoteThreadSummary, InboxSnapshot, SeenMap } from '../../src/core/types';

const NOW = new Date('2026-11-22T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

const SERVER = 'https://github.com';
const link = (n: number): PrLink => ({ server: SERVER, owner: 'acme', repo: 'api', number: n });
const SHA_OLD = '1a2b3c4' + '0'.repeat(33);
const SHA_NEW = 'f00dfee' + '1'.repeat(33);

function thread(over: Partial<RemoteThreadSummary> = {}): RemoteThreadSummary {
  return {
    id: 'T1',
    isResolved: false,
    isOutdated: false,
    path: 'src/sync.ts',
    line: 40,
    viewerTookPart: true,
    newest: { author: 'bob', at: ago(2 * HOUR), byViewer: false },
    ...over,
  };
}

function remotePr(n: number, over: Partial<RemotePr> = {}): RemotePr {
  return {
    link: link(n),
    title: `PR ${n}`,
    url: `${SERVER}/acme/api/pull/${n}`,
    author: 'carol',
    isDraft: false,
    state: 'OPEN',
    headSha: SHA_NEW,
    baseRef: 'main',
    headRef: `feature-${n}`,
    updatedAt: ago(3 * HOUR),
    additions: 10,
    deletions: 2,
    reviewRequested: false,
    threads: [],
    threadsTruncated: false,
    ...over,
  };
}

function snapshot(over: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    viewer: 'me',
    fetchedAt: NOW.toISOString(),
    requested: [],
    reviewed: [],
    states: [],
    ...over,
  };
}

function local(over: Partial<LocalReviewInfo> = {}): LocalReviewInfo {
  return {
    recordId: 'rec-1',
    key: 'pr-42@1a2b3c4',
    file: 'd:/repo/.pr/pr-42@1a2b3c4/review.json',
    title: 'Fix token refresh',
    link: link(42),
    headSha: SHA_OLD,
    status: 'open',
    updatedAt: ago(DAY),
    judged: 1,
    total: 3,
    submissions: [],
    legacy: false,
    ...over,
  };
}

function build(over: Partial<BuildInboxInput> = {}): ReturnType<typeof buildInbox> {
  return buildInbox({ snapshot: snapshot(), local: [], seen: {}, now: NOW, ...over });
}

const allItems = (m: ReturnType<typeof buildInbox>) => [...m.needsReview, ...m.mine, ...m.archive];

describe('isNewReply (DD-37 new-reply rule)', () => {
  it('is new when unresolved, the viewer took part, the newest comment is by someone else and there is no seen time', () => {
    expect(isNewReply(thread(), undefined)).toBe(true);
  });

  it('is not new when the thread is resolved', () => {
    expect(isNewReply(thread({ isResolved: true }), undefined)).toBe(false);
  });

  it('is not new when the viewer did not take part', () => {
    expect(isNewReply(thread({ viewerTookPart: false }), undefined)).toBe(false);
  });

  it('is not new when the newest comment is the viewer\'s own', () => {
    expect(isNewReply(thread({ newest: { author: 'me', at: ago(HOUR), byViewer: true } }), undefined)).toBe(false);
  });

  it('is not new when there is no newest comment', () => {
    expect(isNewReply(thread({ newest: undefined }), undefined)).toBe(false);
  });

  it('is new when the newest comment is newer than the seen time', () => {
    const t = thread({ newest: { author: 'bob', at: ago(HOUR), byViewer: false } });
    expect(isNewReply(t, ago(2 * HOUR))).toBe(true);
  });

  it('is not new when the seen time is at or after the newest comment', () => {
    const t = thread({ newest: { author: 'bob', at: ago(HOUR), byViewer: false } });
    expect(isNewReply(t, ago(HOUR))).toBe(false);
    expect(isNewReply(t, ago(0))).toBe(false);
  });
});

describe('buildInbox grouping (DD-36)', () => {
  it('puts a PR that is in both the requested and reviewed lists once, in needsReview', () => {
    const pr = remotePr(57, { reviewRequested: true });
    const m = build({ snapshot: snapshot({ requested: [pr], reviewed: [pr] }) });
    expect(m.needsReview.map((i) => i.id)).toEqual([linkKey(link(57))]);
    expect(allItems(m)).toHaveLength(1);
  });

  it('keeps a re-requested PR in needsReview, not in mine, and says so in the description', () => {
    const pr = remotePr(42, {
      reviewRequested: true,
      myReview: { state: 'COMMENTED', commitSha: SHA_OLD, at: ago(DAY) },
    });
    const m = build({
      snapshot: snapshot({ requested: [pr], reviewed: [pr] }),
      local: [local({ status: 'completed', submissions: [{ event: 'COMMENT', url: 'u', at: ago(DAY) }] })],
    });
    expect(m.needsReview).toHaveLength(1);
    expect(m.mine).toHaveLength(0);
    expect(m.archive).toHaveLength(0);
    expect(m.needsReview[0].description).toContain('re-requested');
    expect(m.needsReview[0].description).toContain('1a2b3c4');
  });

  it('describes a requested PR as "author · age" (DD-36 order and the age format)', () => {
    const m = build({ snapshot: snapshot({ requested: [remotePr(61, { reviewRequested: true, updatedAt: ago(3 * HOUR) })] }) });
    expect(m.needsReview[0].description).toBe('carol · 3h');
  });

  it('puts an open PR with my local review in mine', () => {
    const m = build({
      snapshot: snapshot({ reviewed: [remotePr(42, { myReview: { state: 'COMMENTED', commitSha: SHA_OLD, at: ago(DAY) } })] }),
      local: [local()],
    });
    expect(m.mine.map((i) => i.link?.number)).toEqual([42]);
    expect(m.needsReview).toHaveLength(0);
  });

  it('puts a merged PR with a local review in archive, with the merged icon and age', () => {
    const merged = remotePr(42, { state: 'MERGED', mergedAt: ago(4 * DAY) });
    const m = build({
      snapshot: snapshot({ reviewed: [merged] }),
      local: [local({ status: 'completed' })],
    });
    expect(m.archive).toHaveLength(1);
    expect(m.mine).toHaveLength(0);
    expect(m.needsReview).toHaveLength(0);
    expect(m.archive[0].icon).toBe('merged');
    expect(m.archive[0].description.startsWith('merged 4d')).toBe(true);
  });

  it('takes the state of a local PR from states[] when it is in neither list, and archives a closed one', () => {
    const m = build({
      snapshot: snapshot({
        states: [{ link: link(42), state: 'CLOSED', headSha: SHA_OLD, closedAt: ago(14 * DAY) }],
      }),
      local: [local()],
    });
    expect(m.archive).toHaveLength(1);
    expect(m.archive[0].icon).toBe('closed');
    expect(m.archive[0].description.startsWith('closed 2w')).toBe(true);
  });

  it('does not list a merged PR that has no local review', () => {
    const merged = remotePr(42, { state: 'MERGED', mergedAt: ago(DAY) });
    const m = build({ snapshot: snapshot({ reviewed: [merged] }) });
    expect(allItems(m)).toHaveLength(0);
  });

  it('gives one item for several local records of the same PR, with the newest review first', () => {
    const older = local({ recordId: 'a', key: 'pr-42@1a2b3c4', headSha: SHA_OLD, updatedAt: ago(3 * DAY) });
    const newer = local({ recordId: 'b', key: 'pr-42@f00dfee', headSha: SHA_NEW, updatedAt: ago(HOUR) });
    const m = build({
      snapshot: snapshot({ reviewed: [remotePr(42, { myReview: { state: 'COMMENTED', commitSha: SHA_NEW, at: ago(HOUR) } })] }),
      local: [older, newer],
    });
    expect(allItems(m)).toHaveLength(1);
    expect(m.mine[0].reviews.map((r) => r.recordId)).toEqual(['b', 'a']);
  });

  it('archives a branch review whose branch is in mergedBranches and keeps it in mine otherwise', () => {
    const branch = local({ recordId: 'br', key: 'branch-feature-x', link: undefined, branch: 'feature/x', title: 'feature/x' });
    const archived = build({ local: [branch], mergedBranches: new Set(['branch:feature/x']) });
    expect(archived.archive.map((i) => i.id)).toEqual(['branch:feature/x']);
    expect(archived.mine).toHaveLength(0);

    const open = build({ local: [branch] });
    expect(open.mine.map((i) => i.id)).toEqual(['branch:feature/x']);
    expect(open.archive).toHaveLength(0);
  });

  it('shows a local review of an unknown remote state (not connected) in mine', () => {
    const m = build({ snapshot: undefined, local: [local()] });
    expect(m.mine).toHaveLength(1);
  });
});

describe('buildInbox ordering and counts (DD-37)', () => {
  it('sorts needsReview by updatedAt, newest first', () => {
    const older = remotePr(10, { reviewRequested: true, updatedAt: ago(2 * DAY) });
    const newer = remotePr(11, { reviewRequested: true, updatedAt: ago(HOUR) });
    const m = build({ snapshot: snapshot({ requested: [older, newer] }) });
    expect(m.needsReview.map((i) => i.link?.number)).toEqual([11, 10]);
  });

  it('puts mine items with new replies first, even when they were updated earlier', () => {
    const quiet = remotePr(20, { updatedAt: ago(HOUR), threads: [] });
    const chatty = remotePr(21, {
      updatedAt: ago(5 * DAY),
      threads: [thread({ id: 'T-new', newest: { author: 'bob', at: ago(HOUR), byViewer: false } })],
    });
    const m = build({
      snapshot: snapshot({ reviewed: [quiet, chatty] }),
      local: [local({ recordId: 'q', key: 'pr-20@x', link: link(20) }), local({ recordId: 'c', key: 'pr-21@x', link: link(21) })],
    });
    expect(m.mine.map((i) => i.link?.number)).toEqual([21, 20]);
  });

  it('counts a new reply per thread and marks the item', () => {
    const pr = remotePr(42, {
      myReview: { state: 'COMMENTED', commitSha: SHA_OLD, at: ago(DAY) },
      threads: [
        thread({ id: 'T-new' }),
        thread({ id: 'T-resolved', isResolved: true }),
        thread({ id: 'T-mine', newest: { author: 'me', at: ago(HOUR), byViewer: true } }),
      ],
    });
    const m = build({ snapshot: snapshot({ reviewed: [pr] }), local: [local()] });
    expect(m.mine[0].newReplies).toBe(1);
    expect(m.attention.replies).toBe(1);
  });

  it('does not count a thread as new when it was seen after the newest comment', () => {
    const t = thread({ id: 'T-seen', newest: { author: 'bob', at: ago(2 * HOUR), byViewer: false } });
    const seen: SeenMap = { [seenKey(link(42), 'T-seen')]: ago(HOUR) };
    const m = build({
      snapshot: snapshot({ reviewed: [remotePr(42, { threads: [t] })] }),
      local: [local()],
      seen,
    });
    expect(m.mine[0].newReplies).toBe(0);
    expect(m.attention.replies).toBe(0);
  });

  it('attention counts review requests without a local review and PRs with new replies', () => {
    const m = build({
      snapshot: snapshot({
        requested: [remotePr(57, { reviewRequested: true }), remotePr(58, { reviewRequested: true })],
        reviewed: [remotePr(42, { threads: [thread({ id: 'T-a' })] })],
      }),
      local: [local()],
    });
    // 57 and 58 have no local review; 42 has a local review and one new reply.
    expect(m.attention).toEqual({ requests: 2, replies: 1 });
  });

  it('does not count a request that already has a local review in the attention requests', () => {
    const pr = remotePr(42, { reviewRequested: true });
    const m = build({ snapshot: snapshot({ requested: [pr] }), local: [local()] });
    expect(m.attention.requests).toBe(0);
  });

  it('shows new commits in the description of a mine item', () => {
    const m = build({
      snapshot: snapshot({ reviewed: [remotePr(42, { myReview: { state: 'COMMENTED', commitSha: SHA_OLD, at: ago(DAY) } })] }),
      local: [local()],
      newCommits: new Map([['https://github.com|acme/api#42', 2]]),
    });
    expect(m.mine[0].description).toContain('2 new commits');
    expect(m.mine[0].newCommits).toBe(2);
  });
});
