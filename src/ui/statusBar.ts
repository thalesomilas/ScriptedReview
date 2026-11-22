import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';

/** FR-82: Previous, position with open findings, and Next as three always-visible status bar buttons. */
export class TourStatusBar implements vscode.Disposable {
  private readonly prev = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 52);
  private readonly pos = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 51);
  private readonly next = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private readonly sub: { dispose(): void };

  constructor(private readonly deps: ExtensionDeps) {
    this.prev.text = '$(arrow-left)';
    this.prev.command = 'prwalker.prev';
    this.prev.tooltip = 'Previous step (Alt+[)';
    this.pos.command = 'prwalker.review.focus';
    this.next.text = 'Next $(arrow-right)';
    this.next.command = 'prwalker.next';
    this.next.tooltip = 'Next step (Alt+])';
    this.sub = deps.session.onDidChange(() => this.update());
    this.update();
  }

  dispose(): void {
    this.sub.dispose();
    this.prev.dispose(); this.pos.dispose(); this.next.dispose();
  }

  update(): void {
    const { session } = this.deps;
    const tour = session.tour;
    if (!tour || tour.stale) { this.prev.hide(); this.pos.hide(); this.next.hide(); return; }
    const idx = tour.steps.findIndex((s) => s.id === session.currentStepId);
    const open = session.openCount;
    this.pos.text = `$(checklist) ${idx + 1}/${tour.steps.length} · ${open > 0 ? `${open} open` : 'all judged'}`;
    const cur = session.currentStepId ? session.getStep(session.currentStepId) : undefined;
    this.pos.tooltip = `${cur ? `${cur.title}\n` : ''}Show the review in the side bar`;
    this.prev.show(); this.pos.show(); this.next.show();
  }
}
