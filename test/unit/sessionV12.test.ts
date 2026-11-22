import { describe, it, expect, beforeEach } from 'vitest';
import { Session } from '../../src/core/session';
import type { SessionChange } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-21T10:00:00.000Z');
const A = { file: 'a.ts', line: 3 };

// overview, s1 issue, s2 issue, s3 context
function build(): Session {
  const s = new Session({ now: () => NOW });
  s.setPr(fakePr());
  s.startTour(tourInput([section('Auth', [issue(5), issue(6), context(1)])]));
  return s;
}

function finishTour(s: Session): void {
  s.setCurrent('overview');
  s.setCurrent('s3');
  s.setVerdict('s1', 'accepted');
  s.setVerdict('s2', 'rejected', 'nit');
}

describe('completion and records (FR-93, FR-94)', () => {
  let s: Session;
  beforeEach(() => { s = build(); });

  it('emits completed once, live, and stamps completedAt', () => {
    const seen: SessionChange[] = [];
    s.onDidChange((c) => seen.push(c));
    expect(s.complete).toBe(false);
    finishTour(s);
    expect(s.complete).toBe(true);
    expect(seen.filter((c) => c.kind === 'completed')).toHaveLength(1);
    const rec = s.toRecord(NOW);
    expect(rec).toMatchObject({ v: 4, status: 'completed', completedAt: NOW.toISOString(), cursor: 's3' });
    s.setVerdict('s1', 'skipped');
    expect(seen.filter((c) => c.kind === 'completed')).toHaveLength(1);
  });

  it('an open review has status open and no completedAt', () => {
    s.setVerdict('s1', 'accepted');
    const rec = s.toRecord(NOW);
    expect(rec.status).toBe('open');
    expect(rec.completedAt).toBeUndefined();
    expect(rec.cursor).toBe('overview');
    expect(s.openCount).toBe(1);
  });

  it('openCount counts pending issues and unanswered questions, not withdrawn steps', () => {
    s.applyEdits([{ op: 'add', step: { kind: 'question', title: 'Q', body: 'b', anchor: A, question: { text: 'Q?' } } }]);
    expect(s.openCount).toBe(3);
    s.answer('s4', 'yes');
    s.applyEdits([{ op: 'withdraw', id: 's2', reason: 'x' }]);
    expect(s.openCount).toBe(1);
  });

  it('resume keeps id, completedAt and cursor, and emits and queues nothing', async () => {
    finishTour(s);
    s.setCurrent('s2');
    const rec = s.toRecord(NOW);
    const r = new Session({ now: () => new Date('2027-01-01T00:00:00.000Z') });
    const seen: SessionChange[] = [];
    r.onDidChange((c) => seen.push(c));
    r.loadRecord(rec, 'resume');
    expect(r.recordId).toBe(rec.recordId);
    expect(r.currentStepId).toBe('s2');
    expect(r.complete).toBe(true);
    expect(r.toRecord().completedAt).toBe(NOW.toISOString());
    expect(seen.some((c) => c.kind === 'completed')).toBe(false);
    expect(r.pendingEventCount).toBe(0);
    expect((await r.awaitHuman(0)).events).toEqual([]);
  });

  it('resume falls back to the overview when the cursor step is gone', () => {
    const rec = s.toRecord(NOW);
    rec.cursor = 'zzz';
    const r = new Session({ now: () => NOW });
    r.loadRecord(rec, 'resume');
    expect(r.currentStepId).toBe('overview');
  });

  it('resume of a v2 record without completedAt stamps it from updatedAt', () => {
    finishTour(s);
    const rec = s.toRecord(NOW);
    delete rec.completedAt;
    const r = new Session({ now: () => new Date('2027-01-01T00:00:00.000Z') });
    r.loadRecord(rec, 'resume');
    expect(r.toRecord().completedAt).toBe(rec.updatedAt);
  });

  it('replay keeps the id and status, starts at the overview and emits no completed', () => {
    finishTour(s);
    const rec = s.toRecord(NOW);
    const r = new Session({ now: () => new Date('2027-01-01T00:00:00.000Z') });
    const seen: SessionChange[] = [];
    r.onDidChange((c) => seen.push(c));
    r.loadRecord(rec, 'replay');
    expect(r.recordId).toBe(rec.recordId);
    expect(r.replayOf).toBeUndefined();
    expect(r.currentStepId).toBe('overview');
    expect(r.toRecord()).toMatchObject({ status: 'completed', completedAt: NOW.toISOString() });
    expect(r.toRecord().parentId).toBeUndefined();
    expect(seen.some((c) => c.kind === 'completed')).toBe(false);
    expect(r.pendingEventCount).toBe(0);
  });

  it('replay of an incomplete record has no completedAt', () => {
    s.setVerdict('s1', 'accepted');
    const r = new Session({ now: () => NOW });
    r.loadRecord(s.toRecord(NOW), 'replay');
    expect(r.toRecord().completedAt).toBeUndefined();
    expect(r.status).toBe('open');
  });

  it('toJSON and restore carry completedAt without emitting completed', () => {
    finishTour(s);
    const copy = new Session({ now: () => NOW });
    const seen: SessionChange[] = [];
    copy.onDidChange((c) => seen.push(c));
    copy.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(copy.toRecord(NOW).completedAt).toBe(NOW.toISOString());
    expect(seen.some((c) => c.kind === 'completed')).toBe(false);
  });
});

