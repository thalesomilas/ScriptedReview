// v1.3 (DD-37): refresh scheduler — focus-aware timer, coalescing, after-action refresh, rate-limit pause.
// CONTRACT (lead): exported surface fixed; Dev H implements. Rules:
//  - timer every scriptedreview.github.refreshMinutes (default 5, minimum 1, 0 = off) only while vscode.window.state.focused;
//  - on focus regained: run if the last run is older than the interval;
//  - requests within 10 s are coalesced into one run; a run never overlaps another (a request during a run queues one more);
//  - 'afterAction' runs 2 s after the request;
//  - when the run reports rateLimit.remaining < 10% of limit, timer and focus triggers pause until resetAt
//    ('manual' still runs);
//  - a failing run sets state.error (message) and keeps lastOk; it never shows UI.
import * as vscode from 'vscode';
import type { RateLimitInfo } from '../core/types';
import { redact } from '../host/githubApi';

export type RefreshReason = 'activation' | 'visible' | 'timer' | 'focus' | 'manual' | 'afterAction' | 'config';

export interface RefreshState {
  running: boolean;
  lastOk?: string;                // ISO
  error?: string;
  pausedUntil?: string;           // ISO, rate limit
}

export type RefreshRun = (reason: RefreshReason) => Promise<{ rateLimit?: RateLimitInfo } | void>;

const DEFAULT_MINUTES = 5;
const COALESCE_MS = 10_000;
const AFTER_ACTION_MS = 2_000;
const LOW_RATE_FRACTION = 0.1;
const ERROR_MAX = 200;

export class RefreshScheduler implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<RefreshState>();
  readonly onDidChange = this.emitter.event;
  private readonly subs: vscode.Disposable[] = [];

  private current: RefreshState = { running: false };
  private focused: boolean;
  private intervalMs: number;
  private interval: NodeJS.Timeout | undefined;
  private pending: { timer: NodeJS.Timeout; due: number } | undefined;
  private resume: NodeJS.Timeout | undefined;
  private lastStarted: number | undefined;
  private queued: RefreshReason | undefined;

  constructor(private readonly run: RefreshRun, private readonly log: vscode.LogOutputChannel) {
    this.focused = vscode.window.state.focused;
    this.intervalMs = readIntervalMs();
    this.subs.push(
      vscode.window.onDidChangeWindowState((s) => this.onFocusChanged(s.focused)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('scriptedreview.github.refreshMinutes')) {
          this.intervalMs = readIntervalMs();
          this.armInterval();
        }
        if (e.affectsConfiguration('scriptedreview.github.server')) this.request('config');
      }),
    );
    this.armInterval();
  }

  get state(): RefreshState { return { ...this.current }; }

  /**
   * Asks for a refresh. 'manual' runs as soon as possible; 'afterAction' after 2 s; other reasons join a run that
   * starts no earlier than 10 s after the previous start. Paused (rate limit): everything except 'manual' is dropped.
   */
  request(reason: RefreshReason): void {
    const now = Date.now();
    if (this.isPaused(now) && reason !== 'manual') return;
    if (reason === 'manual') { this.schedule(now, reason); return; }
    if (reason === 'afterAction') { this.schedule(now + AFTER_ACTION_MS, reason); return; }
    const earliest = this.lastStarted === undefined ? now : this.lastStarted + COALESCE_MS;
    this.schedule(Math.max(now, earliest), reason);
  }

  dispose(): void {
    this.clearPending();
    this.clearInterval();
    if (this.resume) clearTimeout(this.resume);
    this.resume = undefined;
    for (const s of this.subs.splice(0)) s.dispose();
    this.emitter.dispose();
  }

  // ------------------------------------------------------------------ internals

  /** One pending run at a time: a later request keeps the earlier due time. */
  private schedule(due: number, reason: RefreshReason): void {
    if (this.pending) {
      if (this.pending.due <= due) return;
      clearTimeout(this.pending.timer);
    }
    const timer = setTimeout(() => {
      this.pending = undefined;
      void this.start(reason);
    }, Math.max(0, due - Date.now()));
    this.pending = { timer, due };
  }

  private clearPending(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = undefined;
  }

  private armInterval(): void {
    this.clearInterval();
    if (this.intervalMs > 0 && this.focused && !this.isPaused(Date.now())) {
      this.interval = setInterval(() => this.request('timer'), this.intervalMs);
    }
  }

  private clearInterval(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
  }

  private onFocusChanged(focused: boolean): void {
    this.focused = focused;
    if (!focused) { this.clearInterval(); return; }
    this.armInterval();
    if (this.intervalMs > 0 && (this.lastStarted === undefined || Date.now() - this.lastStarted >= this.intervalMs)) {
      this.request('focus');
    }
  }

  private isPaused(now: number): boolean {
    const until = this.current.pausedUntil ? Date.parse(this.current.pausedUntil) : NaN;
    if (Number.isNaN(until)) return false;
    return now < until;
  }

  private async start(reason: RefreshReason): Promise<void> {
    if (this.current.running) {
      if (reason === 'manual' || !this.queued) this.queued = reason;
      return;
    }
    if (this.isPaused(Date.now()) && reason !== 'manual') return;

    this.lastStarted = Date.now();
    this.current = { ...this.current, running: true };
    this.emitter.fire(this.state);
    try {
      const result = await this.run(reason);
      this.current = { running: false, lastOk: new Date().toISOString(), pausedUntil: this.current.pausedUntil };
      this.applyRateLimit(result?.rateLimit);
    } catch (e) {
      const msg = redact(e instanceof Error ? e.message : String(e)).slice(0, ERROR_MAX);
      this.current = { ...this.current, running: false, error: msg || 'refresh failed' };
      this.log.warn(`GitHub refresh (${reason}) failed: ${this.current.error}`);
    }
    this.emitter.fire(this.state);
    if (this.queued) {
      const next = this.queued;
      this.queued = undefined;
      this.request(next);
    }
  }

  private applyRateLimit(rl: RateLimitInfo | undefined): void {
    if (!rl) return;
    const resetAt = Date.parse(rl.resetAt);
    const low = rl.limit > 0 && rl.remaining < rl.limit * LOW_RATE_FRACTION;
    if (low && !Number.isNaN(resetAt) && resetAt > Date.now()) {
      this.current = { ...this.current, pausedUntil: new Date(resetAt).toISOString() };
      this.clearInterval();
      if (this.resume) clearTimeout(this.resume);
      this.resume = setTimeout(() => {
        this.resume = undefined;
        this.current = { ...this.current, pausedUntil: undefined };
        this.armInterval();
        this.emitter.fire(this.state);
      }, resetAt - Date.now());
      this.log.warn(`GitHub rate limit low (${rl.remaining}/${rl.limit}); automatic refresh paused until ${rl.resetAt}`);
    } else if (this.current.pausedUntil) {
      this.current = { ...this.current, pausedUntil: undefined };
      if (this.resume) clearTimeout(this.resume);
      this.resume = undefined;
      this.armInterval();
    }
  }
}

function readIntervalMs(): number {
  const raw = vscode.workspace.getConfiguration('scriptedreview').get<number>('github.refreshMinutes', DEFAULT_MINUTES);
  const minutes = Number(raw);
  if (!Number.isFinite(minutes)) return DEFAULT_MINUTES * 60_000;
  if (minutes <= 0) return 0;
  return Math.max(1, minutes) * 60_000;
}
