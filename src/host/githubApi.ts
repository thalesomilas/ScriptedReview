// v1.3 (DD-40, arch42 §8): GitHub REST + GraphQL transport. No 'vscode' import, no SDK. The fetch is injected.
// Rules:
//  - every URL is built from the endpoint; a request whose origin differs from the API origin is refused BEFORE
//    any header is attached (GitHubError kind 'origin');
//  - the token is removed from every error message (replace with ***);
//  - x-ratelimit-remaining / -limit / -reset are read from every response into `rateLimit`;
//  - GraphQL errors (200 with `errors`) throw GitHubError kind 'graphql' (or 'unsupported' when the message says a
//    field does not exist), with the first message, ≤ 200 chars.
import type { RateLimitInfo } from '../core/types';

export interface GitHubEndpoint {
  server: string;      // web origin, e.g. "https://github.com" or "https://ghe.example.com" (no trailing slash)
  webHost: string;     // "github.com" / "ghe.example.com" (matches git remote hosts)
  restBase: string;    // "https://api.github.com" or "<server>/api/v3"
  graphqlUrl: string;  // "https://api.github.com/graphql" or "<server>/api/graphql"
}

export type GitHubErrorKind =
  | 'auth' | 'forbidden' | 'notFound' | 'rateLimited' | 'network' | 'invalid' | 'server' | 'graphql' | 'unsupported' | 'origin';

export class GitHubError extends Error {
  constructor(message: string, readonly kind: GitHubErrorKind, readonly status?: number) { super(message); this.name = 'GitHubError'; }
}

/** Normalises a server setting ("github.com", "https://github.com/", "https://ghe.x.com") to an endpoint. Throws GitHubError 'invalid' for non-https or unparsable input. */
export function endpointFor(server: string): GitHubEndpoint {
  const raw = (server ?? '').trim();
  if (!raw) throw new GitHubError('The GitHub server is empty. Set scriptedreview.github.server to an https URL.', 'invalid');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u: URL;
  try { u = new URL(withScheme); } catch {
    throw new GitHubError(`The GitHub server "${raw.slice(0, 80)}" is not a valid URL.`, 'invalid');
  }
  if (u.protocol !== 'https:') throw new GitHubError('The GitHub server must use https.', 'invalid');
  if (u.username || u.password) throw new GitHubError('The GitHub server URL must not contain credentials.', 'invalid');
  const origin = u.origin; // no trailing slash, lower-case host
  const host = u.hostname.toLowerCase();
  if (host === 'github.com' || host === 'www.github.com') {
    return { server: 'https://github.com', webHost: 'github.com', restBase: 'https://api.github.com', graphqlUrl: 'https://api.github.com/graphql' };
  }
  return { server: origin, webHost: host, restBase: `${origin}/api/v3`, graphqlUrl: `${origin}/api/graphql` };
}

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

export interface GitHubClientOptions {
  endpoint: GitHubEndpoint;
  token: string;
  fetch?: FetchFn;
  timeoutMs?: number;  // default 20000
}

/** Removes the token (and any "Bearer x" / "token x") from a text. */
export function redact(text: string, token?: string): string {
  let out = String(text ?? '');
  if (token) out = out.split(token).join('***');
  out = out.replace(/\b(Bearer|token)\s+[A-Za-z0-9_\-.=+/]{8,}/gi, '$1 ***');
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***');
  return out;
}

