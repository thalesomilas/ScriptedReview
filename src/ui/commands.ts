import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import type { Anchor, InboxItem, RejectReason, Step } from '../core/types';
import { continuePrompt } from '../core/playbook';
import { diffTargets, type Walker } from './walker';
import { anchorOfRange, type StepComments } from './comments';
import type { ReviewView } from './review';
import { gitUri, parseGitUri } from './uris';
import { relativeFolder, type RecordWriter } from './recordWriter';
import { RECORD_FILE, deleteReview } from '../state/reviewStore';
import type { GitHubConnection } from './connection';
import type { GitHubThreads } from './conversation';
import type { InboxView, SavedReview } from './inbox';
import { itemUrl } from './inbox';
import type { RefreshScheduler } from './refresh';
import type { PrActions } from './openPr';
import { callCopilot, openChat } from './chat';
import type { AnalysisController } from './analysis';
import type { FindingThreads } from './analysisThreads';
import type { Finding } from '../core/types';
import type { Need } from '../core/queue';
import type { TourStatusBar } from './statusBar';

interface Parts {
  walker: Walker; comments: StepComments; review: ReviewView; writer: RecordWriter; inbox: InboxView;
  conversation: GitHubThreads; connection: GitHubConnection; scheduler: RefreshScheduler; actions: PrActions;
  analysis: AnalysisController; findings: FindingThreads; status: TourStatusBar;
}

interface AddNoteArgs { file: string; line: number; endLine?: number; side?: 'base' | 'head'; body: string }

const ASKED_KEY = 'scriptedreview.askedHeaderActions';

function setContext(key: string, value: boolean): void {
  void vscode.commands.executeCommand('setContext', key, value);
}

