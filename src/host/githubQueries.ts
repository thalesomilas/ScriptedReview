// v1.3 (DD-37, DD-39): the GraphQL documents and their parsers. No 'vscode' import.
// Parsers are exported separately so tests can feed recorded responses without a client. They are defensive:
// an unknown shape is skipped, a missing optional field never throws.
import { GitHubError, type GitHubClient } from './githubApi';
import type {
  InboxSnapshot, PrLink, PrThreads, RateLimitInfo, RemoteComment, RemotePr, RemotePrState, RemotePrStatus,
  RemoteReviewState, RemoteThread, RemoteThreadSummary,
} from '../core/types';

export interface InboxQueryInput {
  /** "owner/repo" of every workspace repository on this server. Empty → requested/reviewed are empty (no query parts). */
  repos: string[];
  /** Local records' PRs to check for state (merged/closed), at most 50 are sent; the rest wait for the next refresh. */
  localPrs: PrLink[];
  /** Cached viewer login, if known (used to filter latestReviews); the query also returns viewer.login. */
  viewer?: string;
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const SEARCH_MAX = 250;     // GitHub search rejects queries longer than 256 characters
const MAX_STATES = 50;
const MAX_LOCAL_REPOS = 25;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const nodes = (v: unknown): unknown[] => arr(obj(v).nodes);

const PR_FIELDS = `fragment PrFields on PullRequest {
  number title url isDraft state headRefOid baseRefName headRefName updatedAt mergedAt closedAt additions deletions
  author { login }
  repository { owner { login } name }
  latestReviews(first: 20) { nodes { author { login } state submittedAt commit { oid } } }
  reviewThreads(first: 100) {
    totalCount
    nodes {
      id isResolved isOutdated path line
      first: comments(first: 1) { nodes { viewerDidAuthor } }
      recent: comments(last: 5) { nodes { author { login } createdAt viewerDidAuthor } }
    }
  }
}`;

/** Valid "owner/repo" slugs, de-duplicated (case-insensitively), order kept. */
function validRepos(repos: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of repos) {
    const [owner, name, ...rest] = String(r).split('/');
    if (rest.length > 0 || !owner || !name || !NAME_RE.test(owner) || !NAME_RE.test(name) || owner === '.' || owner === '..' || name === '.' || name === '..') continue;
    const k = `${owner}/${name}`.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(`${owner}/${name}`);
  }
  return out;
}