const MSG_MAX = 200;
const clip = (s: string): string => (s.length > MSG_MAX ? `${s.slice(0, MSG_MAX - 1)}…` : s);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const UNSUPPORTED = /does(?:n't| not) exist on type|unknown (?:field|type|argument)|is not defined|undefinedField|cannot query field/i;

/** Parses a body from a real Response or a minimal stub (text() or json()). Empty body gives undefined. */
async function readJson(res: Response): Promise<unknown> {
  if (typeof res.text === 'function') {
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }
  return res.json();
}

export class GitHubClient {
  readonly endpoint: GitHubEndpoint;
  /** Updated from every response. */
  rateLimit: RateLimitInfo | undefined;

  private readonly token: string;
  private readonly doFetch: FetchFn;
  private readonly timeoutMs: number;
  private readonly origins: Set<string>;

  constructor(opts: GitHubClientOptions) {
    this.endpoint = opts.endpoint;
    this.token = opts.token;
    this.doFetch = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 20000;
    this.origins = new Set([new URL(opts.endpoint.restBase).origin, new URL(opts.endpoint.graphqlUrl).origin]);
  }

  /** POST graphqlUrl {query, variables}; returns `data`. */
  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const body = await this.send('POST', this.endpoint.graphqlUrl, JSON.stringify({ query, variables }));
    const json = obj(body);
    const errors = Array.isArray(json.errors) ? json.errors : [];
    const data = json.data;
    if (errors.length > 0) {
      // A repository that is gone or hidden gives NOT_FOUND for its alias while the rest is fine.
      const hard = errors.filter((e) => obj(e).type !== 'NOT_FOUND');
      if (hard.length > 0 || data === null || data === undefined) {
        const first = obj(hard[0] ?? errors[0]);
        const msg = typeof first.message === 'string' ? first.message : 'unknown GraphQL error';
        throw new GitHubError(clip(redact(`GitHub GraphQL: ${msg}`, this.token)), UNSUPPORTED.test(msg) ? 'unsupported' : 'graphql');
      }
    }
    if (data === undefined || data === null) throw new GitHubError('GitHub returned no data.', 'graphql');
    return data as T;
  }

  /** REST call; `path` starts with "/" and is appended to restBase (absolute URLs are refused unless same origin). Returns parsed JSON (undefined for 204). */
  async rest<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    let url: string;
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) url = path; // absolute: the origin is checked in send()
    else if (path.startsWith('/') && !path.startsWith('//')) url = this.endpoint.restBase + path;
    else throw new GitHubError('A GitHub REST path must start with a single "/".', 'origin');
    const res = await this.send(method, url, body === undefined ? undefined : JSON.stringify(body));
    return res as T;
  }

  private checkOrigin(url: string): void {
    let origin: string;
    try { origin = new URL(url).origin; } catch { throw new GitHubError('Refusing an unparsable GitHub URL.', 'origin'); }
    if (!this.origins.has(origin)) throw new GitHubError(`Refusing a request to ${origin}: it is not the configured GitHub server.`, 'origin');
  }

  private readRateLimit(res: Response): void {
    const h = res.headers;
    if (!h || typeof h.get !== 'function') return;
    const remainingRaw = h.get('x-ratelimit-remaining');
    const limitRaw = h.get('x-ratelimit-limit');
    const resetRaw = h.get('x-ratelimit-reset');
    if (remainingRaw === null || limitRaw === null) return;
    const remaining = Number(remainingRaw);
    const limit = Number(limitRaw);
    if (!Number.isFinite(remaining) || !Number.isFinite(limit)) return;
    const reset = Number(resetRaw);
    this.rateLimit = {
      remaining,
      limit,
      resetAt: resetRaw !== null && Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : (this.rateLimit?.resetAt ?? new Date(0).toISOString()),
    };
  }

  private async send(method: string, url: string, body?: string): Promise<unknown> {
    this.checkOrigin(url); // before any header is built
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.doFetch(url, { method, headers, body, signal: ctl.signal });
    } catch (err) {
      const aborted = ctl.signal.aborted || (err as { name?: string } | undefined)?.name === 'AbortError';
      const reason = aborted ? 'the request timed out' : (err instanceof Error ? err.message : String(err));
      throw new GitHubError(clip(redact(`Cannot reach GitHub (${reason}).`, this.token)), 'network');
    } finally {
      clearTimeout(timer);
    }
    this.readRateLimit(res);
    if (res.status >= 200 && res.status < 300) {
      if (res.status === 204) return undefined;
      try {
        return await readJson(res);
      } catch {
        throw new GitHubError('GitHub returned an unreadable response.', 'server', res.status);
      }
    }
    throw await this.mapError(res);
  }

  private async mapError(res: Response): Promise<GitHubError> {
    let detail = '';
    try { detail = String(obj(await readJson(res)).message ?? ''); } catch { /* no body */ }
    const s = res.status;
    const msg = (text: string): string => clip(redact(detail ? `${text}: ${detail}` : text, this.token));
    const limited = s === 429 || (s === 403 && (this.rateLimit?.remaining === 0 || /rate limit/i.test(detail)));
    if (limited) return new GitHubError(msg('GitHub rate limit reached'), 'rateLimited', s);
    if (s === 401) return new GitHubError(msg('GitHub rejected the credentials'), 'auth', s);
    if (s === 403) return new GitHubError(msg('GitHub denied the request'), 'forbidden', s);
    if (s === 404) return new GitHubError(msg('Not found on GitHub'), 'notFound', s);
    if (s === 422) return new GitHubError(msg('GitHub rejected the input'), 'invalid', s);
    if (s >= 500) return new GitHubError(msg(`GitHub is unavailable (HTTP ${s})`), 'server', s);
    return new GitHubError(msg(`GitHub answered HTTP ${s}`), 'invalid', s);
  }
}
