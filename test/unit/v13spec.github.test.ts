// v1.3 spec check (DD-40, QR-15): endpoints, origin lock, redaction and rate-limit headers of githubApi.
// The fetch is stubbed; no network. The token below is a fake value.
import { describe, it, expect, vi } from 'vitest';
import { GitHubClient, GitHubError, endpointFor, redact, type FetchFn } from '../../src/host/githubApi';

const TOKEN = 'ghp_FAKE_TOKEN_FOR_SPEC_123';

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

function stub(answer: () => Response | Promise<Response>): ReturnType<typeof vi.fn> & FetchFn {
  return vi.fn(async () => answer()) as unknown as ReturnType<typeof vi.fn> & FetchFn;
}

const GITHUB = endpointFor('https://github.com');
const GHES = endpointFor('https://ghe.example.com');

describe('endpointFor (DD-40 server setting)', () => {
  it('maps https://github.com to the public API', () => {
    expect(endpointFor('https://github.com')).toEqual({
      server: 'https://github.com',
      webHost: 'github.com',
      restBase: 'https://api.github.com',
      graphqlUrl: 'https://api.github.com/graphql',
    });
  });

  it('accepts github.com without a scheme and a trailing slash', () => {
    expect(endpointFor('github.com')).toEqual(GITHUB);
    expect(endpointFor('https://github.com/')).toEqual(GITHUB);
  });

  it('maps a GitHub Enterprise Server URL to /api/v3 and /api/graphql on the same host', () => {
    expect(endpointFor('https://ghe.example.com')).toEqual({
      server: 'https://ghe.example.com',
      webHost: 'ghe.example.com',
      restBase: 'https://ghe.example.com/api/v3',
      graphqlUrl: 'https://ghe.example.com/api/graphql',
    });
  });

  it('accepts a GHES host without a scheme as https', () => {
    expect(endpointFor('ghe.example.com').server).toBe('https://ghe.example.com');
  });

  it('refuses a plain http server with kind invalid', () => {
    expect(() => endpointFor('http://ghe.example.com')).toThrow(GitHubError);
    try {
      endpointFor('http://ghe.example.com');
    } catch (e) {
      expect((e as GitHubError).kind).toBe('invalid');
    }
  });
});

describe('GitHubClient origin lock (QR-15)', () => {
  it('sends a REST request to the API origin with the token', async () => {
    const fetch = stub(() => json({ login: 'me' }));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    const out = await client.rest<{ login: string }>('GET', '/user');
    expect(out).toEqual({ login: 'me' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (fetch as unknown as { mock: { calls: Array<[string, { headers: Record<string, string> }]> } }).mock.calls[0];
    expect(url).toBe('https://api.github.com/user');
    expect(JSON.stringify(init.headers)).toContain(TOKEN);
  });

  it('refuses a request to another origin before any fetch and without an Authorization header', async () => {
    const fetch = stub(() => json({}));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    await expect(client.rest('GET', 'https://evil.example.com/steal')).rejects.toMatchObject({ kind: 'origin' });
    await expect(client.rest('GET', 'https://evil.example.com/steal')).rejects.toBeInstanceOf(GitHubError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('allows an absolute URL of the same API origin', async () => {
    const fetch = stub(() => json({ ok: true }));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    await client.rest('GET', 'https://api.github.com/user');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('on GHES refuses the public API origin', async () => {
    const fetch = stub(() => json({}));
    const client = new GitHubClient({ endpoint: GHES, token: TOKEN, fetch });
    await expect(client.rest('GET', 'https://api.github.com/user')).rejects.toMatchObject({ kind: 'origin' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('builds GHES REST paths under /api/v3', async () => {
    const fetch = stub(() => json({ login: 'me' }));
    const client = new GitHubClient({ endpoint: GHES, token: TOKEN, fetch });
    await client.rest('GET', '/user');
    expect((fetch as unknown as { mock: { calls: Array<[string]> } }).mock.calls[0][0]).toBe('https://ghe.example.com/api/v3/user');
  });

  it('posts GraphQL to the graphql URL', async () => {
    const fetch = stub(() => json({ data: { viewer: { login: 'me' } } }));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    const data = await client.graphql<{ viewer: { login: string } }>('query { viewer { login } }');
    expect(data.viewer.login).toBe('me');
    const [url, init] = (fetch as unknown as { mock: { calls: Array<[string, { method: string }]> } }).mock.calls[0];
    expect(url).toBe('https://api.github.com/graphql');
    expect(init.method).toBe('POST');
  });

  it('turns a GraphQL error (200 with errors) into kind graphql', async () => {
    const fetch = stub(() => json({ errors: [{ message: 'Could not resolve to a Repository' }] }));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    await expect(client.graphql('query { x }')).rejects.toMatchObject({ kind: 'graphql' });
  });

  it('maps HTTP 401 to kind auth with the status', async () => {
    const fetch = stub(() => json({ message: 'Bad credentials' }, { status: 401 }));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    await expect(client.rest('GET', '/user')).rejects.toMatchObject({ kind: 'auth', status: 401 });
  });

  it('reads the rate-limit headers of every response', async () => {
    const fetch = stub(() => json({ login: 'me' }, {
      headers: { 'x-ratelimit-remaining': '4', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1800000000' },
    }));
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    await client.rest('GET', '/user');
    expect(client.rateLimit).toEqual({
      remaining: 4,
      limit: 5000,
      resetAt: new Date(1800000000 * 1000).toISOString(),
    });
  });
});

describe('redact (DD-40, QR-15)', () => {
  it('removes the given token from a text', () => {
    const out = redact(`request failed for ${TOKEN} on the server`, TOKEN);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain('***');
  });

  it('removes "Bearer x" and "token x" forms even without the token value', () => {
    expect(redact('Authorization: Bearer abc.def.ghi failed')).not.toContain('abc.def.ghi');
    expect(redact('Authorization: token zzz999zzz999 failed')).not.toContain('zzz999zzz999');
  });

  it('leaves ordinary text alone', () => {
    expect(redact('Not Found')).toBe('Not Found');
  });

  it('keeps the token out of a network error message thrown by fetch', async () => {
    const fetch: FetchFn = vi.fn(async () => { throw new Error(`socket hang up for https://api.github.com/user?t=${TOKEN}`); });
    const client = new GitHubClient({ endpoint: GITHUB, token: TOKEN, fetch });
    let message = '';
    try {
      await client.rest('GET', '/user');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(TOKEN);
  });
});
