import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { needsYou, type Need } from '../core/queue';
import type { GitHubThreads } from './conversation';

/** FR-82: Previous, position with open items, and Next as three always-visible status bar buttons. Without a walk only the count and Next show. */
export class TourStatusBar implements vscode.Disposable {
  private readonly prev = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 52);
  private readonly pos = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 51);
  private readonly next = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private readonly subs: Array<{ dispose(): void }>;

  constructor(private readonly deps: ExtensionDeps, private readonly conversation: GitHubThreads) {
    this.prev.text = '$(arrow-left)';
    this.prev.command = 'scriptedreview.prev';
    this.prev.tooltip = 'Previous step (Alt+[)';
    this.pos.command = 'scriptedreview.review.focus';
    this.next.text = 'Next $(arrow-right)';
    this.next.command = 'scriptedreview.next';
    this.next.tooltip = 'Next step (Alt+])';
    this.subs = [deps.session.onDidChange(() => this.update()), conversation.onDidChange(() => this.update())];
    this.update();
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.prev.dispose(); this.pos.dispose(); this.next.dispose();
  }

  /** Everything that waits for the reviewer, in the order Next visits it (walk steps, analyzer findings, GitHub threads). */
  needs(): Need[] {
    const { session } = this.deps;
    const tour = session.tour && !session.tour.stale ? session.tour : undefined;
    const g = this.conversation.groups();
    const fresh = [...g.open, ...g.outdated].filter((p) => p.isNew).map((p) => p.thread.id);
    const drafts = session.drafts.map((d) => d.threadId).filter((id) => { const p = this.conversation.find(id); return !!p && !p.thread.isResolved; });
    return needsYou(tour, session.currentStepId, session.findings, [...drafts, ...fresh]);
  }

  update(): void {
    const { session } = this.deps;
    const tour = session.tour && !session.tour.stale ? session.tour : undefined;
    const needs = this.needs();
    if (!tour && needs.length === 0) { this.prev.hide(); this.pos.hide(); this.next.hide(); return; }
    const n = (kind: Need['kind']) => needs.filter((x) => x.kind === kind).length;
    const parts = [[n('step'), 'walk step'], [n('finding'), 'analyzer finding'], [n('thread'), 'GitHub thread']] as const;
    const list = parts.filter(([c]) => c > 0).map(([c, w]) => `${c} ${w}${c === 1 ? '' : 's'}`).join(' · ');
    const hint = needs.length > 0 ? `${list}. Next opens them in this order.` : 'Nothing is waiting.';
    if (tour) {
      const idx = tour.steps.findIndex((s) => s.id === session.currentStepId);
      this.pos.text = `$(checklist) ${idx + 1}/${tour.steps.length} · ${needs.length > 0 ? `${needs.length} open` : 'all done'}`;
      const cur = session.currentStepId ? session.getStep(session.currentStepId) : undefined;
      this.pos.tooltip = `${cur ? `${cur.title}\n` : ''}${hint}\nShow the review in the side bar`;
      this.prev.show();
    } else {
      this.pos.text = `$(checklist) ${needs.length} open`;
      this.pos.tooltip = `${hint}\nShow the review in the side bar`;
      this.prev.hide();
    }
    this.pos.show(); this.next.show();
  }
}