/** Splits repos into chunks whose search text stays under the length limit. */
function chunkRepos(repos: string[], qualifier: string): string[][] {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let len = qualifier.length;
  for (const r of repos) {
    const add = ` repo:${r}`.length;
    if (cur.length > 0 && len + add > SEARCH_MAX) { chunks.push(cur); cur = []; len = qualifier.length; }
    cur.push(r);
    len += add;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/** The PR-state aliases: local PRs grouped by repository, at most 50 PRs, in the order given. */
function stateGroups(input: InboxQueryInput): Array<{ owner: string; repo: string; numbers: number[] }> {
  const groups = new Map<string, { owner: string; repo: string; numbers: number[] }>();
  let count = 0;
  for (const l of input.localPrs) {
    if (count >= MAX_STATES) break;
    if (!NAME_RE.test(l.owner) || !NAME_RE.test(l.repo) || !Number.isInteger(l.number) || l.number < 1) continue;
    const k = `${l.owner}/${l.repo}`.toLowerCase();
    let g = groups.get(k);
    if (!g) {
      if (groups.size >= MAX_LOCAL_REPOS) continue;
      g = { owner: l.owner, repo: l.repo, numbers: [] };
      groups.set(k, g);
    }
    if (g.numbers.includes(l.number)) continue;
    g.numbers.push(l.number);
    count++;
  }
  return [...groups.values()];
}

const searchAlias = (name: string): string => `${name}: search(type: ISSUE, first: 50, query: $${name}Q) { nodes { ...PrFields } }`;

/** Builds the single INBOX query (aliases: viewer, requested, reviewed, r0..rN for repositories with p<number> PRs, rateLimit). */
export function inboxQuery(input: InboxQueryInput): { query: string; variables: Record<string, unknown> } {
  const repos = validRepos(input.repos);
  const base = 'is:open is:pr archived:false';
  const variables: Record<string, unknown> = {};
  const decls: string[] = [];
  const body: string[] = ['viewer { login }'];
  let usesFragment = false;
  const addSearches = (prefix: 'requested' | 'reviewed', qualifier: string): void => {
    chunkRepos(repos, `${base} ${qualifier}`).forEach((chunk, i) => {
      const alias = i === 0 ? prefix : `${prefix}${i}`;
      variables[`${alias}Q`] = `${base} ${qualifier} ${chunk.map((r) => `repo:${r}`).join(' ')}`;
      decls.push(`$${alias}Q: String!`);
      body.push(searchAlias(alias));
      usesFragment = true;
    });
  };
  addSearches('requested', 'review-requested:@me');
  addSearches('reviewed', 'reviewed-by:@me');
  stateGroups(input).forEach((g, i) => {
    const prs = g.numbers.map((n) => `p${n}: pullRequest(number: ${n}) { state mergedAt closedAt headRefOid }`).join(' ');
    body.push(`r${i}: repository(owner: "${g.owner}", name: "${g.repo}") { ${prs} }`);
  });
  body.push('rateLimit { remaining limit resetAt }');
  const head = decls.length ? `query Inbox(${decls.join(', ')})` : 'query Inbox';
  const query = `${head} {\n  ${body.join('\n  ')}\n}${usesFragment ? `\n${PR_FIELDS}` : ''}`;
  return { query, variables };
}

function reviewState(v: unknown): RemoteReviewState | undefined {
  const s = str(v);
  return s === 'APPROVED' || s === 'CHANGES_REQUESTED' || s === 'COMMENTED' || s === 'DISMISSED' || s === 'PENDING' ? s : undefined;
}

function prState(v: unknown): RemotePrState | undefined {
  const s = str(v);
  return s === 'OPEN' || s === 'MERGED' || s === 'CLOSED' ? s : undefined;
}

function threadSummary(raw: unknown): RemoteThreadSummary | undefined {
  const t = obj(raw);
  const id = str(t.id);
  if (!id) return undefined;
  const first = nodes(t.first).map(obj);
  const recent = nodes(t.recent).map(obj);
  const viewerTookPart = first.some((c) => c.viewerDidAuthor === true) || recent.some((c) => c.viewerDidAuthor === true);
  const last = recent[recent.length - 1];
  const out: RemoteThreadSummary = {
    id,
    isResolved: t.isResolved === true,
    isOutdated: t.isOutdated === true,
    path: str(t.path),
    viewerTookPart,
  };
  const line = optNum(t.line);
  if (line !== undefined) out.line = line;
  if (last && str(last.createdAt)) {
    out.newest = { author: str(obj(last.author).login), at: str(last.createdAt), byViewer: last.viewerDidAuthor === true };
  }
  return out;
}

function parsePr(raw: unknown, server: string, viewer: string, reviewRequested: boolean): RemotePr | undefined {
  const n = obj(raw);
  const repo = obj(n.repository);
  const owner = str(obj(repo.owner).login);
  const name = str(repo.name);
  const number = optNum(n.number);
  const state = prState(n.state);
  if (!owner || !name || number === undefined || !state) return undefined; // not a PR node (or unknown shape)
  const link: PrLink = { server, owner, repo: name, number };
  const threadNodes = nodes(n.reviewThreads);
  const threads = threadNodes.map(threadSummary).filter((t): t is RemoteThreadSummary => t !== undefined);
  const totalCount = num(obj(n.reviewThreads).totalCount);
  let myReview: RemotePr['myReview'];
  if (viewer) {
    for (const r of nodes(n.latestReviews).map(obj)) {
      if (str(obj(r.author).login).toLowerCase() !== viewer.toLowerCase()) continue;
      const st = reviewState(r.state);
      if (!st) continue;
      const at = str(r.submittedAt);
      if (myReview && at < myReview.at) continue;
      myReview = { state: st, at };
      const oid = optStr(obj(r.commit).oid);
      if (oid) myReview.commitSha = oid;
    }
  }
  const pr: RemotePr = {
    link,
    title: str(n.title),
    url: str(n.url),
    author: str(obj(n.author).login) || 'ghost',
    isDraft: n.isDraft === true,
    state,
    headSha: str(n.headRefOid),
    baseRef: str(n.baseRefName),
    headRef: str(n.headRefName),
    updatedAt: str(n.updatedAt),
    additions: num(n.additions),
    deletions: num(n.deletions),
    reviewRequested,
    threads,
    threadsTruncated: totalCount > 100 || totalCount > threadNodes.length,
  };
  const mergedAt = optStr(n.mergedAt);
  const closedAt = optStr(n.closedAt);
  if (mergedAt) pr.mergedAt = mergedAt;
  if (closedAt) pr.closedAt = closedAt;
  if (myReview) pr.myReview = myReview;
  return pr;
}

const keyOf = (l: PrLink): string => `${l.owner}/${l.repo}#${l.number}`.toLowerCase();

function parseRateLimit(v: unknown): RateLimitInfo | undefined {
  const r = obj(v);
  const remaining = optNum(r.remaining);
  const limit = optNum(r.limit);
  if (remaining === undefined || limit === undefined) return undefined;
  return { remaining, limit, resetAt: str(r.resetAt) };
}

/** Parses the `data` of the INBOX query. `server` is the web origin used to build PrLinks. */
export function parseInbox(data: unknown, input: InboxQueryInput, server: string, now: Date = new Date()): InboxSnapshot {
  const d = obj(data);
  const viewer = str(obj(d.viewer).login) || input.viewer || '';
  const collect = (prefix: 'requested' | 'reviewed', requested: boolean): RemotePr[] => {
    const out: RemotePr[] = [];
    const seen = new Set<string>();
    for (const key of Object.keys(d)) {
      if (key !== prefix && !(key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length)))) continue;
      for (const raw of nodes(d[key])) {
        const pr = parsePr(raw, server, viewer, requested);
        if (!pr || seen.has(keyOf(pr.link))) continue;
        seen.add(keyOf(pr.link));
        out.push(pr);
      }
    }
    return out;
  };
  const requested = collect('requested', true);
  const inRequested = new Set(requested.map((p) => keyOf(p.link)));
  const reviewed = collect('reviewed', false).filter((p) => !inRequested.has(keyOf(p.link)));
  const listed = new Set([...inRequested, ...reviewed.map((p) => keyOf(p.link))]);

  const states: RemotePrStatus[] = [];
  stateGroups(input).forEach((g, i) => {
    const repo = obj(d[`r${i}`]);
    for (const n of g.numbers) {
      const link: PrLink = { server, owner: g.owner, repo: g.repo, number: n };
      if (listed.has(keyOf(link))) continue;
      const p = obj(repo[`p${n}`]);
      const state = prState(p.state);
      if (!state) continue;
      const st: RemotePrStatus = { link, state, headSha: str(p.headRefOid) };
      const mergedAt = optStr(p.mergedAt);
      const closedAt = optStr(p.closedAt);
      if (mergedAt) st.mergedAt = mergedAt;
      if (closedAt) st.closedAt = closedAt;
      states.push(st);
    }
  });

  const snap: InboxSnapshot = { viewer, fetchedAt: now.toISOString(), requested, reviewed, states };
  const rl = parseRateLimit(d.rateLimit);
  if (rl) snap.rateLimit = rl;
  return snap;
}

