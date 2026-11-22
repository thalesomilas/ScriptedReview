import { describe, expect, it } from 'vitest';
import { GitHubClient, endpointFor, type FetchFn } from '../../src/host/githubApi';
import { listReviewComments, replyToComment, setThreadResolved } from '../../src/host/githubWrite';
import type { PrLink } from '../../src/core/types';

const link: PrLink = { server: 'https://github.com', owner: 'acme', repo: 'widgets', number: 42 };

function make(handler: (url: string, init: Parameters<FetchFn>[1]) => { status?: number; body?: unknown }, calls: Array<{ url: string; method: string; body?: string }> = []): GitHubClient {
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    const r = handler(url, init);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  };
  return new GitHubClient({ endpoint: endpointFor('github.com'), token: 't', fetch });
}

describe('replyToComment', () => {
  it('posts to the replies endpoint of the first comment and maps the answer', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const c = make(() => ({ status: 201, body: { id: 9, node_id: 'PRRC_9', user: { login: 'me' }, body: 'Thanks', created_at: '2026-11-22T10:00:00Z', html_url: 'https://github.com/acme/widgets/pull/42#discussion_r9' } }), calls);
    const out = await replyToComment(c, link, 1001, '  Thanks  ');
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://api.github.com/repos/acme/widgets/pulls/42/comments/1001/replies' });
    expect(JSON.parse(calls[0].body!)).toEqual({ body: 'Thanks' });
    expect(out).toEqual({ id: 'PRRC_9', databaseId: 9, author: 'me', byViewer: true, body: 'Thanks', createdAt: '2026-11-22T10:00:00Z', url: 'https://github.com/acme/widgets/pull/42#discussion_r9' });
  });

  it('rejects empty text and bad ids without a request', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const c = make(() => ({}), calls);
    await expect(replyToComment(c, link, 1, '   ')).rejects.toMatchObject({ kind: 'invalid' });
    await expect(replyToComment(c, link, 0, 'x')).rejects.toMatchObject({ kind: 'invalid' });
    expect(calls).toHaveLength(0);
  });

  it('surfaces GitHub errors', async () => {
    await expect(replyToComment(make(() => ({ status: 404, body: { message: 'Not Found' } })), link, 5, 'x')).rejects.toMatchObject({ kind: 'notFound' });
  });

  it('encodes owner and repo in the path', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const c = make(() => ({ body: { id: 1 } }), calls);
    await replyToComment(c, { ...link, owner: 'a b', repo: 'c/d' }, 5, 'x');
    expect(calls[0].url).toBe('https://api.github.com/repos/a%20b/c%2Fd/pulls/42/comments/5/replies');
  });
});

describe('setThreadResolved', () => {
  it('sends the resolve and unresolve mutations with the thread id as a variable', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const c = make(() => ({ body: { data: { resolveReviewThread: { thread: { id: 'T1', isResolved: true } } } } }), calls);
    await setThreadResolved(c, 'T1', true);
    await setThreadResolved(c, 'gh:T2', false);
    const [a, b] = calls.map((x) => JSON.parse(x.body!) as { query: string; variables: { id: string } });
    expect(a.query).toContain('resolveReviewThread');
    expect(a.query).not.toContain('unresolveReviewThread');
    expect(a.variables).toEqual({ id: 'T1' });
    expect(b.query).toContain('unresolveReviewThread');
    expect(b.variables).toEqual({ id: 'T2' });
  });

  it('turns GraphQL errors into exceptions', async () => {
    const c = make(() => ({ body: { data: null, errors: [{ message: 'Could not resolve' }] } }));
    await expect(setThreadResolved(c, 'T1', true)).rejects.toMatchObject({ kind: 'graphql' });
  });
});

describe('listReviewComments', () => {
  const item = (id: number, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ id, path: 'a.ts', line: id, side: 'RIGHT', body: `c${id}`, html_url: `https://github.com/x#${id}`, ...extra });

  it('reads one page', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const c = make(() => ({ body: [item(1), item(2, { side: 'LEFT', start_line: 1 }), { nope: true }] }), calls);
    const out = await listReviewComments(c, link, 77);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.github.com/repos/acme/widgets/pulls/42/reviews/77/comments?per_page=100&page=1');
    expect(out).toEqual([
      { id: 1, path: 'a.ts', line: 1, side: 'RIGHT', body: 'c1', url: 'https://github.com/x#1' },
      { id: 2, path: 'a.ts', line: 2, startLine: 1, side: 'LEFT', body: 'c2', url: 'https://github.com/x#2' },
    ]);
  });

  it('pages until a short page and stops at 300', async () => {
    let pages = 0;
    const full = (start: number): unknown[] => Array.from({ length: 100 }, (_, i) => item(start + i));
    const c = make(() => ({ body: full(++pages * 1000) }));
    expect(await listReviewComments(c, link, 1)).toHaveLength(300);
    expect(pages).toBe(3);

    let n = 0;
    const c2 = make(() => ({ body: ++n === 1 ? full(1) : [item(500)] }));
    expect(await listReviewComments(c2, link, 1)).toHaveLength(101);
  });

  it('falls back to original_line when the diff moved', async () => {
    const c = make(() => ({ body: [{ id: 3, path: 'a.ts', line: null, original_line: 9, side: 'RIGHT', body: 'x', html_url: 'u' }] }));
    expect((await listReviewComments(c, link, 1))[0].line).toBe(9);
  });
});
