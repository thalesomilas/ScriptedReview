import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fsp } from 'fs';
import type { ExtensionDeps } from '../extension';
import { linkKey } from '../core/inbox';
import { loadPr } from '../core/loader';
import { playbookPrompt } from '../core/playbook';
import type { Host, InboxItem, LoadPrInput, PrInfo, PrLink, TourMode } from '../core/types';
import { REPORT_FILE, deleteReview, loadReview } from '../state/reviewStore';
import { getLimits } from '../tools/common';
import { makeFetchMeta } from '../tools/loadPR';
import { openChat } from './chat';
import type { GitHubConnection } from './connection';
import type { InboxView, SavedReview } from './inbox';
import { gitAt, itemUrl } from './inbox';
import { prLabelOf } from './prPage';
import { relativeFolder, type RecordWriter } from './recordWriter';
import type { StepComments } from './comments';
import type { ReviewView } from './review';
import type { Walker } from './walker';

export interface OpenParts {
  walker: Walker; comments: StepComments; review: ReviewView; writer: RecordWriter; inbox: InboxView; connection: GitHubConnection;
}

const isLink = (a: unknown): a is PrLink => !!a && typeof a === 'object' && typeof (a as PrLink).owner === 'string' && typeof (a as PrLink).repo === 'string' && typeof (a as PrLink).number === 'number';
const isItem = (a: unknown): a is InboxItem => !!a && typeof a === 'object' && Array.isArray((a as InboxItem).reviews) && typeof (a as InboxItem).group === 'string';

function setContext(key: string, value: boolean): void {
  void vscode.commands.executeCommand('setContext', key, value);
}

/**
 * Opening, closing and re-opening reviews (DD-35, DD-32, DD-42): the one place that changes which PR is open.
 * Commands, Find… and the Reviews view all go through it.
 */
export class PrActions {
  /** True while a saved review is loaded: the 'tour' change must not open a step by itself. */
  opening = false;
  private busy = false;

  constructor(private readonly deps: ExtensionDeps, private readonly parts: OpenParts) {}

  private get session() { return this.deps.session; }

  info(msg: string): void { void vscode.window.showInformationMessage(msg); }

  // ---------------------------------------------------------------- files

