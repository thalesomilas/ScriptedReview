// v1.3 (DD-36, DD-37): pure merge of the inbox snapshot and the local reviews into three groups.
// No 'vscode' import.
import type {
  InboxGroup, InboxItem, InboxModel, InboxSnapshot, LocalReviewInfo, PrLink, PrLinkKey, RemotePr, RemotePrState,
  RemotePrStatus, RemoteReviewState, RemoteThreadSummary, SeenMap, Submission,
} from './types';

/** "https://github.com|owner/repo#42" (owner/repo lower-cased). */
export function linkKey(link: PrLink): PrLinkKey {
  return `${link.server.replace(/\/+$/, '').toLowerCase()}|${link.owner.toLowerCase()}/${link.repo.toLowerCase()}#${link.number}`;
}

/** Seen-map key of a thread. */
export function seenKey(link: PrLink, threadId: string): string {
  return `${linkKey(link)}|${threadId}`;
}

const time = (iso: string | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * DD-37 new-reply rule: unresolved, the viewer took part, the newest comment is by someone else, and it is newer
 * than the seen time (no seen time → new).
 */
export function isNewReply(t: RemoteThreadSummary, seenAt: string | undefined): boolean {
  if (t.isResolved || !t.viewerTookPart || !t.newest || t.newest.byViewer) return false;
  if (!seenAt) return true;
  return time(t.newest.at) > time(seenAt);
}

export interface BuildInboxInput {
  snapshot?: InboxSnapshot;          // undefined when not connected or not fetched yet
  local: LocalReviewInfo[];
  seen: SeenMap;
  now: Date;
  /** Branch-review item ids ("branch:<name>") whose head is merged into the base (git check, DD-37). */
  mergedBranches?: ReadonlySet<string>;
  /** Commits after the newest local review's head, per PrLinkKey, when the UI knows it (git rev-list). */
  newCommits?: ReadonlyMap<PrLinkKey, number>;
}

/** "now", "5m", "3h", "2d", "4w", "5mo", "2y". */
export function ageText(iso: string | undefined, now: Date): string {
  const ms = now.getTime() - time(iso);
  if (!iso || !Number.isFinite(ms) || time(iso) === 0) return '';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  const w = Math.floor(d / 7);
  if (d < 60) return `${w}w`;
  if (d < 365) return `${Math.floor(d / 30)}mo`;
  return `${Math.floor(d / 365)}y`;
}

const REVIEW_TEXT: Record<RemoteReviewState, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
  PENDING: 'pending',
};

const EVENT_TEXT: Record<Submission['event'], string> = {
  APPROVE: 'approved',
  REQUEST_CHANGES: 'changes requested',
  COMMENT: 'commented',
};

const newestFirst = (a: LocalReviewInfo, b: LocalReviewInfo): number =>
  time(b.updatedAt) - time(a.updatedAt) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

function progressText(l: LocalReviewInfo): string {
  return l.total > 0 ? `in progress ${l.judged}/${l.total}` : 'in progress';
}

