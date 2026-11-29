// Agent-loop robustness: cancelled/superseded waits must not lose events, timeouts report
// verdicts, and the idle hint tells the agent to stop polling (FR-30..FR-33, FR-38).
import { describe, it, expect, beforeEach } from 'vitest';
import { Session } from '../../src/core/session';
import { exportMarkdown, formatAwait } from '../../src/core/format';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

function cancellable() {
  let cb: (() => void) | undefined;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested(fn: () => void) { cb = fn; return { dispose() {} }; },
  };
  return { token, cancel: () => { token.isCancellationRequested = true; cb?.(); } };
}

describe('agent loop robustness', () => {
  let clock: number;
  let s: Session;

  beforeEach(() => {
    clock = Date.parse('2026-11-21T10:00:00.000Z');
    s = new Session({ now: () => new Date(clock) });
    s.setPr(fakePr());
    s.startTour(tourInput([section('A', [context(1), issue(5), issue(6)]), section('B', [issue(20)])]));
  });

  it('a cancelled wait does not consume events queued at cancellation time', async () => {
    const { token, cancel } = cancellable();
    const pending = s.awaitHuman(5000, token);
    // Cancel before the deferred release runs: the question is queued but not yet delivered.
    s.ask('s2', 'Is this reachable?');
    cancel();
    const r1 = await pending;
    expect(r1.event).toBe('cancelled');
    expect(r1.events).toEqual([]);
    const r2 = await s.awaitHuman(0);
    expect(r2.events.map((e) => e.type)).toEqual(['question']);
  });

  it('a superseded wait leaves events for the new caller', async () => {
    const first = s.awaitHuman(5000);
    s.ask('s2', 'Why?');
    const second = s.awaitHuman(5000); // replaces the first before the release microtask
    const r1 = await first;
    const r2 = await second;
    expect(r1.event).toBe('cancelled');
    expect(r1.events).toEqual([]);
    expect(r2.event).toBe('events');
    expect(r2.events[0]).toMatchObject({ type: 'question', stepId: 's2' });
  });

  it('a timeout reports verdict changes made while waiting', async () => {
    const pending = s.awaitHuman(30);
    s.setVerdict('s2', 'rejected', 'nit'); // does not complete a section, so no event fires
    const r = await pending;
    expect(r.event).toBe('timeout');
    expect(r.verdicts).toEqual([{ stepId: 's2', verdict: 'rejected', reason: 'nit' }]);
    const again = await s.awaitHuman(0);
    expect(again.verdicts).toEqual([]); // reported once
  });

  it('progress.idleSeconds counts from the last human action', async () => {
    clock += 120_000;
    expect((await s.awaitHuman(0)).progress.idleSeconds).toBe(120);
    s.setCurrent('s1');
    clock += 5_000;
    expect((await s.awaitHuman(0)).progress.idleSeconds).toBe(5);
  });

  it('formatAwait tells the agent to stop polling once the human is idle too long', async () => {
    clock += 20 * 60_000;
    const r = await s.awaitHuman(10);
    expect(r.event).toBe('timeout');
    const stop = formatAwait(r, s.tour, { maxIdleSeconds: 15 * 60 });
    expect(stop).toMatch(/next: .*stop polling/);
    expect(stop).toMatch(/Send to Copilot/);
    const keepGoing = formatAwait(r, s.tour, { maxIdleSeconds: 0 });
    expect(keepGoing).toMatch(/next: nothing new — call scriptedreview_awaitHuman again/);
  });

  it('an active human never triggers the stop hint', async () => {
    clock += 20 * 60_000;
    s.setCurrent('s1');
    const r = await s.awaitHuman(10);
    expect(formatAwait(r, s.tour, { maxIdleSeconds: 15 * 60 })).not.toMatch(/stop polling/);
  });
});

describe('FR-38 edit then accept', () => {
  it('exports the edited text instead of the original body and reports the edit', async () => {
    const s = new Session({ now: () => new Date('2026-11-21T10:00:00.000Z') });
    s.setPr(fakePr());
    s.startTour(tourInput([section('A', [issue(5, { body: 'Original wording.' })])]));
    s.modify('s1', 'Line one of my wording.\nLine two keeps its break.');
    const md = exportMarkdown(s.pr!, s.tour!);
    expect(md).toContain('Line one of my wording.');
    expect(md).toContain('Line two keeps its break.');
    expect(md).not.toContain('Original wording.');
    const r = await s.awaitHuman(0);
    expect(r.verdicts).toEqual([{ stepId: 's1', verdict: 'modified', edited: true }]);
  });
});
