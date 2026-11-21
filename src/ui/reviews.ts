import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import type { ReviewStatus } from '../core/types';
import { listReviews, type ReviewSummary } from '../state/reviewStore';
import { RecordWriter, recordDirOf, relativeFolder, reviewFolder, reviewsRootOf } from './recordWriter';

export type ReviewNode = { type: 'group'; status: ReviewStatus } | { type: 'review'; summary: ReviewSummary };

const GROUPS: Array<{ status: ReviewStatus; label: string }> = [
  { status: 'open', label: 'In progress' },
  { status: 'completed', label: 'Completed' },
];

/** The saved reviews of the repository (DD-28), in two groups, with a watcher on the review folder. */
export class ReviewsView implements vscode.TreeDataProvider<ReviewNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ReviewNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ReviewNode>;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private list: ReviewSummary[] = [];
  private repoRoot = '';

  /** Folder of the review this window saved last, and until when its own file changes are not worth a refresh. */
  private ownDir: string | undefined;
  private ignoreOwnUntil = 0;

  constructor(private readonly deps: ExtensionDeps, writer: RecordWriter) {
    this.view = vscode.window.createTreeView<ReviewNode>('prwalker.reviews', { treeDataProvider: this, canSelectMany: true });
    this.disposables.push(
      writer.onDidSave(() => { this.ownDir = writer.lastDir; this.ignoreOwnUntil = Date.now() + 1000; this.refresh(); }),
      deps.session.onDidChange((c) => { if (c.kind === 'tour' || c.kind === 'cleared' || c.kind === 'completed') this.refresh(); }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('prwalker.reviewFolder')) { void this.watch(); this.refresh(); }
      }),
    );
    void this.watch();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.watcher?.dispose();
    for (const d of this.disposables) d.dispose();
    this.view.dispose(); this.emitter.dispose();
  }

  refresh(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.emitter.fire(undefined); }, 150);
  }

  /** Lists every review now (also used by the Open a Saved Review picker). */
  async load(): Promise<ReviewSummary[]> {
    try {
      this.repoRoot = (await this.deps.getGit()).repoRoot;
      this.list = await listReviews(reviewsRootOf(this.repoRoot), recordDirOf(this.deps.context));
    } catch (e) {
      this.deps.log.debug(`listing reviews failed: ${String(e)}`);
      this.list = [];
    }
    return this.list;
  }

  private async watch(): Promise<void> {
    this.watcher?.dispose();
    this.watcher = undefined;
    try {
      const root = (await this.deps.getGit()).repoRoot;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, `${reviewFolder()}/**`));
      // The open review's own save already refreshed the list from onDidSave: its file events are not a second refresh.
      const own = (u: vscode.Uri) => !!this.ownDir && Date.now() < this.ignoreOwnUntil && u.fsPath.toLowerCase().startsWith(this.ownDir.toLowerCase());
      w.onDidCreate((u) => { if (!own(u)) this.refresh(); });
      w.onDidChange((u) => { if (!own(u)) this.refresh(); });
      w.onDidDelete(() => this.refresh()); // deletes (also of whole folders) always refresh
      this.watcher = w;
    } catch (e) { this.deps.log.debug(`review watcher not started: ${String(e)}`); }
  }

  async getChildren(n?: ReviewNode): Promise<ReviewNode[]> {
    if (!n) {
      const all = await this.load();
      return GROUPS.filter((g) => all.some((r) => r.status === g.status)).map((g) => ({ type: 'group' as const, status: g.status }));
    }
    if (n.type === 'group') return this.list.filter((r) => r.status === n.status).map((summary) => ({ type: 'review' as const, summary }));
    return [];
  }

  getTreeItem(n: ReviewNode): vscode.TreeItem {
    if (n.type === 'group') {
      const item = new vscode.TreeItem(GROUPS.find((g) => g.status === n.status)!.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `reviews:${n.status}`;
      item.contextValue = 'reviewGroup';
      return item;
    }
    const r = n.summary;
    const open = r.recordId === this.deps.session.recordId;
    const item = new vscode.TreeItem(r.title, vscode.TreeItemCollapsibleState.None);
    item.id = `review:${r.recordId}`;
    item.description = `${open ? '● open · ' : ''}${r.prLabel} @${r.headSha.slice(0, 7)} · ${r.judged}/${r.total}${r.status === 'completed' && r.openAtFinish ? ` · ${r.openAtFinish} left open` : ''}${r.submitted ? ' · submitted' : ''}${r.legacy ? ' · older storage' : ''}`;
    item.iconPath = open
      ? new vscode.ThemeIcon('debug-stackframe')
      : r.status === 'completed' ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed')) : new vscode.ThemeIcon('circle-large-outline');
    const where = r.legacy ? 'Older storage (moves to the review folder when opened)' : relativeFolder(this.repoRoot, r.dir);
    const lines = [`Updated: ${new Date(r.updatedAt).toLocaleString()}`];
    if (r.completedAt) lines.push(`Completed: ${new Date(r.completedAt).toLocaleString()}`);
    lines.push(where);
    item.tooltip = `${r.title}\n${lines.join('\n')}${open ? '\nOpen now' : ''}`;
    item.contextValue = r.legacy ? 'review-legacy' : 'review';
    item.command = { command: 'prwalker.openReview', title: 'Open Review', arguments: [r] };
    return item;
  }
}
