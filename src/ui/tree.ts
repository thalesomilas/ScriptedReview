import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import type { Step } from '../core/types';
import { stepMarkdown } from '../core/render';

type Node = { type: 'section'; index: number } | { type: 'step'; id: string };

const COLORS: Record<string, string> = {
  accepted: 'testing.iconPassed',
  modified: 'charts.blue',
  rejected: 'testing.iconFailed',
  skipped: 'testing.iconQueued',
  withdrawn: 'disabledForeground',
};

export function stepIcon(step: Step): string {
  switch (step.verdict) {
    case 'accepted': return 'check';
    case 'modified': return 'edit';
    case 'rejected': return 'close';
    case 'skipped': return 'circle-slash';
    case 'withdrawn': return 'eye-closed';
    default:
      if (step.kind === 'question') return 'comment-discussion';
      if (step.kind === 'issue') return 'circle-outline';
      return 'info';
  }
}

export class TourTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<Node>;
  private readonly sub: { dispose(): void };
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ExtensionDeps) {
    this.view = vscode.window.createTreeView<Node>('prwalker.tour', { treeDataProvider: this, showCollapseAll: false });
    this.sub = deps.session.onDidChange((c) => {
      if (c.kind === 'pr') return;
      this.schedule(c.kind === 'cursor' || c.kind === 'waiting');
    });
    this.updateChrome();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.sub.dispose(); this.view.dispose(); this.emitter.dispose();
  }

  private schedule(chromeOnly: boolean): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.emitter.fire(undefined);
      this.updateChrome();
      void chromeOnly;
    }, 30);
  }

  /** Reveal the current step (and the view itself). */
  async reveal(): Promise<void> {
    const id = this.deps.session.currentStepId;
    try {
      if (id) await this.view.reveal({ type: 'step', id }, { select: true, focus: false, expand: true });
      else await vscode.commands.executeCommand('prwalker.tour.focus');
    } catch (e) { this.deps.log.debug(`tree reveal failed: ${String(e)}`); }
  }

  private updateChrome(): void {
    const { session } = this.deps;
    const tour = session.tour;
    if (!tour) { this.view.message = undefined; this.view.badge = undefined; return; }
    const judged = tour.steps.filter((s) => s.verdict !== 'pending' && s.verdict !== 'withdrawn').length;
    const needing = tour.steps.filter((s) => s.kind === 'issue' && s.verdict === 'pending').length;
    let state: string;
    if (tour.stale) state = 'Tour is stale: the commits are no longer available';
    else if (session.agentWaiting) state = 'Copilot is waiting for you';
    else if (session.pendingEventCount > 0) {
      const n = session.pendingEventCount;
      state = `${n} update${n === 1 ? '' : 's'} for Copilot · they are sent with your next question`;
    } else state = 'Copilot joins when you ask';
    this.view.message = `${state} · ${judged}/${tour.steps.length} judged`;
    this.view.badge = needing > 0 ? { value: needing, tooltip: `${needing} pending verdict(s)` } : undefined;
  }

  getParent(n: Node): Node | undefined {
    if (n.type === 'section') return undefined;
    const s = this.deps.session.getStep(n.id);
    return s ? { type: 'section', index: s.sectionIndex } : undefined;
  }

  getChildren(n?: Node): Node[] {
    const tour = this.deps.session.tour;
    if (!tour) return [];
    if (!n) return tour.sections.map((_, index) => ({ type: 'section' as const, index }));
    if (n.type === 'section') return (tour.sections[n.index]?.stepIds ?? []).map((id) => ({ type: 'step' as const, id }));
    return [];
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const { session } = this.deps;
    const tour = session.tour!;
    if (n.type === 'section') {
      const sec = tour.sections[n.index];
      const item = new vscode.TreeItem(sec?.title ?? '', vscode.TreeItemCollapsibleState.Expanded);
      item.id = `sec:${tour.id}:${n.index}`;
      item.contextValue = 'section';
      return item;
    }
    const step = session.getStep(n.id) as Step;
    const current = step.id === session.currentStepId;
    const item = new vscode.TreeItem(`${current ? '▶ ' : ''}${step.title}`, vscode.TreeItemCollapsibleState.None);
    item.id = `step:${tour.id}:${step.id}`;
    item.description = step.anchor ? `${step.anchor.file.split('/').pop()}:${step.anchor.line}` : step.kind;
    const color = COLORS[step.verdict] ?? (step.kind === 'issue' ? 'editorWarning.foreground' : undefined);
    item.iconPath = new vscode.ThemeIcon(stepIcon(step),color ? new vscode.ThemeColor(color) : undefined);
    try {
      const m = new vscode.MarkdownString(stepMarkdown(step, tour));
      m.isTrusted = false;
      item.tooltip = m;
    } catch { /* tooltip optional */ }
    item.contextValue = step.kind;
    item.command = { command: 'prwalker.openStep', title: 'Open Step', arguments: [step.id] };
    return item;
  }
}
