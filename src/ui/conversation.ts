import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import { placeThreads, postedIds, threadEventComments } from '../core/conversation';
import { linkKey, seenKey } from '../core/inbox';
import { sanitizeMarkdown } from '../core/render';
import type { PlacedThread, PrInfo, PrLink, PrThreads, RemoteThread, ReplyDraft, ThreadPlacement } from '../core/types';
import { fetchPrThreads } from '../host/githubQueries';
import { replyToComment, setThreadResolved } from '../host/githubWrite';
import type { SeenStore } from '../state/seenStore';
import { callCopilot } from './chat';
import type { StepComments } from './comments';
import type { GitHubConnection } from './connection';
import type { InboxView } from './inbox';
import type { LineMarks } from './marks';
import type { RefreshScheduler } from './refresh';
import { gitUri, threadDocUri } from './uris';
import { diffTargets } from './walker';

/** The commands the GitHub thread action bar may run. Bodies from GitHub are sanitized, so only these links can carry them. */
const ACTIONS = ['scriptedreview.resolveThread', 'scriptedreview.unresolveThread', 'scriptedreview.draftReply'];

function md(value: string): vscode.MarkdownString {
  const m = new vscode.MarkdownString(value, true);
  m.isTrusted = { enabledCommands: ACTIONS };
  m.supportThemeIcons = true;
  return m;
}

/** Text from GitHub: images become plain links (nothing is fetched), then links that could run commands are removed. */
export function untrusted(text: string): string {
  return sanitizeMarkdown((text ?? '').replace(/!\[([^\]\n]*)\]\(([^)\s]*)[^)]*\)/g, '[$1]($2)'));
}

function words(text: string, n: number): string {
  const w = text.replace(/\s+/g, ' ').trim().split(' ');
  return w.length <= n ? w.join(' ') : `${w.slice(0, n).join(' ')}…`;
}

function fenced(code: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((s) => s.length));
  const f = '`'.repeat(longest + 1);
  return `${f}diff\n${code}\n${f}`;
}

const isHttp = (u: string | undefined): u is string => !!u && /^https?:\/\//i.test(u);

export interface ConversationGroups { open: PlacedThread[]; resolved: PlacedThread[]; outdated: PlacedThread[] }

/**
 * The `scriptedreview-github` comment controller (DD-39): the PR's GitHub threads on the diff, Post Reply, Resolve,
 * Copilot drafts. Also the model of the Review view's Conversation group.
 */
