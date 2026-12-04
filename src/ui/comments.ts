import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import type { Anchor, Note, PrInfo, Step } from '../core/types';
import { ACTION_COMMANDS, actionBar, sanitizeMarkdown, stepMarkdown } from '../core/render';
import { diffTargets, stepRange, stepSide } from './walker';
import { parseGitUri } from './uris';

function md(value: string): vscode.MarkdownString {
  const m = new vscode.MarkdownString(value, true);
  m.isTrusted = { enabledCommands: [...ACTION_COMMANDS, 'scriptedreview.openLocation'] };
  m.supportThemeIcons = true;
  return m;
}

const isHttp = (u: string | undefined): u is string => !!u && /^https?:\/\//i.test(u);

function rangeOf(a: Anchor): vscode.Range {
  const start = Math.max(0, a.line - 1);
  return new vscode.Range(start, 0, Math.max(start, (a.endLine ?? a.line) - 1), Number.MAX_SAFE_INTEGER);
}

/** The PR lines of a document range (a gutter "+" or a selection); undefined for a document that is not a PR side. */
export function anchorOfRange(pr: PrInfo | undefined, uri: vscode.Uri, range: vscode.Range | undefined): Anchor | undefined {
  const parsed = parseGitUri(uri);
  if (!pr || !parsed || parsed.empty || !range) return undefined;
  const side = parsed.sha === pr.baseSha && parsed.sha !== pr.headSha ? 'base' : 'head';
  const line = range.start.line + 1;
  let end = range.end.line + 1;
  if (range.end.character === 0 && range.end.line > range.start.line) end -= 1;
  return { file: parsed.path, line, ...(end > line ? { endLine: end } : {}), side };
}

/**
 * Two comment controllers (DD-26): `scriptedreview` holds the step threads (its reply box asks Copilot) and
 * `scriptedreview-notes` holds the reviewer's own comments and drafts (its reply box writes a comment).
 */
