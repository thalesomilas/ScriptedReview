import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fsp } from 'fs';
import type { ExtensionDeps } from '../extension';
import type { Anchor, RejectReason, Step, TourMode } from '../core/types';
import { continuePrompt, playbookPrompt } from '../core/playbook';
import { diffTargets, type Walker } from './walker';
import { anchorOfRange, type StepComments } from './comments';
import type { TourTree } from './tree';
import type { ReviewsView } from './reviews';
import { gitUri, parseGitUri } from './uris';
import { relativeFolder, type RecordWriter } from './recordWriter';
import { RECORD_FILE, REPORT_FILE, deleteReview, loadReview, type ReviewSummary } from '../state/reviewStore';

interface Parts { walker: Walker; comments: StepComments; tree: TourTree; writer: RecordWriter; reviews: ReviewsView }

interface AddNoteArgs { file: string; line: number; endLine?: number; side?: 'base' | 'head'; body: string }

const ASKED_KEY = 'prwalker.askedHeaderActions';

function setContext(key: string, value: boolean): void {
  void vscode.commands.executeCommand('setContext', key, value);
}

export function registerCommands(deps: ExtensionDeps, parts: Parts): void {
  const { session, log, context } = deps;
  const { walker, comments, tree, writer, reviews } = parts;

  // ---- context keys + auto-open on new tour
  let lastTourId = session.tour?.id;
  /** True while a saved review is being loaded: the open-review command shows its own step. */
  let opening = false;
  /** Reviews whose completion message was shown, so that it is shown once. */
  const completionShown = new Set<string>();
  const syncContext = () => {
    setContext('prwalker.hasTour', !!session.tour);
    setContext('prwalker.active', !!session.tour && !session.tour.stale);
    setContext('prwalker.waiting', session.agentWaiting);
    setContext('prwalker.hasPendingEvents', session.pendingEventCount > 0);
  };
  syncContext();
  const sub = session.onDidChange((c) => {
    syncContext();
    if (c.kind === 'tour' && session.tour && session.tour.id !== lastTourId) {
      lastTourId = session.tour.id;
      if (opening) return;
      void (async () => {
        try {
          await vscode.commands.executeCommand('workbench.view.extension.prwalker');
          const first = session.tour?.steps.find((s) => s.kind === 'overview') ?? session.tour?.steps[0];
          if (first) await walker.openStep(first);
          await tree.reveal();
          offerHeaderActions();
        } catch (e) { log.error(`auto-open failed: ${String(e)}`); }
      })();
    } else if (c.kind === 'cleared') {
      lastTourId = undefined;
    } else if (c.kind === 'completed') {
      void showCompletion();
    }
  });
  context.subscriptions.push({ dispose: () => sub.dispose() });

  // ---- helpers
  const resolveStep = (arg: unknown): Step | undefined => {
    let id: string | undefined;
    if (typeof arg === 'string') id = arg;
    else if (arg && typeof arg === 'object') {
      const a = arg as { type?: string; id?: string; thread?: vscode.CommentThread };
      if (a.thread) id = comments.stepIdFor(a.thread);
      else if (a.type === 'step') id = a.id;
      else id = comments.stepIdFor(arg as vscode.CommentThread);
    }
    id ??= session.currentStepId;
    return id ? session.getStep(id) : undefined;
  };
  const needStep = (arg: unknown): Step | undefined => {
    const s = resolveStep(arg);
    if (!s) void vscode.window.showInformationMessage('PRWalker: no active step. Ask Copilot to start a tour first.');
    return s;
  };
  const info = (msg: string) => { void vscode.window.showInformationMessage(msg); };
  const openFirstOpen = async (): Promise<void> => {
    const s = session.tour?.steps.find((x) => x.verdict === 'pending' && (x.kind === 'issue' || (x.kind === 'question' && x.answer === undefined)));
    if (s) await walker.openStep(s);
  };
  /** The folder the review was saved to, relative to the repository (".pr/<key>"), if it was saved. */
  const savedFolder = (): string | undefined => {
    const pr = session.pr;
    return pr && writer.lastDir && writer.lastRecordId === session.recordId ? relativeFolder(pr.repoRoot, writer.lastDir) : undefined;
  };
  const openFile = async (file: string): Promise<void> => {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(doc, { preview: false });
  };

  const fileExists = async (file: string): Promise<boolean> => { try { await fsp.stat(file); return true; } catch { return false; } };
  /** Path of review.md in `dir` if it exists. */
  const reportIn = async (dir: string | undefined): Promise<string | undefined> => {
    if (!dir) return undefined;
    const p = path.join(dir, REPORT_FILE);
    return (await fileExists(p)) ? p : undefined;
  };
  /** The report of the open review: saved first if it is missing; undefined if it still does not exist. */
  const reportOfOpen = async (): Promise<string | undefined> => {
    const have = await reportIn(writer.lastDir);
    if (have) return have;
    if (!session.tour) return undefined;
    await writer.saveNow({ force: true });
    return reportIn(writer.lastDir);
  };

  /**
   * Saves the review, then closes the walkthrough completely (session, threads, marks, contexts).
   * If the final save fails the review stays open unless the reviewer picks "Close Anyway". Returns true when closed.
   */
  const closeSession = async (mode: 'complete' | 'close', announce = false): Promise<boolean> => {
    session.finish(mode);
    const saved = await writer.saveNow();
    if (!saved) {
      const pick = await vscode.window.showErrorMessage(
        `Could not save the review: ${writer.lastError ?? 'unknown error'}`, { modal: true }, 'Close Anyway');
      if (pick !== 'Close Anyway') return false;
    }
    const rel = saved ? savedFolder() : undefined;
    const report = saved ? await reportOfOpen() : await reportIn(writer.lastDir);
    session.clear();
    comments.clear();
    setContext('prwalker.active', false);
    setContext('prwalker.hasTour', false);
    if (!announce) return true;
    const text = mode === 'complete' ? 'Review finished.' : 'Review closed.';
    void vscode.window.showInformationMessage(
      `${text}${rel ? ` Saved to ${rel}/.` : ''}`, ...(report ? ['Open Report'] : [])).then((pick) => {
      if (pick === 'Open Report' && report) void openFile(report);
    });
    return true;
  };

  // Notifications are not awaited: a command must not stay pending until the toast is dismissed.
  const showCompletion = async (): Promise<void> => {
    const id = session.recordId ?? session.tour?.id;
    if (!id || completionShown.has(id)) return;
    completionShown.add(id);
    await writer.saveNow();
    const captured = session.recordId;
    const dir = writer.lastDir;
    const steps = session.tour?.steps ?? [];
    const count = (v: string) => steps.filter((s) => s.verdict === v).length;
    const modified = count('modified');
    const parts = [`${count('accepted')} accepted`, ...(modified ? [`${modified} modified`] : []), `${count('rejected')} rejected`, `${count('skipped')} skipped`];
    const rel = savedFolder();
    const pr = session.pr;
    const canSubmit = pr?.spec.host === 'github' && !!pr.spec.number;
    const hasReport = !!(await reportIn(dir));
    const pick = await vscode.window.showInformationMessage(
      `Review complete · ${parts.join(', ')}.${rel ? ` Saved to ${rel}/.` : ''}`,
      ...(hasReport ? ['Open Report'] : []), ...(canSubmit ? ['Submit Review…'] : []), 'Finish Review');
    if (!pick) return;
    if (pick === 'Open Report') {
      const report = await reportIn(dir); // the saved folder still works after the review was closed
      if (report) await openFile(report); else info('The report is no longer there.');
      return;
    }
    if (session.recordId !== captured) { info('That review is already closed.'); return; }
    if (pick === 'Submit Review…') await vscode.commands.executeCommand('prwalker.submitReview');
    else if (pick === 'Finish Review') await vscode.commands.executeCommand('prwalker.finish');
  };
  const atEnd = () => {
    if (session.complete) { void showCompletion(); return; }
    const captured = session.recordId;
    const n = session.openCount;
    const text = n > 0 ? `This was the last step. ${n} finding${n === 1 ? ' is' : 's are'} still open.` : 'This was the last step.';
    void vscode.window.showInformationMessage(text, ...(n > 0 ? ['Show Open Finding'] : []), 'Finish Review').then((pick) => {
      if (pick && session.recordId !== captured) { info('That review is already closed.'); return; }
      if (pick === 'Show Open Finding') void openFirstOpen();
      else if (pick === 'Finish Review') void vscode.commands.executeCommand('prwalker.finish');
    });
  };
  const advance = async () => {
    const n = session.next();
    if (n) await walker.openStep(n); else atEnd();
  };
  const safe = <A extends unknown[]>(name: string, fn: (...a: A) => unknown) =>
    async (...a: A) => {
      try { await fn(...a); } catch (e) {
        log.error(`${name} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        void vscode.window.showErrorMessage(`PRWalker: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
  const openChat = async (query: string): Promise<void> => {
    try {
      await vscode.commands.executeCommand('workbench.action.chat.open', { query, mode: 'agent' });
      return;
    } catch (e) { log.debug(`chat.open with options failed: ${String(e)}`); }
    try {
      await vscode.commands.executeCommand('workbench.action.chat.open', query);
      return;
    } catch (e) { log.debug(`chat.open with string failed: ${String(e)}`); }
    await vscode.env.clipboard.writeText(query);
    void vscode.window.showInformationMessage('PRWalker: could not open Copilot Chat. The prompt was copied to the clipboard; paste it into agent mode.');
  };
  /** DD-29: asking is the only thing that calls Copilot. With no agent waiting, the chat opens with the continue prompt. */
  const callCopilot = () => {
    vscode.window.setStatusBarMessage('$(comment-discussion) Sent to Copilot', 3000);
    if (!session.agentWaiting) void openChat(continuePrompt());
  };
  /** FR-83: offer once to keep the side-bar buttons visible without hover. */
  const offerHeaderActions = () => {
    if (context.globalState.get<boolean>(ASKED_KEY)) return;
    if (vscode.workspace.getConfiguration('workbench').get<boolean>('view.alwaysShowHeaderActions') === true) return;
    void context.globalState.update(ASKED_KEY, true);
    void vscode.window.showInformationMessage(
      "Show PRWalker's side-bar buttons all the time? VS Code shows them only when the mouse is over the view.",
      'Show Always', 'Not Now').then((pick) => {
      if (pick === 'Show Always') {
        void vscode.workspace.getConfiguration('workbench').update('view.alwaysShowHeaderActions', true, vscode.ConfigurationTarget.Global);
      }
    });
  };
  const reg = (id: string, fn: (...a: never[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, safe(id, fn as (...a: unknown[]) => unknown)));
  };
  const stepIdArg = (arg: unknown): string | undefined => (typeof arg === 'string' && session.getStep(arg) ? arg : undefined);

  // ---- navigation (a step id argument moves relative to that step, so links in any thread behave as expected)
  reg('prwalker.openStep', async (arg?: unknown) => {
    const s = resolveStep(arg);
    if (s) await walker.openStep(s);
  });
  reg('prwalker.next', async (arg?: unknown) => {
    if (!session.tour) return;
    const id = stepIdArg(arg);
    if (id) session.setCurrent(id);
    await advance();
  });
  reg('prwalker.prev', async (arg?: unknown) => {
    if (!session.tour) return;
    const id = stepIdArg(arg);
    if (id) session.setCurrent(id);
    const p = session.prev();
    if (p) await walker.openStep(p);
  });

  // ---- verdicts
  reg('prwalker.accept', async (arg?: unknown) => {
    const s = needStep(arg); if (!s) return;
    session.setCurrent(s.id);
    session.setVerdict(s.id, 'accepted');
    await advance();
  });
  reg('prwalker.skip', async (arg?: unknown) => {
    const s = needStep(arg); if (!s) return;
    session.setCurrent(s.id);
    session.setVerdict(s.id, 'skipped');
    await advance();
  });
  reg('prwalker.reject', async (arg?: unknown) => {
    const s = needStep(arg); if (!s) return;
    const items: Array<vscode.QuickPickItem & { reason?: RejectReason }> = [
      { label: 'False positive', reason: 'false-positive' },
      { label: 'Already handled', reason: 'already-handled' },
      { label: 'Out of scope', reason: 'out-of-scope' },
      { label: 'Nit', reason: 'nit' },
      { label: 'Disagree', reason: 'disagree' },
      { label: '(no reason)' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: 'Reject: why?', placeHolder: 'Pick a reason' });
    if (!pick) return;
    session.setCurrent(s.id);
    session.setVerdict(s.id, 'rejected', pick.reason);
    await advance();
  });

  // ---- conversation
  reg('prwalker.ask', async (arg?: unknown) => {
    const s = needStep(arg); if (!s) return;
    const text = await vscode.window.showInputBox({ prompt: 'Ask Copilot about this step', placeHolder: s.title, ignoreFocusOut: true });
    if (!text?.trim()) return;
    session.ask(s.id, text.trim());
    callCopilot();
  });
  reg('prwalker.answer', async (arg?: unknown) => {
    const s = needStep(arg); if (!s) return;
    let text: string | undefined;
    const opts = s.question?.options ?? [];
    if (opts.length) {
      const OTHER = 'Other…';
      const pick = await vscode.window.showQuickPick([...opts, OTHER], { title: s.question?.text ?? s.title });
      if (!pick) return;
      text = pick === OTHER
        ? await vscode.window.showInputBox({ prompt: s.question?.text ?? 'Your answer', ignoreFocusOut: true })
        : pick;
    } else {
      text = await vscode.window.showInputBox({ prompt: s.question?.text ?? 'Your answer', ignoreFocusOut: true });
    }
    if (!text?.trim()) return;
    session.setCurrent(s.id);
    session.answer(s.id, text.trim());
    callCopilot();
    await advance();
  });
  reg('prwalker.modify', async (arg?: unknown, text?: unknown) => {
    const s = needStep(arg); if (!s) return;
    if (typeof text === 'string') { session.modify(s.id, text); return; } // no-UI path (tests, other extensions)
    if (session.currentStepId !== s.id) await walker.openStep(s);
    if (comments.startEdit(s.id)) return; // multi-line, in place; Save/Cancel are prwalker.saveEdit / cancelEdit
    // Steps without an anchored thread: single-line fallback.
    const typed = await vscode.window.showInputBox({
      prompt: 'Your version of the finding', value: (s.editedBody ?? s.body).replace(/\s*\n\s*/g, ' '), ignoreFocusOut: true,
    });
    if (typed === undefined || !typed.trim()) return;
    session.modify(s.id, typed.trim());
  });
  const editedStep = (comment?: vscode.Comment) => {
    const id = comment ? comments.stepIdForComment(comment) : undefined;
    return id ? session.getStep(id) : undefined;
  };
  const bodyText = (comment: vscode.Comment) => (typeof comment.body === 'string' ? comment.body : comment.body.value).trim();
  reg('prwalker.saveEdit', async (comment?: vscode.Comment) => {
    const s = editedStep(comment); if (!s || !comment) return;
    const text = bodyText(comment);
    comments.endEdit(s.id);
    if (text && text !== (s.editedBody ?? s.body).trim()) session.modify(s.id, text);
  });
  reg('prwalker.cancelEdit', async (comment?: vscode.Comment) => {
    const s = editedStep(comment); if (s) comments.endEdit(s.id);
  });

  // ---- reply box of a step thread or a note thread: asks Copilot (DD-26, DD-29)
  reg('prwalker.askReply', async (reply?: vscode.CommentReply) => {
    const text = reply?.text?.trim();
    if (!reply?.thread || !text) return;
    const id = comments.stepIdFor(reply.thread) ?? comments.noteIdFor(reply.thread);
    if (!id) return;
    session.ask(id, text);
    reply.text = '';
    callCopilot();
  });
  reg('prwalker.answerReply', async (reply?: vscode.CommentReply) => {
    const text = reply?.text?.trim();
    if (!reply?.thread || !text) return;
    const id = comments.stepIdFor(reply.thread);
    if (!id) return;
    session.answer(id, text);
    reply.text = '';
    callCopilot();
  });

  // ---- reviewer comments: drafts, save, edit, delete with undo
  reg('prwalker.saveNote', async (reply?: vscode.CommentReply) => {
    if (!reply?.thread) return;
    const text = reply.text?.trim();
    if (!text) { info('Write your comment first.'); return; }
    const anchor = comments.anchorOfDraft(reply.thread);
    if (!anchor) return;
    session.addNote(anchor, text);
    comments.disposeDraft(reply.thread);
    comments.syncNotes();
  });
  reg('prwalker.cancelDraft', async (reply?: vscode.CommentReply) => {
    if (reply?.thread) comments.disposeDraft(reply.thread);
  });
  reg('prwalker.editNote', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    if (id) comments.startNoteEdit(id);
  });
  reg('prwalker.saveNoteEdit', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    if (!id || !comment) return;
    const text = bodyText(comment);
    comments.endNoteEdit(id);
    if (text) session.editNote(id, text);
  });
  reg('prwalker.cancelNoteEdit', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    if (id) comments.endNoteEdit(id);
  });
  reg('prwalker.deleteNote', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    const removed = id ? session.deleteNote(id) : undefined;
    if (!removed) return;
    comments.syncNotes();
    void vscode.window.showInformationMessage('Comment deleted.', 'Undo').then((pick) => {
      if (pick !== 'Undo') return;
      session.restoreNote(removed);
      comments.syncNotes();
    });
  });
  reg('prwalker.addNote', async (arg?: unknown) => {
    if (!session.tour || !session.pr) { info('PRWalker: start a review first.'); return; }
    if (typeof arg === 'string') { // from a thread's action bar: a draft on the step's lines
      const s = session.getStep(arg);
      if (!s?.anchor) { info('This step has no lines to comment on.'); return; }
      if (session.currentStepId !== s.id) await walker.openStep(s);
      comments.startDraft(s.anchor);
      return;
    }
    const args = arg as Partial<AddNoteArgs> | undefined;
    if (args && typeof args.file === 'string' && typeof args.body === 'string') { // no-UI path (tests, other extensions)
      if (!args.body.trim() || typeof args.line !== 'number') return;
      const anchor: Anchor = { file: args.file, line: args.line, ...(args.endLine && args.endLine > args.line ? { endLine: args.endLine } : {}), side: args.side ?? 'head' };
      session.addNote(anchor, args.body.trim());
      comments.syncNotes();
      return;
    }
    const ed = vscode.window.activeTextEditor;
    if (!ed || !parseGitUri(ed.document.uri)) { info('PRWalker: open a PR diff and select the lines to comment on.'); return; }
    const anchor = anchorOfRange(session.pr, ed.document.uri, ed.selection);
    if (!anchor) { info('PRWalker: this document has no lines to comment on.'); return; }
    comments.startDraft(anchor);
  });
  reg('prwalker.check', async () => {
    if (!session.tour) { info('PRWalker: no active tour.'); return; }
    const items = session.requestCheck();
    if (!items.length) { info('Nothing to check yet — accept, reject or skip a finding first.'); return; }
    callCopilot();
  });

  // ---- saved reviews
  const missingSha = async (shas: string[]): Promise<string | undefined> => {
    const git = await deps.getGit();
    for (const sha of shas) {
      try { await git.run(['cat-file', '-e', `${sha}^{commit}`]); } catch { return sha; }
    }
    return undefined;
  };
  const summaryOf = (arg: unknown): ReviewSummary | undefined => {
    const a = arg as { type?: string; summary?: ReviewSummary; recordId?: string; file?: string } | undefined;
    if (!a || typeof a !== 'object') return undefined;
    if (a.type === 'review') return a.summary;
    return a.recordId && a.file ? (a as ReviewSummary) : undefined;
  };
  const pickReview = async (arg: unknown, title: string): Promise<ReviewSummary | undefined> => {
    const given = summaryOf(arg);
    if (given) return given;
    const all = await reviews.load();
    if (typeof arg === 'string') return all.find((r) => r.recordId === arg);
    if (!all.length) { info('No saved reviews yet.'); return undefined; }
    const root = (await deps.getGit()).repoRoot;
    const pick = await vscode.window.showQuickPick(
      all.map((r) => ({
        label: r.title || r.prId,
        description: `${r.prLabel} @${r.headSha.slice(0, 7)} · ${r.judged}/${r.total} · ${r.status === 'completed' ? 'completed' : 'in progress'}${r.submitted ? ' · submitted' : ''}`,
        detail: r.legacy ? 'older storage' : relativeFolder(root, r.dir),
        summary: r,
      })),
      { title, placeHolder: 'Pick a review', matchOnDetail: true });
    return pick?.summary;
  };
  /** Loads a saved review into the session and shows it; resume keeps its state, replay starts over. No chat, no events. */
  const loadSaved = async (summary: ReviewSummary, mode: 'resume' | 'replay'): Promise<void> => {
    // Clicking the review that is already open just shows its current step.
    if (mode === 'resume' && session.tour && summary.recordId === session.recordId) {
      const cur = (session.currentStepId ? session.getStep(session.currentStepId) : undefined) ?? session.tour.steps[0];
      if (cur) await walker.openStep(cur);
      return;
    }
    const git = await deps.getGit();
    const rec = await loadReview(summary.file, git.repoRoot);
    if (!rec) { void vscode.window.showErrorMessage(`PRWalker: the review "${summary.title}" could not be read.`); return; }
    const missing = await missingSha([rec.pr.baseSha, rec.pr.headSha]);
    if (missing) {
      void vscode.window.showErrorMessage(`PRWalker: cannot open "${rec.tour.title}": commit ${missing.slice(0, 12)} is not in this repository. Fetch it and try again.`);
      return;
    }
    // Everything is checked before the open review is closed; if it cannot be saved it stays open.
    if (session.tour && !(await closeSession('close'))) return; // the review that is open now is saved and closed quietly
    opening = true;
    try { session.loadRecord(rec, mode); } catch (e) {
      session.clear();
      comments.clear();
      void vscode.window.showErrorMessage(`PRWalker: This review file is damaged: ${e instanceof Error ? e.message : String(e)}`);
      return;
    } finally { opening = false; }
    if (!summary.legacy) writer.markSaved(summary.dir);
    else {
      await writer.saveNow();
      // An older-storage record moves to the review folder: delete the old file only after the new one is written.
      if (writer.lastRecordId === rec.recordId && writer.lastDir) await deleteReview(summary);
    }
    await vscode.commands.executeCommand('workbench.view.extension.prwalker');
    const step = (session.currentStepId ? session.getStep(session.currentStepId) : undefined) ?? session.tour?.steps[0];
    if (step) await walker.openStep(step);
    await tree.reveal();
    reviews.refresh();
    if (mode === 'replay') info('Opened at the first step. Your answers are kept.');
    offerHeaderActions();
  };
  reg('prwalker.openReview', async (arg?: unknown) => {
    const s = await pickReview(arg, 'Open a saved review');
    if (s) await loadSaved(s, 'resume');
  });
  reg('prwalker.replayReview', async (arg?: unknown) => {
    const s = await pickReview(arg, 'Replay a saved review from the start');
    if (s) await loadSaved(s, 'replay');
  });
  reg('prwalker.searchReviews', async () => {
    const all = await reviews.load();
    if (!all.length) { info('No saved reviews yet.'); return; }
    const pick = await vscode.window.showQuickPick(
      all.map((r) => ({
        label: r.title || r.prId,
        description: `${r.prLabel} @${r.headSha.slice(0, 7)} · ${r.status === 'completed' ? 'completed' : 'in progress'} · ${r.judged}/${r.total}`,
        detail: r.stepTitles.join(' · '),
        summary: r,
      })),
      { title: 'Search reviews', placeHolder: 'Search by title, PR, branch or step', matchOnDescription: true, matchOnDetail: true });
    if (pick) await loadSaved(pick.summary, 'resume');
  });
  reg('prwalker.refreshReviews', async () => { reviews.refresh(); });
  reg('prwalker.deleteReview', async (arg?: unknown, selected?: unknown) => {
    let list = (Array.isArray(selected) ? selected : [arg]).map(summaryOf).filter((x): x is ReviewSummary => !!x);
    if (!list.length) { const one = await pickReview(arg, 'Delete a saved review'); list = one ? [one] : []; }
    if (!list.length) return;
    const root = (await deps.getGit()).repoRoot;
    const where = (r: ReviewSummary) => (r.legacy ? 'older saved record' : relativeFolder(root, r.dir));
    const head = list.length === 1 ? `Delete the review "${list[0].title}"?` : `Delete ${list.length} reviews?`;
    const pick = await vscode.window.showWarningMessage(
      head, { modal: true, detail: `${list.map(where).join(', ')}
This removes the record and the report. It cannot be undone.` }, 'Delete');
    if (pick !== 'Delete') return;
    for (const r of list) {
      if (r.recordId === session.recordId) { // an open review is closed first, and must not be saved again
        await writer.cancel();
        session.finish('close');
        session.clear();
        comments.clear();
      }
      await deleteReview(r);
    }
    reviews.refresh();
    info(list.length === 1 ? 'Review deleted.' : `${list.length} reviews deleted.`);
  });
  reg('prwalker.openReport', async (arg?: unknown) => {
    const s = summaryOf(arg);
    if (s) {
      if (!s.report) { info('This review has no report yet. Open it to move it to the review folder.'); return; }
      await openFile(s.report);
      return;
    }
    if (!session.tour) { info('PRWalker: no review is open.'); return; }
    if (!(await writer.saveNow())) {
      void vscode.window.showWarningMessage(`PRWalker could not save the review: ${writer.lastError ?? 'unknown error'}`);
    }
    const report = await reportOfOpen();
    if (!report) { info('The review report has not been saved yet.'); return; }
    await openFile(report);
  });
  reg('prwalker.revealReview', async (arg?: unknown) => {
    const s = summaryOf(arg);
    let file = s?.file;
    if (!file) {
      if (!session.tour) { info('PRWalker: no review is open.'); return; }
      await writer.saveNow();
      if (writer.lastDir) file = path.join(writer.lastDir, RECORD_FILE);
    }
    if (!file) { info('The review is not saved yet.'); return; }
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
  });

  // ---- chat
  reg('prwalker.sendToCopilot', async () => { await openChat(continuePrompt()); });
  reg('prwalker.reviewPR', async () => {
    const target = await vscode.window.showInputBox({
      prompt: 'PR/MR number or URL, or base..head', placeHolder: '42, https://github.com/o/r/pull/42, main..feature', ignoreFocusOut: true,
    });
    if (!target?.trim()) return;
    const modes: Array<vscode.QuickPickItem & { mode: TourMode }> = [
      { label: 'Quick pass (issues & questions)', mode: 'quick' },
      { label: 'Full walkthrough (with explanations)', mode: 'full' },
    ];
    const pick = await vscode.window.showQuickPick(modes, { title: 'Review mode' });
    if (!pick) return;
    await openChat(playbookPrompt({ target: target.trim(), mode: pick.mode }));
  });

  // ---- finish and close (DD-30, DD-32): always fully closes the walkthrough
  reg('prwalker.finish', async () => {
    if (!session.tour) return;
    let mode: 'complete' | 'close' = 'complete';
    if (!session.complete) {
      const n = session.openCount;
      const pick = await vscode.window.showInformationMessage(
        n > 0 ? `${n} finding${n === 1 ? ' is' : 's are'} still open.` : 'Some steps are not finished yet.',
        { modal: true, detail: 'Finish marks the review completed. Close keeps it in progress. Either way it is saved and you can reopen it from Reviews.' },
        'Finish Anyway', 'Close for Now', ...(n > 0 ? ['Show Open Finding'] : []));
      if (pick === 'Show Open Finding') { await openFirstOpen(); return; }
      if (pick === 'Close for Now') mode = 'close';
      else if (pick !== 'Finish Anyway') return;
    }
    await closeSession(mode, true);
  });
  reg('prwalker.closeReview', async () => {
    if (session.tour) await closeSession('close', true);
  });

  // ---- navigation to code
  reg('prwalker.openWorkingFile', async () => {
    const pr = session.pr;
    if (!pr) return;
    let file: string | undefined; let line = 1;
    const ed = vscode.window.activeTextEditor;
    const parsed = ed ? parseGitUri(ed.document.uri) : undefined;
    if (ed && parsed) { file = parsed.path; line = ed.selection.active.line + 1; }
    else {
      const s = resolveStep(undefined);
      if (s?.anchor) { file = s.anchor.file; line = s.anchor.line; }
    }
    if (!file) return;
    const abs = path.join(pr.repoRoot, ...file.split('/'));
    try {
      const git = await deps.getGit();
      const head = (await git.run(['rev-parse', 'HEAD'])).trim();
      if (head !== pr.headSha) {
        void vscode.window.showWarningMessage(`Workspace HEAD (${head.slice(0, 8)}) differs from the PR head (${pr.headSha.slice(0, 8)}); line numbers may not match.`);
      }
    } catch (e) { log.debug(`rev-parse failed: ${String(e)}`); }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos) });
    } catch {
      void vscode.window.showWarningMessage(`File not found in the working tree: ${file}`);
    }
  });
  reg('prwalker.openLocation', async (arg?: unknown) => {
    const pr = session.pr;
    let a: unknown = Array.isArray(arg) ? arg[0] : arg;
    if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return; } }
    const loc = a as { file?: string; line?: number; side?: 'base' | 'head' } | undefined;
    if (!pr || !loc?.file) return;
    const line = Math.max(0, (loc.line ?? 1) - 1);
    const range = new vscode.Range(line, 0, line, 0);
    const side = loc.side ?? 'head';
    const t = diffTargets(pr, loc.file);
    if (t.file && side === 'head' && t.file.status !== 'deleted') {
      await vscode.commands.executeCommand('vscode.diff', t.base, t.head, `${path.posix.basename(loc.file)} (base ↔ PR)`, { preview: true, selection: range });
    } else {
      const uri = t.file ? (side === 'base' ? t.base : t.head) : gitUri(pr.repoRoot, side === 'base' ? pr.baseSha : pr.headSha, loc.file);
      await vscode.window.showTextDocument(uri, { preview: true, selection: range });
    }
  });
  reg('prwalker.setGitLabToken', async () => {
    const token = await vscode.window.showInputBox({ prompt: 'GitLab personal access token (read_api)', password: true, ignoreFocusOut: true });
    if (!token) return;
    await context.secrets.store('prwalker.gitlabToken', token.trim());
    void vscode.window.showInformationMessage('PRWalker: GitLab token saved.');
  });
}