export class GitHubThreads implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController('scriptedreview-github', 'GitHub');
  private readonly vsThreads = new Map<string, { thread: vscode.CommentThread; sig: string }>();
  private readonly idOfThread = new WeakMap<vscode.CommentThread, string>();
  private readonly idOfComment = new WeakMap<vscode.Comment, string>();
  private readonly editing = new Set<string>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private threads: PrThreads | undefined;
  private link: PrLink | undefined;
  private loadedKey: string | undefined;
  private placed: PlacedThread[] = [];
  private seq = 0;
  private timer: NodeJS.Timeout | undefined;
  private scheduler: RefreshScheduler | undefined;
  private inbox: InboxView | undefined;
  private marks: LineMarks | undefined;
  private findings: { setPostedHidden(ids: ReadonlySet<string>): void } | undefined;

  constructor(
    private readonly deps: ExtensionDeps,
    private readonly connection: GitHubConnection,
    private readonly seen: SeenStore,
    private readonly comments: StepComments,
  ) {
    this.controller.options = {
      prompt: 'Reply on GitHub…',
      placeHolder: 'Reply to this thread. It is posted to GitHub when you click Post Reply.',
    };
    this.disposables.push(
      deps.session.onDidChange((c) => {
        if (c.kind === 'cleared') { this.reset(); return; }
        if (c.kind === 'pr' || c.kind === 'tour') this.scheduleLoad();
        else if (c.kind === 'notes' || c.kind === 'review' || c.kind === 'drafts') this.place();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => void this.markVisible()),
      connection.onDidChange(() => this.scheduleLoad(true)),
    );
    const reg = (id: string, fn: (...a: never[]) => unknown) => {
      this.disposables.push(vscode.commands.registerCommand(id, async (...a: unknown[]) => {
        try { await (fn as (...x: unknown[]) => unknown)(...a); } catch (e) {
          deps.log.error(`${id} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
          void vscode.window.showErrorMessage(`ScriptedReview: ${e instanceof Error ? e.message : String(e)}`);
        }
      }));
    };
    reg('scriptedreview.postReply', (reply?: vscode.CommentReply) => this.postReply(reply));
    reg('scriptedreview.resolveThread', (arg?: unknown) => this.setResolved(arg, true));
    reg('scriptedreview.unresolveThread', (arg?: unknown) => this.setResolved(arg, false));
    reg('scriptedreview.draftReply', (arg?: unknown) => this.draftReply(arg));
    reg('scriptedreview.openThread', (arg?: unknown) => this.openThread(arg));
    reg('scriptedreview.postDraft', (c?: vscode.Comment) => this.postDraft(c));
    reg('scriptedreview.editDraft', (c?: vscode.Comment) => this.editDraft(c));
    reg('scriptedreview.saveDraftEdit', (c?: vscode.Comment) => this.saveDraftEdit(c));
    reg('scriptedreview.cancelDraftEdit', (c?: vscode.Comment) => this.cancelDraftEdit(c));
    reg('scriptedreview.discardDraft', (c?: vscode.Comment) => this.discardDraft(c));
    if (deps.session.pr) this.scheduleLoad();
  }

  /** Late wiring: these are created after the controller. */
  attach(parts: { scheduler: RefreshScheduler; inbox: InboxView; marks: LineMarks; findings?: { setPostedHidden(ids: ReadonlySet<string>): void } }): void {
    this.scheduler = parts.scheduler; this.inbox = parts.inbox; this.marks = parts.marks; this.findings = parts.findings;
    parts.marks.setThreadSource((uri) => this.rangesFor(uri));
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    this.clearThreads();
    this.controller.dispose(); this.changed.dispose();
  }

  // ---------------------------------------------------------------- model for the views

  get loaded(): boolean { return !!this.threads; }

  groups(): ConversationGroups {
    const out: ConversationGroups = { open: [], resolved: [], outdated: [] };
    for (const p of this.placed) {
      if (p.thread.isResolved) out.resolved.push(p);
      else if (p.placement.kind === 'outdated') out.outdated.push(p);
      else out.open.push(p);
    }
    return out;
  }

  get total(): number { return this.placed.length; }
  get newCount(): number { return this.placed.filter((p) => p.isNew).length; }
  find(id: string): PlacedThread | undefined { return this.placed.find((p) => p.thread.id === id); }

  /** The viewer's own unresolved threads, for the loadPR summary of a "changes since" review (DD-42). */
  async unresolvedOwn(): Promise<Array<{ id: string; path: string; line?: number; text: string }>> {
    if (this.loadedKey !== this.keyOf(this.deps.session.pr)) await this.load();
    return this.placed
      .filter((p) => !p.thread.isResolved && p.thread.comments[0]?.byViewer)
      .slice(0, 10)
      .map((p) => ({ id: `gh:${p.thread.id}`, path: p.thread.path, line: p.thread.line ?? p.thread.originalLine, text: words(p.thread.comments[0]?.body ?? '', 30) }));
  }

  /** Markdown of an outdated thread: diff excerpt and comments (read-only page). */
  threadPage(id: string): string | undefined {
    const p = this.find(id);
    if (!p) return undefined;
    const t = p.thread;
    const out = [`# ${untrusted(t.path)}${t.originalLine ? `:${t.originalLine}` : ''}`, `*${t.isResolved ? 'Resolved, ' : ''}outdated: the code changed after this thread was started.*`];
    if (t.diffHunk) out.push(fenced(t.diffHunk));
    for (const c of t.comments) out.push(`**${untrusted(c.author)}** · ${new Date(c.createdAt).toLocaleString()}\n\n${untrusted(c.body)}`);
    if (isHttp(t.url)) out.push(`[Open on GitHub](${t.url})`);
    return out.join('\n\n');
  }

  private rangesFor(uri: vscode.Uri): vscode.Range[] {
    const out: vscode.Range[] = [];
    for (const { thread } of this.vsThreads.values()) if (thread.uri.toString() === uri.toString() && thread.range) out.push(thread.range);
    return out;
  }

  // ---------------------------------------------------------------- load and place

  private keyOf(pr: PrInfo | undefined): string | undefined {
    return pr ? `${pr.id}|${pr.headSha}|${pr.repoRoot}` : undefined;
  }

  private async linkOf(pr: PrInfo): Promise<PrLink | undefined> {
    if (pr.link) return pr.link;
    if (pr.spec.host !== 'github' || !pr.spec.number) return undefined;
    try {
      const repo = (await this.connection.workspaceRepos()).find((r) => path.resolve(r.repoRoot) === path.resolve(pr.repoRoot));
      if (repo) return { server: this.connection.endpoint().server, owner: repo.owner, repo: repo.repo, number: pr.spec.number };
    } catch { /* not ready */ }
    return undefined;
  }

  private reset(): void {
    this.seq++;
    this.threads = undefined; this.link = undefined; this.loadedKey = undefined; this.placed = [];
    this.editing.clear();
    this.clearThreads();
    this.comments.setPostedHidden(new Set());
    this.findings?.setPostedHidden(new Set());
    this.changed.fire();
    this.marks?.apply();
  }

  private scheduleLoad(force = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const pr = this.deps.session.pr;
      if (!pr) { this.reset(); return; }
      if (!force && this.keyOf(pr) === this.loadedKey) { this.place(); return; }
      void this.load().catch((e) => this.deps.log.debug(`conversation load failed: ${String(e)}`));
    }, 100);
  }

  /** Fetches the PR's threads (silent) and shows them. A failure keeps what is shown. */
  async load(): Promise<void> {
    const pr = this.deps.session.pr;
    const seq = ++this.seq;
    if (!pr) { this.reset(); return; }
    const link = await this.linkOf(pr);
    const client = link ? await this.connection.client() : undefined;
    if (!link || !client) { if (seq === this.seq) this.reset(); return; }
    let threads: PrThreads;
    try { threads = await fetchPrThreads(client, link); } catch (e) {
      this.deps.log.debug(`PR threads failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (seq !== this.seq || this.deps.session.pr !== pr) return;
    this.threads = threads; this.link = link; this.loadedKey = this.keyOf(pr);
    this.place();
  }

  /** Posted steps, notes and static-analysis findings (id to GitHub comment id). */
  private postedItems(): Map<string, number> {
    const { session } = this.deps;
    const out = postedIds({ tour: session.tour, notes: [...session.notes] });
    for (const f of session.findings) if (f.posted) out.set(f.id, f.posted.commentId);
    return out;
  }

  private place(): void {
    const { session } = this.deps;
    const pr = session.pr;
    if (!pr || !this.threads || !this.link) return;
    try {
      this.placed = placeThreads({
        threads: this.threads, pinnedHead: pr.headSha, link: this.link, seen: this.seen.all(),
        posted: this.postedItems(),
      });
    } catch (e) {
      this.deps.log.error(`placing threads failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const hidden = new Set(this.placed.filter((p) => p.postedFrom && p.placement.kind === 'line').map((p) => p.postedFrom!));
    this.comments.setPostedHidden(hidden);
    this.findings?.setPostedHidden(hidden);
    this.render();
    this.changed.fire();
    void this.markVisible();
  }

  // ---------------------------------------------------------------- rendering

  private clearThreads(): void {
    for (const v of this.vsThreads.values()) v.thread.dispose();
    this.vsThreads.clear();
  }

  private draftFor(id: string): ReplyDraft | undefined {
    return this.deps.session.drafts.find((d) => d.threadId === id || d.threadId === `gh:${id}`);
  }

  private actionBar(t: RemoteThread): string {
    const arg = encodeURIComponent(JSON.stringify([t.id]));
    const links = [
      t.isResolved
        ? `[$(issue-reopened) Unresolve](command:scriptedreview.unresolveThread?${arg} "Reopen this thread on GitHub")`
        : `[$(check) Resolve](command:scriptedreview.resolveThread?${arg} "Resolve this thread on GitHub")`,
      `[$(sparkle) Draft reply with Copilot](command:scriptedreview.draftReply?${arg} "Copilot drafts a reply; you edit and post it")`,
    ];
    if (isHttp(t.url)) links.push(`[$(link-external) Open on GitHub](${t.url})`);
    return links.join(' · ');
  }

  private commentsOf(t: RemoteThread): vscode.Comment[] {
    const out: vscode.Comment[] = t.comments.map((c, i) => {
      const body = untrusted(c.body);
      const comment: vscode.Comment = {
        author: { name: c.author },
        body: md(i === 0 ? `${body}\n\n---\n\n${this.actionBar(t)}` : body),
        mode: vscode.CommentMode.Preview,
        timestamp: new Date(c.createdAt),
        label: c.byViewer ? 'you' : undefined,
        contextValue: 'ghComment',
      };
      this.idOfComment.set(comment, t.id);
      return comment;
    });
    const d = this.draftFor(t.id);
    if (d) {
      const editing = this.editing.has(t.id);
      const draft: vscode.Comment = {
        author: { name: 'Copilot' },
        label: 'Draft by Copilot — not posted',
        body: editing ? d.body : md(`${d.assessment ? `*${untrusted(d.assessment)}*\n\n` : ''}${untrusted(d.body)}`),
        mode: editing ? vscode.CommentMode.Editing : vscode.CommentMode.Preview,
        contextValue: editing ? 'ghDraftEditing' : 'ghDraft',
      };
      this.idOfComment.set(draft, t.id);
      out.push(draft);
    }
    return out;
  }

  private render(): void {
    const pr = this.deps.session.pr;
    if (!pr) return;
    const live = new Set<string>();
    for (const p of this.placed) {
      if (p.placement.kind !== 'line') continue;
      try { this.ensure(pr, p, p.placement); live.add(p.thread.id); } catch (e) { this.deps.log.error(`thread render failed: ${String(e)}`); }
    }
    for (const [id, v] of [...this.vsThreads]) {
      if (live.has(id)) continue;
      v.thread.dispose();
      this.vsThreads.delete(id);
    }
    this.marks?.apply();
  }

  private ensure(pr: PrInfo, p: PlacedThread, pl: Extract<ThreadPlacement, { kind: 'line' }>): void {
    const t = p.thread;
    const targets = diffTargets(pr, t.path);
    const uri = pl.side === 'base' ? targets.base : (targets.file ? targets.head : gitUri(pr.repoRoot, pr.headSha, t.path));
    const a = Math.max(0, Math.min(pl.line, pl.endLine ?? pl.line) - 1);
    const b = Math.max(0, Math.max(pl.line, pl.endLine ?? pl.line) - 1);
    const range = new vscode.Range(a, 0, b, Number.MAX_SAFE_INTEGER);
    const sig = `${uri.toString()}|${a}|${b}`;
    let v = this.vsThreads.get(t.id);
    if (v && v.sig !== sig) { v.thread.dispose(); this.vsThreads.delete(t.id); v = undefined; }
    const comments = this.commentsOf(t);
    if (!v) {
      const thread = this.controller.createCommentThread(uri, range, comments);
      thread.collapsibleState = p.isNew && !t.isResolved ? vscode.CommentThreadCollapsibleState.Expanded : vscode.CommentThreadCollapsibleState.Collapsed;
      v = { thread, sig };
      this.vsThreads.set(t.id, v);
      this.idOfThread.set(thread, t.id);
    } else v.thread.comments = comments;
    v.thread.label = p.isNew ? '● new reply' : t.isResolved ? 'Resolved' : undefined;
    v.thread.state = t.isResolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
    v.thread.contextValue = t.isResolved ? 'ghResolved' : 'ghOpen';
    v.thread.canReply = true;
  }

  // ---------------------------------------------------------------- seen state

  private async markSeen(ids: string[]): Promise<void> {
    const link = this.link;
    if (!link || !ids.length) return;
    const entries: Array<{ key: string; at: string }> = [];
    for (const id of ids) {
      const p = this.find(id);
      const at = p?.thread.comments[p.thread.comments.length - 1]?.createdAt;
      if (p && at) entries.push({ key: seenKey(link, id), at });
    }
    if (!entries.length) return;
    await this.seen.markSeen(entries);
    this.place();
    this.inbox?.rebuild();
  }

  /** Marks new threads seen that are expanded in a visible editor (DD-37). */
  private async markVisible(): Promise<void> {
    const visible = new Set(vscode.window.visibleTextEditors.map((e) => e.document.uri.toString()));
    const ids: string[] = [];
    for (const p of this.placed) {
      const v = this.vsThreads.get(p.thread.id);
      if (p.isNew && v && v.thread.collapsibleState === vscode.CommentThreadCollapsibleState.Expanded && visible.has(v.thread.uri.toString())) ids.push(p.thread.id);
    }
    if (ids.length) await this.markSeen(ids);
  }

  async markAllRead(): Promise<void> {
    await this.markSeen(this.placed.filter((p) => p.isNew).map((p) => p.thread.id));
  }

  // ---------------------------------------------------------------- actions

  private threadIdOf(arg: unknown): string | undefined {
    if (typeof arg === 'string') return arg;
    if (Array.isArray(arg)) return this.threadIdOf(arg[0]);
    if (arg && typeof arg === 'object') {
      const a = arg as { type?: string; id?: string; uri?: unknown };
      if (a.type === 'thread' && typeof a.id === 'string') return a.id;
      return this.idOfThread.get(arg as vscode.CommentThread) ?? this.idOfComment.get(arg as vscode.Comment);
    }
    return undefined;
  }

  private async interactive() {
    const client = await this.connection.client({ interactive: true });
    if (!client) void vscode.window.showInformationMessage('ScriptedReview: connect to GitHub first (Reviews view, Connect to GitHub…).');
    return client;
  }

  private async afterAction(id: string): Promise<void> {
    await this.markSeen([id]);
    await this.load();
    this.scheduler?.request('afterAction');
  }

  private async postText(id: string, text: string): Promise<boolean> {
    const p = this.find(id);
    const first = p?.thread.comments[0];
    if (!p || !first || !this.link) return false;
    const client = await this.interactive();
    if (!client) return false;
    try { await replyToComment(client, this.link, first.databaseId, text); } catch (e) {
      void vscode.window.showErrorMessage(`ScriptedReview: the reply was not posted. ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    const d = this.draftFor(id);
    if (d) this.deps.session.removeDraft(d.threadId);
    await this.afterAction(id);
    return true;
  }

  private async postReply(reply?: vscode.CommentReply): Promise<void> {
    const text = reply?.text?.trim();
    const id = reply?.thread ? this.idOfThread.get(reply.thread) : undefined;
    if (!reply || !text || !id) return;
    if (await this.postText(id, text)) reply.text = '';
  }

  private async setResolved(arg: unknown, resolved: boolean): Promise<void> {
    const id = this.threadIdOf(arg);
    if (!id || !this.find(id)) return;
    const client = await this.interactive();
    if (!client) return;
    try { await setThreadResolved(client, id, resolved); } catch (e) {
      void vscode.window.showErrorMessage(`ScriptedReview: could not ${resolved ? 'resolve' : 'reopen'} the thread. ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const v = this.vsThreads.get(id);
    if (v && resolved) v.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    await this.afterAction(id);
  }

  private async draftReply(arg: unknown): Promise<void> {
    const id = this.threadIdOf(arg);
    const p = id ? this.find(id) : undefined;
    if (!p) return;
    this.deps.session.requestThreadDraft({
      threadId: `gh:${p.thread.id}`, path: p.thread.path, line: p.thread.line ?? p.thread.originalLine,
      comments: threadEventComments(p.thread),
    });
    await this.markSeen([p.thread.id]);
    callCopilot(this.deps);
  }

  private draftOf(c?: vscode.Comment): { id: string; draft: ReplyDraft } | undefined {
    const id = c ? this.idOfComment.get(c) ?? (this.editing.size === 1 ? [...this.editing][0] : undefined) : undefined;
    const draft = id ? this.draftFor(id) : undefined;
    return id && draft ? { id, draft } : undefined;
  }

  private async postDraft(c?: vscode.Comment): Promise<void> {
    const d = this.draftOf(c);
    if (d) await this.postText(d.id, d.draft.body);
  }

  private editDraft(c?: vscode.Comment): void {
    const d = this.draftOf(c);
    if (!d) return;
    this.editing.add(d.id);
    this.place();
    const v = this.vsThreads.get(d.id);
    if (v) v.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  }

  private saveDraftEdit(c?: vscode.Comment): void {
    const d = this.draftOf(c);
    if (!d || !c) return;
    const text = (typeof c.body === 'string' ? c.body : c.body.value).trim();
    this.editing.delete(d.id);
    if (text) this.deps.session.updateDraft(d.draft.threadId, text);
    this.place();
  }

  private cancelDraftEdit(c?: vscode.Comment): void {
    const d = this.draftOf(c);
    if (!d) return;
    this.editing.delete(d.id);
    this.place();
  }

  private discardDraft(c?: vscode.Comment): void {
    const d = this.draftOf(c);
    if (!d) return;
    this.editing.delete(d.id);
    this.deps.session.removeDraft(d.draft.threadId);
  }

  /** Conversation row or thread: shows the thread (diff with the thread expanded, or the page of an outdated thread) and marks it seen. */
  private async openThread(arg: unknown): Promise<void> {
    const id = this.threadIdOf(arg);
    const p = id ? this.find(id) : undefined;
    if (!p || !id) return;
    if (p.placement.kind === 'line') {
      const line = Math.min(p.placement.line, p.placement.endLine ?? p.placement.line);
      await vscode.commands.executeCommand('scriptedreview.openLocation', { file: p.thread.path, line, side: p.placement.side });
      const v = this.vsThreads.get(id);
      if (v) v.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    } else {
      try { await vscode.commands.executeCommand('markdown.showPreview', threadDocUri(id)); } catch {
        const doc = await vscode.workspace.openTextDocument(threadDocUri(id));
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    }
    await this.markSeen([id]);
  }

  /** Posted-but-unmatched items and others stay local; this tells the status of the link for the Review view. */
  linkKey(): string | undefined { return this.link ? linkKey(this.link) : undefined; }
}

