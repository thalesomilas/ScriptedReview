import { describe, it, expect, beforeEach } from 'vitest';
import { Session } from '../../src/core/session';
import type { HumanEvent, SessionChange, Tour } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-21T10:00:00.000Z');

/**
 * Tour layout (flat walk order, overview is always steps[0]):
 *   overview
 *   s1 context  (section 0)
 *   s2 issue    (section 0)
 *   s3 issue    (section 0)
 *   s4 issue    (section 1)
 *   s5 context  (section 1)
 */
function layout() {
  return tourInput([
    section('Auth', [context(1), issue(5), issue(6)]),
    section('Worker', [issue(20), context(21)]),
  ]);
}

describe('Session', () => {
  let s: Session;
  let tour: Tour;

  beforeEach(() => {
    s = new Session({ now: () => NOW });
    s.setPr(fakePr());
    tour = s.startTour(layout());
  });

  it('starts with an overview step followed by s1, s2, ...', () => {
    expect(tour.steps[0].id).toBe('overview');
    expect(tour.steps[0].kind).toBe('overview');
    expect(tour.steps.slice(1).map((st) => st.id)).toEqual(['s1', 's2', 's3', 's4', 's5']);
    expect(tour.sections.map((x) => x.title)).toEqual(['Auth', 'Worker']);
  });

  it('next and prev skip withdrawn steps', () => {
    s.applyEdits([{ op: 'withdraw', id: 's2', reason: 'user rejects nits' }]);
    s.setCurrent('s1');
    expect(s.next()?.id).toBe('s3');
    expect(s.prev()?.id).toBe('s1');
    expect(s.getStep('s2')?.verdict).toBe('withdrawn');
    expect(s.getStep('s2')?.withdrawnReason).toBe('user rejects nits');
  });

  it('next moves the cursor and reports it via currentStepId', () => {
    s.setCurrent('overview');
    const step = s.next();
    expect(step?.id).toBe('s1');
    expect(s.currentStepId).toBe('s1');
  });

  it('emits deltas only for changed steps, with the latest state', async () => {
    s.setVerdict('s2', 'accepted');
    s.setVerdict('s2', 'rejected', 'nit');
    s.setVerdict('s3', 'skipped');

    const r = await s.awaitHuman(0);
    const byId = new Map(r.verdicts.map((d) => [d.stepId, d]));
    expect(r.verdicts.map((d) => d.stepId).sort()).toEqual(['s2', 's3']);
    expect(byId.get('s2')).toMatchObject({ verdict: 'rejected', reason: 'nit' });
    expect(byId.get('s3')).toMatchObject({ verdict: 'skipped' });
  });

  it('a second awaitHuman does not repeat already delivered verdicts', async () => {
    s.setVerdict('s2', 'accepted');
    await s.awaitHuman(0);
    const second = await s.awaitHuman(0);
    expect(second.verdicts).toEqual([]);
  });

  it("ask emits a 'question' event and adds a human thread message", async () => {
    s.ask('s2', 'Is this called from the worker thread?');
    const r = await s.awaitHuman(0);
    expect(r.event).toBe('events');
    const q = r.events.find((e): e is Extract<HumanEvent, { type: 'question' }> => e.type === 'question');
    expect(q).toMatchObject({ stepId: 's2', text: 'Is this called from the worker thread?' });
    const thread = s.getStep('s2')!.thread;
    expect(thread.some((m) => m.author === 'human' && m.body.includes('worker thread'))).toBe(true);
  });

  it('reply adds an llm thread message', () => {
    s.reply('s2', 'Yes, from the worker.');
    expect(s.getStep('s2')!.thread.some((m) => m.author === 'llm' && m.body === 'Yes, from the worker.')).toBe(true);
  });

  it('emits sectionDone once per section and tourDone after the last one', async () => {
    // Section 0: judge both issues, visit the context step.
    s.setVerdict('s2', 'accepted');
    s.setVerdict('s3', 'rejected', 'false-positive');
    s.setCurrent('overview'); // the overview is part of section 0 (types.ts: overview must be visited)
    s.setCurrent('s1');
    const first = await s.awaitHuman(0);
    const sec0 = first.events.filter((e) => e.type === 'sectionDone');
    expect(sec0).toHaveLength(1);
    expect(sec0[0]).toMatchObject({ type: 'sectionDone', sectionIndex: 0 });
    expect(first.events.some((e) => e.type === 'tourDone')).toBe(false);

    // Section 1: judge the issue, visit the context step.
    s.setVerdict('s4', 'accepted');
    s.setCurrent('s5');
    const second = await s.awaitHuman(0);
    const all = second.events;
    expect(all.filter((e) => e.type === 'sectionDone')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'sectionDone')[0]).toMatchObject({ sectionIndex: 1 });
    expect(all.filter((e) => e.type === 'tourDone')).toHaveLength(1);
  });

  it('does not emit sectionDone while a context step is unvisited', async () => {
    s.setVerdict('s2', 'accepted');
    s.setVerdict('s3', 'accepted');
    const r = await s.awaitHuman(0);
    expect(r.events.some((e) => e.type === 'sectionDone')).toBe(false);
  });

  it('awaitHuman resolves immediately when events are queued', async () => {
    s.ask('s2', 'Why?');
    const started = Date.now();
    const r = await s.awaitHuman(5000);
    expect(r.event).toBe('events');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('waitMs 0 returns the current state without blocking', async () => {
    const started = Date.now();
    const r = await s.awaitHuman(0);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(['timeout', 'events']).toContain(r.event);
    expect(r.progress.total).toBe(3); // issues s2, s3, s4 (no questions in layout())
  });

  it('times out with event timeout', async () => {
    const r = await s.awaitHuman(50);
    expect(r.event).toBe('timeout');
    expect(r.events).toEqual([]);
  });

  it("a cancellation token resolves with event 'cancelled'", async () => {
    let cb: (() => void) | undefined;
    const token = {
      isCancellationRequested: false,
      onCancellationRequested(fn: () => void) {
        cb = fn;
        return { dispose() {} };
      },
    };
    const pending = s.awaitHuman(5000, token);
    setTimeout(() => {
      token.isCancellationRequested = true;
      cb?.();
    }, 10);
    const r = await pending;
    expect(r.event).toBe('cancelled');
  });

  it('a second await cancels the first', async () => {
    const first = s.awaitHuman(5000);
    const second = s.awaitHuman(50);
    const r1 = await first;
    expect(r1.event).toBe('cancelled');
    const r2 = await second;
    expect(r2.event).toBe('timeout');
  });

  it("reports 'noTour' when no tour has been started", async () => {
    const empty = new Session({ now: () => NOW });
    const r = await empty.awaitHuman(0);
    expect(r.event).toBe('noTour');
  });

  it('toJSON and restore round-trip the tour and verdicts', () => {
    s.setVerdict('s2', 'rejected', 'nit');
    s.ask('s3', 'Still relevant?');
    const data = JSON.parse(JSON.stringify(s.toJSON()));

    const copy = new Session({ now: () => NOW });
    copy.restore(data);
    expect(copy.tour?.steps.map((st) => st.id)).toEqual(['overview', 's1', 's2', 's3', 's4', 's5']);
    expect(copy.getStep('s2')).toMatchObject({ verdict: 'rejected', rejectReason: 'nit' });
    expect(copy.getStep('s3')!.thread.some((m) => m.body === 'Still relevant?')).toBe(true);
  });

  it('onDidChange fires for tour start and for verdicts', () => {
    const changes: SessionChange[] = [];
    const fresh = new Session({ now: () => NOW });
    fresh.setPr(fakePr());
    const d = fresh.onDidChange((c) => changes.push(c));
    fresh.startTour(layout());
    fresh.setVerdict('s2', 'accepted');
    d.dispose();
    expect(changes.some((c) => c.kind === 'tour')).toBe(true);
    expect(changes.some((c) => c.kind === 'step' && (c as { stepId: string }).stepId === 's2')).toBe(true);
  });
});
