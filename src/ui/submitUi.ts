import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { matchPosted } from '../core/conversation';
import { suggestOutcome } from '../core/outcome';
import { buildReviewPayload, parseRemoteSlug } from '../core/submit';
import type { Finding, Note, PrLink, ReviewEvent, Step } from '../core/types';
import { listReviewComments } from '../host/githubWrite';
import type { DiffLineCache, LineSets } from './changes';
import type { GitHubConnection } from './connection';
import type { GitHubThreads } from './conversation';
import type { InboxView } from './inbox';
import type { RefreshScheduler } from './refresh';

const EVENTS: ReviewEvent[] = ['REQUEST_CHANGES', 'APPROVE', 'COMMENT'];
const LABEL: Record<ReviewEvent, string> = { APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes', COMMENT: 'Comment' };
const DETAIL: Record<ReviewEvent, string> = {
  APPROVE: 'The changes look good. Your comments, if any, are posted with it.',
  REQUEST_CHANGES: 'The author needs to change something before merging.',
  COMMENT: 'Feedback without approving or blocking the PR.',
};

/** Items of the open review that Submit would post: accepted or modified findings and own comments that are not on GitHub yet. */
export function readyCount(session: { tour?: { steps: readonly Step[] }; notes: readonly Note[]; findings?: readonly Finding[] }): number {
  const findings = (session.tour?.steps ?? []).filter((s) => s.kind === 'issue' && !s.posted && s.anchor && (s.verdict === 'accepted' || s.verdict === 'modified')).length;
  const analyzer = (session.findings ?? []).filter((f) => !f.posted && !f.gone && (f.verdict === 'accepted' || f.verdict === 'modified')).length;
  return findings + analyzer + session.notes.filter((n) => !n.posted).length;
}

export interface SubmitParts { connection: GitHubConnection; inbox: InboxView; scheduler: RefreshScheduler; conversation: GitHubThreads }

export function registerSubmit(deps: ExtensionDeps, lines: DiffLineCache, parts: SubmitParts): void {
  const { context, session, log } = deps;
  context.subscriptions.push(vscode.commands.registerCommand('scriptedreview.submitReview', async () => {
    try { await submit(); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`submitReview failed: ${msg}`);
      void vscode.window.showErrorMessage(`ScriptedReview: submit failed. ${msg}`);
    }
  }));

  async function linkOfPr(): Promise<PrLink | undefined> {
    const pr = session.pr;
    if (!pr || pr.spec.host !== 'github' || !pr.spec.number) return undefined;
    const known = pr.link ?? parts.inbox.linkOf(pr);
    if (known) return known;
    const ep = parts.connection.endpoint();
    const remote = pr.spec.remote ?? vscode.workspace.getConfiguration('scriptedreview').get<string>('defaultRemote', 'origin');
    try {
      const url = (await (await deps.getGit()).run(['remote', 'get-url', remote])).trim();
      const slug = parseRemoteSlug(url, ep.webHost);
      if (slug && slug.host === 'github') return { server: ep.server, owner: slug.owner, repo: slug.repo, number: pr.spec.number };
    } catch { /* no such remote */ }
    return undefined;
  }

  async function submit(): Promise<void> {
    const pr = session.pr;
    if (!pr) { void vscode.window.showInformationMessage('ScriptedReview: open a pull request first.'); return; }
    const link = await linkOfPr();
    if (!link) {
      void vscode.window.showInformationMessage('Posting is supported for GitHub pull requests whose repository is on the configured GitHub server.');
      return;
    }
    const where = `#${link.number}`;

    // Diff line sets for every changed file, so the payload can tell which lines GitHub accepts.
    const sets = new Map<string, LineSets | undefined>();
    await Promise.all(pr.files.filter((f) => !f.binary).map(async (f) => {
      const s = await lines.get(f.path);
      sets.set(f.path, s);
      if (f.oldPath) sets.set(f.oldPath, s);
    }));
    const lineInDiff = (file: string, side: 'base' | 'head', line: number): boolean => {
      const s = sets.get(file);
      return !!s && (side === 'base' ? s.base : s.head).has(line);
    };
    // The record is not created yet: nothing is written if the reviewer cancels.
    const rec = { tour: session.tour, notes: [...session.notes], pr, analysis: session.analysis } as unknown as Parameters<typeof buildReviewPayload>[0];
    const preview = buildReviewPayload(rec, { event: 'COMMENT', lineInDiff });

    // 1. Outcome (the suggestion first).
    const suggested = suggestOutcome(rec, new Set(preview.items.map((i) => i.id)));
    const order = [suggested, ...EVENTS.filter((e) => e !== suggested)];
    const picked = await vscode.window.showQuickPick(
      order.map((event) => ({ label: `${LABEL[event]}${event === suggested ? ' (suggested)' : ''}`, detail: DETAIL[event], event })),
      { title: `Post review to ${where}`, placeHolder: 'How do you want to finish this review? (Esc cancels)' });
    if (!picked) return;
    const event = picked.event;

    // 2. Summary (optional).
    const summary = await vscode.window.showInputBox({
      title: `Post review to ${where}: ${LABEL[event]}`, prompt: 'Summary for the author (optional)', placeHolder: 'Leave empty to post without a summary', ignoreFocusOut: true,
    });
    if (summary === undefined) return;
    const payload = buildReviewPayload(rec, { event, lineInDiff });
    const body = [summary.trim(), payload.body].filter(Boolean).join('\n\n');
    if (event === 'COMMENT' && !payload.comments.length && !payload.moved.length && !summary.trim()) {
      void vscode.window.showInformationMessage('Nothing to post yet: add a comment or a summary, or pick Approve.');
      return;
    }

    // 3. Preview and the one modal.
    const out: string[] = [
      `# Review preview: ${where} (${link.owner}/${link.repo})`, '',
      `Outcome: **${LABEL[event]}**`, '',
      ...(payload.counts.findings > 0
        ? [`Analyzer findings: ${payload.counts.findings} posted${payload.counts.skippedFindings ? `, ${payload.counts.skippedFindings} not posted (pending, rejected, skipped or no longer reported)` : ''}`, '']
        : []),
      '## Review text', '', body || '_(empty)_', '',
      `## Comments (${payload.comments.length})`, '',
    ];
    for (const c of payload.comments) {
      const range = c.start_line ? `${c.start_line}-${c.line}` : String(c.line);
      out.push(`### ${c.path}:${range} (${c.side})`, '', c.body, '');
    }
    if (payload.moved.length) {
      out.push(`## Listed in the review text, outside the diff (${payload.moved.length})`, '');
      for (const m of payload.moved) out.push(`- ${m.title} (${m.file}:${m.line})`);
    }
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: out.join('\n') });
    await vscode.window.showTextDocument(doc, { preview: false });

    const n = payload.comments.length;
    const ok = await vscode.window.showWarningMessage(
      `Post review to ${where}: ${LABEL[event]}, ${n} comment${n === 1 ? '' : 's'}${payload.counts.findings > 0 ? ` (${payload.counts.findings} from static analysis)` : ''}?`,
      { modal: true, detail: `${link.owner}/${link.repo}. This posts to GitHub under your account.` }, 'Post Review');
    if (ok !== 'Post Review') return;
    const earlier = session.submissions[session.submissions.length - 1];
    if (earlier) {
      const again = await vscode.window.showWarningMessage(
        `You already posted a review of ${where} (${LABEL[earlier.event]}, ${new Date(earlier.at).toLocaleDateString()}). Post another?`,
        { modal: true, detail: `${earlier.url}\nOnly comments that are not on GitHub yet are posted.` }, 'Post Again');
      if (again !== 'Post Again') return;
    }

    // 4. Post, read back, record.
    const client = await parts.connection.client({ interactive: true });
    if (!client) { void vscode.window.showInformationMessage('ScriptedReview: connect to GitHub first (Reviews view, Connect to GitHub…).'); return; }
    let res: { id?: number; html_url?: string } | undefined;
    try {
      const repo = `${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}`;
      res = await client.rest<{ id?: number; html_url?: string }>('POST', `/repos/${repo}/pulls/${link.number}/reviews`, {
        commit_id: pr.headSha, body, event, comments: payload.comments,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`review post failed: ${msg}`);
      void vscode.window.showErrorMessage(`ScriptedReview: the review was not posted. ${msg}`);
      return;
    }
    const reviewId = typeof res?.id === 'number' ? res.id : undefined;
    const url = typeof res?.html_url === 'string' && /^https?:\/\//i.test(res.html_url) ? res.html_url : `${link.server.replace(/\/+$/, '')}/${link.owner}/${link.repo}/pull/${link.number}`;
    session.ensureReview();
    if (reviewId !== undefined && payload.items.length) {
      try {
        const comments = await listReviewComments(client, link, reviewId);
        for (const [itemId, c] of matchPosted(payload.items, comments)) session.setPosted(itemId, { commentId: c.id, url: c.url });
      } catch (e) { log.warn(`read-back of the posted comments failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
    session.addSubmission({ event, ...(reviewId !== undefined ? { reviewId } : {}), url, at: new Date().toISOString() });
    parts.scheduler.request('afterAction');
    void parts.conversation.load();
    void vscode.window.showInformationMessage(`Review posted to ${where} · ${LABEL[event]}`, 'Open on GitHub').then((p) => {
      if (p === 'Open on GitHub') void vscode.env.openExternal(vscode.Uri.parse(url));
    });
  }
}
