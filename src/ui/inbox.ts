import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import { buildInbox, isNewReply, linkKey, seenKey } from '../core/inbox';
import { defaultBranch, Git } from '../core/git';
import { sanitizeMarkdown } from '../core/render';
import type {
  InboxGroup, InboxItem, InboxModel, InboxSnapshot, LocalReviewInfo, PrLink, PrLinkKey,
} from '../core/types';
import { fetchInbox } from '../host/githubQueries';
import { deleteReview, listReviews, toLocalReviewInfo, type ReviewSummary } from '../state/reviewStore';
import type { SeenStore } from '../state/seenStore';
import type { GitHubConnection } from './connection';
import type { RefreshReason, RefreshScheduler } from './refresh';
import { RowDecorations, countBadge } from './decorations';
import { recordDirOf, reviewFolder, reviewsRootOf, type RecordWriter } from './recordWriter';

export type InboxNode =
  | { type: 'start' }
  | { type: 'group'; group: InboxGroup }
  | { type: 'item'; item: InboxItem }
  | { type: 'connect' }
  | { type: 'error'; message: string }
  | { type: 'empty' };

const GROUP_LABEL: Record<InboxGroup, string> = { needsReview: 'Needs my review', mine: 'My reviews', archive: 'Archive' };
const ICONS: Record<string, string> = {
  pr: 'git-pull-request', 'pr-draft': 'git-pull-request-draft', branch: 'git-branch', merged: 'git-merge', closed: 'git-pull-request-closed',
};
const DAY = 24 * 3600 * 1000;
const SHA = /^[0-9a-f]{7,64}$/i;

/** A saved review together with the repository folder it was listed from. */
export interface SavedReview { summary: ReviewSummary; root: string; link?: PrLink }

export function gitAt(deps: ExtensionDeps, root: string): Git {
  const gitPath = vscode.workspace.getConfiguration('git').get<string>('path') || 'git';
  return new Git(root, gitPath, (m) => deps.log.debug(m));
}

/** The web page of an inbox item's pull request. */
export function itemUrl(item: InboxItem): string | undefined {
  if (item.remote?.url) return item.remote.url;
  const l = item.link;
  return l ? `${l.server.replace(/\/+$/, '')}/${l.owner}/${l.repo}/pull/${l.number}` : undefined;
}

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The Reviews view (DD-36, DD-37): Needs my review / My reviews / Archive from one merge of the GitHub inbox
 * and the saved reviews. Owns the refresh run, the attention badge and the new-reply decorations.
 */
