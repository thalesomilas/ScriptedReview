import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import { reportMarkdown } from '../core/format';
import { reviewKey, saveReview } from '../state/reviewStore';
import type { ReviewRecord } from '../core/types';

/** Folder of the v1.1 records in the extension storage (listed as "older storage"). */
export function recordDirOf(context: vscode.ExtensionContext): string {
  const base = context.storageUri ?? context.globalStorageUri;
  return path.join(base.fsPath, 'reviews');
}

/**
 * The `scriptedreview.reviewFolder` setting. An absolute path, a drive/colon, or a path with empty, "." or ".."
 * segments falls back to ".pr".
 */
export function reviewFolder(): string {
  const v = (vscode.workspace.getConfiguration('scriptedreview').get<string>('reviewFolder', '.pr') ?? '').trim();
  if (!v || v.includes(':') || path.isAbsolute(v) || /^[\/]/.test(v)) return '.pr';
  const segments = v.split(/[\/]/);
  if (segments.some((s, i) => s === '' ? i !== segments.length - 1 : s === '.' || s === '..')) return '.pr';
  const clean = segments.filter((s) => s !== '');
  return clean.length ? clean.join('/') : '.pr';
}

export function reviewsRootOf(repoRoot: string): string {
  return path.join(repoRoot, reviewFolder());
}

/** Folder relative to the repository with forward slashes, e.g. ".pr/feature@280dd01". */
export function relativeFolder(repoRoot: string, dir: string): string {
  return path.relative(repoRoot, dir).split(path.sep).join('/');
}

function signature(rec: ReviewRecord): string {
  const { updatedAt: _ignored, ...rest } = rec;
  return JSON.stringify(rest);
}

/** Saves the review (record + report) after every session change (debounced). Never throws into the session. */
export class RecordWriter implements vscode.Disposable {
  /** Absolute folder of the record saved last (for messages and Open Report). */
  lastDir: string | undefined;
  /** Id of the record saved last. */
  lastRecordId: string | undefined;
  /** Message of the last failed save; cleared by the next successful one. */
  lastError: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> = Promise.resolve();
  private suspended = false;
  /** True once a failed debounced save was reported, until a save succeeds again. */
  private errorShown = false;
  /** The record as last written (or as loaded), without updatedAt: a save that would change nothing is skipped. */
  private lastSig: string | undefined;
  private readonly saved = new vscode.EventEmitter<void>();
  readonly onDidSave = this.saved.event;
  private readonly sub: { dispose(): void };

  constructor(private readonly deps: ExtensionDeps) {
    this.sub = deps.session.onDidChange((c) => {
      if (c.kind === 'tour' || c.kind === 'review') { this.suspended = false; this.errorShown = false; }
      this.schedule();
    });
  }

  private schedule(): void {
    if (!this.deps.session.hasReview || this.suspended) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.saveNow().then((ok) => {
        if (!ok && !this.errorShown) {
          this.errorShown = true;
          void vscode.window.showErrorMessage(`ScriptedReview could not save the review: ${this.lastError ?? 'unknown error'}`);
        }
      });
    }, 500);
  }

  /**
   * Writes the review now (also used right after a review is loaded and when it is finished).
   * Resolves true when saved or when there was nothing to save, false when the save failed (see `lastError`).
   * `force` writes even if nothing changed since the last save (e.g. to recreate a missing report).
   */
  saveNow(opts?: { force?: boolean }): Promise<boolean> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const { session, log } = this.deps;
    if (!session.hasReview || this.suspended) return this.inflight.then(() => true);
    const task = this.inflight.then(async (): Promise<boolean> => {
      if (this.suspended || !session.hasReview) return true; // closed or deleted while queued
      try {
        const rec = session.toRecord();
        const sig = signature(rec);
        if (!opts?.force && sig === this.lastSig && rec.recordId === this.lastRecordId) return true; // e.g. just opened: keep its date
        const report = reportMarkdown(rec, reviewKey(rec.pr));
        this.lastDir = await saveReview(reviewsRootOf(rec.pr.repoRoot), rec, report);
        this.lastRecordId = rec.recordId;
        this.lastSig = sig;
        this.lastError = undefined;
        this.errorShown = false;
        this.saved.fire();
        return true;
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
        log.error(`review save failed: ${this.lastError}`);
        return false;
      }
    });
    this.inflight = task;
    return task;
  }

  /**
   * Marks the session's record as already on disk in `dir` (a review just opened from .pr), so opening a review
   * does not rewrite it or change its date. Any later change is saved as usual.
   */
  markSaved(dir: string): void {
    if (!this.deps.session.hasReview) return;
    const rec = this.deps.session.toRecord();
    this.lastSig = signature(rec);
    this.lastRecordId = rec.recordId;
    this.lastDir = dir;
    this.lastError = undefined;
    this.errorShown = false;
  }

  /** Flushes a pending write. */
  async flush(): Promise<void> {
    if (this.timer) await this.saveNow();
    else await this.inflight;
  }

  /** Drops a pending write and stops saving until the next review is loaded; waits for a save in flight (used before a review is deleted). */
  async cancel(): Promise<void> {
    this.suspended = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    await this.inflight;
  }

  dispose(): void {
    this.sub.dispose();
    void this.flush();
  }
}
