import { describe, it, expect } from 'vitest';
import { Session } from '../../src/core/session';
import type { SessionChange } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-22T10:00:00.000Z');
const A = { file: 'a.ts', line: 3 };
const prA = () => fakePr({ id: 'github#42', headSha: 'a'.repeat(40) });

function fresh(): { s: Session; seen: SessionChange[] } {
  const s = new Session({ now: () => NOW });
  const seen: SessionChange[] = [];
  s.onDidChange((c) => seen.push(c));
  return { s, seen };
}
const kinds = (seen: SessionChange[], kind: string): number => seen.filter((c) => c.kind === kind).length;

describe('lazy review (DD-35)', () => {
  it('opening a PR creates no review', () => {
    const { s, seen } = fresh();
    s.setPr(prA());
    expect(s.hasReview).toBe(false);
    expect(s.recordId).toBeUndefined();
    expect(kinds(seen, 'review')).toBe(0);
  });

  it('ensureReview creates it once and emits review once', () => {
    const { s, seen } = fresh();
    s.setPr(prA());
    s.ensureReview();
    const id = s.recordId;
    s.ensureReview();
    expect(s.hasReview).toBe(true);
    expect(s.recordId).toBe(id);
    expect(kinds(seen, 'review')).toBe(1);
  });

  it('addNote on a PR without a walk creates the review and works', () => {
    const { s, seen } = fresh();
    s.setPr(prA());
    const n = s.addNote(A, 'Why?');
    expect(n.id).toBe('n1');
    expect(s.hasReview).toBe(true);
    expect(s.tour).toBeUndefined();
    expect(kinds(seen, 'review')).toBe(1);
    s.addNote(A, 'Again');
    expect(kinds(seen, 'review')).toBe(1);
    expect(s.openCount).toBe(0);
    expect(s.complete).toBe(false);
  });

  it('startTour makes the review; a later tour replaces it with a new record', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.startTour(tourInput([section('S', [issue(1)])]));
    const first = s.recordId;
    expect(s.hasReview).toBe(true);
    s.startTour(tourInput([section('S', [issue(2)])]));
    expect(s.recordId).not.toBe(first);
  });

  it('a tour started after notes keeps the record the notes made', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.addNote(A, 'first');
    const id = s.recordId;
    s.startTour(tourInput([section('S', [issue(1)])]));
    expect(s.recordId).toBe(id);
    expect(s.notes).toHaveLength(1);
  });

  it('setBasedOn, addSubmission, reply drafts and setPosted all start the review', () => {
    const a = fresh();
    a.s.setPr(prA());
    a.s.setBasedOn({ key: 'pr-42@1a2b3c4', headSha: 'x' });
    expect(a.s.hasReview).toBe(true);
    expect(a.s.basedOn).toEqual({ key: 'pr-42@1a2b3c4', headSha: 'x' });

    const b = fresh();
    b.s.setPr(prA());
    b.s.addSubmission({ event: 'COMMENT', url: 'u', at: 'x' });
    expect(b.s.hasReview).toBe(true);

    const c = fresh();
    c.s.setPr(prA());
    expect(c.s.reply('gh:T1', 'ok')).toBe(true);
    expect(c.s.hasReview).toBe(true);
  });

  it('requestThreadDraft does not create a review', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.requestThreadDraft({ threadId: 'T1', path: 'a.ts', comments: [] });
    expect(s.hasReview).toBe(false);
  });
});

describe('Copilot reply drafts (DD-39)', () => {
  it('reply on gh: creates a draft with a trimmed assessment, replaces it, and emits drafts', () => {
    const { s, seen } = fresh();
    s.setPr(prA());
    const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
    expect(s.reply('gh:T1', '  Looks fixed.  ', long)).toBe(true);
    expect(s.drafts).toEqual([{ threadId: 'T1', body: 'Looks fixed.', assessment: long.split(' ').slice(0, 30).join(' '), at: NOW.toISOString() }]);
    expect(kinds(seen, 'drafts')).toBe(1);
    s.reply('gh:T1', 'Second take');
    expect(s.drafts).toHaveLength(1);
    expect(s.drafts[0].body).toBe('Second take');
    expect(s.drafts[0].assessment).toBeUndefined();
    s.reply('gh:T2', 'other');
    expect(s.drafts.map((d) => d.threadId)).toEqual(['T1', 'T2']);
  });

  it('refuses without a PR or with an empty body', () => {
    const { s } = fresh();
    expect(s.reply('gh:T1', 'x')).toBe(false);
    s.setPr(prA());
    expect(s.reply('gh:T1', '   ')).toBe(false);
    expect(s.drafts).toEqual([]);
  });

  it('updateDraft and removeDraft accept the id with or without the gh: prefix', () => {
    const { s, seen } = fresh();
    s.setPr(prA());
    s.reply('gh:T1', 'v1');
    expect(s.updateDraft('T1', '  v2 ')).toBe(true);
    expect(s.drafts[0].body).toBe('v2');
    expect(s.updateDraft('gh:T1', '   ')).toBe(false);
    expect(s.updateDraft('nope', 'x')).toBe(false);
    expect(kinds(seen, 'drafts')).toBe(2);
    expect(s.removeDraft('gh:T1')?.body).toBe('v2');
    expect(s.removeDraft('T1')).toBeUndefined();
    expect(s.drafts).toEqual([]);
  });

  it('a draft for a step id still goes through the step thread (v1.2 behaviour)', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.startTour(tourInput([section('S', [issue(1)])]));
    expect(s.reply('s1', 'hello')).toBe(true);
    expect(s.getStep('s1')?.thread).toHaveLength(1);
    expect(s.reply('s99', 'x')).toBe(false);
  });
});