export function registerCommands(deps: ExtensionDeps, parts: Parts): void {
  const { session, log, context } = deps;
  const { walker, comments, review, writer, inbox, conversation, connection, scheduler, actions, analysis, findings, status } = parts;

  // ---- context keys + auto-open on new tour
  let lastTourId = session.tour?.id;
  /** Reviews whose completion message was shown, so that it is shown once. */
  const completionShown = new Set<string>();
  const syncContext = () => {
    const pr = session.pr;
    setContext('scriptedreview.hasPr', !!pr);
    setContext('scriptedreview.hasWalk', !!session.tour);
    setContext('scriptedreview.hasTour', !!session.tour);
    setContext('scriptedreview.active', !!session.tour && !session.tour.stale);
    setContext('scriptedreview.waiting', session.agentWaiting);
    setContext('scriptedreview.hasPendingEvents', session.pendingEventCount > 0);
    setContext('scriptedreview.hasAnalysis', !!session.analysis && (session.analysis.runs.length > 0 || session.analysis.findings.length > 0));
    setContext('scriptedreview.canSubmit', !!pr && pr.spec.host === 'github' && !!pr.spec.number);
  };
  const syncConnected = () => {
    let on = false;
    try { on = connection.state.connected; } catch { on = false; }
    setContext('scriptedreview.github.connected', on);
  };
  syncContext();
  syncConnected();
  const connSub = connection.onDidChange(syncConnected);
  const sub = session.onDidChange((c) => {
    syncContext();
    if (c.kind === 'tour' && session.tour && session.tour.id !== lastTourId) {
      lastTourId = session.tour.id;
      if (actions.opening) return;
      void (async () => {
        try {
          await vscode.commands.executeCommand('workbench.view.extension.scriptedreview');
          const first = session.tour?.steps.find((s) => s.kind === 'overview') ?? session.tour?.steps[0];
          if (first) await walker.openStep(first);
          await review.reveal();
          offerHeaderActions();
        } catch (e) { log.error(`auto-open failed: ${String(e)}`); }
      })();
    } else if (c.kind === 'cleared') {
      lastTourId = undefined;
    } else if (c.kind === 'completed') {
      void showCompletion();
    }
  });
  context.subscriptions.push({ dispose: () => { sub.dispose(); connSub.dispose(); } });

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
    if (!s) void vscode.window.showInformationMessage('ScriptedReview: no active step. Use Walk with Copilot… in the Review view first.');
    return s;
  };
  /** A finding from a link (id string), a tree node, a thread of the analysis controller, or a thread title button. */
  const resolveFinding = (arg: unknown): Finding | undefined => {
    const a: unknown = Array.isArray(arg) ? arg[0] : arg;
    if (typeof a === 'string') return session.getFinding(a);
    if (!a || typeof a !== 'object') return undefined;
    const o = a as { type?: string; id?: string; thread?: vscode.CommentThread };
    if (o.type === 'finding' && typeof o.id === 'string') return session.getFinding(o.id);
    const id = findings.idFor(o.thread ?? (a as vscode.CommentThread));
    return id ? session.getFinding(id) : undefined;
  };
  const REASONS: Array<vscode.QuickPickItem & { reason?: RejectReason }> = [
    { label: 'False positive', reason: 'false-positive' },
    { label: 'Already handled', reason: 'already-handled' },
    { label: 'Out of scope', reason: 'out-of-scope' },
    { label: 'Nit', reason: 'nit' },
    { label: 'Disagree', reason: 'disagree' },
    { label: '(no reason)' },
  ];
  /** undefined: the reviewer cancelled. */
  const pickReason = async (): Promise<{ reason?: RejectReason } | undefined> => {
    const pick = await vscode.window.showQuickPick(REASONS, { title: 'Reject: why?', placeHolder: 'Pick a reason' });
    return pick ? { reason: pick.reason } : undefined;
  };
  const info = (msg: string) => actions.info(msg);
  const openFirstOpen = async (): Promise<void> => {
    const s = session.tour?.steps.find((x) => x.verdict === 'pending' && (x.kind === 'issue' || (x.kind === 'question' && x.answer === undefined)));
    if (s) await walker.openStep(s);
  };
  /** The item Next opened last; the next press opens the one after it, or the first when it was judged. */
  let lastNeed: Need | undefined;
  const openNext = async (q: Need[]): Promise<void> => {
    const at = lastNeed ? q.findIndex((x) => x.kind === lastNeed!.kind && x.id === lastNeed!.id) : -1;
    const n = q[at + 1] ?? q[0];
    if (!n) return;
    lastNeed = n;
    if (n.kind === 'step') { const s = session.getStep(n.id); if (s) await walker.openStep(s); }
    else await vscode.commands.executeCommand(n.kind === 'finding' ? 'scriptedreview.openFinding' : 'scriptedreview.openThread', n.id);
  };
  const canSubmit = (): boolean => {
    const pr = session.pr;
    return !!pr && pr.spec.host === 'github' && !!pr.spec.number;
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
    const parts2 = [`${count('accepted')} accepted`, ...(modified ? [`${modified} modified`] : []), `${count('rejected')} rejected`, `${count('skipped')} skipped`];
    const rel = actions.savedFolder();
    const hasReport = !!(await actions.reportIn(dir));
    const pick = await vscode.window.showInformationMessage(
      `Review complete · ${parts2.join(', ')}.${rel ? ` Saved to ${rel}/.` : ''}`,
      ...(hasReport ? ['Open Report'] : []), ...(canSubmit() ? ['Submit to GitHub…'] : []), 'Finish Review');
    if (!pick) return;
    if (pick === 'Open Report') {
      const report = await actions.reportIn(dir); // the saved folder still works after the review was closed
      if (report) await actions.openFile(report); else info('The report is no longer there.');
      return;
    }
    if (session.recordId !== captured) { info('That review is already closed.'); return; }
    if (pick === 'Submit to GitHub…') await vscode.commands.executeCommand('scriptedreview.submitReview');
    else if (pick === 'Finish Review') await vscode.commands.executeCommand('scriptedreview.finish');
  };
  const atEnd = () => {
    if (session.complete) { void showCompletion(); return; }
    const others = status.needs().filter((x) => x.kind !== 'step');
    if (session.openCount === 0 && others.length > 0) { void openNext(others); return; }
    const captured = session.recordId;
    const n = session.openCount;
    const text = n > 0 ? `This was the last step. ${n} finding${n === 1 ? ' is' : 's are'} still open.` : 'This was the last step.';
    void vscode.window.showInformationMessage(text, ...(n > 0 ? ['Show Open Finding'] : []), 'Finish Review').then((pick) => {
      if (pick && session.recordId !== captured) { info('That review is already closed.'); return; }
      if (pick === 'Show Open Finding') void openFirstOpen();
      else if (pick === 'Finish Review') void vscode.commands.executeCommand('scriptedreview.finish');
    });
  };
  const advance = async () => {
    const n = session.next();
    if (n) await walker.openStep(n); else atEnd();
  };
  const safe = <A extends unknown[]>(name: string, fn: (...a: A) => unknown) =>
    async (...a: A) => {
      try { return await fn(...a); } catch (e) {
        log.error(`${name} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        void vscode.window.showErrorMessage(`ScriptedReview: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    };
  /** FR-83: offer once to keep the side-bar buttons visible without hover. */
  const offerHeaderActions = () => {
    if (context.globalState.get<boolean>(ASKED_KEY)) return;
    if (vscode.workspace.getConfiguration('workbench').get<boolean>('view.alwaysShowHeaderActions') === true) return;
    void context.globalState.update(ASKED_KEY, true);
    void vscode.window.showInformationMessage(
      "Show ScriptedReview's side-bar buttons all the time? VS Code shows them only when the mouse is over the view.",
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
  reg('scriptedreview.openStep', async (arg?: unknown) => {
    const s = resolveStep(arg);
    if (s) await walker.openStep(s);
  });
  reg('scriptedreview.next', async (arg?: unknown) => {
    if (!session.tour || session.tour.stale) { await openNext(status.needs()); return; }
    const id = stepIdArg(arg);
    if (id) session.setCurrent(id);
    await advance();
  });
  reg('scriptedreview.prev', async (arg?: unknown) => {
    if (!session.tour) return;
    const id = stepIdArg(arg);
    if (id) session.setCurrent(id);
    const p = session.prev();
    if (p) await walker.openStep(p);
  });

  // ---- verdicts
  reg('scriptedreview.accept', async (arg?: unknown) => {
    const f = resolveFinding(arg);
    if (f) { session.setVerdict(f.id, 'accepted'); return; }
    const s = needStep(arg); if (!s) return;
    session.setCurrent(s.id);
    session.setVerdict(s.id, 'accepted');
    await advance();
  });
  reg('scriptedreview.skip', async (arg?: unknown) => {
    const f = resolveFinding(arg);
    if (f) { session.setVerdict(f.id, 'skipped'); return; }
    const s = needStep(arg); if (!s) return;
    session.setCurrent(s.id);
    session.setVerdict(s.id, 'skipped');
    await advance();
  });
  reg('scriptedreview.reject', async (arg?: unknown) => {
    const f = resolveFinding(arg);
    if (f) {
      const why = await pickReason(); if (!why) return;
      session.setVerdict(f.id, 'rejected', why.reason);
      return;
    }
    const s = needStep(arg); if (!s) return;
    const why = await pickReason(); if (!why) return;
    session.setCurrent(s.id);
    session.setVerdict(s.id, 'rejected', why.reason);
    await advance();
  });

  // ---- conversation
  reg('scriptedreview.ask', async (arg?: unknown) => {
    const f = resolveFinding(arg);
    if (f) {
      const q = await vscode.window.showInputBox({ prompt: 'Ask Copilot about this finding', placeHolder: f.ruleId ? `${f.tool} · ${f.ruleId}` : f.tool, ignoreFocusOut: true });
      if (!q?.trim()) return;
      session.ask(f.id, q.trim());
      callCopilot(deps);
      return;
    }
    const s = needStep(arg); if (!s) return;
    const text = await vscode.window.showInputBox({ prompt: 'Ask Copilot about this step', placeHolder: s.title, ignoreFocusOut: true });
    if (!text?.trim()) return;
    session.ask(s.id, text.trim());
    callCopilot(deps);
  });
  reg('scriptedreview.answer', async (arg?: unknown) => {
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
    callCopilot(deps);
    await advance();
  });
  reg('scriptedreview.modify', async (arg?: unknown, text?: unknown) => {
    const f = resolveFinding(arg);
    if (f) {
      if (typeof text === 'string') { session.modify(f.id, text); return; }
      if (findings.startEdit(f.id)) return;
      const typed = await vscode.window.showInputBox({ prompt: 'Your version of the finding', value: (f.editedBody ?? f.message).replace(/\s*\n\s*/g, ' '), ignoreFocusOut: true });
      if (typed?.trim()) session.modify(f.id, typed.trim());
      return;
    }
    const s = needStep(arg); if (!s) return;
    if (typeof text === 'string') { session.modify(s.id, text); return; } // no-UI path (tests, other extensions)
    if (session.currentStepId !== s.id) await walker.openStep(s);
    if (comments.startEdit(s.id)) return; // multi-line, in place; Save/Cancel are scriptedreview.saveEdit / cancelEdit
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
  reg('scriptedreview.saveEdit', async (comment?: vscode.Comment) => {
    const fid = comment ? findings.idForComment(comment) : undefined;
    const fnd = fid ? session.getFinding(fid) : undefined;
    if (fnd && comment) {
      const text = bodyText(comment);
      findings.endEdit(fnd.id);
      if (text && text !== (fnd.editedBody ?? fnd.message).trim()) session.modify(fnd.id, text);
      return;
    }
    const s = editedStep(comment); if (!s || !comment) return;
    const text = bodyText(comment);
    comments.endEdit(s.id);
    if (text && text !== (s.editedBody ?? s.body).trim()) session.modify(s.id, text);
  });
  reg('scriptedreview.cancelEdit', async (comment?: vscode.Comment) => {
    const fid = comment ? findings.idForComment(comment) : undefined;
    if (fid) { findings.endEdit(fid); return; }
    const s = editedStep(comment); if (s) comments.endEdit(s.id);
  });

  // ---- reply box of a step thread or a note thread: asks Copilot (DD-26, DD-29)
  reg('scriptedreview.askReply', async (reply?: vscode.CommentReply) => {
    const text = reply?.text?.trim();
    if (!reply?.thread || !text) return;
    const fid = findings.idFor(reply.thread);
    if (fid) { session.ask(fid, text); reply.text = ''; callCopilot(deps); return; }
    const id = comments.stepIdFor(reply.thread) ?? comments.noteIdFor(reply.thread);
    if (!id) return;
    session.ask(id, text);
    reply.text = '';
    callCopilot(deps);
  });
  reg('scriptedreview.answerReply', async (reply?: vscode.CommentReply) => {
    const text = reply?.text?.trim();
    if (!reply?.thread || !text) return;
    const id = comments.stepIdFor(reply.thread);
    if (!id) return;
    session.answer(id, text);
    reply.text = '';
    callCopilot(deps);
  });

  // ---- reviewer comments: drafts, save, edit, delete with undo
  reg('scriptedreview.saveNote', async (reply?: vscode.CommentReply) => {
    if (!reply?.thread) return;
    const text = reply.text?.trim();
    if (!text) { info('Write your comment first.'); return; }
    const anchor = comments.anchorOfDraft(reply.thread);
    if (!anchor) return;
    session.addNote(anchor, text);
    comments.disposeDraft(reply.thread);
    comments.syncNotes();
  });
  reg('scriptedreview.cancelDraft', async (reply?: vscode.CommentReply) => {
    if (reply?.thread) comments.disposeDraft(reply.thread);
  });
  reg('scriptedreview.editNote', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    if (id) comments.startNoteEdit(id);
  });
  reg('scriptedreview.saveNoteEdit', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    if (!id || !comment) return;
    const text = bodyText(comment);
    comments.endNoteEdit(id);
    if (text) session.editNote(id, text);
  });
  reg('scriptedreview.cancelNoteEdit', async (comment?: vscode.Comment) => {
    const id = comment ? comments.noteIdForComment(comment) : undefined;
    if (id) comments.endNoteEdit(id);
  });
  reg('scriptedreview.deleteNote', async (comment?: vscode.Comment) => {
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
  reg('scriptedreview.addNote', async (arg?: unknown) => {
    if (!session.pr) { info('ScriptedReview: open a pull request first.'); return; }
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
    if (!ed || !parseGitUri(ed.document.uri)) { info('ScriptedReview: open a PR diff and select the lines to comment on.'); return; }
    const anchor = anchorOfRange(session.pr, ed.document.uri, ed.selection);
    if (!anchor) { info('ScriptedReview: this document has no lines to comment on.'); return; }
    comments.startDraft(anchor);
  });
  reg('scriptedreview.check', async () => {
    if (!session.tour) { info('ScriptedReview: no active walk.'); return; }
    const items = session.requestCheck();
    if (!items.length) { info('Nothing to check yet — accept, reject or skip a finding first.'); return; }
    callCopilot(deps);
  });

  // ---- the Reviews list: open, find, delete, archive
  const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object';
  /** The saved reviews behind a tree node, an inbox item or a record id. */
  const savedOfArg = (arg: unknown): SavedReview[] => {
    if (Array.isArray(arg)) arg = arg[0];
    if (typeof arg === 'string') { const s = inbox.savedById(arg); return s ? [s] : []; }
    if (!isRecord(arg)) return [];
    if (arg.type === 'item' && isRecord(arg.item)) return inbox.savedOf(arg.item as unknown as InboxItem);
    if (Array.isArray(arg.reviews) && typeof arg.group === 'string') return inbox.savedOf(arg as unknown as InboxItem);
    if (isRecord(arg.summary) && typeof arg.root === 'string') return [arg as unknown as SavedReview];
    return [];
  };
  const pickSaved = async (arg: unknown, title: string): Promise<SavedReview | undefined> => {
    const given = savedOfArg(arg)[0];
    if (given) return given;
    await inbox.reloadSaved();
    const all = inbox.reviews();
    if (!all.length) { info('No saved reviews yet.'); return undefined; }
    const pick = await vscode.window.showQuickPick(
      all.map((r) => ({
        label: r.summary.title || r.summary.prId,
        description: `${r.summary.prLabel} @${r.summary.headSha.slice(0, 7)} · ${r.summary.judged}/${r.summary.total} · ${r.summary.status === 'completed' ? 'completed' : 'in progress'}`,
        detail: r.summary.legacy ? 'older storage' : relativeFolder(r.root, r.summary.dir),
        saved: r,
      })),
      { title, placeHolder: 'Pick a review', matchOnDetail: true });
    return pick?.saved;
  };
  reg('scriptedreview.openPullRequest', async (arg?: unknown) => actions.openPullRequest(arg));
  reg('scriptedreview.replayReview', async (arg?: unknown) => {
    const s = await pickSaved(arg, 'Replay a saved review from the start');
    if (s) await actions.loadSaved(s, 'replay');
  });
  reg('scriptedreview.refreshReviews', async () => { scheduler.request('manual'); });
  reg('scriptedreview.connectGitHub', async () => { await connection.connect(); });
  reg('scriptedreview.disconnectGitHub', async () => { await connection.disconnect(); });
  reg('scriptedreview.cleanArchive', async () => { await inbox.cleanArchive(); });
  reg('scriptedreview.markAllRead', async (arg?: unknown) => {
    const a = Array.isArray(arg) ? arg[0] : arg;
    if (isRecord(a) && a.type === 'item' && isRecord(a.item)) await inbox.markAllRead(a.item as unknown as InboxItem);
    else await conversation.markAllRead();
  });
  reg('scriptedreview.openOnGitHub', async (arg?: unknown) => {
    const a = Array.isArray(arg) ? arg[0] : arg;
    let url: string | undefined;
    if (isRecord(a) && a.type === 'item' && isRecord(a.item)) url = itemUrl(a.item as unknown as InboxItem);
    else {
      const pr = session.pr;
      url = pr?.webUrl;
      const link = pr ? inbox.linkOf(pr) : undefined;
      if (!url && link) url = `${link.server.replace(/\/+$/, '')}/${link.owner}/${link.repo}/pull/${link.number}`;
    }
    if (url && /^https?:\/\//i.test(url)) await vscode.env.openExternal(vscode.Uri.parse(url));
    else info('This pull request has no page on GitHub.');
  });
  reg('scriptedreview.openAbout', async () => { if (session.pr) await walker.showAbout(); });
  reg('scriptedreview.walkWithCopilot', async () => { await actions.walkWithCopilot(); });
  reg('scriptedreview.changesSince', async () => { await actions.changesSince(); });
  reg('scriptedreview.deleteReview', async (arg?: unknown, selected?: unknown) => {
    const nodes = Array.isArray(selected) && selected.length ? selected : [arg];
    const seen = new Set<string>();
    let list: SavedReview[] = [];
    for (const n of nodes) for (const s of savedOfArg(n)) if (!seen.has(s.summary.recordId)) { seen.add(s.summary.recordId); list.push(s); }
    if (!list.length) { const one = await pickSaved(arg, 'Delete a saved review'); list = one ? [one] : []; }
    if (!list.length) return;
    const where = (r: SavedReview) => (r.summary.legacy ? 'older saved record' : relativeFolder(r.root, r.summary.dir));
    const head = list.length === 1 ? `Delete the review "${list[0].summary.title}"?` : `Delete ${list.length} reviews?`;
    const pick = await vscode.window.showWarningMessage(
      head, { modal: true, detail: `${list.map(where).join(', ')}\nThis removes the record and the report. It cannot be undone.` }, 'Delete');
    if (pick !== 'Delete') return;
    for (const r of list) {
      if (r.summary.recordId === session.recordId) { // an open review is closed first, and must not be saved again
        await writer.cancel();
        session.finish('close');
        session.clear();
        comments.clear();
      }
      await deleteReview(r.summary);
    }
    inbox.refreshLocal();
    info(list.length === 1 ? 'Review deleted.' : `${list.length} reviews deleted.`);
  });
  reg('scriptedreview.openReport', async (arg?: unknown) => {
    const given = savedOfArg(arg)[0];
    if (given) {
      if (!given.summary.report) { info('This review has no report yet. Open it to move it to the review folder.'); return; }
      await actions.openFile(given.summary.report);
      return;
    }
    if (!session.hasReview) { info('ScriptedReview: this pull request has no review yet.'); return; }
    if (!(await writer.saveNow())) {
      void vscode.window.showWarningMessage(`ScriptedReview could not save the review: ${writer.lastError ?? 'unknown error'}`);
    }
    const report = await actions.reportOfOpen();
    if (!report) { info('The review report has not been saved yet.'); return; }
    await actions.openFile(report);
  });
  reg('scriptedreview.revealReview', async (arg?: unknown) => {
    const given = savedOfArg(arg)[0];
    let file = given?.summary.file;
    if (!file) {
      if (!session.hasReview) { info('ScriptedReview: this pull request has no review yet.'); return; }
      await writer.saveNow();
      if (writer.lastDir) file = path.join(writer.lastDir, RECORD_FILE);
    }
    if (!file) { info('The review is not saved yet.'); return; }
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
  });

  // ---- static analysis (v1.4, DD-45 … DD-52)
  reg('scriptedreview.runAnalysis', async () => { await analysis.run(); });
  reg('scriptedreview.importSarif', async () => { await analysis.importSarif(); });
  reg('scriptedreview.clearAnalysis', async () => { session.clearAnalysis(); });
  reg('scriptedreview.resetAnalysisConsent', async () => { await analysis.resetConsent(); });
  const toolOf = (arg: unknown): string | undefined => {
    const a = Array.isArray(arg) ? arg[0] : arg;
    return isRecord(a) && a.type === 'tool' && typeof a.tool === 'string' ? a.tool : undefined;
  };
  const pendingOf = (tool: string): string[] => session.findings.filter((f) => f.tool === tool && f.verdict === 'pending' && !f.gone).map((f) => f.id);
  reg('scriptedreview.acceptAllFindings', async (arg?: unknown) => {
    const tool = toolOf(arg); if (!tool) return;
    const ids = pendingOf(tool);
    if (ids.length) session.setFindingVerdicts(ids, 'accepted');
  });
  reg('scriptedreview.rejectAllFindings', async (arg?: unknown) => {
    const tool = toolOf(arg); if (!tool) return;
    const ids = pendingOf(tool);
    if (!ids.length) return;
    const why = await pickReason(); if (!why) return;
    session.setFindingVerdicts(ids, 'rejected', why.reason);
  });
  reg('scriptedreview.openFinding', async (arg?: unknown) => {
    const f = resolveFinding(arg);
    if (!f) return;
    await vscode.commands.executeCommand('scriptedreview.openLocation', { file: f.anchor.file, line: f.anchor.line, side: 'head' });
    findings.expand(f.id);
  });
  reg('scriptedreview.openRuleDocs', async (arg?: unknown) => {
    const url = resolveFinding(arg)?.helpUri;
    if (url && /^https?:\/\//i.test(url)) await vscode.env.openExternal(vscode.Uri.parse(url));
    else info('This finding has no rule documentation.');
  });

  // ---- chat
  reg('scriptedreview.sendToCopilot', async () => { await openChat(deps, continuePrompt()); });
  /** Palette entry for chat-first users: Find…, then Walk with Copilot… (DD-35). */
  reg('scriptedreview.reviewPR', async () => {
    const opened = await vscode.commands.executeCommand<boolean>('scriptedreview.find');
    if (opened && session.pr && !session.tour) await actions.walkWithCopilot();
  });

  // ---- finish and close (DD-30, DD-32, DD-35): both close the PR; Finish marks the review completed
  reg('scriptedreview.finish', async () => {
    if (!session.pr) return;
    let mode: 'complete' | 'close' = 'complete';
    if (session.tour && !session.complete) {
      const n = session.openCount;
      const pick = await vscode.window.showInformationMessage(
        n > 0 ? `${n} finding${n === 1 ? ' is' : 's are'} still open.` : 'Some steps are not finished yet.',
        { modal: true, detail: 'Finish marks the review completed. Close keeps it in progress. Either way it is saved and you can reopen it from Reviews.' },
        'Finish Anyway', 'Close for Now', ...(n > 0 ? ['Show Open Finding'] : []));
      if (pick === 'Show Open Finding') { await openFirstOpen(); return; }
      if (pick === 'Close for Now') mode = 'close';
      else if (pick !== 'Finish Anyway') return;
    }
    await actions.closeSession(mode, true);
  });
  reg('scriptedreview.closeReview', async () => {
    if (session.pr) await actions.closeSession('close', true);
  });

  // ---- navigation to code
  reg('scriptedreview.openWorkingFile', async () => {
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
  reg('scriptedreview.openLocation', async (arg?: unknown) => {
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
  reg('scriptedreview.setGitLabToken', async () => {
    const token = await vscode.window.showInputBox({ prompt: 'GitLab personal access token (read_api)', password: true, ignoreFocusOut: true });
    if (!token) return;
    await context.secrets.store('scriptedreview.gitlabToken', token.trim());
    void vscode.window.showInformationMessage('ScriptedReview: GitLab token saved.');
  });
}
