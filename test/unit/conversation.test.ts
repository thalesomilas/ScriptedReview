import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchPosted, placeThreads, postedIds, threadEventComments, type PostableItem } from '../../src/core/conversation';
import { seenKey } from '../../src/core/inbox';
import { suggestOutcome } from '../../src/core/outcome';
import { parsePrThreads } from '../../src/host/githubQueries';
import type { PrLink, PrThreads, RemoteComment, RemoteThread, Step } from '../../src/core/types';

const link: PrLink = { server: 'https://github.com', owner: 'acme', repo: 'widgets', number: 42 };
const HEAD = '42cccccccccccccccccccccccccccccccccccccc';
const fixture = (): PrThreads => parsePrThreads(JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'github', 'threads.json'), 'utf8')));

const comment = (id: number, over: Partial<RemoteComment> = {}): RemoteComment => ({
  id: `C${id}`, databaseId: id, author: 'bob', byViewer: false, body: `body ${id}`, createdAt: `2026-11-22T0${id % 10}:00:00Z`, url: `u${id}`, ...over,
});
const thread = (id: string, over: Partial<RemoteThread> = {}): RemoteThread => ({
  id, path: 'a.ts', side: 'head', isResolved: false, isOutdated: false, comments: [comment(1, { byViewer: true }), comment(2)], url: 'u', ...over,
});
const place = (threads: PrThreads, over: Partial<Parameters<typeof placeThreads>[0]> = {}) =>
  placeThreads({ threads, pinnedHead: HEAD, link, seen: {}, posted: new Map(), ...over });

describe('placeThreads (DD-39)', () => {
  it('places at line when GitHub head equals the pinned head', () => {
    const [t1] = place(fixture());
    expect(t1.thread.id).toBe('T1');
    expect(t1.placement).toEqual({ kind: 'line', side: 'head', line: 88 });
  });

  it('places at originalLine when the original commit is the pinned head', () => {
    const data: PrThreads = { headSha: 'newhead', viewer: 'me', truncated: false, threads: [thread('A', { line: undefined, originalLine: 10, originalStartLine: 8, originalCommit: HEAD, isOutdated: true })] };
    expect(place(data)[0].placement).toEqual({ kind: 'line', side: 'head', line: 8, endLine: 10 });
  });

  it('marks everything else outdated', () => {
    const data: PrThreads = { headSha: 'newhead', viewer: 'me', truncated: false, threads: [
      thread('A', { line: 5, originalCommit: 'older' }), thread('B', { line: undefined, originalLine: 3, originalCommit: 'older' }), thread('C', { line: undefined, originalCommit: HEAD }),
    ] };
    expect(place(data).map((p) => p.placement.kind)).toEqual(['outdated', 'outdated', 'outdated']);
    // the fixture's second thread is outdated at the pinned head too
    expect(place(fixture())[1].placement).toEqual({ kind: 'outdated' });
  });

  it('keeps ranges and the base side', () => {
    const data: PrThreads = { headSha: HEAD, viewer: 'me', truncated: false, threads: [thread('A', { line: 12, startLine: 10, side: 'base' })] };
    expect(place(data)[0].placement).toEqual({ kind: 'line', side: 'base', line: 10, endLine: 12 });
  });

  it('marks new threads from the seen map and orders: unresolved first, new first, then path and line', () => {
    const data: PrThreads = { headSha: HEAD, viewer: 'me', truncated: false, threads: [
      thread('R', { isResolved: true, line: 1 }),
      thread('B', { path: 'b.ts', line: 5 }),
      thread('A2', { path: 'a.ts', line: 9 }),
      thread('A1', { path: 'a.ts', line: 2 }),
      thread('N', { path: 'z.ts', line: 1, comments: [comment(1, { byViewer: true }), comment(8)] }),
    ] };
    const seen = Object.fromEntries(['B', 'A2', 'A1', 'R'].map((id) => [seenKey(link, id), '2030-01-01T00:00:00Z']));
    const out = place(data, { seen });
    expect(out.map((p) => p.thread.id)).toEqual(['N', 'A1', 'A2', 'B', 'R']);
    expect(out.map((p) => p.isNew)).toEqual([true, false, false, false, false]);
  });

  it('is not new when the viewer is not in the thread, wrote last, or it is resolved', () => {
    const none = thread('X', { comments: [comment(1), comment(2)] });
    const mine = thread('Y', { comments: [comment(1), comment(2, { byViewer: true })] });
    const done = thread('Z', { isResolved: true });
    expect(place({ headSha: HEAD, viewer: 'me', truncated: false, threads: [none, mine, done] }).some((p) => p.isNew)).toBe(false);
  });

  it('records which posted step or note a thread came from', () => {
    const out = place(fixture(), { posted: new Map([['s3', 1001], ['n1', 777]]) });
    expect(out.find((p) => p.thread.id === 'T1')?.postedFrom).toBe('s3');
    expect(out.find((p) => p.thread.id === 'T2')?.postedFrom).toBeUndefined();
  });
});

