import { describe, expect, it } from 'vitest';
import { GitHubClient, GitHubError, endpointFor, redact, type FetchFn } from '../../src/host/githubApi';

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

interface Call { url: string; init: Parameters<FetchFn>[1] }
function stub(res: { status?: number; body?: unknown; headers?: Record<string, string> }, calls: Call[] = []): FetchFn {
  return async (url, init) => {
    calls.push({ url, init });
    const body = res.body === undefined ? '' : JSON.stringify(res.body);
    return new Response(res.status === 204 ? null : body, { status: res.status ?? 200, headers: res.headers });
  };
}
const client = (fetch: FetchFn, server = 'https://github.com', timeoutMs?: number): GitHubClient =>
  new GitHubClient({ endpoint: endpointFor(server), token: TOKEN, fetch, timeoutMs });

describe('endpointFor', () => {
  it('maps github.com to api.github.com', () => {
    for (const s of ['github.com', 'https://github.com', 'https://github.com/', 'HTTPS://GitHub.com/x']) {
      expect(endpointFor(s)).toEqual({
        server: 'https://github.com', webHost: 'github.com', restBase: 'https://api.github.com', graphqlUrl: 'https://api.github.com/graphql',
      });
    }
  });

  it('maps another https origin to GitHub Enterprise Server paths', () => {
    expect(endpointFor('https://ghe.example.com/')).toEqual({
      server: 'https://ghe.example.com', webHost: 'ghe.example.com', restBase: 'https://ghe.example.com/api/v3', graphqlUrl: 'https://ghe.example.com/api/graphql',
    });
    expect(endpointFor('ghe.example.com').server).toBe('https://ghe.example.com');
  });

  it('rejects http, credentials and junk', () => {
    for (const bad of ['http://ghe.example.com', '', 'https://u:p@ghe.example.com', 'https://']) {
      let err: unknown;
      try { endpointFor(bad); } catch (e) { err = e; }
      expect(err, bad).toBeInstanceOf(GitHubError);
      expect((err as GitHubError).kind).toBe('invalid');
    }
  });
});

