import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import { coverageOf, stepMarkdown, type Coverage } from '../core/render';
import type { ChangedFile, Finding, Note, PrInfo, Step } from '../core/types';
import { cheapPlanNames } from './analysis';
import type { SavedReview, InboxView } from './inbox';
import type { GitHubThreads } from './conversation';
import { untrusted } from './conversation';
import { RowDecorations } from './decorations';
import { prLabelOf } from './prPage';
import { readyCount } from './submitUi';

export type ReviewNode =
  | { type: 'about' } | { type: 'since' } | { type: 'walkWith' }
  | { type: 'walk' } | { type: 'section'; index: number } | { type: 'step'; id: string }
  | { type: 'files' } | { type: 'file'; path: string }
  | { type: 'analysis' } | { type: 'tool'; tool: string } | { type: 'finding'; id: string } | { type: 'run'; index: number }
  | { type: 'notes' } | { type: 'note'; id: string }
  | { type: 'conv' } | { type: 'convGroup'; which: 'resolved' | 'outdated' } | { type: 'thread'; id: string }
  | { type: 'submit' };

const COLORS: Record<string, string> = {
  accepted: 'testing.iconPassed',
  modified: 'charts.blue',
  rejected: 'testing.iconFailed',
  skipped: 'testing.iconQueued',
  withdrawn: 'disabledForeground',
};

