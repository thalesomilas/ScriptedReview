import type { InboxItem, PrInfo, ReviewEvent, ReviewStatus, Tour } from '../core/types';
import { sanitizeMarkdown, settingMarkdown } from '../core/render';
import { untrusted } from './conversation';

export interface EarlierReview { headSha: string; status: ReviewStatus; event?: ReviewEvent; updatedAt: string }

const EVENT_TEXT: Record<ReviewEvent, string> = { APPROVE: 'approved', REQUEST_CHANGES: 'changes requested', COMMENT: 'commented' };

function age(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 14 * 86400) return `${Math.round(s / 86400)}d`;
  return `${Math.round(s / (7 * 86400))}w`;
}

/** "#42" for GitHub, "!7" for GitLab, else the head ref or id. */
export function prLabelOf(pr: PrInfo): string {
  const { host, number, headRef } = pr.spec;
  if (number !== undefined) return `${host === 'gitlab' ? '!' : '#'}${number}`;
  return (headRef ?? pr.id).replace(/^refs\/(heads|remotes\/[^/]+|scriptedreview\/[^/]+)\//, '');
}

/**
 * The About page (scriptedreview-doc:/pr.md, DD-36): the PR's facts, its sanitized description, the walk's setting and the
 * reviewer's earlier reviews. No command links: the actions live in the tree.
 */
export function prPageMarkdown(pr: PrInfo, tour: Tour | undefined, remote: InboxItem['remote'] | undefined, earlier: EarlierReview[]): string {
  const out: string[] = [];
  out.push(`# ${prLabelOf(pr)} ${untrusted(pr.title ?? '')}`.trim());
  const adds = pr.files.reduce((n, f) => n + Math.max(0, f.additions), 0);
  const dels = pr.files.reduce((n, f) => n + Math.max(0, f.deletions), 0);
  const facts: string[] = [];
  if (pr.author) facts.push(`by **${untrusted(pr.author)}**`);
  if (remote) facts.push(remote.isDraft ? 'draft' : remote.state.toLowerCase());
  const base = remote?.baseRef ?? pr.baseSha.slice(0, 7);
  const head = remote?.headRef ?? pr.headSha.slice(0, 7);
  facts.push(`\`${base}\` ← \`${head}\``);
  facts.push(`${pr.commits.length} commit${pr.commits.length === 1 ? '' : 's'}`);
  facts.push(`${pr.files.length} file${pr.files.length === 1 ? '' : 's'}`);
  facts.push(`+${adds} −${dels}`);
  out.push(facts.join(' · '));
  const url = pr.webUrl;
  if (url && /^https?:\/\//i.test(url)) out.push(`[Open on GitHub](${url})`);
  if (pr.body?.trim()) out.push(`## Description\n\n${untrusted(pr.body)}`);
  if (tour) out.push(`## Walk\n\n${sanitizeMarkdown(settingMarkdown(tour.setting))}`);
  if (earlier.length) {
    out.push('## Your earlier reviews of this PR\n\n' + earlier.map((e) =>
      `- \`@${e.headSha.slice(0, 7)}\` · ${e.status === 'completed' ? 'completed' : 'in progress'}${e.event ? ` · ${EVENT_TEXT[e.event]}` : ''} · ${age(e.updatedAt)} ago`).join('\n'));
  }
  return out.join('\n\n');
}
