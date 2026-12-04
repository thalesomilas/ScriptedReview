// v1.4 (DD-50): the `scriptedreview-analysis` comment controller. One collapsed thread per static-analysis finding on its
// head-side lines, with Accept / Reject / Modify / Skip / Ask links, the verdict state and the Q&A thread.
import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import type { Finding } from '../core/types';
import { langOf, sanitizeMarkdown } from '../core/render';
import { diffTargets } from './walker';

/** Commands the action bar links to; the comment markdown trusts exactly these. */
export const FINDING_COMMANDS: readonly string[] = [
  'scriptedreview.accept', 'scriptedreview.reject', 'scriptedreview.modify', 'scriptedreview.skip', 'scriptedreview.ask',
];

const EDIT_LABEL = 'editing analyzer finding';

const isHttp = (u: string | undefined): u is string => !!u && /^https?:\/\//i.test(u);

/** Text from a tool or from GitHub as one inline-safe markdown run: links neutralised, markup and icon syntax escaped. */
export function inlineSafe(text: string): string {
  const one = sanitizeMarkdown(String(text ?? '')).replace(/\s+/g, ' ').trim();
  return one.replace(/[\\`*_\[\]<>&|~$#]/g, (c) => `\\${c}`);
}

function fence(code: string, lang: string): string {
  let longest = 0;
  for (const m of code.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}${lang}\n${code.replace(/\n$/, '')}\n${f}`;
}

const encodeUrl = (u: string): string => u.replace(/[<>\s()"]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/** The action bar of one finding (DD-24 style: labelled links with theme icons). */
export function findingActionBar(f: Finding): string {
  const args = encodeURIComponent(JSON.stringify([f.id]));
  const link = (command: string, icon: string, label: string, verdict?: string): string => {
    const text = verdict && f.verdict === verdict ? `**${label}**` : label;
    return `[$(${icon}) ${text}](command:${command}?${args} "${label}")`;
  };
  return [
    link('scriptedreview.accept', 'check', 'Accept', 'accepted'),
    link('scriptedreview.reject', 'close', 'Reject', 'rejected'),
    link('scriptedreview.modify', 'edit', 'Modify', 'modified'),
    link('scriptedreview.skip', 'debug-step-over', 'Skip', 'skipped'),
    link('scriptedreview.ask', 'comment-discussion', 'Ask Copilot'),
  ].join(' · ');
}

/** Markdown of the first comment of a finding thread. Everything from the tool is untrusted and escaped. */
export function findingMarkdown(f: Finding): string {
  const out: string[] = [];
  const head = `${f.ruleId ? `**${inlineSafe(f.ruleId)}** · ` : ''}${f.level} — ${inlineSafe(f.message)}`;
  out.push(head);
  if (f.verdict === 'modified' && f.editedBody) out.push(`**Your version**\n\n${sanitizeMarkdown(f.editedBody)}`);
  if (f.suggestion) out.push(`**Suggestion**\n\n${fence(f.suggestion, langOf(f.anchor.file))}`);
  if (isHttp(f.helpUri)) out.push(`[Rule documentation](${encodeUrl(f.helpUri)})`);
  const state: string[] = [];
  if (f.verdict !== 'pending') state.push(f.verdict === 'rejected' && f.rejectReason ? `Rejected · ${f.rejectReason}` : `${f.verdict[0].toUpperCase()}${f.verdict.slice(1)}`);
  if (f.gone) state.push('no longer reported by the latest run');
  if (f.posted) state.push(isHttp(f.posted.url) ? `Posted to GitHub · [Open on GitHub](${encodeUrl(f.posted.url)})` : 'Posted to GitHub');
  if (state.length) out.push(`*${state.join(' · ')}*`);
  out.push(`---\n\n${findingActionBar(f)}`);
  return out.join('\n\n');
}

function rangeOf(f: Finding): vscode.Range {
  const start = Math.max(0, f.anchor.line - 1);
  return new vscode.Range(start, 0, Math.max(start, (f.anchor.endLine ?? f.anchor.line) - 1), Number.MAX_SAFE_INTEGER);
}

function md(value: string): vscode.MarkdownString {
  const m = new vscode.MarkdownString(value, true);
  m.isTrusted = { enabledCommands: [...FINDING_COMMANDS] };
  m.supportThemeIcons = true;
  return m;
}

export class FindingThreads implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController('scriptedreview-analysis', 'Static analysis');
  private readonly threads = new Map<string, vscode.CommentThread>();
  private readonly byThread = new WeakMap<vscode.CommentThread, string>();
  private readonly byComment = new WeakMap<vscode.Comment, string>();
  private readonly editing = new Set<string>();
  private hiddenPosted: ReadonlySet<string> = new Set();
  private readonly sub: { dispose(): void };

  constructor(private readonly deps: ExtensionDeps) {
    this.controller.options = {
      prompt: 'Ask Copilot about this finding…',
      placeHolder: 'Ask Copilot about this finding. Ctrl+Enter sends.',
    };
    this.sub = deps.session.onDidChange((c) => {
      try {
        if (c.kind === 'analysis' || c.kind === 'pr') this.rebuild();
        else if (c.kind === 'finding') this.updateOne(c.id);
        else if (c.kind === 'review') this.refreshAll();
        else if (c.kind === 'cleared') this.clear();
      } catch (e) { deps.log.error(`finding threads update failed: ${String(e)}`); }
    });
    this.rebuild();
  }

  dispose(): void {
    this.sub.dispose();
    this.clear();
    this.controller.dispose();
  }

  /** DD-38: findings whose posted GitHub thread is shown by the GitHub controller are not drawn here. */
  setPostedHidden(ids: ReadonlySet<string>): void {
    const same = ids.size === this.hiddenPosted.size && [...ids].every((i) => this.hiddenPosted.has(i));
    if (same) return;
    this.hiddenPosted = ids;
    this.rebuild();
  }

  idFor(thread: vscode.CommentThread): string | undefined { return this.byThread.get(thread); }

  threadFor(id: string): vscode.CommentThread | undefined { return this.threads.get(id); }

  /** The finding of an edited (or any) comment of this controller. */
  idForComment(comment: vscode.Comment): string | undefined {
    const known = this.byComment.get(comment);
    if (known) return known;
    if (comment.label === EDIT_LABEL && this.editing.size === 1) return [...this.editing][0];
    return undefined;
  }

  count(): number { return this.threads.size; }

  /** Switches the first comment to an in-place multi-line editor. False if the finding has no thread. */
  startEdit(id: string): boolean {
    const thread = this.threads.get(id);
    if (!thread) return false;
    this.editing.add(id);
    this.updateOne(id);
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return true;
  }

  endEdit(id: string): void {
    if (!this.editing.delete(id)) return;
    this.updateOne(id);
  }

  expand(id: string): void {
    const t = this.threads.get(id);
    if (t) t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  }

  clear(): void {
    for (const t of this.threads.values()) t.dispose();
    this.threads.clear();
    this.editing.clear();
  }

  private comments(f: Finding): vscode.Comment[] {
    const tool = f.tool || 'Static analysis';
    const modified = f.verdict === 'modified' && f.editedBody !== undefined;
    const first: vscode.Comment = this.editing.has(f.id)
      ? {
        author: { name: tool },
        body: f.editedBody ?? f.message, // plain string: the edit box shows raw text
        mode: vscode.CommentMode.Editing,
        contextValue: 'editing',
        label: EDIT_LABEL,
      }
      : {
        author: { name: tool },
        body: md(findingMarkdown(f)),
        mode: vscode.CommentMode.Preview,
        contextValue: `finding-${f.level}`,
        label: f.verdict === 'pending' ? undefined : modified ? 'modified' : f.verdict,
      };
    this.byComment.set(first, f.id);
    const rest: vscode.Comment[] = f.thread.map((m) => ({
      author: { name: m.author === 'human' ? 'You' : 'Copilot' },
      body: md(sanitizeMarkdown(m.body)),
      mode: vscode.CommentMode.Preview,
    }));
    return [first, ...rest];
  }

  private contextOf(f: Finding): string {
    return `finding:${f.verdict}${isHttp(f.helpUri) ? ' docs' : ''}`;
  }

  private labelOf(f: Finding): string {
    return `${f.tool}${f.ruleId ? ` · ${f.ruleId}` : ''}${f.posted ? ' · Posted' : ''}`;
  }

  private create(f: Finding): void {
    const pr = this.deps.session.pr;
    if (!pr || f.gone || this.hiddenPosted.has(f.id)) return;
    const uri = diffTargets(pr, f.anchor.file).head;
    const thread = this.controller.createCommentThread(uri, rangeOf(f), this.comments(f));
    thread.label = this.labelOf(f);
    thread.contextValue = this.contextOf(f);
    thread.canReply = true;
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    this.threads.set(f.id, thread);
    this.byThread.set(thread, f.id);
  }

  /** Recreates the threads from the session: one per finding that is not gone and not shown as a GitHub thread. */
  rebuild(): void {
    const { session } = this.deps;
    const keep = new Set(session.findings.map((f) => f.id));
    for (const id of [...this.editing]) if (!keep.has(id)) this.editing.delete(id);
    for (const t of this.threads.values()) t.dispose();
    this.threads.clear();
    if (!session.pr) return;
    for (const f of session.findings) this.create(f);
  }

  private refreshAll(): void {
    for (const id of [...this.threads.keys()]) this.updateOne(id);
  }

  private updateOne(id: string): void {
    const f = this.deps.session.getFinding(id);
    const thread = this.threads.get(id);
    if (!f) { thread?.dispose(); this.threads.delete(id); this.editing.delete(id); return; }
    if (!thread) { this.create(f); return; }
    if (f.gone) { thread.dispose(); this.threads.delete(id); return; }
    thread.comments = this.comments(f);
    thread.label = this.labelOf(f);
    thread.contextValue = this.contextOf(f);
  }
}