export class InboxView implements vscode.TreeDataProvider<InboxNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<InboxNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<InboxNode>;
  readonly decorations = new RowDecorations('scriptedreview-item');
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires after the model was rebuilt (the Review view lists earlier reviews of the open PR from it). */
  readonly onDidChangeModel = this.changed.event;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private scheduler: RefreshScheduler | undefined;
  private watchers: vscode.FileSystemWatcher[] = [];
  private timer: NodeJS.Timeout | undefined;
  private saved: SavedReview[] = [];
  private repos: Array<{ owner: string; repo: string; repoRoot: string; remote: string }> = [];
  private snapshot: InboxSnapshot | undefined;
  private model: InboxModel | undefined;
  private merged: ReadonlySet<string> = new Set();
  private commits: ReadonlyMap<PrLinkKey, number> = new Map();
  private serverOrigin = 'https://github.com';
  private ownDir: string | undefined;
  private ignoreOwnUntil = 0;

  constructor(
    private readonly deps: ExtensionDeps,
    private readonly connection: GitHubConnection,
    private readonly seen: SeenStore,
    writer: RecordWriter,
  ) {
    this.view = vscode.window.createTreeView<InboxNode>('scriptedreview.reviews', { treeDataProvider: this, canSelectMany: true });
    this.disposables.push(
      this.decorations, this.changed,
      writer.onDidSave(() => { this.ownDir = writer.lastDir; this.ignoreOwnUntil = Date.now() + 1000; this.refreshLocal(); }),
      deps.session.onDidChange((c) => { if (c.kind === 'tour' || c.kind === 'cleared' || c.kind === 'completed' || c.kind === 'review') this.refreshLocal(); }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('scriptedreview.reviewFolder')) { void this.watch(); this.refreshLocal(); }
        if (e.affectsConfiguration('scriptedreview.github')) { this.scheduler?.request('config'); this.updateChrome(); }
      }),
      this.view.onDidChangeVisibility((e) => { if (e.visible) this.scheduler?.request('visible'); }),
      connection.onDidChange(() => { this.updateChrome(); this.scheduler?.request('config'); }),
    );
    void this.watch();
  }

  /** The scheduler needs `run` of this view, so it is attached after both exist. */
  attach(scheduler: RefreshScheduler): void {
    this.scheduler = scheduler;
    this.disposables.push(scheduler.onDidChange(() => { this.updateChrome(); this.emitter.fire(undefined); }));
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const w of this.watchers) w.dispose();
    for (const d of this.disposables) d.dispose();
    this.view.dispose(); this.emitter.dispose();
  }

  // ---------------------------------------------------------------- data

  /** All saved reviews of the workspace repositories (for Find…, open and delete). */
  reviews(): readonly SavedReview[] { return this.saved; }

  /** Saved reviews of one PR, newest first. */
  reviewsOfPr(link: PrLink): SavedReview[] {
    const key = linkKey(link);
    return this.saved.filter((r) => r.link && linkKey(r.link) === key).sort((a, b) => (a.summary.updatedAt < b.summary.updatedAt ? 1 : -1));
  }

  /** The GitHub PR of an open PR: its link, or one derived from the workspace repository it was loaded from. */
  linkOf(pr: { link?: PrLink; repoRoot: string; spec: { host: string; number?: number } }): PrLink | undefined {
    if (pr.link) return pr.link;
    if (pr.spec.host !== 'github' || !pr.spec.number) return undefined;
    const repo = this.repos.find((r) => path.resolve(r.repoRoot) === path.resolve(pr.repoRoot));
    return repo ? { server: this.serverOrigin, owner: repo.owner, repo: repo.repo, number: pr.spec.number } : undefined;
  }

  /** The newest earlier review of an open PR at another head (DD-42). */
  earlierReview(pr: Parameters<InboxView['linkOf']>[0] & { headSha: string }, currentRecordId?: string): SavedReview | undefined {
    const link = this.linkOf(pr);
    if (!link) return undefined;
    return this.reviewsOfPr(link).find((r) => r.summary.headSha !== pr.headSha && r.summary.recordId !== currentRecordId);
  }

  /** Re-reads the saved reviews now (Find…, open). */
  async reloadSaved(): Promise<void> { await this.loadLocal(); }

  savedById(recordId: string): SavedReview | undefined { return this.saved.find((r) => r.summary.recordId === recordId); }

  /** The saved reviews behind an inbox item, newest first. */
  savedOf(item: InboxItem): SavedReview[] {
    return item.reviews.map((r) => this.savedById(r.recordId)).filter((x): x is SavedReview => !!x);
  }

  itemOfLink(link: PrLink): InboxItem | undefined {
    const key = linkKey(link);
    const m = this.model;
    return m ? [...m.needsReview, ...m.mine, ...m.archive].find((i) => i.link && linkKey(i.link) === key) : undefined;
  }

  /** Review requests and PRs with new replies (the activity-bar badge). */
  get attention(): number { const a = this.model?.attention; return a ? a.requests + a.replies : 0; }

  private async roots(): Promise<string[]> {
    const out = new Set<string>();
    try { for (const r of await this.connection.workspaceRepos()) out.add(r.repoRoot); } catch { /* not ready */ }
    try { out.add((await this.deps.getGit()).repoRoot); } catch { /* no repository */ }
    return [...out];
  }

  private async loadLocal(): Promise<void> {
    const roots = await this.roots();
    const repos = await this.connection.workspaceRepos().catch(() => []);
    let server = 'https://github.com';
    try { server = this.connection.endpoint().server; } catch { /* default */ }
    const out: SavedReview[] = [];
    const seenIds = new Set<string>();
    for (const [i, root] of roots.entries()) {
      try {
        const list = await listReviews(reviewsRootOf(root), i === 0 ? recordDirOf(this.deps.context) : undefined,
          (where, err) => this.deps.log.debug(`skipped ${where}: ${String(err)}`));
        for (const summary of list) {
          if (seenIds.has(summary.recordId)) continue;
          seenIds.add(summary.recordId);
          let link = summary.link;
          const gh = /^github#(\d+)$/.exec(summary.prId);
          if (!link && gh) { // an older record: the PR is in the repository it was saved in
            const repo = repos.find((r) => path.resolve(r.repoRoot) === path.resolve(root));
            if (repo) link = { server, owner: repo.owner, repo: repo.repo, number: Number(gh[1]) };
          }
          out.push({ summary, root, link });
        }
      } catch (e) { this.deps.log.debug(`listing reviews failed: ${String(e)}`); }
    }
    this.saved = out;
    this.repos = repos;
    this.serverOrigin = server;
  }

  private toLocal(r: SavedReview): LocalReviewInfo {
    const info = toLocalReviewInfo(r.summary);
    if (r.link && !info.link) { info.link = r.link; delete info.branch; } // an older record: the link was derived from its repository
    return info;
  }

  private async has(git: Git, sha: string): Promise<boolean> {
    if (!SHA.test(sha)) return false;
    try { await git.run(['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; }
  }

  /** Local git facts: branch reviews already merged into their base, and new commits since the newest review of a PR. */
  private async gitFacts(): Promise<void> {
    const merged = new Set<string>();
    const commits = new Map<PrLinkKey, number>();
    try {
      const remoteBy = new Map<PrLinkKey, string>();
      for (const p of [...(this.snapshot?.requested ?? []), ...(this.snapshot?.reviewed ?? [])]) remoteBy.set(linkKey(p.link), p.headSha);
      const newest = new Map<PrLinkKey, SavedReview>();
      let budget = 40;
      for (const r of this.saved) {
        if (r.link) {
          const k = linkKey(r.link);
          const cur = newest.get(k);
          if (!cur || cur.summary.updatedAt < r.summary.updatedAt) newest.set(k, r);
        } else if (budget-- > 0) {
          const s = r.summary;
          try {
            const git = gitAt(this.deps, r.root);
            const remote = vscode.workspace.getConfiguration('scriptedreview').get<string>('defaultRemote', 'origin') || 'origin';
            const base = await defaultBranch(git, remote);
            if (base && SHA.test(s.headSha) && /^[A-Za-z0-9._\/-]+$/.test(base) && await this.has(git, s.headSha)) {
              for (const ref of [`refs/remotes/${remote}/${base}`, base]) {
                try { await git.run(['merge-base', '--is-ancestor', s.headSha, ref]); merged.add(`branch:${s.branch ?? s.prLabel}`); break; } catch { /* not merged into this ref */ }
              }
            }
          } catch (e) { this.deps.log.debug(`merged check failed: ${String(e)}`); }
        }
      }
      for (const [k, r] of newest) {
        const remoteHead = remoteBy.get(k);
        if (!remoteHead || remoteHead === r.summary.headSha || budget-- <= 0) continue;
        const git = gitAt(this.deps, r.root);
        if (await this.has(git, r.summary.headSha) && await this.has(git, remoteHead)) {
          try { commits.set(k, Number((await git.run(['rev-list', '--count', `${r.summary.headSha}..${remoteHead}`])).trim()) || 0); } catch { /* unrelated history */ }
        }
      }
    } catch (e) { this.deps.log.debug(`git facts failed: ${String(e)}`); }
    this.merged = merged;
    this.commits = commits;
  }

  /** The refresh run (RefreshScheduler): local reviews, one GitHub request, git facts, then the model. Errors reach the scheduler. */
  async run(reason: RefreshReason): Promise<{ rateLimit?: InboxSnapshot['rateLimit'] } | void> {
    void reason;
    await this.loadLocal();
    const client = await this.connection.client();
    let failure: unknown;
    let rate: InboxSnapshot['rateLimit'];
    if (!client) this.snapshot = undefined;
    else {
      try {
        const repos = (await this.connection.workspaceRepos()).map((r) => `${r.owner}/${r.repo}`);
        const localPrs = [...new Map(this.saved.filter((r) => r.link).map((r) => [linkKey(r.link!), r.link!])).values()];
        this.snapshot = await fetchInbox(client, { repos: [...new Set(repos)], localPrs, viewer: this.snapshot?.viewer });
        rate = this.snapshot.rateLimit;
      } catch (e) { failure = e; }
    }
    await this.gitFacts();
    this.rebuild();
    if (failure) throw failure;
    return { rateLimit: rate };
  }

  private buildModel(): void {
    try {
      this.model = buildInbox({
        snapshot: this.snapshot, local: this.saved.map((r) => this.toLocal(r)), seen: this.seen.all(), now: new Date(),
        mergedBranches: this.merged, newCommits: this.commits,
      });
    } catch (e) {
      this.deps.log.error(`inbox build failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Rebuilds the lists from the data at hand (no network): after seen state or the saved reviews changed. */
  rebuild(): void {
    this.buildModel();
    this.updateChrome();
    this.updateDecorations();
    this.emitter.fire(undefined);
    this.changed.fire();
  }

  /** Re-reads the saved reviews (debounced) and rebuilds; never calls GitHub. */
  refreshLocal(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.loadLocal().then(() => this.gitFacts()).then(() => this.rebuild(), () => undefined);
    }, 200);
  }

  private async watch(): Promise<void> {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
    try {
      for (const root of await this.roots()) {
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, `${reviewFolder()}/**`));
        const own = (u: vscode.Uri) => !!this.ownDir && Date.now() < this.ignoreOwnUntil && u.fsPath.toLowerCase().startsWith(this.ownDir.toLowerCase());
        w.onDidCreate((u) => { if (!own(u)) this.refreshLocal(); });
        w.onDidChange((u) => { if (!own(u)) this.refreshLocal(); });
        w.onDidDelete(() => this.refreshLocal());
        this.watchers.push(w);
      }
    } catch (e) { this.deps.log.debug(`review watcher not started: ${String(e)}`); }
  }

  // ---------------------------------------------------------------- chrome

  private updateChrome(): void {
    let desc: string | undefined;
    try {
      const st = this.connection.state;
      if (st.connected && st.login) {
        desc = `@${st.login}`;
        const host = new URL(st.server).host;
        if (host.toLowerCase() !== 'github.com') desc += ` · ${host}`;
      }
    } catch { /* not ready */ }
    try {
      const until = this.scheduler?.state.pausedUntil;
      if (until && new Date(until).getTime() > Date.now()) desc = `${desc ?? ''}${desc ? ' · ' : ''}paused until ${hhmm(until)}`;
    } catch { /* not ready */ }
    this.view.description = desc;
    const a = this.model?.attention;
    const n = a ? a.requests + a.replies : 0;
    const on = vscode.workspace.getConfiguration('scriptedreview.github').get<boolean>('notifyBadge', true);
    if (on && a && n > 0) {
      const parts: string[] = [];
      if (a.requests) parts.push(`${a.requests} review request${a.requests === 1 ? '' : 's'}`);
      if (a.replies) parts.push(`${a.replies} PR${a.replies === 1 ? '' : 's'} with new replies`);
      this.view.badge = { value: n, tooltip: parts.join(' · ') };
    } else this.view.badge = undefined;
  }

  private updateDecorations(): void {
    const m = this.model;
    if (!m) { this.decorations.set([]); return; }
    const entries: Array<[vscode.Uri, vscode.FileDecoration]> = [];
    for (const i of [...m.needsReview, ...m.mine, ...m.archive]) {
      if (i.newReplies <= 0) continue;
      entries.push([this.decorations.uri('item', i.id), {
        badge: countBadge(i.newReplies), color: new vscode.ThemeColor('scriptedreview.attentionForeground'),
        tooltip: `${i.newReplies} new repl${i.newReplies === 1 ? 'y' : 'ies'}`,
      }]);
    }
    this.decorations.set(entries);
  }

  // ---------------------------------------------------------------- actions

  /** Marks the new replies of an item's PR as seen (Mark all read). */
  async markAllRead(item: InboxItem): Promise<void> {
    if (!item.link || !item.remote) return;
    const link = item.link;
    const seen = this.seen.all();
    const entries = item.remote.threads
      .filter((t) => t.newest && isNewReply(t, seen[seenKey(link, t.id)]))
      .map((t) => ({ key: seenKey(link, t.id), at: t.newest!.at }));
    if (entries.length) await this.seen.markSeen(entries);
    this.rebuild();
  }

  /** DD-41: one modal, then deletes the archived reviews (except those changed in the last 24 hours). */
  async cleanArchive(): Promise<void> {
    const archive = this.model?.archive ?? [];
    const open = this.deps.session.recordId;
    const doomed: Array<{ item: InboxItem; saved: SavedReview }> = [];
    const cutoff = Date.now() - DAY;
    for (const item of archive) {
      for (const saved of this.savedOf(item)) {
        const t = Date.parse(saved.summary.updatedAt);
        if (saved.summary.recordId === open || (Number.isFinite(t) && t > cutoff)) continue;
        doomed.push({ item, saved });
      }
    }
    if (!doomed.length) {
      void vscode.window.showInformationMessage('Nothing to clean: archived reviews changed in the last 24 hours are kept.');
      return;
    }
    const folder = reviewFolder();
    const pick = await vscode.window.showWarningMessage(
      `Delete ${doomed.length} archived review${doomed.length === 1 ? '' : 's'} from ${folder}?`,
      { modal: true, detail: 'Their PRs are merged or closed. Reviews you changed in the last 24 hours are kept. This removes the records and reports. It cannot be undone.' },
      'Delete');
    if (pick !== 'Delete') return;
    for (const d of doomed) {
      try { await deleteReview(d.saved.summary); } catch (e) { this.deps.log.error(`clean failed for ${d.saved.summary.dir}: ${String(e)}`); }
    }
    // ScriptedReview fetched refs/scriptedreview/pr/<n> for these PRs: drop the ones no review needs any more.
    const gone = new Set(doomed.map((d) => d.saved.summary.recordId));
    const done = new Map<string, { link: PrLink; root: string }>();
    for (const d of doomed) if (d.saved.link) done.set(`${d.saved.root}|${linkKey(d.saved.link)}`, { link: d.saved.link, root: d.saved.root });
    for (const { link, root } of done.values()) {
      if (this.saved.some((r) => !gone.has(r.summary.recordId) && r.link && linkKey(r.link) === linkKey(link))) continue;
      try { await gitAt(this.deps, root).run(['update-ref', '-d', `refs/scriptedreview/pr/${link.number}`]); } catch { /* ref not there */ }
    }
    await this.seen.prune([...new Set([...done.values()].map((d) => `${linkKey(d.link)}|`))]);
    await this.loadLocal();
    await this.gitFacts();
    this.rebuild();
  }

  // ---------------------------------------------------------------- tree

  getParent(): undefined { return undefined; }

  getChildren(n?: InboxNode): InboxNode[] {
    const m = this.model;
    let connected = false;
    try { connected = this.connection.state.connected; } catch { /* not ready */ }
    if (!n) {
      const none = !m || (!m.needsReview.length && !m.mine.length && !m.archive.length);
      // Not connected and nothing saved: the tree stays empty so that viewsWelcome shows, with its own start button.
      if (!connected && (!m || (none && !this.saved.length))) return [];
      // The welcome text shows only in an empty tree, so a filled one needs its own way to start a review.
      const start: InboxNode = { type: 'start' };
      if (!m) return [start];
      const groups: InboxGroup[] = ['needsReview'];
      if (m.mine.length) groups.push('mine');
      if (m.archive.length) groups.push('archive');
      return [start, ...groups.map((group) => ({ type: 'group' as const, group }))];
    }
    if (n.type !== 'group' || !m) return [];
    if (n.group === 'needsReview') {
      const out: InboxNode[] = [];
      const error = this.scheduler?.state.error;
      if (error) out.push({ type: 'error', message: error });
      if (!connected) out.push({ type: 'connect' });
      out.push(...m.needsReview.map((item) => ({ type: 'item' as const, item })));
      if (connected && !error && !m.needsReview.length) out.push({ type: 'empty' });
      return out;
    }
    return (n.group === 'mine' ? m.mine : m.archive).map((item) => ({ type: 'item' as const, item }));
  }

  getTreeItem(n: InboxNode): vscode.TreeItem {
    const m = this.model;
    switch (n.type) {
      case 'start': {
        const item = new vscode.TreeItem('Review a Branch or PR…', vscode.TreeItemCollapsibleState.None);
        item.id = 'inbox:start';
        item.iconPath = new vscode.ThemeIcon('add');
        item.command = { command: 'scriptedreview.find', title: 'Review a Branch or PR' };
        item.contextValue = 'start';
        return item;
      }
      case 'group': {
        const count = m ? m[n.group].length : 0;
        const item = new vscode.TreeItem(`${GROUP_LABEL[n.group]}${count ? ` (${count})` : ''}`, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `inbox:group:${n.group}`;
        item.contextValue = n.group === 'archive' ? 'archiveGroup' : 'inboxGroup';
        return item;
      }
      case 'connect': {
        const item = new vscode.TreeItem('Connect to GitHub…', vscode.TreeItemCollapsibleState.None);
        item.id = 'inbox:connect';
        item.iconPath = new vscode.ThemeIcon('github');
        item.description = 'optional · to see review requests and submit';
        item.command = { command: 'scriptedreview.connectGitHub', title: 'Connect to GitHub' };
        item.contextValue = 'connect';
        return item;
      }
      case 'error': {
        const item = new vscode.TreeItem(`GitHub: ${n.message.slice(0, 120)} · Retry`, vscode.TreeItemCollapsibleState.None);
        item.id = 'inbox:error';
        item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'));
        item.command = { command: 'scriptedreview.refreshReviews', title: 'Retry' };
        item.contextValue = 'error';
        return item;
      }
      case 'empty': {
        const item = new vscode.TreeItem('Nothing waiting for you', vscode.TreeItemCollapsibleState.None);
        item.id = 'inbox:empty';
        item.iconPath = new vscode.ThemeIcon('check', new vscode.ThemeColor('disabledForeground'));
        item.contextValue = 'empty';
        return item;
      }
      default: break;
    }
    const i = n.item;
    const item = new vscode.TreeItem(i.label, vscode.TreeItemCollapsibleState.None);
    item.id = `inbox:${i.group}:${i.id}`;
    item.description = i.description;
    item.iconPath = new vscode.ThemeIcon(ICONS[i.icon] ?? 'git-pull-request');
    item.resourceUri = this.decorations.uri('item', i.id);
    const tip = new vscode.MarkdownString(sanitizeMarkdown(i.tooltip));
    tip.isTrusted = false;
    item.tooltip = tip;
    item.contextValue = ['item', i.link ? 'pr' : 'branch', i.reviews.length ? 'local' : '', i.newReplies > 0 ? 'new' : ''].filter(Boolean).join(' ');
    item.command = { command: 'scriptedreview.openPullRequest', title: 'Open', arguments: [i] };
    return item;
  }
}
