// FR-06: optional PR/MR metadata. Network access is injected, so these run offline.
import { describe, it, expect } from 'vitest';
import { fetchGitHubMeta, fetchGitLabMeta, type FetchLike } from '../../src/core/hostMeta';

interface Call { url: string; headers: Record<string, string> }

function fakeFetch(reply: { ok: boolean; body?: unknown; throws?: boolean }, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (reply.throws) throw new Error('network down');
    return { ok: reply.ok, json: async () => reply.body };
  };
}

describe('fetchGitHubMeta', () => {
  it('maps the pulls API response and sends the token when available', async () => {
    const calls: Call[] = [];
    const meta = await fetchGitHubMeta(
      fakeFetch({ ok: true, body: { title: 'Add cache', body: 'Why it matters', user: { login: 'octo' }, html_url: 'https://github.com/o/r/pull/7' } }, calls),
      { projectPath: 'o/r', number: 7, token: 't0k' },
    );
    expect(meta).toEqual({ title: 'Add cache', body: 'Why it matters', author: 'octo', webUrl: 'https://github.com/o/r/pull/7' });
    expect(calls[0].url).toBe('https://api.github.com/repos/o/r/pulls/7');
    expect(calls[0].headers.Authorization).toBe('Bearer t0k');
  });

  it('works anonymously (public repos) and tolerates a null body', async () => {
    const calls: Call[] = [];
    const meta = await fetchGitHubMeta(fakeFetch({ ok: true, body: { title: 'T', body: null, user: null } }, calls), { projectPath: 'o/r', number: 1 });
    expect(meta).toMatchObject({ title: 'T', body: '', author: '' });
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it('returns undefined on HTTP errors, network errors or junk, so the loader falls back to commit subjects', async () => {
    const args = { projectPath: 'o/r', number: 1 };
    expect(await fetchGitHubMeta(fakeFetch({ ok: false }), args)).toBeUndefined();
    expect(await fetchGitHubMeta(fakeFetch({ ok: true, throws: true }), args)).toBeUndefined();
    expect(await fetchGitHubMeta(fakeFetch({ ok: true, body: 'nope' }), args)).toBeUndefined();
    expect(await fetchGitHubMeta(fakeFetch({ ok: true, body: { message: 'Not Found' } }), args)).toBeUndefined();
  });
});

describe('fetchGitLabMeta', () => {
  it('URL-encodes the project path, uses PRIVATE-TOKEN and maps the MR fields', async () => {
    const calls: Call[] = [];
    const meta = await fetchGitLabMeta(
      fakeFetch({ ok: true, body: { title: 'Fix', description: 'Details', author: { username: 'dev' }, web_url: 'https://gitlab.com/g/s/p/-/merge_requests/3' } }, calls),
      { hostname: 'gitlab.com', projectPath: 'g/s/p', number: 3, token: 'glpat' },
    );
    expect(meta).toEqual({ title: 'Fix', body: 'Details', author: 'dev', webUrl: 'https://gitlab.com/g/s/p/-/merge_requests/3' });
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/g%2Fs%2Fp/merge_requests/3');
    expect(calls[0].headers['PRIVATE-TOKEN']).toBe('glpat');
  });

  it('honours a self-hosted API URL (trailing slash trimmed)', async () => {
    const calls: Call[] = [];
    await fetchGitLabMeta(fakeFetch({ ok: true, body: { title: 'x' } }, calls), {
      hostname: 'git.corp', projectPath: 'a/b', number: 9, apiUrl: 'https://git.corp/gitlab/api/v4/',
    });
    expect(calls[0].url).toBe('https://git.corp/gitlab/api/v4/projects/a%2Fb/merge_requests/9');
  });

  it('returns undefined when the MR cannot be read', async () => {
    expect(await fetchGitLabMeta(fakeFetch({ ok: false }), { hostname: 'gitlab.com', projectPath: 'a/b', number: 1 })).toBeUndefined();
  });
});