  async openFile(file: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  private async exists(file: string): Promise<boolean> { try { await fsp.stat(file); return true; } catch { return false; } }

  /** Path of review.md in `dir` if it exists. */
  async reportIn(dir: string | undefined): Promise<string | undefined> {
    if (!dir) return undefined;
    const p = path.join(dir, REPORT_FILE);
    return (await this.exists(p)) ? p : undefined;
  }

  /** The folder the review was saved to, relative to the repository (".pr/<key>"), if it was saved. */
  savedFolder(): string | undefined {
    const pr = this.session.pr;
    const { writer } = this.parts;
    return pr && writer.lastDir && writer.lastRecordId === this.session.recordId ? relativeFolder(pr.repoRoot, writer.lastDir) : undefined;
  }

  /** The report of the open review: saved first if it is missing; undefined if it still does not exist. */
  async reportOfOpen(): Promise<string | undefined> {
    const { writer } = this.parts;
    const have = await this.reportIn(writer.lastDir);
    if (have) return have;
    if (!this.session.hasReview) return undefined;
    await writer.saveNow({ force: true });
    return this.reportIn(writer.lastDir);
  }

  // ---------------------------------------------------------------- close

  /**
   * Saves the review, then closes the PR completely (session, threads, marks, contexts). If the final save fails the
   * review stays open unless the reviewer picks "Close Anyway". A PR without a review just closes. Returns true when closed.
   */
  async closeSession(mode: 'complete' | 'close', announce = false): Promise<boolean> {
    const { session } = this;
    const { writer, comments } = this.parts;
    const hadReview = session.hasReview;
    const pr = session.pr;
    const link = pr ? this.parts.inbox.linkOf(pr) : undefined;
    const submitted = session.submissions.length > 0;
    let saved = true;
    if (hadReview) {
      session.finish(mode);
      saved = await writer.saveNow();
      if (!saved) {
        const pick = await vscode.window.showErrorMessage(
          `Could not save the review: ${writer.lastError ?? 'unknown error'}`, { modal: true }, 'Close Anyway');
        if (pick !== 'Close Anyway') return false;
      }
    }
    const rel = hadReview && saved ? this.savedFolder() : undefined;
    const dir = writer.lastDir;
    const report = hadReview ? (saved ? await this.reportOfOpen() : await this.reportIn(dir)) : undefined;
    session.clear();
    comments.clear();
    setContext('scriptedreview.active', false);
    setContext('scriptedreview.hasTour', false);
    if (!announce || !hadReview) return true;
    const text = mode === 'complete' ? 'Review finished.' : 'Review closed.';
    const canSubmit = mode === 'complete' && !submitted && !!link;
    void vscode.window.showInformationMessage(
      `${text}${rel ? ` Saved to ${rel}/.` : ''}`, ...(report ? ['Open Report'] : []), ...(canSubmit ? ['Submit to GitHub…'] : [])).then(async (pick) => {
      if (pick === 'Open Report' && report) await this.openFile(report);
      else if (pick === 'Submit to GitHub…' && link) {
        await this.parts.inbox.reloadSaved();
        if (!(await this.openPullRequest(link))) return;
        await vscode.commands.executeCommand('scriptedreview.submitReview');
      }
    });
    return true;
  }

  // ---------------------------------------------------------------- saved reviews

  private async missingSha(git: { run(a: string[]): Promise<string> }, shas: string[]): Promise<string | undefined> {
    for (const sha of shas) {
      try { await git.run(['cat-file', '-e', `${sha}^{commit}`]); } catch { return sha; }
    }
    return undefined;
  }

  private async showOpened(): Promise<void> {
    const { session } = this;
    const { walker, review } = this.parts;
    await vscode.commands.executeCommand('workbench.view.extension.scriptedreview');
    const step = session.tour ? (session.currentStepId ? session.getStep(session.currentStepId) : undefined) ?? session.tour.steps[0] : undefined;
    if (step) await walker.openStep(step); else await walker.showAbout();
    await review.reveal();
  }

  /** Loads a saved review into the session and shows it; resume keeps its state, replay starts over. No chat, no events. */
  async loadSaved(saved: SavedReview, mode: 'resume' | 'replay'): Promise<void> {
    const { session } = this;
    const { writer, comments, inbox } = this.parts;
    const summary = saved.summary;
    // Clicking the review that is already open just shows it.
    if (mode === 'resume' && session.hasReview && summary.recordId === session.recordId) { await this.showOpened(); return; }
    const git = gitAt(this.deps, saved.root);
    const rec = await loadReview(summary.file, git.repoRoot);
    if (!rec) { void vscode.window.showErrorMessage(`ScriptedReview: the review "${summary.title}" could not be read.`); return; }
    const missing = await this.missingSha(git, [rec.pr.baseSha, rec.pr.headSha]);
    if (missing) {
      void vscode.window.showErrorMessage(`ScriptedReview: cannot open "${summary.title}": commit ${missing.slice(0, 12)} is not in this repository. Fetch it and try again.`);
      return;
    }
    // Everything is checked before the open review is closed; if it cannot be saved it stays open.
    if (session.pr && !(await this.closeSession('close'))) return;
    this.opening = true;
    try { session.loadRecord(rec, mode); } catch (e) {
      session.clear();
      comments.clear();
      void vscode.window.showErrorMessage(`ScriptedReview: This review file is damaged: ${e instanceof Error ? e.message : String(e)}`);
      return;
    } finally { this.opening = false; }
    if (!summary.legacy) writer.markSaved(summary.dir);
    else {
      await writer.saveNow();
      // An older-storage record moves to the review folder: delete the old file only after the new one is written.
      if (writer.lastRecordId === rec.recordId && writer.lastDir) await deleteReview(summary);
    }
    await this.showOpened();
    inbox.refreshLocal();
    if (mode === 'replay') this.info('Opened at the first step. Your answers are kept.');
  }

  // ---------------------------------------------------------------- open a pull request

  private opts(): Parameters<typeof loadPr>[2] {
    const cfg = vscode.workspace.getConfiguration('scriptedreview');
    return {
      hostSetting: cfg.get<'auto' | Host>('host', 'auto'),
      defaultRemote: cfg.get<string>('defaultRemote', 'origin') || 'origin',
      fetchMeta: makeFetchMeta(this.deps),
      githubServer: this.deps.githubServer?.(),
    };
  }

  /** The repository and remote of a GitHub PR among the workspace repositories. */
  private async repoOf(link: PrLink): Promise<{ root: string; remote: string } | undefined> {
    const hit = (await this.parts.connection.workspaceRepos()).find((r) => r.owner.toLowerCase() === link.owner.toLowerCase() && r.repo.toLowerCase() === link.repo.toLowerCase());
    return hit ? { root: hit.repoRoot, remote: hit.remote } : undefined;
  }

  private sameOpen(link: PrLink): boolean {
    const pr = this.session.pr;
    const cur = pr ? this.parts.inbox.linkOf(pr) : undefined;
    return !!cur && linkKey(cur) === linkKey(link);
  }

  /**
   * Opens a pull request (DD-35): `arg` is a PrLink, a typed text ("57", "#57", a URL, "base..head") or an inbox item.
   * The open PR is closed quietly first (saved). Returns true when the PR (or a saved review of it) is open.
   */
  async openPullRequest(arg: unknown): Promise<boolean> {
    const { session } = this;
    const { inbox } = this.parts;
    let link: PrLink | undefined;
    let text: string | undefined;
    let item: InboxItem | undefined;
    if (Array.isArray(arg)) arg = arg[0];
    const node = arg as { type?: string; item?: InboxItem } | undefined;
    if (node && node.type === 'item' && node.item) item = node.item;
    else if (isItem(arg)) item = arg;
    else if (isLink(arg)) link = arg;
    else if (typeof arg === 'string' && arg.trim()) text = arg.trim();
    if (item) {
      link = item.link;
      if (!link) { // a branch review: open the newest saved one
        const s = inbox.savedOf(item)[0];
        if (!s) return false;
        await this.loadSaved(s, 'resume');
        return true;
      }
    }
    if (!link && !text) return false;
    if (link && this.sameOpen(link)) { await this.showOpened(); return true; }
    if (this.busy) return false;
    this.busy = true;
    try {
      return await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Opening ${link ? `#${link.number}` : text}…` }, async () => {
        let git = await this.deps.getGit();
        const input: LoadPrInput = {};
        if (link) {
          const repo = await this.repoOf(link);
          if (!repo) {
            void vscode.window.showWarningMessage(`ScriptedReview: ${link.owner}/${link.repo} is not open in this workspace, so its pull request cannot be fetched.`, 'Open on GitHub').then((p) => {
              const url = item ? itemUrl(item) : `${link!.server}/${link!.owner}/${link!.repo}/pull/${link!.number}`;
              if (p && url) void vscode.env.openExternal(vscode.Uri.parse(url));
            });
            return false;
          }
          git = gitAt(this.deps, repo.root);
          input.pr = String(link.number);
          input.remote = repo.remote;
        } else input.pr = text;
        let pr: PrInfo;
        try { pr = await loadPr(git, input, this.opts()); } catch (e) {
          // The PR cannot be fetched (offline, deleted ref): a saved review of it still opens.
          const fallback = item ? inbox.savedOf(item)[0] : undefined;
          if (fallback) { await this.loadSaved(fallback, 'resume'); return true; }
          void vscode.window.showErrorMessage(`ScriptedReview: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        }
        const prLink = link ?? pr.link;
        await inbox.reloadSaved();
        const resume = inbox.reviews().find((r) => r.summary.headSha === pr.headSha && !r.summary.legacy
          && (prLink && r.link ? linkKey(r.link) === linkKey(prLink) : r.summary.prId === pr.id));
        // A review in progress resumes. A finished one asks when the reviewer named the target (Find…), so that
        // the same branch or PR can be reviewed again; clicks on a listed PR just open it.
        if (resume) {
          const choice = text && resume.summary.status === 'completed' ? await this.pickFinished(resume) : 'open';
          if (!choice) return false;
          if (choice === 'open') { await this.loadSaved(resume, 'resume'); return true; }
        }
        if (session.pr && !(await this.closeSession('close'))) return false;
        session.setPr(pr);
        await this.showOpened();
        return true;
      });
    } catch (e) {
      this.deps.log.error(`openPullRequest failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      void vscode.window.showErrorMessage(`ScriptedReview: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally { this.busy = false; }
  }

  /** What to do with a target whose review at this head is finished; undefined when cancelled. */
  private async pickFinished(saved: SavedReview): Promise<'open' | 'new' | undefined> {
    const s = saved.summary;
    const items: Array<vscode.QuickPickItem & { choice: 'open' | 'new' }> = [
      { label: '$(history) Open the finished review', description: s.title, choice: 'open' },
      { label: '$(add) Start a new review', description: 'the finished one is kept', choice: 'new' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `${s.prLabel} @${s.headSha.slice(0, 7)} is already reviewed`, placeHolder: 'Open it, or review it again?' });
    return pick?.choice;
  }

  // ---------------------------------------------------------------- changes since my review (DD-42)

  async changesSince(): Promise<void> {
    const { session } = this;
    const { inbox } = this.parts;
    const pr = session.pr;
    if (!pr) { this.info('ScriptedReview: open a pull request first.'); return; }
    const earlier = inbox.earlierReview(pr, session.recordId);
    const link = inbox.linkOf(pr);
    if (!earlier || !link) { this.info('You have no earlier review of this pull request.'); return; }
    const git = gitAt(this.deps, pr.repoRoot);
    const old = earlier.summary.headSha;
    let ancestor = false;
    try { await git.run(['cat-file', '-e', `${old}^{commit}`]); await git.run(['merge-base', '--is-ancestor', old, pr.headSha]); ancestor = true; } catch { ancestor = false; }
    if (!ancestor) this.info('History was rewritten, or your earlier commit is not fetched; showing the full pull request.');
    const input: LoadPrInput = { pr: String(link.number), remote: pr.spec.remote, ...(ancestor ? { base: old } : {}) };
    const next = await loadPr(git, input, this.opts());
    if (session.pr && !(await this.closeSession('close'))) return;
    session.setPr(next);
    if (ancestor) session.setBasedOn({ key: earlier.summary.key, headSha: old });
    await this.showOpened();
  }

  // ---------------------------------------------------------------- Walk with Copilot

  async walkWithCopilot(): Promise<void> {
    const { session } = this;
    const pr = session.pr;
    if (!pr) { this.info('ScriptedReview: open a pull request first.'); return; }
    const modes: Array<vscode.QuickPickItem & { mode: TourMode }> = [
      { label: 'Quick pass', description: 'issues and questions', mode: 'quick' },
      { label: 'Full walkthrough', description: 'with explanations', mode: 'full' },
    ];
    const pick = await vscode.window.showQuickPick(modes, { title: `Walk ${prLabelOf(pr)} with Copilot`, placeHolder: 'How thorough?' });
    if (!pick) return;
    const target = pr.spec.number !== undefined
      ? (pr.webUrl && /^https?:\/\//i.test(pr.webUrl) ? pr.webUrl : prLabelOf(pr))
      : `${pr.spec.baseRef ?? 'the base'}..${pr.spec.headRef ?? pr.headSha}`;
    const since = session.basedOn ? `@${session.basedOn.headSha.slice(0, 7)}` : undefined;
    await openChat(this.deps, playbookPrompt({ target, mode: pick.mode, limits: getLimits(), ...(since ? { sinceReview: since } : {}) }));
  }
}