describe('GitHubClient transport', () => {
  it('sends the headers and the token only to the API origin', async () => {
    const calls: Call[] = [];
    await client(stub({ body: { login: 'me' } }, calls)).rest('GET', '/user');
    expect(calls[0].url).toBe('https://api.github.com/user');
    expect(calls[0].init.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
    });
    expect(calls[0].init.signal).toBeDefined();
  });

  it('refuses another origin before sending anything', async () => {
    const calls: Call[] = [];
    const c = client(stub({ body: {} }, calls));
    for (const p of ['https://evil.example.com/user', 'http://api.github.com/user', 'https://api.github.com.evil.com/x', 'https://github.com/x']) {
      await expect(c.rest('GET', p), p).rejects.toMatchObject({ kind: 'origin' });
    }
    await expect(c.rest('GET', '//evil.com/x')).rejects.toMatchObject({ kind: 'origin' });
    await expect(c.rest('GET', 'user')).rejects.toMatchObject({ kind: 'origin' });
    expect(calls).toHaveLength(0);
  });

  it('allows an absolute URL of the same origin', async () => {
    const calls: Call[] = [];
    await client(stub({ body: [] }, calls)).rest('GET', 'https://api.github.com/user/repos?page=2');
    expect(calls).toHaveLength(1);
  });

  it('uses the GHES paths', async () => {
    const calls: Call[] = [];
    const c = client(stub({ body: { data: { viewer: { login: 'x' } } } }, calls), 'https://ghe.example.com');
    await c.graphql('query { viewer { login } }');
    await c.rest('GET', '/user');
    expect(calls.map((x) => x.url)).toEqual(['https://ghe.example.com/api/graphql', 'https://ghe.example.com/api/v3/user']);
  });

  it('posts GraphQL with variables and returns data', async () => {
    const calls: Call[] = [];
    const data = await client(stub({ body: { data: { a: 1 } } }, calls)).graphql<{ a: number }>('query($x: Int) { a }', { x: 1 });
    expect(data).toEqual({ a: 1 });
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body!)).toEqual({ query: 'query($x: Int) { a }', variables: { x: 1 } });
  });

  it('returns undefined for 204 and parses JSON otherwise', async () => {
    expect(await client(stub({ status: 204 })).rest('DELETE', '/x')).toBeUndefined();
    expect(await client(stub({ body: { ok: true } })).rest('POST', '/x', { a: 1 })).toEqual({ ok: true });
  });

  it('reads rate limit headers from every response', async () => {
    const c = client(stub({ body: {}, headers: { 'x-ratelimit-remaining': '12', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1763800000' } }));
    expect(c.rateLimit).toBeUndefined();
    await c.rest('GET', '/user');
    expect(c.rateLimit).toEqual({ remaining: 12, limit: 5000, resetAt: new Date(1763800000 * 1000).toISOString() });
  });

  it('maps statuses to error kinds', async () => {
    const kind = async (status: number, headers?: Record<string, string>, body: unknown = { message: 'm' }): Promise<string> => {
      try { await client(stub({ status, body, headers })).rest('GET', '/x'); } catch (e) { return (e as GitHubError).kind; }
      return 'none';
    };
    expect(await kind(401)).toBe('auth');
    expect(await kind(403)).toBe('forbidden');
    expect(await kind(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60', 'x-ratelimit-reset': '1' })).toBe('rateLimited');
    expect(await kind(403, undefined, { message: 'API rate limit exceeded' })).toBe('rateLimited');
    expect(await kind(429)).toBe('rateLimited');
    expect(await kind(404)).toBe('notFound');
    expect(await kind(422)).toBe('invalid');
    expect(await kind(500)).toBe('server');
    expect(await kind(502)).toBe('server');
  });

  it('maps a network failure and a timeout to network', async () => {
    const down = client(async () => { throw new Error('ECONNRESET'); });
    await expect(down.rest('GET', '/x')).rejects.toMatchObject({ kind: 'network' });
    const hang = client(((_u, init) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))))) as FetchFn, 'https://github.com', 20);
    await expect(hang.rest('GET', '/x')).rejects.toMatchObject({ kind: 'network', message: expect.stringContaining('timed out') });
  });

  it('never puts the token in an error message', async () => {
    const leaky = client(async () => { throw new Error(`bad header Authorization: Bearer ${TOKEN}`); });
    const err = await leaky.rest('GET', '/x').catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    const echo = client(stub({ status: 401, body: { message: `Bad credentials for ${TOKEN}` } }));
    const err2 = await echo.rest('GET', '/x').catch((e: Error) => e);
    expect((err2 as Error).message).not.toContain(TOKEN);
    expect((err2 as Error).message).toContain('***');
  });

  it('turns GraphQL errors into graphql or unsupported', async () => {
    const run = (errors: unknown[], data: unknown = null): Promise<unknown> =>
      client(stub({ body: { data, errors } })).graphql('query { x }');
    await expect(run([{ message: 'Something broke' }])).rejects.toMatchObject({ kind: 'graphql', message: expect.stringContaining('Something broke') });
    await expect(run([{ message: "Field 'reviewThreads' doesn't exist on type 'PullRequest'" }])).rejects.toMatchObject({ kind: 'unsupported' });
    const long = await run([{ message: 'x'.repeat(500) }]).catch((e: Error) => e);
    expect((long as Error).message.length).toBeLessThanOrEqual(200);
  });

  it('tolerates NOT_FOUND for one alias while the rest of the data is there', async () => {
    const data = await client(stub({ body: { data: { r0: null, viewer: { login: 'me' } }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }] } })).graphql<{ viewer: unknown }>('q');
    expect(data.viewer).toEqual({ login: 'me' });
  });
});

describe('redact', () => {
  it('removes the token, bearer values and token-shaped strings', () => {
    expect(redact(`a ${TOKEN} b`, TOKEN)).toBe('a *** b');
    expect(redact('Authorization: Bearer abcdefghijkl1234')).toBe('Authorization: Bearer ***');
    expect(redact('token ghp_abcdefghijklmnopqrstuvwxyz0123456789')).not.toContain('ghp_abcdef');
    expect(redact('plain text')).toBe('plain text');
  });
});