describe('finish (DD-30)', () => {
  it('a complete tour queues no cancelled event', async () => {
    const s = build();
    finishTour(s);
    await s.awaitHuman(0); // drain sectionDone / tourDone
    expect(s.finish()).toBe('completed');
    expect(s.pendingEventCount).toBe(0);
  });

  it('finish(complete) with open findings completes the review and records how many', async () => {
    const s = build();
    s.setVerdict('s1', 'accepted');
    expect(s.status).toBe('open');
    expect(s.finish('complete')).toBe('completed');
    expect(s.status).toBe('completed');
    expect(s.complete).toBe(false);
    const rec = s.toRecord(NOW);
    expect(rec).toMatchObject({ status: 'completed', completedAt: NOW.toISOString(), openAtFinish: 1 });
    expect((await s.awaitHuman(0)).event).toBe('cancelled');
    const back = new Session({ now: () => NOW });
    back.loadRecord(rec, 'resume');
    expect(back.status).toBe('completed');
    expect(back.toRecord(NOW).openAtFinish).toBe(1);
    const copy = new Session({ now: () => NOW });
    copy.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(copy.toRecord(NOW)).toMatchObject({ status: 'completed', openAtFinish: 1 });
  });

  it('finishing again (retry after a failed save) queues cancelled only once', () => {
    const s = build();
    s.finish('close');
    s.finish('close');
    s.finish('complete');
    expect(s.pendingEventCount).toBe(1);
  });

  it('finish(close) leaves the status unchanged', () => {
    const s = build();
    expect(s.finish('close')).toBe('open');
    expect(s.toRecord(NOW)).toMatchObject({ status: 'open' });
    expect(s.toRecord(NOW).openAtFinish).toBeUndefined();
    finishTour(s);
    expect(s.finish('close')).toBe('completed');
  });

  it('an open tour queues cancelled', async () => {
    const s = build();
    expect(s.finish('close')).toBe('open');
    const r = await s.awaitHuman(0);
    expect(r.event).toBe('cancelled');
    expect(r.events).toEqual([{ type: 'cancelled', at: NOW.toISOString() }]);
  });

  it('a waiting agent gets cancelled before clear() releases it', async () => {
    const s = build();
    const pending = s.awaitHuman(60_000);
    expect(s.agentWaiting).toBe(true);
    expect(s.finish('close')).toBe('open');
    await Promise.resolve();
    s.clear();
    const r = await pending;
    expect(r.event).toBe('cancelled');
    expect(r.events.map((e) => e.type)).toEqual(['cancelled']);
  });
});