describe('thread events wake awaitHuman', () => {
  it('delivers a thread event to a waiting agent on a PR without a walk', async () => {
    const { s } = fresh();
    s.setPr(prA());
    const wait = s.awaitHuman(5000);
    expect(s.agentWaiting).toBe(true);
    s.requestThreadDraft({ threadId: 'T1', path: 'a.ts', line: 7, comments: [{ author: 'bob', body: 'why?' }, { author: 'you', body: 'because' }] });
    const r = await wait;
    expect(r.event).toBe('events');
    expect(r.events).toEqual([{ type: 'thread', threadId: 'gh:T1', path: 'a.ts', line: 7, comments: [{ author: 'bob', body: 'why?' }, { author: 'you', body: 'because' }], at: NOW.toISOString() }]);
    expect(s.pendingEventCount).toBe(0);
  });

  it('a queued thread event is returned at once', async () => {
    const { s } = fresh();
    s.setPr(prA());
    s.requestThreadDraft({ threadId: 'gh:T1', path: 'a.ts', comments: [] });
    expect(s.pendingEventCount).toBe(1);
    const r = await s.awaitHuman(0);
    expect(r.events[0]).toMatchObject({ type: 'thread', threadId: 'gh:T1' });
  });

  it('a second request for the same thread replaces the undelivered one', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.requestThreadDraft({ threadId: 'T1', path: 'a.ts', comments: [] });
    s.requestThreadDraft({ threadId: 'T1', path: 'a.ts', comments: [{ author: 'bob', body: 'new' }] });
    expect(s.pendingEventCount).toBe(1);
  });

  it('is ignored without a PR; awaitHuman says noTour only when no PR is open', async () => {
    const { s } = fresh();
    s.requestThreadDraft({ threadId: 'T1', path: 'a.ts', comments: [] });
    expect(s.pendingEventCount).toBe(0);
    expect((await s.awaitHuman(0)).event).toBe('noTour');
    s.setPr(prA());
    expect((await s.awaitHuman(0)).event).toBe('timeout');
  });

  it('notes on a PR without a walk reach the agent', async () => {
    const { s } = fresh();
    s.setPr(prA());
    s.addNote(A, 'check this');
    const r = await s.awaitHuman(0);
    expect(r.events).toMatchObject([{ type: 'note', noteId: 'n1' }]);
  });
});

describe('setPr keeps the session for the same PR at the same head (DD-35)', () => {
  it('keeps tour, notes, drafts and record', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.startTour(tourInput([section('S', [issue(1)])]));
    s.addNote(A, 'n');
    s.reply('gh:T1', 'draft');
    const id = s.recordId;
    s.setPr({ ...prA(), title: 'refreshed metadata' });
    expect(s.tour?.steps).toHaveLength(2);
    expect(s.notes).toHaveLength(1);
    expect(s.drafts).toHaveLength(1);
    expect(s.recordId).toBe(id);
    expect(s.pr?.title).toBe('refreshed metadata');
  });

  it('starts over for another PR or another head', () => {
    for (const next of [fakePr({ id: 'github#43', headSha: 'a'.repeat(40) }), fakePr({ id: 'github#42', headSha: 'b'.repeat(40) })]) {
      const { s } = fresh();
      s.setPr(prA());
      s.startTour(tourInput([section('S', [issue(1)])]));
      s.addNote(A, 'n');
      s.reply('gh:T1', 'draft');
      s.addSubmission({ event: 'COMMENT', url: 'u', at: 'x' });
      s.setPr(next);
      expect(s.tour).toBeUndefined();
      expect(s.notes).toEqual([]);
      expect(s.drafts).toEqual([]);
      expect(s.submissions).toEqual([]);
      expect(s.hasReview).toBe(false);
    }
  });
});