export async function fetchInbox(client: GitHubClient, input: InboxQueryInput): Promise<InboxSnapshot> {
  const q = inboxQuery(input);
  const data = await client.graphql<unknown>(q.query, q.variables);
  const snap = parseInbox(data, input, client.endpoint.server);
  return { ...snap, rateLimit: client.rateLimit ?? snap.rateLimit };
}

/** PR_THREADS: all review threads (≤ 100) with comments (≤ 50 each), plus headRefOid and viewer login. */
export function prThreadsQuery(link: PrLink): { query: string; variables: Record<string, unknown> } {
  const query = `query PrThreads($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 100) {
        totalCount
        nodes {
          id isResolved isOutdated path line startLine originalLine originalStartLine diffSide
          comments(first: 50) {
            nodes { id databaseId author { login } body createdAt url viewerDidAuthor originalCommit { oid } diffHunk }
          }
        }
      }
    }
  }
}`;
  return { query, variables: { owner: link.owner, name: link.repo, number: link.number } };
}

function parseComment(raw: unknown): RemoteComment | undefined {
  const c = obj(raw);
  const id = str(c.id);
  const databaseId = optNum(c.databaseId);
  if (!id || databaseId === undefined) return undefined;
  return {
    id,
    databaseId,
    author: str(obj(c.author).login) || 'ghost',
    byViewer: c.viewerDidAuthor === true,
    body: str(c.body),
    createdAt: str(c.createdAt),
    url: str(c.url),
  };
}