describe('postedIds and threadEventComments', () => {
  it('collects posted steps and notes', () => {
    const tour = { steps: [{ id: 's1', posted: { commentId: 5, url: 'u' } }, { id: 's2' }] } as unknown as Parameters<typeof postedIds>[0]['tour'];
    const notes = [{ id: 'n1', posted: { commentId: 6, url: 'u' } }, { id: 'n2' }] as unknown as Parameters<typeof postedIds>[0]['notes'];
    expect([...postedIds({ tour, notes })]).toEqual([['s1', 5], ['n1', 6]]);
    expect(postedIds({ tour: undefined, notes: [] }).size).toBe(0);
  });

  it('takes the newest six comments, labels the viewer "you" and caps text at 400 characters', () => {
    const t = thread('A', { comments: Array.from({ length: 8 }, (_, i) => comment(i + 1, { byViewer: i === 7, body: i === 5 ? 'x'.repeat(900) : `b${i + 1}` })) });
    const out = threadEventComments(t);
    expect(out).toHaveLength(6);
    expect(out[0]).toEqual({ author: 'bob', body: 'b3' });
    expect(out[3].body).toHaveLength(400);
    expect(out[5]).toEqual({ author: 'you', body: 'b8' });
  });
});

describe('matchPosted (DD-38)', () => {
  const item = (id: string, line: number, body: string, over: Partial<PostableItem> = {}): PostableItem => ({ id, path: 'a.ts', line, side: 'RIGHT', body, ...over });
  const c = (id: number, line: number, body: string, over: Record<string, unknown> = {}) => ({ id, path: 'a.ts', line, side: 'RIGHT' as const, body, ...over });

  it('matches by path, line, side and normalised body', () => {
    const m = matchPosted([item('s1', 3, 'Hello\n  world'), item('n1', 9, 'Other')], [c(11, 9, 'Other'), c(10, 3, 'Hello world ')]);
    expect(m.get('s1')?.id).toBe(10);
    expect(m.get('n1')?.id).toBe(11);
  });

  it('does not match a different line, side, path or body', () => {
    const m = matchPosted([item('a', 3, 'x'), item('b', 3, 'x', { side: 'LEFT' }), item('c', 3, 'x', { path: 'b.ts' }), item('d', 3, 'y')], [c(1, 4, 'x'), c(2, 3, 'x', { side: 'RIGHT' })]);
    expect([...m.keys()]).toEqual(['a']);
  });

  it('uses each comment at most once', () => {
    const m = matchPosted([item('a', 3, 'same'), item('b', 3, 'same')], [c(1, 3, 'same')]);
    expect([...m.entries()].map(([k, v]) => [k, v.id])).toEqual([['a', 1]]);
    const two = matchPosted([item('a', 3, 'same'), item('b', 3, 'same')], [c(1, 3, 'same'), c(2, 3, 'same')]);
    expect([...two.entries()].map(([k, v]) => [k, v.id])).toEqual([['a', 1], ['b', 2]]);
  });
});

describe('suggestOutcome (DD-38)', () => {
  const step = (id: string, over: Partial<Step>): Step => ({
    id, kind: 'issue', title: 't', body: 'b', sectionIndex: 0, verdict: 'pending', thread: [], visited: false, severity: 'minor', ...over,
  });
  const rec = (steps: Step[], notes: unknown[] = []) => ({ tour: { steps } as never, notes: notes as never });

  it('suggests Request changes for a postable accepted or modified blocker or major', () => {
    expect(suggestOutcome(rec([step('s1', { verdict: 'accepted', severity: 'blocker' })]), new Set(['s1']))).toBe('REQUEST_CHANGES');
    expect(suggestOutcome(rec([step('s1', { verdict: 'modified', severity: 'major' })]), new Set(['s1']))).toBe('REQUEST_CHANGES');
  });

  it('ignores blockers that are rejected, not postable or already posted', () => {
    expect(suggestOutcome(rec([step('s1', { verdict: 'rejected', severity: 'blocker' })]), new Set())).toBe('APPROVE');
    expect(suggestOutcome(rec([step('s1', { verdict: 'accepted', severity: 'blocker', posted: { commentId: 1, url: 'u' } })]), new Set())).toBe('APPROVE');
    expect(suggestOutcome(rec([step('s1', { verdict: 'accepted', severity: 'blocker' })]), new Set())).toBe('APPROVE');
  });

  it('suggests Approve when nothing is posted and nothing is open', () => {
    expect(suggestOutcome(rec([]), new Set())).toBe('APPROVE');
    expect(suggestOutcome({ tour: undefined, notes: [] }, new Set())).toBe('APPROVE');
    expect(suggestOutcome(rec([step('s1', { verdict: 'skipped' })]), new Set())).toBe('APPROVE');
  });

  it('suggests Comment for minor findings, notes, or open findings', () => {
    expect(suggestOutcome(rec([step('s1', { verdict: 'accepted', severity: 'minor' })]), new Set(['s1']))).toBe('COMMENT');
    expect(suggestOutcome({ tour: undefined, notes: [{ id: 'n1' }] as never }, new Set(['n1']))).toBe('COMMENT');
    expect(suggestOutcome(rec([step('s1', { verdict: 'pending' })]), new Set())).toBe('COMMENT');
    expect(suggestOutcome(rec([step('q', { kind: 'question', verdict: 'pending' })]), new Set())).toBe('COMMENT');
    expect(suggestOutcome(rec([step('q', { kind: 'question', verdict: 'pending', answer: 'ok' })]), new Set())).toBe('APPROVE');
  });
});
