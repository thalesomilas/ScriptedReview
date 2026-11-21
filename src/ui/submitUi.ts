import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { buildReviewPayload, parseRemoteSlug } from '../core/submit';
import { submitReview } from '../host/github';
import type { DiffLineCache, LineSets } from './changes';

type Event = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
const EVENTS: Event[] = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'];

export function registerSubmit(deps: ExtensionDeps, lines: DiffLineCache): void {
  const { context, session, log } = deps;
  context.subscriptions.push(vscode.commands.registerCommand('prwalker.submitReview', async () => {
    try { await submit(); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`submitReview failed: ${msg}`);
      void vscode.window.showErrorMessage(`PRWalker: submit failed. ${msg}`);
    }
  }));

  async function submit(): Promise<void> {
    const pr = session.pr;
    if (!session.tour || !pr) { void vscode.window.showInformationMessage('PRWalker: nothing to submit yet.'); return; }
    if (pr.spec.host !== 'github' || !pr.spec.number) {
      void vscode.window.showInformationMessage('Submitting is supported for GitHub PRs in this version');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('prwalker');
    const remote = pr.spec.remote ?? cfg.get<string>('defaultRemote', 'origin');
    const git = await deps.getGit();
    let url: string;
    try { url = (await git.run(['remote', 'get-url', remote])).trim(); } catch {
      void vscode.window.showInformationMessage(`PRWalker: could not read the URL of remote '${remote}'.`);
      return;
    }
    const slug = parseRemoteSlug(url);
    if (!slug || slug.host !== 'github') {
      void vscode.window.showInformationMessage(`Submitting is supported for GitHub PRs in this version. Remote '${remote}' (${url.replace(/\/\/[^@/]*@/, '//')}) is not a GitHub repository.`);
      return;
    }

    // Event choice (default from the setting).
    const def = cfg.get<string>('submitEvent', 'COMMENT');
    const items = EVENTS.map((e) => ({ label: e, description: e === def ? 'default' : undefined, event: e }));
    items.sort((a, b) => (a.event === def ? -1 : b.event === def ? 1 : 0));
    const picked = await vscode.window.showQuickPick(items, { title: 'Submit review as', placeHolder: 'Pick the review event (Esc cancels)' });
    if (!picked) return;
    const event = picked.event;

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

    const rec = session.toRecord();
    const payload = buildReviewPayload(rec, { event, lineInDiff });

    // Preview
    const out: string[] = [
      `# Review preview: PR #${pr.spec.number} (${slug.owner}/${slug.repo})`, '',
      `Event: **${payload.event}**`, '',
      `Counts: ${Object.entries(payload.counts as unknown as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join(', ')}`, '',
      '## Review body', '', payload.body || '_(empty)_', '',
      `## Comments (${payload.comments.length})`, '',
    ];
    for (const c of payload.comments) {
      const range = c.start_line ? `${c.start_line}-${c.line}` : String(c.line);
      out.push(`### ${c.path}:${range} (${c.side})`, '', c.body, '');
    }
    out.push(`## Moved into the review body (${payload.moved.length})`, '');
    for (const m of payload.moved) out.push(`- ${m.title} (${m.file}:${m.line})`);
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: out.join('\n') });
    await vscode.window.showTextDocument(doc, { preview: false });

    const n = payload.comments.length;
    const ok = await vscode.window.showWarningMessage(
      `Submit ${n} comments to PR #${pr.spec.number} as ${payload.event}?`,
      { modal: true, detail: `${slug.owner}/${slug.repo}. This posts to GitHub under your account.` }, 'Submit');
    if (ok !== 'Submit') return;
    if (rec.submitted) {
      const again = await vscode.window.showWarningMessage(
        `This review was already submitted on ${rec.submitted.at}. Submit again?`,
        { modal: true, detail: rec.submitted.url }, 'Submit again');
      if (again !== 'Submit again') return;
    }

    let token: string;
    try {
      const auth = await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
      token = auth.accessToken;
    } catch { return; }

    try {
      const res = await submitReview({ owner: slug.owner, repo: slug.repo, number: pr.spec.number, token, payload, commitId: pr.headSha });
      session.markSubmitted({ url: res.url, at: new Date().toISOString(), event });
      log.info(`Review submitted: ${res.url}`);
      void vscode.window.showInformationMessage(`Review submitted: ${res.url}`, 'Open').then((p) => {
        if (p === 'Open') void vscode.env.openExternal(vscode.Uri.parse(res.url));
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`submitReview failed: ${msg}`);
      void vscode.window.showErrorMessage(`PRWalker: ${msg}`);
    }
  }
}