describe('submissions and posted (DD-38)', () => {
  it('addSubmission completes the review and emits review', () => {
    const { s, seen } = fresh();
    s.setPr(prA());
    s.startTour(tourInput([section('S', [issue(1), context(2)])]));
    expect(s.status).toBe('open');
    s.addSubmission({ event: 'REQUEST_CHANGES', reviewId: 5, url: 'https://x/r', at: 'x' });
    expect(s.status).toBe('completed');
    expect(s.submissions).toEqual([{ event: 'REQUEST_CHANGES', reviewId: 5, url: 'https://x/r', at: 'x' }]);
    expect(s.toRecord().completedAt).toBe(NOW.toISOString());
    expect(kinds(seen, 'review')).toBeGreaterThan(0);
  });

  it('markSubmitted wraps addSubmission', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.markSubmitted({ url: 'u', at: 'x', event: 'APPROVE' });
    expect(s.submissions).toEqual([{ event: 'APPROVE', url: 'u', at: 'x' }]);
  });

  it('setPosted stores the comment on a step or a note and ignores unknown ids', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.startTour(tourInput([section('S', [issue(1)])]));
    const n = s.addNote(A, 'x');
    s.setPosted('s1', { commentId: 1, url: 'u1' });
    s.setPosted(n.id, { commentId: 2, url: 'u2' });
    s.setPosted('zzz', { commentId: 3, url: 'u3' });
    expect(s.getStep('s1')?.posted).toEqual({ commentId: 1, url: 'u1' });
    expect(s.notes[0].posted).toEqual({ commentId: 2, url: 'u2' });
  });

  it('finish without a walk completes at once', async () => {
    const { s } = fresh();
    s.setPr(prA());
    s.addNote(A, 'x');
    expect(s.finish('complete')).toBe('completed');
    expect(s.status).toBe('completed');
    expect(s.toRecord().completedAt).toBe(NOW.toISOString());
    expect((await s.awaitHuman(0)).events.map((e) => e.type)).toEqual(['note']); // no 'cancelled'
  });

  it('finish close without a walk leaves the status open', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.addNote(A, 'x');
    expect(s.finish('close')).toBe('open');
  });
});

describe('records without a walk', () => {
  it('toRecord throws only when there is no PR', () => {
    expect(() => new Session().toRecord()).toThrow(/PR/);
    const { s } = fresh();
    s.setPr(prA());
    const rec = s.toRecord();
    expect(rec.tour).toBeUndefined();
    expect(rec.v).toBe(4);
  });

  it('round-trips notes, drafts, submissions, basedOn and posted through a record', () => {
    const { s } = fresh();
    s.setPr(prA());
    const n = s.addNote(A, 'x');
    s.setPosted(n.id, { commentId: 9, url: 'u' });
    s.reply('gh:T1', 'draft', 'fine');
    s.setBasedOn({ key: 'pr-42@abc', headSha: 'abc' });
    s.addSubmission({ event: 'COMMENT', reviewId: 1, url: 'u', at: 'x' });
    const rec = s.toRecord();
    expect(JSON.parse(JSON.stringify(rec))).toEqual(rec);
    expect(rec).toMatchObject({ v: 4, status: 'completed', basedOn: { key: 'pr-42@abc', headSha: 'abc' } });
    expect(rec.submissions).toHaveLength(1);
    expect(rec.drafts).toHaveLength(1);

    const t = fresh();
    t.s.loadRecord(rec, 'resume');
    expect(t.s.tour).toBeUndefined();
    expect(t.s.currentStepId).toBeUndefined();
    expect(t.s.recordId).toBe(rec.recordId);
    expect(t.s.hasReview).toBe(true);
    expect(t.s.notes[0].posted).toEqual({ commentId: 9, url: 'u' });
    expect(t.s.drafts).toEqual(rec.drafts);
    expect(t.s.submissions).toEqual(rec.submissions);
    expect(t.s.basedOn).toEqual(rec.basedOn);
    expect(t.s.status).toBe('completed');
    expect(kinds(t.seen, 'drafts')).toBe(1);
  });

  it('loads a v3 record whose submitted becomes a submission', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.startTour(tourInput([section('S', [issue(1)])]));
    const rec = s.toRecord() as unknown as Record<string, unknown>;
    rec.v = 3;
    rec.submitted = { url: 'https://old', at: 'then', event: 'COMMENT' };
    const t = fresh();
    t.s.loadRecord(rec as never, 'resume');
    expect(t.s.submissions).toEqual([{ event: 'COMMENT', url: 'https://old', at: 'then' }]);
    expect(t.s.toRecord().submitted).toBeUndefined();
  });

  it('toJSON and restore carry the v1.3 state', () => {
    const { s } = fresh();
    s.setPr(prA());
    s.addNote(A, 'x');
    s.reply('gh:T1', 'draft');
    s.setBasedOn({ key: 'k', headSha: 'h' });
    s.addSubmission({ event: 'APPROVE', url: 'u', at: 'x' });
    const copy = new Session({ now: () => NOW });
    copy.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(copy.drafts).toEqual(s.drafts);
    expect(copy.submissions).toEqual(s.submissions);
    expect(copy.basedOn).toEqual(s.basedOn);
    expect(copy.recordId).toBe(s.recordId);
    expect(copy.hasReview).toBe(true);
    expect(copy.tour).toBeUndefined();
  });

  it('restoring old window state with a submitted value makes one submission', () => {
    const old = new Session({ now: () => NOW });
    old.restore({ v: 2, pr: prA(), notes: [], events: [], doneSections: [], tourDone: false, reported: [], submitted: { url: 'u', at: 'x', event: 'COMMENT' } });
    expect(old.submissions).toEqual([{ event: 'COMMENT', url: 'u', at: 'x' }]);
  });
});