export function parsePrThreads(data: unknown): PrThreads {
  const d = obj(data);
  const pr = obj(obj(d.repository).pullRequest);
  if (!str(pr.headRefOid)) throw new GitHubError('The pull request was not found on GitHub.', 'notFound');
  const threadNodes = nodes(pr.reviewThreads);
  const threads: RemoteThread[] = [];
  for (const raw of threadNodes) {
    const t = obj(raw);
    const id = str(t.id);
    const rawComments = nodes(t.comments);
    const comments = rawComments.map(parseComment).filter((c): c is RemoteComment => c !== undefined);
    if (!id || comments.length === 0) continue;
    const first = obj(rawComments[0]);
    const th: RemoteThread = {
      id,
      path: str(t.path),
      side: str(t.diffSide) === 'LEFT' ? 'base' : 'head',
      isResolved: t.isResolved === true,
      isOutdated: t.isOutdated === true,
      comments,
      url: comments[0].url,
    };
    const line = optNum(t.line);
    const startLine = optNum(t.startLine);
    const originalLine = optNum(t.originalLine);
    const originalStartLine = optNum(t.originalStartLine);
    if (line !== undefined) th.line = line;
    if (startLine !== undefined) th.startLine = startLine;
    if (originalLine !== undefined) th.originalLine = originalLine;
    if (originalStartLine !== undefined) th.originalStartLine = originalStartLine;
    const oc = optStr(obj(first.originalCommit).oid);
    if (oc) th.originalCommit = oc;
    const hunk = optStr(first.diffHunk);
    if (hunk) th.diffHunk = hunk;
    threads.push(th);
  }
  return {
    headSha: str(pr.headRefOid),
    viewer: str(obj(d.viewer).login),
    threads,
    truncated: num(obj(pr.reviewThreads).totalCount) > 100 || num(obj(pr.reviewThreads).totalCount) > threadNodes.length,
  };
}

export async function fetchPrThreads(client: GitHubClient, link: PrLink): Promise<PrThreads> {
  const q = prThreadsQuery(link);
  return parsePrThreads(await client.graphql<unknown>(q.query, q.variables));
}

/** Free text for the search API: no quotes, backslashes, control characters or qualifiers (a "repo:x" must not widen the search). */
export function sanitizeSearchText(text: string): string {
  return String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"\\]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/^-?[A-Za-z-]+:/.test(w) && !/^(AND|OR|NOT)$/.test(w))
    .join(' ')
    .slice(0, 100)
    .trim();
}

/** Search for PRs by free text within the given repos (Find…). At most 20 results. */
export async function searchPrs(client: GitHubClient, repos: string[], text: string): Promise<Array<{ link: PrLink; title: string; author: string; state: string; url: string }>> {
  const valid = validRepos(repos);
  if (valid.length === 0) return [];
  const chunk = chunkRepos(valid, `is:pr ${sanitizeSearchText(text)}`)[0] ?? [];
  const q = `is:pr ${chunk.map((r) => `repo:${r}`).join(' ')} ${sanitizeSearchText(text)}`.trim();
  const query = `query Find($q: String!) {
  search(type: ISSUE, first: 20, query: $q) {
    nodes { ... on PullRequest { number title url state author { login } repository { owner { login } name } } }
  }
}`;
  const data = obj(await client.graphql<unknown>(query, { q }));
  const out: Array<{ link: PrLink; title: string; author: string; state: string; url: string }> = [];
  for (const raw of nodes(data.search)) {
    const n = obj(raw);
    const repo = obj(n.repository);
    const owner = str(obj(repo.owner).login);
    const name = str(repo.name);
    const number = optNum(n.number);
    if (!owner || !name || number === undefined) continue;
    out.push({
      link: { server: client.endpoint.server, owner, repo: name, number },
      title: str(n.title),
      author: str(obj(n.author).login),
      state: str(n.state),
      url: str(n.url),
    });
    if (out.length >= 20) break;
  }
  return out;
}

/** GET /user → login (used by Connect to check a PAT). */
export async function fetchViewer(client: GitHubClient): Promise<string> {
  const user = obj(await client.rest<unknown>('GET', '/user'));
  const login = str(user.login);
  if (!login) throw new GitHubError('GitHub did not return a user name.', 'invalid');
  return login;
}