export class StepComments implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController('scriptedreview', 'ScriptedReview');
  private readonly notes = vscode.comments.createCommentController('scriptedreview-notes', 'ScriptedReview comments');
  private readonly threads = new Map<string, vscode.CommentThread>();
  private readonly byThread = new WeakMap<vscode.CommentThread, string>();
  private readonly byComment = new WeakMap<vscode.Comment, string>();
  private readonly noteThreads = new Map<string, vscode.CommentThread>();
  private readonly noteByThread = new WeakMap<vscode.CommentThread, string>();
  private readonly noteByComment = new WeakMap<vscode.Comment, string>();
  private readonly drafts = new Set<vscode.CommentThread>();
  private readonly draftAnchors = new WeakMap<vscode.CommentThread, Anchor>();
  /** Steps whose finding text is being edited in place (first comment in Editing mode). */
  private readonly editing = new Set<string>();
  /** Notes being edited in place. */
  private readonly editingNotes = new Set<string>();
  /** v1.3 (DD-38): steps and notes whose posted GitHub thread is shown by the GitHub controller; they are not drawn here. */
  private hiddenPosted: ReadonlySet<string> = new Set();
  /** Id of the tour the threads were built for: a different tour starts from scratch. */
  private builtFor: string | undefined;
  private readonly sub: { dispose(): void };

  constructor(private readonly deps: ExtensionDeps) {
    this.controller.options = {
      prompt: 'Ask Copilot about this step…',
      placeHolder: 'Ask Copilot about these lines, or answer its question. Ctrl+Enter sends.',
    };
    this.notes.options = {
      prompt: 'Write your comment…',
      placeHolder: 'Your comment on these lines. It is saved with the review.',
    };
    // Gutter "+" on any line of a PR document: the reviewer's own comment (a draft thread).
    this.notes.commentingRangeProvider = {
      provideCommentingRanges: (doc) => {
        const parsed = parseGitUri(doc.uri);
        if (!parsed || parsed.empty || !this.deps.session.pr || doc.lineCount === 0) return [];
        return [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)];
      },
    };
    this.sub = deps.session.onDidChange((c) => {
      try {
        if (c.kind === 'tour') this.rebuild();
        else if (c.kind === 'step') this.updateOne(c.stepId);
        else if (c.kind === 'cursor') this.updateExpansion();
        else if (c.kind === 'notes' || c.kind === 'review' || c.kind === 'pr') { if (c.kind === 'review') this.refreshPosted(); this.syncNotes(); }
        else if (c.kind === 'cleared') this.clear();
      } catch (e) { deps.log.error(`comments update failed: ${String(e)}`); }
    });
    if (deps.session.tour) this.rebuild(); else this.syncNotes();
  }

  /** DD-38: the GitHub controller shows these posted items as GitHub threads; hide the local ones. */
  setPostedHidden(ids: ReadonlySet<string>): void {
    const same = ids.size === this.hiddenPosted.size && [...ids].every((i) => this.hiddenPosted.has(i));
    if (same) return;
    this.hiddenPosted = ids;
    this.rebuild();
  }

  private refreshPosted(): void {
    for (const id of this.threads.keys()) this.updateOne(id);
  }

  stepIdFor(thread: vscode.CommentThread): string | undefined { return this.byThread.get(thread); }

  noteIdFor(thread: vscode.CommentThread): string | undefined { return this.noteByThread.get(thread); }

  threadFor(stepId: string): vscode.CommentThread | undefined { return this.threads.get(stepId); }

  noteThreadFor(noteId: string): vscode.CommentThread | undefined { return this.noteThreads.get(noteId); }

  stepIdForComment(comment: vscode.Comment): string | undefined {
    return this.byComment.get(comment) ?? (this.editing.size === 1 ? [...this.editing][0] : undefined);
  }

  noteIdForComment(comment: vscode.Comment): string | undefined {
    return this.noteByComment.get(comment) ?? (this.editingNotes.size === 1 ? [...this.editingNotes][0] : undefined);
  }

  /** Switches the step's finding to an in-place multi-line editor. False if the step has no thread. */
  startEdit(stepId: string): boolean {
    const thread = this.threads.get(stepId);
    if (!thread) return false;
    this.editing.add(stepId);
    this.updateOne(stepId);
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return true;
  }

  /** Leaves edit mode and re-renders the thread (the session emits no change when the text is unchanged). */
  endEdit(stepId: string): void {
    if (!this.editing.delete(stepId)) return;
    this.updateOne(stepId);
  }

  startNoteEdit(noteId: string): boolean {
    const thread = this.noteThreads.get(noteId);
    const note = this.deps.session.notes.find((n) => n.id === noteId);
    if (!thread || !note) return false;
    this.editingNotes.add(noteId);
    thread.comments = this.noteComments(note);
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return true;
  }

  endNoteEdit(noteId: string): void {
    if (!this.editingNotes.delete(noteId)) return;
    this.syncNotes();
  }

  /** Opens an empty, expanded draft thread on the given lines (the reviewer types and saves a comment). */
  startDraft(anchor: Anchor): vscode.CommentThread | undefined {
    const pr = this.deps.session.pr;
    if (!pr) return undefined;
    const t = diffTargets(pr, anchor.file);
    const thread = this.notes.createCommentThread(anchor.side === 'base' ? t.base : t.head, rangeOf(anchor), []);
    thread.label = 'New comment';
    thread.contextValue = 'draft';
    thread.canReply = true;
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    this.drafts.add(thread);
    this.draftAnchors.set(thread, anchor);
    return thread;
  }

  /** The lines a draft thread (made here or by the gutter "+") is about. */
  anchorOfDraft(thread: vscode.CommentThread): Anchor | undefined {
    return this.draftAnchors.get(thread) ?? anchorOfRange(this.deps.session.pr, thread.uri, thread.range);
  }

  disposeDraft(thread: vscode.CommentThread): void {
    this.drafts.delete(thread);
    thread.dispose();
  }

  dispose(): void {
    this.sub.dispose();
    this.clear();
    this.controller.dispose();
    this.notes.dispose();
  }

  clear(): void {
    for (const t of this.threads.values()) t.dispose();
    this.threads.clear();
    for (const t of this.noteThreads.values()) t.dispose();
    this.noteThreads.clear();
    for (const t of this.drafts) t.dispose();
    this.drafts.clear();
    this.editing.clear();
    this.editingNotes.clear();
    this.builtFor = undefined;
  }

  private comments(step: Step): vscode.Comment[] {
    const tour = this.deps.session.tour!;
    const editing = this.editing.has(step.id);
    const modified = step.verdict === 'modified' && step.editedBody !== undefined;
    const bar = actionBar(step, tour);
    const posted = step.posted && isHttp(step.posted.url) ? `\n\n*Posted to GitHub* · [Open on GitHub](${step.posted.url})` : '';
    const withBar = (text: string) => md(bar ? `${text}${posted}\n\n---\n\n${bar}` : `${text}${posted}`);
    const first: vscode.Comment = editing
      ? {
        author: { name: 'Copilot · ScriptedReview' },
        body: step.editedBody ?? step.body, // plain string: the edit box shows raw markdown
        mode: vscode.CommentMode.Editing,
        contextValue: 'editing',
        label: 'editing finding',
      }
      : {
        author: { name: modified ? 'You' : 'Copilot · ScriptedReview' },
        body: withBar(modified ? sanitizeMarkdown(step.editedBody!) : stepMarkdown(step, tour)),
        mode: vscode.CommentMode.Preview,
        contextValue: `finding-${step.kind}`,
        label: step.verdict === 'pending' ? undefined : step.verdict,
      };
    this.byComment.set(first, step.id);
    const rest: vscode.Comment[] = step.thread.map((m) => ({
      author: { name: m.author === 'human' ? 'You' : 'Copilot' },
      body: md(sanitizeMarkdown(m.body)),
      mode: vscode.CommentMode.Preview,
    }));
    return [first, ...rest];
  }

  private expanded(step: Step): vscode.CommentThreadCollapsibleState {
    return step.id === this.deps.session.currentStepId
      ? vscode.CommentThreadCollapsibleState.Expanded
      : vscode.CommentThreadCollapsibleState.Collapsed;
  }

  private create(step: Step): void {
    const pr = this.deps.session.pr;
    const range = stepRange(step);
    if (!pr || !step.anchor || !range) return;
    const t = diffTargets(pr, step.anchor.file);
    const uri = stepSide(step) === 'base' ? t.base : t.head;
    const thread = this.controller.createCommentThread(uri, range, this.comments(step));
    thread.label = step.posted ? `${step.title} · Posted` : step.title;
    thread.contextValue = step.kind;
    thread.canReply = step.verdict !== 'withdrawn';
    thread.collapsibleState = this.expanded(step);
    this.threads.set(step.id, thread);
    this.byThread.set(thread, step.id);
  }

  /**
   * Recreates the step threads. For the same tour (e.g. Copilot edits it) drafts, note threads and in-place
   * edits of steps that still exist are kept; a different tour starts from scratch.
   */
  rebuild(): void {
    const tour = this.deps.session.tour;
    if (!tour) { // a review without a walk: only the comment threads remain
      for (const t of this.threads.values()) t.dispose();
      this.threads.clear();
      this.editing.clear();
      this.builtFor = undefined;
      this.syncNotes();
      return;
    }
    if (this.builtFor !== tour.id) this.clear();
    this.builtFor = tour.id;
    for (const t of this.threads.values()) t.dispose();
    this.threads.clear();
    for (const id of [...this.editing]) if (!tour.steps.some((s) => s.id === id && s.anchor)) this.editing.delete(id);
    for (const s of tour.steps) if (s.anchor && !this.hiddenPosted.has(s.id)) this.create(s);
    this.syncNotes();
  }

  private noteComments(note: Note): vscode.Comment[] {
    const editing = this.editingNotes.has(note.id);
    const posted = note.posted && isHttp(note.posted.url) ? `\n\n*Posted to GitHub* · [Open on GitHub](${note.posted.url})` : '';
    const first: vscode.Comment = editing
      ? { author: { name: 'You' }, body: note.body, mode: vscode.CommentMode.Editing, contextValue: 'noteEditing' }
      : { author: { name: 'You' }, body: md(sanitizeMarkdown(note.body) + posted), mode: vscode.CommentMode.Preview, contextValue: 'note' };
    this.noteByComment.set(first, note.id);
    const rest: vscode.Comment[] = note.thread.map((m) => ({
      author: { name: m.author === 'human' ? 'You' : 'Copilot' },
      body: md(sanitizeMarkdown(m.body)),
      mode: vscode.CommentMode.Preview,
    }));
    return [first, ...rest];
  }

  /** Creates one thread per reviewer note on its anchor lines, refreshes existing ones and drops those of deleted notes. */
  syncNotes(): void {
    const pr = this.deps.session.pr;
    if (!pr) return;
    const live = new Set<string>();
    for (const note of this.deps.session.notes ?? []) {
      if (this.hiddenPosted.has(note.id)) continue;
      live.add(note.id);
      const existing = this.noteThreads.get(note.id);
      if (existing) { existing.comments = this.noteComments(note); existing.label = note.posted ? 'Your comment · Posted' : 'Your comment'; continue; }
      const a = note.anchor;
      const t = diffTargets(pr, a.file);
      const thread = this.notes.createCommentThread(a.side === 'base' ? t.base : t.head, rangeOf(a), this.noteComments(note));
      thread.label = note.posted ? 'Your comment · Posted' : 'Your comment';
      thread.contextValue = 'note';
      thread.canReply = true;
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      this.noteThreads.set(note.id, thread);
      this.noteByThread.set(thread, note.id);
    }
    for (const [id, thread] of this.noteThreads) {
      if (live.has(id)) continue;
      thread.dispose();
      this.noteThreads.delete(id);
      this.editingNotes.delete(id);
    }
  }

  private updateOne(stepId: string): void {
    const step = this.deps.session.getStep(stepId);
    const thread = this.threads.get(stepId);
    if (!step || !thread) return;
    thread.comments = this.comments(step);
    thread.canReply = step.verdict !== 'withdrawn';
    thread.label = step.posted ? `${step.title} · Posted` : step.title;
    thread.contextValue = step.kind;
  }

  private updateExpansion(): void {
    for (const [id, thread] of this.threads) {
      const step = this.deps.session.getStep(id);
      if (!step) continue;
      const want = this.expanded(step);
      if (thread.collapsibleState !== want) thread.collapsibleState = want;
    }
  }
}
