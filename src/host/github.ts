// GitHub review transport (DD-21, FR-62). Plain fetch, no SDK, no retry. The fetch is injected so tests
// can stub it. The token is only sent in the Authorization header and never appears in a thrown message.
import type { ReviewPayload } from '../core/submit';

export interface SubmitInput {
  owner: string;
  repo: string;
  number: number;
  token: string;
  payload: ReviewPayload;
  commitId?: string;
  apiBase?: string;
  /** Web origin for the fallback link, e.g. "https://ghe.example.com" (default https://github.com). */
  webBase?: string;
  fetch?: typeof fetch;
}

const DEFAULT_API = 'https://api.github.com';
const DETAIL_MAX = 200;

export function reviewRequestUrl(input: Pick<SubmitInput, 'owner' | 'repo' | 'number' | 'apiBase'>): string {
  const api = (input.apiBase ?? DEFAULT_API).replace(/\/+$/, '');
  const owner = encodeURIComponent(input.owner);
  const repo = encodeURIComponent(input.repo);
  const number = encodeURIComponent(String(input.number));
  return `${api}/repos/${owner}/${repo}/pulls/${number}/reviews`;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** The first error message GitHub gives for a 422, or a generic phrase. Never throws. */
async function firstErrorDetail(res: Response): Promise<string> {
  let data: Record<string, unknown>;
  try {
    data = obj(await res.json());
  } catch {
    return 'no detail given';
  }
  const errors = Array.isArray(data.errors) ? data.errors : [];
  for (const e of errors) {
    const msg = obj(e).message;
    if (typeof msg === 'string' && msg.length > 0) return msg.slice(0, DETAIL_MAX);
  }
  if (typeof data.message === 'string' && data.message.length > 0) return data.message.slice(0, DETAIL_MAX);
  return 'no detail given';
}

export async function submitReview(input: SubmitInput): Promise<{ id: number; url: string }> {
  const doFetch: typeof fetch = input.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const token = input.token;
  const scrub = (text: string): string => (token ? text.split(token).join('***') : text);

  const body: Record<string, unknown> = {};
  if (input.commitId) body.commit_id = input.commitId;
  body.body = input.payload.body;
  body.event = input.payload.event;
  body.comments = input.payload.comments;

  let res: Response;
  try {
    res = await doFetch(reviewRequestUrl(input), {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(scrub(`GitHub is unavailable (${reason}). Nothing was posted.`));
  }

  if (res.status === 200 || res.status === 201) {
    let data: Record<string, unknown>;
    try {
      data = obj(await res.json());
    } catch {
      throw new Error('GitHub returned an unreadable response. Check the PR on GitHub before submitting again.');
    }
    const url = typeof data.html_url === 'string' && data.html_url.length > 0
      ? data.html_url
      : `${(input.webBase ?? 'https://github.com').replace(/\/+$/, '')}/${input.owner}/${input.repo}/pull/${input.number}`;
    return { id: typeof data.id === 'number' ? data.id : 0, url };
  }

  switch (res.status) {
    case 401:
      throw new Error('GitHub rejected the token. Sign in to GitHub in VS Code and try again.');
    case 403:
      throw new Error("GitHub denied the review (missing 'repo' permission or the PR is locked).");
    case 404:
      throw new Error('PR not found on GitHub: check the repository and PR number.');
    case 422: {
      const detail = await firstErrorDetail(res);
      throw new Error(scrub(`GitHub rejected a comment line: ${detail}. Move the comment to the review body and submit again.`));
    }
    default:
      break;
  }
  if (res.status >= 500) {
    throw new Error(`GitHub is unavailable (HTTP ${res.status}). Nothing was posted.`);
  }
  throw new Error(`GitHub rejected the review (HTTP ${res.status}). Nothing was posted.`);
}
