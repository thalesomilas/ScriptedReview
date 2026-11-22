import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitHubClient, endpointFor, type FetchFn } from '../../src/host/githubApi';
import {
  fetchInbox, fetchPrThreads, fetchViewer, inboxQuery, parseInbox, parsePrThreads, prThreadsQuery, sanitizeSearchText, searchPrs,
} from '../../src/host/githubQueries';
import type { PrLink } from '../../src/core/types';

const fixture = (name: string): unknown => JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'github', name), 'utf8'));
const SERVER = 'https://github.com';
const NOW = new Date('2026-11-22T10:00:00Z');
const link = (n: number, repo = 'widgets'): PrLink => ({ server: SERVER, owner: 'acme', repo, number: n });

function clientFor(body: unknown, calls: Array<{ url: string; body: string }> = []): GitHubClient {
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, body: init.body ?? '' });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return new GitHubClient({ endpoint: endpointFor(SERVER), token: 't', fetch });
}

describe('inboxQuery', () => {
  it('has the aliases, variables and fields of DD-37', () => {
    const q = inboxQuery({ repos: ['acme/widgets', 'acme/gadgets'], localPrs: [link(30), link(42), link(7, 'gadgets')] });
    expect(q.query).toContain('viewer { login }');
    expect(q.query).toMatch(/requested: search\(type: ISSUE, first: 50, query: \$requestedQ\)/);
    expect(q.query).toMatch(/reviewed: search\(type: ISSUE, first: 50, query: \$reviewedQ\)/);
    expect(q.query).toContain('r0: repository(owner: "acme", name: "widgets") { p30: pullRequest(number: 30)');
    expect(q.query).toContain('r1: repository(owner: "acme", name: "gadgets") { p7: pullRequest(number: 7)');
    expect(q.query).toContain('rateLimit { remaining limit resetAt }');
    for (const f of ['headRefOid', 'baseRefName', 'headRefName', 'latestReviews(first: 20)', 'reviewThreads(first: 100)', 'recent: comments(last: 5)', 'viewerDidAuthor', 'additions', 'deletions']) {
      expect(q.query).toContain(f);
    }
    expect(q.variables.requestedQ).toBe('is:open is:pr archived:false review-requested:@me repo:acme/widgets repo:acme/gadgets');
    expect(q.variables.reviewedQ).toBe('is:open is:pr archived:false reviewed-by:@me repo:acme/widgets repo:acme/gadgets');
  });

  it('adds no search parts without repositories', () => {
    const q = inboxQuery({ repos: [], localPrs: [] });
    expect(q.query).not.toContain('search(');
    expect(q.variables).toEqual({});
  });

  it('validates repository names before they reach a query', () => {
    const q = inboxQuery({ repos: ['acme/widgets', 'bad name/x', 'a/b"c', 'x/y\\z', 'a/b/c', 'ok/fine.repo-1_'], localPrs: [{ server: SERVER, owner: 'a"b', repo: 'c', number: 1 }, { server: SERVER, owner: 'acme', repo: 'x', number: 1.5 }, link(9)] });
    expect(q.variables.requestedQ).toBe('is:open is:pr archived:false review-requested:@me repo:acme/widgets repo:ok/fine.repo-1_');
    expect(q.query).not.toContain('a"b');
    expect(q.query).not.toContain('1.5');
    expect(q.query).toContain('p9:');
  });

  it('sends at most 50 local PRs and splits long repository lists under the search length limit', () => {
    const many = Array.from({ length: 80 }, (_, i) => link(i + 1));
    expect((inboxQuery({ repos: [], localPrs: many }).query.match(/pullRequest\(number/g) ?? []).length).toBe(50);
    const repos = Array.from({ length: 30 }, (_, i) => `acme/repository-number-${i}`);
    const q = inboxQuery({ repos, localPrs: [] });
    const searches = Object.entries(q.variables).filter(([k]) => k.startsWith('requested'));
    expect(searches.length).toBeGreaterThan(1);
    for (const [, v] of searches) expect((v as string).length).toBeLessThanOrEqual(256);
    expect(q.query).toContain('requested1: search');
  });
});

describe('parseInbox (recorded response)', () => {
  const input = { repos: ['acme/widgets'], localPrs: [link(30), link(42), link(31)] };
  const snap = parseInbox(fixture('inbox.json'), input, SERVER, NOW);

  it('reads viewer, rate limit and the time', () => {
    expect(snap.viewer).toBe('me');
    expect(snap.fetchedAt).toBe(NOW.toISOString());
    expect(snap.rateLimit).toEqual({ remaining: 4990, limit: 5000, resetAt: '2026-11-22T11:00:00Z' });
  });

  it('skips unknown node shapes and lists a PR in both lists once, as requested', () => {
    expect(snap.requested.map((p) => p.link.number)).toEqual([57, 61]);
    expect(snap.reviewed.map((p) => p.link.number)).toEqual([42]);
    expect(snap.requested.every((p) => p.reviewRequested)).toBe(true);
    expect(snap.reviewed[0].reviewRequested).toBe(false);
  });

  it('maps the PR fields', () => {
    const pr = snap.requested[1];
    expect(pr).toMatchObject({
      link: { server: SERVER, owner: 'acme', repo: 'widgets', number: 61 }, title: 'Bump dependencies', author: 'dependabot', isDraft: true,
      state: 'OPEN', baseRef: 'main', headRef: 'bot/bump', additions: 5, deletions: 5, threadsTruncated: false,
    });
    expect(pr.headSha).toBe('61bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    expect(pr.mergedAt).toBeUndefined();
  });

  it('picks the viewer review case-insensitively with its commit', () => {
    expect(snap.reviewed[0].myReview).toEqual({ state: 'CHANGES_REQUESTED', at: '2026-11-19T09:00:00Z', commitSha: '1a2b3c4dddddddddddddddddddddddddddddddd' });
    expect(snap.requested[1].myReview).toMatchObject({ state: 'COMMENTED' });
    expect(snap.requested[0].myReview).toBeUndefined();
  });

  it('summarises threads', () => {
    const [t1, t2] = snap.reviewed[0].threads;
    expect(t1).toEqual({
      id: 'T1', isResolved: false, isOutdated: false, path: 'src/session.ts', line: 88, viewerTookPart: true,
      newest: { author: 'alice', at: '2026-11-22T07:00:00Z', byViewer: false },
    });
    expect(t2).toMatchObject({ id: 'T2', isResolved: true, isOutdated: true, viewerTookPart: false });
    expect(t2.line).toBeUndefined();
    expect(t2.newest?.author).toBe('');
  });

  it('returns the state of local PRs that are in neither list', () => {
    expect(snap.states).toEqual([
      { link: link(30), state: 'MERGED', headSha: '30dddddddddddddddddddddddddddddddddddddd', mergedAt: '2026-11-18T12:00:00Z', closedAt: '2026-11-18T12:00:00Z' },
    ]);
  });

  it('never throws on junk', () => {
    for (const junk of [null, undefined, 5, 'x', [], {}, { requested: 3, reviewed: { nodes: 'x' }, r0: [] }]) {
      const s = parseInbox(junk, input, SERVER, NOW);
      expect(s.requested).toEqual([]);
      expect(s.reviewed).toEqual([]);
      expect(s.states).toEqual([]);
    }
  });

  it('marks truncated thread lists', () => {
    const data = fixture('inbox.json') as { reviewed: { nodes: Array<{ reviewThreads: { totalCount: number } }> } };
    data.reviewed.nodes[0].reviewThreads.totalCount = 130;
    expect(parseInbox(data, input, SERVER, NOW).reviewed[0].threadsTruncated).toBe(true);
  });
});

describe('fetchInbox', () => {
  it('sends one request and adds the client rate limit', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const c = clientFor({ data: fixture('inbox.json') }, calls);
    const snap = await fetchInbox(c, { repos: ['acme/widgets'], localPrs: [link(30)] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.github.com/graphql');
    expect(snap.requested).toHaveLength(2);
  });
});

describe('PR_THREADS', () => {
  it('uses variables for owner, repo and number', () => {
    const q = prThreadsQuery(link(42));
    expect(q.variables).toEqual({ owner: 'acme', name: 'widgets', number: 42 });
    expect(q.query).toContain('reviewThreads(first: 100)');
    expect(q.query).toContain('comments(first: 50)');
    for (const f of ['databaseId', 'originalCommit { oid }', 'diffSide', 'originalLine', 'originalStartLine', 'startLine', 'diffHunk', 'headRefOid', 'viewer { login }']) expect(q.query).toContain(f);
    expect(q.query).not.toContain('acme');
  });

  it('parses the recorded response', () => {
    const t = parsePrThreads(fixture('threads.json'));
    expect(t.headSha).toBe('42cccccccccccccccccccccccccccccccccccccc');
    expect(t.viewer).toBe('me');
    expect(t.truncated).toBe(false);
    expect(t.threads.map((x) => x.id)).toEqual(['T1', 'T2']); // T3 has no comments: skipped
    expect(t.threads[0]).toMatchObject({
      path: 'src/session.ts', line: 88, side: 'head', isResolved: false, isOutdated: false, originalCommit: '42cccccccccccccccccccccccccccccccccccccc',
      diffHunk: '@@ -80,3 +80,4 @@', url: 'https://github.com/acme/widgets/pull/42#discussion_r1001',
    });
    expect(t.threads[0].comments).toEqual([
      { id: 'C1', databaseId: 1001, author: 'me', byViewer: true, body: 'Why is the token reused?', createdAt: '2026-11-19T09:00:00Z', url: 'https://github.com/acme/widgets/pull/42#discussion_r1001' },
      { id: 'C2', databaseId: 1002, author: 'alice', byViewer: false, body: 'Fixed in 3c4d', createdAt: '2026-11-22T07:00:00Z', url: 'https://github.com/acme/widgets/pull/42#discussion_r1002' },
    ]);
    expect(t.threads[1]).toMatchObject({ side: 'base', isOutdated: true, originalLine: 40, originalStartLine: 38, comments: [{ author: 'ghost' }] });
    expect(t.threads[1].line).toBeUndefined();
  });

  it('throws notFound when the PR is missing', () => {
    expect(() => parsePrThreads({ repository: { pullRequest: null } })).toThrowError(/not found/i);
    expect(() => parsePrThreads(null)).toThrowError();
  });

  it('fetches through the client', async () => {
    const t = await fetchPrThreads(clientFor({ data: fixture('threads.json') }), link(42));
    expect(t.threads).toHaveLength(2);
  });
});

describe('searchPrs and fetchViewer', () => {
  it('searches within the repositories with sanitised text', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const c = clientFor({ data: { search: { nodes: [
      { number: 5, title: 'Fix cache', url: 'https://github.com/acme/widgets/pull/5', state: 'OPEN', author: { login: 'bob' }, repository: { owner: { login: 'acme' }, name: 'widgets' } },
      { notAPr: true },
    ] } } }, calls);
    const out = await searchPrs(c, ['acme/widgets', 'bad repo'], 'cache "x" repo:evil/x -author:me OR \\ fix');
    expect(out).toEqual([{ link: link(5), title: 'Fix cache', author: 'bob', state: 'OPEN', url: 'https://github.com/acme/widgets/pull/5' }]);
    const sent = JSON.parse(calls[0].body) as { variables: { q: string } };
    expect(sent.variables.q).toBe('is:pr repo:acme/widgets cache x fix');
  });

  it('finds nothing without repositories and does not call the network', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    expect(await searchPrs(clientFor({}, calls), [], 'x')).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('sanitizeSearchText drops qualifiers, quotes and control characters', () => {
    expect(sanitizeSearchText('a "b"\n\tc\u0000 is:open  repo:x/y d')).toBe('a b c d');
    expect(sanitizeSearchText('x'.repeat(300)).length).toBe(100);
  });

  it('fetchViewer reads the login from /user', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const c = clientFor({ login: 'octo' }, calls);
    expect(await fetchViewer(c)).toBe('octo');
    expect(calls[0].url).toBe('https://api.github.com/user');
    await expect(fetchViewer(clientFor({}))).rejects.toMatchObject({ kind: 'invalid' });
  });
});