export function stepIcon(step: Step): string {
  if (step.posted) return 'cloud-upload';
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

const LEVEL_COLORS: Record<string, string> = { error: 'editorError.foreground', warning: 'editorWarning.foreground', note: 'editorInfo.foreground' };

/** Icon of a static-analysis finding by verdict, like stepIcon does for issues. */
export function findingIcon(f: Finding): { icon: string; color?: string } {
  if (f.posted) return { icon: 'cloud-upload' };
  switch (f.verdict) {
    case 'accepted': return { icon: 'check', color: COLORS.accepted };
    case 'modified': return { icon: 'edit', color: COLORS.modified };
    case 'rejected': return { icon: 'close', color: COLORS.rejected };
    case 'skipped': return { icon: 'circle-slash', color: COLORS.skipped };
    default: return { icon: 'circle-outline', color: LEVEL_COLORS[f.level] };
  }
}

const FILE_ICONS: Record<string, string> = { added: 'diff-added', deleted: 'diff-removed', renamed: 'diff-renamed', modified: 'diff-modified' };
const NO_FINDINGS: Record<Coverage | 'none', string> = {
  none: 'no findings', walk: 'in the walk, no findings', read: 'Copilot read it, no step', unread: 'Copilot did not read its diff', unknown: 'not in the walk',
};

function words(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/**
 * The Review view (DD-36): the open PR with About, Walk, Files, My comments, Conversation and Submit.
 * It is shown only while a PR is open (`scriptedreview.hasPr`).
 */
export class ReviewView implements vscode.TreeDataProvider<ReviewNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ReviewNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ReviewNode>;
  private readonly decorations = new RowDecorations('scriptedreview-row');
  private readonly disposables: Array<{ dispose(): void }> = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly deps: ExtensionDeps,
    private readonly threads: GitHubThreads,
    private readonly inbox: InboxView,
  ) {
    this.view = vscode.window.createTreeView<ReviewNode>('scriptedreview.review', { treeDataProvider: this, showCollapseAll: false });
    this.disposables.push(
      this.decorations,
      deps.session.onDidChange((c) => { if (c.kind === 'pr' && !deps.session.pr) return; this.schedule(); }),
      threads.onDidChange(() => this.schedule()),
      inbox.onDidChangeModel(() => this.schedule()),
    );
    this.updateChrome();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    this.view.dispose(); this.emitter.dispose();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitter.fire(undefined);
      this.updateChrome();
      this.updateDecorations();
    }, 30);
  }

  /** Reveals the current step (or just focuses the view). */
  async reveal(): Promise<void> {
    const id = this.deps.session.currentStepId;
    try {
      if (id && this.deps.session.tour) await this.view.reveal({ type: 'step', id }, { select: true, focus: false, expand: true });
      else await vscode.commands.executeCommand('scriptedreview.review.focus');
    } catch (e) { this.deps.log.debug(`review reveal failed: ${String(e)}`); }
  }

  // ---------------------------------------------------------------- data

  /** The newest earlier review of the open PR at another head (DD-42), if any. */
  earlierReview(): SavedReview | undefined {
    const { session } = this.deps;
    return session.pr ? this.inbox.earlierReview(session.pr, session.recordId) : undefined;
  }

  private fileSteps(f: ChangedFile): Step[] {
    return (this.deps.session.tour?.steps ?? []).filter((s) =>
      (s.kind === 'issue' || s.kind === 'question') && s.verdict !== 'withdrawn' &&
      s.anchor && (s.anchor.file === f.path || s.anchor.file === f.oldPath));
  }

  /** undefined: no findings in the file; true: all judged. */
  private reviewed(f: ChangedFile): boolean | undefined {
    const steps = this.fileSteps(f);
    if (!steps.length) return undefined;
    return steps.every((s) => s.verdict !== 'pending' || (s.kind === 'question' && !!s.answer));
  }

  /** 3.4: which files the walk covers; undefined without a walk. */
  private coverage(): Map<string, Coverage> | undefined {
    const { pr, tour } = this.deps.session;
    return pr && tour ? coverageOf(pr.files, tour) : undefined;
  }

  /** Tools that have at least one finding, in the order of their first finding. */
  private toolNames(): string[] {
    return [...new Set(this.deps.session.findings.map((f) => f.tool))];
  }

  private unpostedNotes(): Note[] { return this.deps.session.notes.filter((n) => !n.posted); }

  private updateChrome(): void {
    const { session } = this.deps;
    const pr = session.pr;
    this.view.description = pr ? `${prLabelOf(pr)}${pr.title ? ` · ${pr.title}` : ''}` : undefined;
    const tour = session.tour;
    if (!tour) { this.view.message = undefined; return; }
    let state: string;
    if (tour.stale) state = 'The walk is stale: the commits are no longer available';
    else if (session.agentWaiting) state = 'Copilot is waiting for you';
    else if (session.pendingEventCount > 0) {
      const n = session.pendingEventCount;
      state = `${n} update${n === 1 ? '' : 's'} for Copilot · they are sent with your next question`;
    } else state = 'Copilot joins when you ask';
    this.view.message = state;
  }

  private updateDecorations(): void {
    const entries: Array<[vscode.Uri, vscode.FileDecoration]> = [];
    const pr = this.deps.session.pr;
    for (const f of pr?.files ?? []) {
      if (this.reviewed(f) === true) {
        entries.push([this.decorations.uri('file', f.path), { badge: '✓', color: new vscode.ThemeColor('testing.iconPassed'), tooltip: 'reviewed' }]);
      }
    }
    const cov = this.coverage();
    for (const f of pr?.files ?? []) {
      const c = cov?.get(f.path);
      if (c === 'unread' || c === 'unknown') {
        entries.push([this.decorations.uri('file', f.path), { badge: '○', color: new vscode.ThemeColor('scriptedreview.attentionForeground'), tooltip: c === 'unread' ? 'Copilot did not read its diff' : 'not in the walk' }]);
      }
    }
    for (const p of this.threads.groups().open) {
      if (p.isNew) entries.push([this.decorations.uri('thread', p.thread.id), { badge: '●', color: new vscode.ThemeColor('scriptedreview.attentionForeground'), tooltip: 'new reply' }]);
    }
    for (const p of this.threads.groups().outdated) {
      if (p.isNew) entries.push([this.decorations.uri('thread', p.thread.id), { badge: '●', color: new vscode.ThemeColor('scriptedreview.attentionForeground'), tooltip: 'new reply' }]);
    }
    this.decorations.set(entries);
  }

  // ---------------------------------------------------------------- tree

  getParent(n: ReviewNode): ReviewNode | undefined {
    if (n.type === 'step') {
      const s = this.deps.session.getStep(n.id);
      return s ? { type: 'section', index: s.sectionIndex } : undefined;
    }
    if (n.type === 'section') return { type: 'walk' };
    return undefined;
  }

  getChildren(n?: ReviewNode): ReviewNode[] {
    const { session } = this.deps;
    const pr = session.pr;
    if (!pr) return [];
    if (!n) {
      const out: ReviewNode[] = [{ type: 'about' }];
      if (this.earlierReview() && !session.basedOn) out.push({ type: 'since' });
      if (session.tour) out.push({ type: 'walk' }); else out.push({ type: 'walkWith' });
      out.push({ type: 'files' });
      out.push({ type: 'analysis' });
      if (this.unpostedNotes().length) out.push({ type: 'notes' });
      if (this.threads.total > 0) out.push({ type: 'conv' });
      if (pr.spec.host === 'github' && pr.spec.number) out.push({ type: 'submit' });
      return out;
    }
    switch (n.type) {
      case 'walk': return (session.tour?.sections ?? []).map((_, index) => ({ type: 'section' as const, index }));
      case 'section': return (session.tour?.sections[n.index]?.stepIds ?? []).map((id) => ({ type: 'step' as const, id }));
      case 'files': return pr.files.map((f) => ({ type: 'file' as const, path: f.path }));
      case 'analysis': {
        const a = session.analysis;
        if (!a) return [];
        const out: ReviewNode[] = this.toolNames().map((tool) => ({ type: 'tool' as const, tool }));
        a.runs.forEach((r, index) => { if (r.status !== 'ok') out.push({ type: 'run', index }); });
        return out;
      }
      case 'tool': return session.findings.filter((f) => f.tool === n.tool).map((f) => ({ type: 'finding' as const, id: f.id }));
      case 'notes': return this.unpostedNotes().map((x) => ({ type: 'note' as const, id: x.id }));
      case 'conv': {
        const g = this.threads.groups();
        const out: ReviewNode[] = g.open.map((p) => ({ type: 'thread' as const, id: p.thread.id }));
        if (g.resolved.length) out.push({ type: 'convGroup', which: 'resolved' });
        if (g.outdated.length) out.push({ type: 'convGroup', which: 'outdated' });
        return out;
      }
      case 'convGroup': {
        const g = this.threads.groups();
        return (n.which === 'resolved' ? g.resolved : g.outdated).map((p) => ({ type: 'thread' as const, id: p.thread.id }));
      }
      default: return [];
    }
  }

  getTreeItem(n: ReviewNode): vscode.TreeItem {
    const { session } = this.deps;
    const pr = session.pr as PrInfo;
    const tour = session.tour;
    const mk = (label: string, state = vscode.TreeItemCollapsibleState.None) => new vscode.TreeItem(label, state);
    switch (n.type) {
      case 'about': {
        const item = mk('About this PR');
        item.id = 'rv:about';
        const adds = pr.files.reduce((x, f) => x + Math.max(0, f.additions), 0);
        const dels = pr.files.reduce((x, f) => x + Math.max(0, f.deletions), 0);
        item.description = `${pr.author ? `${pr.author} · ` : ''}${pr.commits.length} commit${pr.commits.length === 1 ? '' : 's'} · +${adds} −${dels}`;
        item.iconPath = new vscode.ThemeIcon('info');
        item.command = { command: 'scriptedreview.openAbout', title: 'About this PR' };
        item.contextValue = 'about';
        return item;
      }
      case 'since': {
        const e = this.earlierReview();
        const item = mk(`Changes since your review${e ? ` @${e.summary.headSha.slice(0, 7)}` : ''}`);
        item.id = 'rv:since';
        item.iconPath = new vscode.ThemeIcon('history');
        item.command = { command: 'scriptedreview.changesSince', title: 'Changes since your review' };
        item.contextValue = 'since';
        return item;
      }
      case 'walkWith': {
        const item = mk('Walk with Copilot…');
        item.id = 'rv:walkWith';
        item.iconPath = new vscode.ThemeIcon('sparkle');
        item.description = 'guided steps';
        item.command = { command: 'scriptedreview.walkWithCopilot', title: 'Walk with Copilot' };
        item.contextValue = 'walkWith';
        return item;
      }
      case 'walk': {
        const item = mk('Walk', vscode.TreeItemCollapsibleState.Expanded);
        item.id = 'rv:walk';
        const total = tour?.steps.length ?? 0;
        const judged = (tour?.steps ?? []).filter((s) => s.verdict !== 'pending' && s.verdict !== 'withdrawn').length;
        item.description = `${judged}/${total} judged${session.openCount ? ` · ${session.openCount} open` : ''}`;
        item.iconPath = new vscode.ThemeIcon('sparkle');
        item.contextValue = 'walk';
        return item;
      }
      case 'section': {
        const sec = tour?.sections[n.index];
        const item = mk(sec?.title ?? '', vscode.TreeItemCollapsibleState.Expanded);
        item.id = `rv:sec:${n.index}`;
        item.contextValue = 'section';
        return item;
      }
      case 'step': {
        const step = session.getStep(n.id);
        if (!step) return mk('');
        const current = step.id === session.currentStepId;
        const item = mk(`${current ? '▶ ' : ''}${step.title}`);
        item.id = `rv:step:${step.id}`;
        item.description = step.posted ? 'posted' : step.anchor ? `${step.anchor.file.split('/').pop()}:${step.anchor.line}` : step.kind;
        const color = step.posted ? undefined : COLORS[step.verdict] ?? (step.kind === 'issue' ? 'editorWarning.foreground' : undefined);
        item.iconPath = new vscode.ThemeIcon(stepIcon(step), color ? new vscode.ThemeColor(color) : undefined);
        try {
          const m = new vscode.MarkdownString(stepMarkdown(step, tour!));
          m.isTrusted = false;
          item.tooltip = m;
        } catch { /* tooltip optional */ }
        item.contextValue = step.kind;
        const posted = step.posted ? this.threads.groups() : undefined;
        const gh = posted ? [...posted.open, ...posted.resolved, ...posted.outdated].find((p) => p.postedFrom === step.id) : undefined;
        item.command = gh
          ? { command: 'scriptedreview.openThread', title: 'Open Thread', arguments: [gh.thread.id] }
          : { command: 'scriptedreview.openStep', title: 'Open Step', arguments: [step.id] };
        return item;
      }
      case 'files': {
        let total = 0; let done = 0;
        for (const f of pr.files) { const r = this.reviewed(f); if (r === undefined) continue; total++; if (r) done++; }
        const item = mk(`Files (${pr.files.length})`, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = 'rv:files';
        const cov = this.coverage();
        const blind = cov ? [...cov.values()].filter((c) => c === 'unread' || c === 'unknown').length : 0;
        const older = !!this.deps.session.tour && !this.deps.session.tour.readFiles;
        item.description = [total ? `${done} reviewed` : '', blind ? `${blind} ${older ? 'not in the walk' : 'not read by Copilot'}` : ''].filter(Boolean).join(' · ') || undefined;
        item.iconPath = new vscode.ThemeIcon('files');
        item.contextValue = 'files';
        return item;
      }
      case 'file': {
        const f = pr.files.find((x) => x.path === n.path);
        if (!f) return mk('');
        const item = mk(path.posix.basename(f.path));
        item.id = `rv:file:${pr.id}:${f.path}`;
        const dir = path.posix.dirname(f.path);
        const stat = f.binary ? 'binary' : `+${f.additions} −${f.deletions}`;
        item.description = `${stat}${dir && dir !== '.' ? ` · ${dir}` : ''}`;
        const r = this.reviewed(f);
        item.tooltip = `${f.path}${f.oldPath ? ` (renamed from ${f.oldPath})` : ''}\n${f.status} · ${stat} · ${r === true ? 'reviewed' : r === false ? 'has pending findings' : NO_FINDINGS[this.coverage()?.get(f.path) ?? 'none']}`;
        item.iconPath = new vscode.ThemeIcon(FILE_ICONS[f.status] ?? 'diff-modified');
        item.resourceUri = this.decorations.uri('file', f.path);
        item.contextValue = 'file';
        item.command = { command: 'scriptedreview.openChangedFile', title: 'Open Diff', arguments: [f.path] };
        return item;
      }
      case 'analysis': {
        const a = session.analysis;
        if (!a || (!a.runs.length && !a.findings.length)) {
          const names = cheapPlanNames(pr);
          const item = mk('Run Static Analysis…');
          item.id = 'rv:analysis';
          item.description = names.length ? names.join(', ') : 'no analyzer applies';
          item.iconPath = new vscode.ThemeIcon('beaker');
          item.contextValue = 'analysisIdle';
          item.command = { command: 'scriptedreview.runAnalysis', title: 'Run Static Analysis' };
          return item;
        }
        const live = a.findings.filter((f) => !f.gone);
        const pending = live.filter((f) => f.verdict === 'pending').length;
        const item = mk('Static analysis', live.length || a.runs.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        item.id = 'rv:analysis';
        item.description = `${live.length} finding${live.length === 1 ? '' : 's'} · ${pending} pending`;
        item.iconPath = new vscode.ThemeIcon('beaker');
        item.contextValue = 'analysis hasRuns';
        return item;
      }
      case 'tool': {
        const own = session.findings.filter((f) => f.tool === n.tool);
        const live = own.filter((f) => !f.gone);
        const pending = live.filter((f) => f.verdict === 'pending').length;
        const item = mk(`${n.tool} (${live.length})`, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `rv:tool:${n.tool}`;
        item.description = pending ? `${pending} pending` : undefined;
        item.iconPath = new vscode.ThemeIcon('tools');
        item.contextValue = pending ? 'analysisTool pending' : 'analysisTool';
        return item;
      }
      case 'finding': {
        const f = session.getFinding(n.id);
        if (!f) return mk('');
        const item = mk(`${f.ruleId ?? f.tool} ${words(f.message, 60)}`.trim());
        item.id = `rv:finding:${f.id}`;
        item.description = `${f.anchor.file.split('/').pop()}:${f.anchor.line}${f.gone ? ' · no longer reported' : ''}`;
        const ic = findingIcon(f);
        item.iconPath = new vscode.ThemeIcon(ic.icon, ic.color ? new vscode.ThemeColor(ic.color) : undefined);
        item.tooltip = [`${f.tool}${f.ruleId ? ` · ${f.ruleId}` : ''} · ${f.level}`, words(f.message, 400), `${f.anchor.file}:${f.anchor.line}`].join(String.fromCharCode(10));
        item.contextValue = f.helpUri && /^https?:[/][/]/i.test(f.helpUri) ? 'finding docs' : 'finding';
        item.command = { command: 'scriptedreview.openFinding', title: 'Open Finding', arguments: [f.id] };
        return item;
      }
      case 'run': {
        const r = session.analysis?.runs[n.index];
        if (!r) return mk('');
        const item = mk(`${r.tool}: ${r.detail ?? r.status}`);
        item.id = `rv:run:${n.index}`;
        item.iconPath = new vscode.ThemeIcon(r.status === 'failed' || r.status === 'notFound' ? 'warning' : 'circle-slash', new vscode.ThemeColor('disabledForeground'));
        item.description = r.detail ? r.status : undefined;
        item.tooltip = `${r.tool} (${r.source}): ${r.status}${r.detail ? ` — ${r.detail}` : ''}`;
        item.contextValue = 'analysisRunNote';
        return item;
      }
      case 'notes': {
        const item = mk(`My comments (${this.unpostedNotes().length})`, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = 'rv:notes';
        item.description = 'not posted';
        item.iconPath = new vscode.ThemeIcon('comment');
        item.contextValue = 'notes';
        return item;
      }
      case 'note': {
        const note = session.notes.find((x) => x.id === n.id);
        if (!note) return mk('');
        const item = mk(words(note.body, 60) || 'Comment');
        item.id = `rv:note:${note.id}`;
        item.description = `${note.anchor.file.split('/').pop()}:${note.anchor.line}`;
        item.iconPath = new vscode.ThemeIcon('comment');
        item.contextValue = 'note';
        item.command = { command: 'scriptedreview.openLocation', title: 'Open', arguments: [{ file: note.anchor.file, line: note.anchor.line, side: note.anchor.side ?? 'head' }] };
        return item;
      }
      case 'conv': {
        const fresh = this.threads.newCount;
        const item = mk(`Conversation (${this.threads.total})`, vscode.TreeItemCollapsibleState.Expanded);
        item.id = 'rv:conv';
        item.description = fresh ? `${fresh} new` : undefined;
        item.iconPath = new vscode.ThemeIcon('comment-discussion');
        item.contextValue = fresh ? 'conversation new' : 'conversation';
        return item;
      }
      case 'convGroup': {
        const g = this.threads.groups();
        const count = (n.which === 'resolved' ? g.resolved : g.outdated).length;
        const item = mk(`${n.which === 'resolved' ? 'Resolved' : 'Outdated'} (${count})`, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `rv:conv:${n.which}`;
        item.contextValue = 'convGroup';
        return item;
      }
      case 'thread': {
        const p = this.threads.find(n.id);
        if (!p) return mk('');
        const t = p.thread;
        const line = t.line ?? t.originalLine;
        const item = mk(`${path.posix.basename(t.path)}${line ? `:${line}` : ''}`);
        item.id = `rv:thread:${t.id}`;
        const newest = t.comments[t.comments.length - 1];
        item.description = newest ? `${newest.byViewer ? 'you' : newest.author}: ${words(newest.body, 40)}` : undefined;
        item.iconPath = t.isResolved
          ? new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'))
          : p.placement.kind === 'outdated' ? new vscode.ThemeIcon('history') : new vscode.ThemeIcon('comment');
        item.resourceUri = this.decorations.uri('thread', t.id);
        const tip = new vscode.MarkdownString(t.comments.slice(-3).map((c) => `**${untrusted(c.author)}**: ${untrusted(words(c.body, 300))}`).join('\n\n'));
        tip.isTrusted = false;
        item.tooltip = tip;
        item.contextValue = ['thread', t.isResolved ? 'resolved' : 'open', p.placement.kind === 'outdated' ? 'outdated' : ''].filter(Boolean).join(' ');
        item.command = { command: 'scriptedreview.openThread', title: 'Open Thread', arguments: [t.id] };
        return item;
      }
      case 'submit': {
        const ready = readyCount(session);
        const item = mk('Submit to GitHub…');
        item.id = 'rv:submit';
        item.description = ready ? `${ready} comment${ready === 1 ? '' : 's'} ready` : 'approve or comment';
        item.iconPath = new vscode.ThemeIcon('cloud-upload');
        item.command = { command: 'scriptedreview.submitReview', title: 'Submit to GitHub' };
        item.contextValue = 'submit';
        return item;
      }
    }
  }
}