/** The reviewer's own state, local first: in progress, then the GitHub review state, then the last submission, then completed. */
function myState(newest: LocalReviewInfo | undefined, remote: RemotePr | undefined): string {
  if (newest?.status === 'open') return progressText(newest);
  if (remote?.myReview) return REVIEW_TEXT[remote.myReview.state];
  const last = newest?.submissions[newest.submissions.length - 1];
  if (last) return EVENT_TEXT[last.event];
  return newest ? 'completed' : '';
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

function titleOf(link: PrLink | undefined, title: string): string {
  return link ? `#${link.number} ${title}`.trim() : title;
}

interface Candidate {
  id: string;
  link?: PrLink;
  remote?: RemotePr;
  status?: RemotePrStatus;
  locals: LocalReviewInfo[];
  branch?: string;
}

function tooltip(c: Candidate, state: RemotePrState | undefined, newReplies: number, now: Date): string {
  const r = c.remote;
  const lines: string[] = [];
  const title = r?.title ?? c.locals[0]?.title ?? '';
  lines.push(`**${titleOf(c.link, title) || c.branch || ''}**`);
  if (r) {
    const age = ageText(r.updatedAt, now);
    lines.push(`${r.author} · updated ${age === 'now' ? 'just now' : age ? `${age} ago` : 'recently'}`);
    if (r.baseRef || r.headRef) lines.push(`${r.baseRef} ← ${r.headRef}`);
    lines.push(`+${r.additions} −${r.deletions}${r.isDraft ? ' · draft' : ''}`);
  }
  if (state && state !== 'OPEN') lines.push(state === 'MERGED' ? 'Merged' : 'Closed');
  for (const l of c.locals) {
    const bits = [`@${l.headSha.slice(0, 7)}`, l.status === 'open' ? progressText(l) : 'completed'];
    const last = l.submissions[l.submissions.length - 1];
    if (last) bits.push(EVENT_TEXT[last.event]);
    lines.push(`Your review ${bits.join(' · ')}`);
  }
  if (r && r.threads.length > 0) {
    const open = r.threads.filter((t) => !t.isResolved).length;
    const count = r.threadsTruncated ? '100+' : String(r.threads.length);
    lines.push(`${count} threads · ${open} open${newReplies ? ` · ${newReplies} new ${newReplies === 1 ? 'reply' : 'replies'}` : ''}`);
  }
  return lines.join('\n\n');
}

/**
 * DD-36 grouping. Each PR appears once: needsReview while requested; else mine while open with a local review, a
 * GitHub review or a thread the viewer took part in; else archive when merged/closed and it has a local review.
 * Branch reviews: mine, or archive when in mergedBranches. Local GitHub reviews without remote data (not connected,
 * not in the snapshot) are 'mine'. Sorting: needsReview by updatedAt desc; mine: items with new replies first, then
 * by the newest of (remote updatedAt, local updatedAt) desc; archive by mergedAt/closedAt/updatedAt desc.
 * Description parts in DD-36 order; ages like "3h", "2d", "4w" from `now`.
 */
export function buildInbox(input: BuildInboxInput): InboxModel {
  const { snapshot, seen, now } = input;
  const cands = new Map<string, Candidate>();
  const get = (id: string, link?: PrLink): Candidate => {
    let c = cands.get(id);
    if (!c) { c = { id, link, locals: [] }; cands.set(id, c); }
    return c;
  };

  if (snapshot) {
    for (const r of snapshot.reviewed) get(linkKey(r.link), r.link).remote = r;
    for (const r of snapshot.requested) get(linkKey(r.link), r.link).remote = r; // requested wins (reviewRequested true)
    for (const s of snapshot.states) get(linkKey(s.link), s.link).status = s;
  }
  for (const l of input.local) {
    if (l.link) {
      const c = get(linkKey(l.link), l.link);
      c.locals.push(l);
    } else {
      const name = l.branch ?? l.key.replace(/@.*$/, '');
      const c = get(`branch:${name}`);
      c.branch = name;
      c.locals.push(l);
    }
  }

  interface Placed { item: InboxItem; sort: number; hasReplies: boolean; localNone: boolean }
  const groups: Record<InboxGroup, Placed[]> = { needsReview: [], mine: [], archive: [] };

  for (const c of cands.values()) {
    c.locals.sort(newestFirst);
    const newest = c.locals[0];
    const r = c.remote;
    const state: RemotePrState | undefined = r?.state ?? c.status?.state;
    const isBranch = c.id.startsWith('branch:');
    const newReplies = r && c.link ? r.threads.filter((t) => isNewReply(t, seen[seenKey(c.link as PrLink, t.id)])).length : 0;
    const newCommits = c.link ? input.newCommits?.get(linkKey(c.link)) : undefined;

    let group: InboxGroup | undefined;
    if (isBranch) group = input.mergedBranches?.has(c.id) ? 'archive' : 'mine';
    else if (r?.reviewRequested && (state === 'OPEN' || state === undefined)) group = 'needsReview';
    else if (state === 'MERGED' || state === 'CLOSED') group = newest ? 'archive' : undefined;
    else if (newest || r?.myReview || r?.threads.some((t) => t.viewerTookPart)) group = 'mine';
    if (!group) continue;

    // description (at most three parts, DD-36 order)
    const parts: string[] = [];
    let sort = 0;
    if (group === 'needsReview' && r) {
      parts.push(r.author, ageText(r.updatedAt, now));
      if (newest?.status === 'open') parts.push(progressText(newest));
      else if (r.myReview || newest) {
        const sha = r.myReview?.commitSha ?? newest?.headSha ?? '';
        // One part, so the description keeps at most three (DD-36).
        parts.push(sha ? `re-requested (you reviewed @${sha.slice(0, 7)})` : 're-requested');
      }
      sort = time(r.updatedAt);
    } else if (group === 'mine') {
      parts.push(myState(newest, r));
      if (!isBranch) {
        const moved = newCommits !== undefined ? newCommits > 0 : !!(r && newest && newest.headSha !== r.headSha);
        if (moved) parts.push(newCommits ? plural(newCommits, 'new commit') : 'new commits');
      }
      sort = Math.max(time(r?.updatedAt), time(newest?.updatedAt));
    } else {
      const when = r?.mergedAt ?? r?.closedAt ?? c.status?.mergedAt ?? c.status?.closedAt;
      if (isBranch) parts.push('merged');
      else {
        const age = ageText(when, now);
        parts.push(`${state === 'MERGED' ? 'merged' : 'closed'}${age ? ` ${age}` : ''}`);
      }
      parts.push(myState(newest, r));
      sort = time(when) || Math.max(time(r?.updatedAt), time(newest?.updatedAt));
    }

    const item: InboxItem = {
      id: c.id,
      group,
      label: isBranch ? (c.branch ?? c.id) : titleOf(c.link, r?.title ?? newest?.title ?? ''),
      description: parts.filter(Boolean).join(' · '),
      tooltip: tooltip(c, state, newReplies, now),
      icon: isBranch ? 'branch'
        : group === 'archive' ? (state === 'MERGED' ? 'merged' : 'closed')
        : r?.isDraft ? 'pr-draft' : 'pr',
      newReplies,
      reviews: c.locals,
    };
    if (c.link) item.link = c.link;
    if (r) item.remote = r;
    if (newCommits !== undefined && newCommits > 0) item.newCommits = newCommits;
    groups[group].push({ item, sort, hasReplies: newReplies > 0, localNone: c.locals.length === 0 });
  }

  const order = (a: Placed, b: Placed, replies: boolean): number =>
    (replies && a.hasReplies !== b.hasReplies ? (a.hasReplies ? -1 : 1) : 0)
    || b.sort - a.sort
    || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);
  groups.needsReview.sort((a, b) => order(a, b, false));
  groups.mine.sort((a, b) => order(a, b, true));
  groups.archive.sort((a, b) => order(a, b, false));

  const requests = groups.needsReview.filter((p) => p.localNone).length;
  const replies = [...groups.needsReview, ...groups.mine].filter((p) => p.hasReplies).length;
  return {
    needsReview: groups.needsReview.map((p) => p.item),
    mine: groups.mine.map((p) => p.item),
    archive: groups.archive.map((p) => p.item),
    attention: { requests, replies },
  };
}
