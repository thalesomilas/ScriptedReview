// v1.3 (DD-38, DD-39): pure GitHub thread model. No 'vscode' import.
import { seenKey } from './inbox';
import type { PlacedThread, PrLink, PrThreads, RemoteThread, ReviewRecord, SeenMap, ThreadEventComment, ThreadPlacement } from './types';

export interface PlaceInput {
  threads: PrThreads;
  pinnedHead: string;                 // session.pr.headSha
  link: PrLink;
  seen: SeenMap;
  /** Posted items of the open review: id → GitHub comment databaseId. */
  posted: ReadonlyMap<string, number>;
}

const time = (iso: string | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
};

function placementOf(t: RemoteThread, headSha: string, pinnedHead: string): ThreadPlacement {
  const range = (line: number, start?: number): { line: number; endLine?: number } =>
    start !== undefined && start < line ? { line: start, endLine: line } : { line };
  if (headSha === pinnedHead && t.line !== undefined) return { kind: 'line', side: t.side, ...range(t.line, t.startLine) };
  if (t.originalCommit === pinnedHead && t.originalLine !== undefined) return { kind: 'line', side: t.side, ...range(t.originalLine, t.originalStartLine) };
  return { kind: 'outdated' };
}

/** DD-37 rule on a full thread: unresolved, the viewer took part (first or one of the five newest), newest by someone else, newer than seen. */
function isNew(t: RemoteThread, seenAt: string | undefined): boolean {
  if (t.isResolved || t.comments.length === 0) return false;
  const newest = t.comments[t.comments.length - 1];
  if (newest.byViewer) return false;
  const tookPart = t.comments[0].byViewer || t.comments.slice(-5).some((c) => c.byViewer);
  if (!tookPart) return false;
  return !seenAt || time(newest.createdAt) > time(seenAt);
}

/**
 * Placement (DD-39): 'line' at thread.line when threads.headSha === pinnedHead and line is set; at originalLine when
 * thread.originalCommit === pinnedHead; else 'outdated'. isNew per DD-37 (full thread: unresolved, viewer took part
 * in the first or five newest comments, newest by someone else, newer than seen). postedFrom when the first comment's
 * databaseId is a value of `posted`. Order: unresolved first (new first), then by path and line.
 */
export function placeThreads(input: PlaceInput): PlacedThread[] {
  const byComment = new Map<number, string>();
  for (const [id, commentId] of input.posted) if (!byComment.has(commentId)) byComment.set(commentId, id);
  const placed: PlacedThread[] = input.threads.threads.map((thread) => {
    const out: PlacedThread = {
      thread,
      placement: placementOf(thread, input.threads.headSha, input.pinnedHead),
      isNew: isNew(thread, input.seen[seenKey(input.link, thread.id)]),
    };
    const first = thread.comments[0];
    const from = first ? byComment.get(first.databaseId) : undefined;
    if (from !== undefined) out.postedFrom = from;
    return out;
  });
  const lineOf = (p: PlacedThread): number => (p.placement.kind === 'line' ? p.placement.line : p.thread.originalLine ?? p.thread.line ?? 0);
  return placed
    .map((p, i) => ({ p, i }))
    .sort((a, b) =>
      Number(a.p.thread.isResolved) - Number(b.p.thread.isResolved)
      || Number(b.p.isNew) - Number(a.p.isNew)
      || (a.p.thread.path < b.p.thread.path ? -1 : a.p.thread.path > b.p.thread.path ? 1 : 0)
      || lineOf(a.p) - lineOf(b.p)
      || a.i - b.i)
    .map((x) => x.p);
}

/** step/note id → commentId for every posted item of the record. */
export function postedIds(rec: Pick<ReviewRecord, 'tour' | 'notes'>): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of rec.tour?.steps ?? []) if (s.posted) out.set(s.id, s.posted.commentId);
  for (const n of rec.notes) if (n.posted) out.set(n.id, n.posted.commentId);
  return out;
}

const EVENT_BODY_MAX = 400;

/** The newest six comments for a 'thread' event, each ≤ 400 chars, author "you" for the viewer. */
export function threadEventComments(t: RemoteThread): ThreadEventComment[] {
  return t.comments.slice(-6).map((c) => ({
    author: c.byViewer ? 'you' : c.author,
    body: c.body.length > EVENT_BODY_MAX ? `${c.body.slice(0, EVENT_BODY_MAX - 1)}…` : c.body,
  }));
}

export interface PostableItem { id: string; path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string }

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * Matches the comments GitHub returns for a new review back to the payload items (DD-38): same path, line and side,
 * and the same body after whitespace normalisation; each comment matches at most one item. Returns item id → comment.
 */
export function matchPosted<C extends { id: number; path: string; line?: number; side: 'LEFT' | 'RIGHT'; body: string }>(
  items: PostableItem[], comments: C[]): Map<string, C> {
  const out = new Map<string, C>();
  const used = new Set<number>();
  for (const item of items) {
    const body = norm(item.body);
    const hit = comments.find((c) =>
      !used.has(c.id) && c.path === item.path && c.line === item.line && c.side === item.side && norm(c.body) === body);
    if (!hit) continue;
    used.add(hit.id);
    out.set(item.id, hit);
  }
  return out;
}
