// FR-62, DD-21: the review POST, with a stubbed fetch (no network).
import { describe, it, expect } from 'vitest';
import { reviewRequestUrl, submitReview, type SubmitInput } from '../../src/host/github';
import type { ReviewPayload } from '../../src/core/submit';

const TOKEN = 'ghp_SECRET_TOKEN_123';

interface Call { url: string; init: { method?: string; headers?: Record<string, string>; body?: string } }

interface Reply {
  status?: number;
  body?: unknown;
  throws?: string;
}

/** A fetch stub that records each call and answers with the given status and JSON body. */
function stubFetch(reply: Reply, calls: Call[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: (init ?? {}) as Call['init'] });
    if (reply.throws) throw new Error(reply.throws);
    const status = reply.status ?? 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => reply.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const payload: ReviewPayload = {
  event: 'COMMENT',
  body: 'ScriptedReview review of Cache layer: 1 findings, 0 notes.',
  items: [],
  comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'Fix it' }],
  moved: [],
  counts: { comments: 1, moved: 0, skippedRejected: 0, skippedOpen: 0, questions: 0, notes: 0, findings: 0, skippedFindings: 0 },
};

function input(over: Partial<SubmitInput> = {}): SubmitInput {
  return { owner: 'octo', repo: 'repo', number: 42, token: TOKEN, payload, fetch: stubFetch({ status: 200, body: {} }), ...over };
}

async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('expected a rejection');
}

describe('reviewRequestUrl', () => {
  it('builds the REST URL with encoded owner and repo', () => {
    expect(reviewRequestUrl({ owner: 'octo', repo: 'repo', number: 42 })).toBe('https://api.github.com/repos/octo/repo/pulls/42/reviews');
    expect(reviewRequestUrl({ owner: 'a b', repo: 'c/d', number: 1 })).toBe('https://api.github.com/repos/a%20b/c%2Fd/pulls/1/reviews');
  });

  it('uses apiBase when given (trailing slash trimmed)', () => {
    expect(reviewRequestUrl({ owner: 'o', repo: 'r', number: 7, apiBase: 'https://ghe.example.com/api/v3/' }))
      .toBe('https://ghe.example.com/api/v3/repos/o/r/pulls/7/reviews');
  });
});

describe('submitReview', () => {
  it('POSTs the payload with the required headers and returns the review id and URL', async () => {
    const calls: Call[] = [];
    const res = await submitReview(input({
      fetch: stubFetch({ status: 200, body: { id: 991, html_url: 'https://github.com/octo/repo/pull/42#pullrequestreview-991' } }, calls),
      commitId: 'abc123',
    }));
    expect(res).toEqual({ id: 991, url: 'https://github.com/octo/repo/pull/42#pullrequestreview-991' });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe('https://api.github.com/repos/octo/repo/pulls/42/reviews');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toEqual({
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(call.init.body ?? '')).toEqual({
      commit_id: 'abc123',
      body: payload.body,
      event: 'COMMENT',
      comments: payload.comments,
    });
  });

  it('omits commit_id when none is given and sends moved items only through the body', async () => {
    const calls: Call[] = [];
    const moved = { title: 'Far', file: 'src/a.ts', line: 99, body: 'far away' };
    await submitReview(input({
      fetch: stubFetch({ status: 201, body: { id: 1, html_url: 'https://github.com/octo/repo/pull/42#r1' } }, calls),
      payload: { ...payload, moved: [moved], body: 'summary text' },
    }));
    const sent = JSON.parse(calls[0].init.body ?? '');
    expect(sent).not.toHaveProperty('commit_id');
    expect(sent.body).toBe('summary text');
    expect(JSON.stringify(sent)).not.toContain('far away');
  });

  it('builds the PR URL when html_url is missing', async () => {
    const res = await submitReview(input({ fetch: stubFetch({ status: 200, body: { id: 5 } }) }));
    expect(res).toEqual({ id: 5, url: 'https://github.com/octo/repo/pull/42' });
  });

  it('maps 401 to the sign-in message', async () => {
    expect(await errorOf(submitReview(input({ fetch: stubFetch({ status: 401, body: { message: 'Bad credentials' } }) }))))
      .toBe('GitHub rejected the token. Sign in to GitHub in VS Code and try again.');
  });

  it('maps 403 to the permission message', async () => {
    expect(await errorOf(submitReview(input({ fetch: stubFetch({ status: 403, body: {} }) }))))
      .toBe("GitHub denied the review (missing 'repo' permission or the PR is locked).");
  });

  it('maps 404 to the not-found message', async () => {
    expect(await errorOf(submitReview(input({ fetch: stubFetch({ status: 404, body: {} }) }))))
      .toBe('PR not found on GitHub: check the repository and PR number.');
  });

  it('maps 422 to the line message with the first GitHub error', async () => {
    const msg = await errorOf(submitReview(input({
      fetch: stubFetch({ status: 422, body: { message: 'Unprocessable Entity', errors: [{ resource: 'PullRequestReviewComment', code: 'custom', message: 'pull_request_review_thread.line must be part of the diff' }] } }),
    })));
    expect(msg).toBe('GitHub rejected a comment line: pull_request_review_thread.line must be part of the diff. Move the comment to the review body and submit again.');
  });

  it('caps the 422 detail at 200 characters', async () => {
    const long = 'x'.repeat(500);
    const msg = await errorOf(submitReview(input({ fetch: stubFetch({ status: 422, body: { errors: [{ message: long }] } }) })));
    expect(msg).toBe(`GitHub rejected a comment line: ${'x'.repeat(200)}. Move the comment to the review body and submit again.`);
  });

  it('maps 5xx to the unavailable message', async () => {
    expect(await errorOf(submitReview(input({ fetch: stubFetch({ status: 500, body: {} }) }))))
      .toBe('GitHub is unavailable (HTTP 500). Nothing was posted.');
    expect(await errorOf(submitReview(input({ fetch: stubFetch({ status: 503, body: {} }) }))))
      .toBe('GitHub is unavailable (HTTP 503). Nothing was posted.');
  });

  it('maps a network failure to the unavailable message', async () => {
    expect(await errorOf(submitReview(input({ fetch: stubFetch({ throws: 'network down' }) }))))
      .toBe('GitHub is unavailable (network down). Nothing was posted.');
  });

  it('never includes the token in an error message', async () => {
    const cases: Reply[] = [
      { status: 401, body: {} },
      { status: 403, body: {} },
      { status: 404, body: {} },
      { status: 422, body: { errors: [{ message: `bad ${TOKEN}` }] } },
      { status: 500, body: {} },
      { throws: `socket hang up with ${TOKEN}` },
    ];
    for (const reply of cases) {
      const msg = await errorOf(submitReview(input({ fetch: stubFetch(reply) })));
      expect(msg).not.toContain(TOKEN);
    }
  });

  it('uses the injected apiBase', async () => {
    const calls: Call[] = [];
    await submitReview(input({ apiBase: 'https://ghe.example.com/api/v3', fetch: stubFetch({ status: 200, body: {} }, calls) }));
    expect(calls[0].url).toBe('https://ghe.example.com/api/v3/repos/octo/repo/pulls/42/reviews');
  });

  it('makes exactly one request (no retry)', async () => {
    const calls: Call[] = [];
    await errorOf(submitReview(input({ fetch: stubFetch({ status: 500, body: {} }, calls) })));
    expect(calls).toHaveLength(1);
  });
});