describe('notes: edit, delete, restore (FR-86, DD-26)', () => {
  let s: Session;
  beforeEach(() => { s = build(); });

  it('editNote updates the text and replaces an undelivered note event', async () => {
    const n = s.addNote(A, 'first');
    const seen: SessionChange[] = [];
    s.onDidChange((c) => seen.push(c));
    expect(s.editNote(n.id, '  second  ')).toBe(true);
    expect(s.notes[0].body).toBe('second');
    expect(seen).toContainEqual({ kind: 'notes' });
    const r = await s.awaitHuman(0);
    expect(r.events).toMatchObject([{ type: 'note', noteId: n.id, text: 'second', anchor: A }]);
  });

  it('editNote requeues after delivery and rejects unknown, empty or unchanged text', async () => {
    const n = s.addNote(A, 'first');
    await s.awaitHuman(0);
    expect(s.editNote('nope', 'x')).toBe(false);
    expect(s.editNote(n.id, '   ')).toBe(false);
    expect(s.editNote(n.id, ' first ')).toBe(false);
    expect(s.pendingEventCount).toBe(0);
    expect(s.editNote(n.id, 'again')).toBe(true);
    expect((await s.awaitHuman(0)).events).toMatchObject([{ type: 'note', text: 'again' }]);
  });

  it('deleteNote removes the note and its undelivered note and question events', async () => {
    const keep = s.addNote(A, 'keep');
    const gone = s.addNote(A, 'gone');
    s.ask(gone.id, 'what?');
    s.ask('s1', 'about the step');
    const removed = s.deleteNote(gone.id);
    expect(removed?.id).toBe(gone.id);
    expect(s.notes.map((n) => n.id)).toEqual([keep.id]);
    const events = (await s.awaitHuman(0)).events;
    expect(events.map((e) => e.type)).toEqual(['note', 'question']);
    expect(events[1]).toMatchObject({ stepId: 's1' });
    expect(s.deleteNote('zzz')).toBeUndefined();
  });

  it('restoreNote puts the note back by creation time with its note event', async () => {
    let t = 0;
    const timed = new Session({ now: () => new Date(NOW.getTime() + t) });
    timed.setPr(fakePr());
    timed.startTour(tourInput([section('A', [issue(1)])]));
    const a = timed.addNote(A, 'a'); t += 1000;
    const b = timed.addNote(A, 'b'); t += 1000;
    const c = timed.addNote(A, 'c');
    await timed.awaitHuman(0);
    const removed = timed.deleteNote(b.id)!;
    timed.restoreNote(removed);
    expect(timed.notes.map((n) => n.id)).toEqual([a.id, b.id, c.id]);
    expect((await timed.awaitHuman(0)).events).toMatchObject([{ type: 'note', noteId: b.id, text: 'b' }]);
    // id already taken: the note is still restored, under a fresh id (R5)
    const again = timed.restoreNote(removed);
    expect(again.id).not.toBe(b.id);
    expect(timed.notes).toHaveLength(4);
    expect(new Set(timed.notes.map((n) => n.id)).size).toBe(4);
  });
});

describe('review hardening (R5, R6, R11, R18)', () => {
  it('R5: note ids are never reused after a delete, and survive toJSON/restore', () => {
    const s = build();
    const a = s.addNote(A, 'a');
    const b = s.addNote(A, 'b');
    s.deleteNote(b.id);
    const c = s.addNote(A, 'c');
    expect([a.id, c.id]).toEqual(['n1', 'n3']);
    s.deleteNote(c.id);
    const r = new Session({ now: () => NOW });
    r.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(r.addNote(A, 'd').id).toBe('n4');
  });

  it('R5: loadRecord derives the counter from the notes', () => {
    const s = build();
    s.addNote(A, 'a');
    s.addNote(A, 'b');
    const rec = s.toRecord();
    const t = new Session({ now: () => NOW });
    t.loadRecord(rec, 'resume');
    expect(t.addNote(A, 'c').id).toBe('n3');
  });

  it('R5: restoreNote with a taken id restores under a fresh id', () => {
    const s = build();
    const a = s.addNote(A, 'a');
    const back = s.restoreNote({ ...a });
    expect(back.id).not.toBe(a.id);
    expect(s.notes).toHaveLength(2);
  });

  it('R6: the listener already sees the queued event when ask/note change fires', () => {
    const s = build();
    const counts: number[] = [];
    s.onDidChange(() => counts.push(s.pendingEventCount));
    s.ask('s1', 'why?');
    expect(counts.at(-1)).toBeGreaterThan(0);
    counts.length = 0;
    s.addNote(A, 'x');
    expect(counts.at(-1)).toBeGreaterThan(0);
  });

  it('R6: draining the events re-syncs the UI with a waiting change', async () => {
    const s = build();
    s.ask('s1', 'why?');
    const seen: Array<{ kind: string; pending: number }> = [];
    s.onDidChange((c) => seen.push({ kind: c.kind, pending: s.pendingEventCount }));
    await s.awaitHuman(0);
    expect(seen.at(-1)).toEqual({ kind: 'waiting', pending: 0 });
  });

  it('R11: loadRecord on an invalid record throws and leaves the session untouched', () => {
    const s = build();
    s.addNote(A, 'keep');
    const bad = JSON.parse(JSON.stringify(s.toRecord())) as { tour: { sections?: unknown } };
    delete bad.tour.sections;
    const before = JSON.stringify(s.toJSON());
    expect(() => s.loadRecord(bad as never, 'resume')).toThrow();
    expect(JSON.stringify(s.toJSON())).toBe(before);
  });

  it('R18: a new PR drops the tour with a cleared change; clear emits it once', () => {
    const s = build();
    const seen: string[] = [];
    s.onDidChange((c) => seen.push(c.kind));
    s.setPr(fakePr({ id: 'other#1' }));
    expect(seen).toContain('cleared');
    const t = build();
    const kinds: string[] = [];
    t.onDidChange((c) => kinds.push(c.kind));
    t.clear();
    expect(kinds.filter((k) => k === 'cleared')).toHaveLength(1);
  });
});
