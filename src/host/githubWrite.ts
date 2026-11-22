// v1.3 (DD-38, DD-39): human-triggered writes. No 'vscode' import. Only the UI calls these, never a tool.
import { GitHubError, type GitHubClient } from './githubApi';
import type { PrLink, RemoteComment } from '../core/types';

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const prPath = (link: PrLink): string =>
  `/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}/pulls/${encodeURIComponent(String(link.number))}`;

/** POST /repos/{o}/{r}/pulls/{n}/comments/{commentId}/replies. */
export async function replyToComment(client: GitHubClient, link: PrLink, commentDatabaseId: number, body: string): Promise<RemoteComment> {
  if (!Number.isInteger(commentDatabaseId) || commentDatabaseId < 1) throw new GitHubError('Invalid comment id.', 'invalid');
  const text = body.trim();
  if (!text) throw new GitHubError('A reply cannot be empty.', 'invalid');
  const res = obj(await client.rest<unknown>('POST', `${prPath(link)}/comments/${commentDatabaseId}/replies`, { body: text }));
  const id = optNum(res.id);
  if (id === undefined) throw new GitHubError('GitHub returned an unreadable reply.', 'server');
  return {
    id: str(res.node_id),
    databaseId: id,
    author: str(obj(res.user).login),
    byViewer: true,
    body: str(res.body),
    createdAt: str(res.created_at),
    url: str(res.html_url),
  };
}

const RESOLVE = `mutation Resolve($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }`;
const UNRESOLVE = `mutation Unresolve($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }`;

/** GraphQL resolveReviewThread / unresolveReviewThread. */
export async function setThreadResolved(client: GitHubClient, threadId: string, resolved: boolean): Promise<void> {
  const id = threadId.startsWith('gh:') ? threadId.slice(3) : threadId;
  if (!id) throw new GitHubError('Invalid thread id.', 'invalid');
  await client.graphql<unknown>(resolved ? RESOLVE : UNRESOLVE, { id });
}

export interface PostedReviewComment { id: number; path: string; line?: number; startLine?: number; side: 'LEFT' | 'RIGHT'; body: string; url: string }

const PAGE = 100;
const MAX_COMMENTS = 300;

/** GET /repos/{o}/{r}/pulls/{n}/reviews/{reviewId}/comments (all pages, ≤ 300). */
export async function listReviewComments(client: GitHubClient, link: PrLink, reviewId: number): Promise<PostedReviewComment[]> {
  const out: PostedReviewComment[] = [];
  for (let page = 1; out.length < MAX_COMMENTS; page++) {
    const raw = await client.rest<unknown>('GET', `${prPath(link)}/reviews/${encodeURIComponent(String(reviewId))}/comments?per_page=${PAGE}&page=${page}`);
    const items = Array.isArray(raw) ? raw : [];
    for (const it of items) {
      const c = obj(it);
      const id = optNum(c.id);
      if (id === undefined) continue;
      const pc: PostedReviewComment = {
        id,
        path: str(c.path),
        side: c.side === 'LEFT' ? 'LEFT' : 'RIGHT',
        body: str(c.body),
        url: str(c.html_url),
      };
      const line = optNum(c.line) ?? optNum(c.original_line);
      const startLine = optNum(c.start_line) ?? optNum(c.original_start_line);
      if (line !== undefined) pc.line = line;
      if (startLine !== undefined) pc.startLine = startLine;
      out.push(pc);
      if (out.length >= MAX_COMMENTS) break;
    }
    if (items.length < PAGE) break;
  }
  return out;
}
