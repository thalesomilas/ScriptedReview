import { describe, it, expect, beforeEach } from 'vitest';
import { Session } from '../../src/core/session';
import { isReviewRecord, judgedCount, missingShas, newRecordId, restoreRecord } from '../../src/core/record';
import type { ReviewRecord } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-21T10:00:00.000Z');
const ANCHOR = { file: 'a.ts', line: 7 };

function reviewed(): Session {
  const s = new Session({ now: () => NOW });
  s.setPr(fakePr({ title: 'Guards' }));
  s.startTour(tourInput([
    section('Auth', [
      context(1),
      issue(5, { body: 'Original body.' }),
      issue(6),
      { kind: 'question', title: 'Shared?', body: 'Confirm.', anchor: { file: 'a.ts', line: 9 }, question: { text: 'Shared?' } },
    ]),
    section('Worker', [issue(20), context(21)]),
  ]));
  s.setVerdict('s2', 'rejected', 'nit');
  s.modify('s3', 'My own wording.');
  s.answer('s4', 'Yes.');
  s.setVerdict('s5', 'skipped');
  s.ask('s3', 'Why?');
  s.reply('s3', 'Because.');
  const n = s.addNote(ANCHOR, 'Check this line');
  s.reply(n.id, 'Looks fine.');
  s.setCurrent('overview');
  s.setCurrent('s1');
  return s;
}

describe('review record', () => {
  let s: Session;
  beforeEach(() => { s = reviewed(); });

  it('toRecord survives a JSON round trip unchanged', () => {
    const rec = s.toRecord(NOW);
    expect(rec.v).toBe(4);
    expect(JSON.parse(JSON.stringify(rec))).toEqual(rec);
    expect(rec.parentId).toBeUndefined();
    expect(rec.recordId).toBe(s.recordId);
  });

  it('toRecord explains what is missing', () => {
    expect(() => new Session().toRecord()).toThrow(/PR/);
    // v1.3: a PR without a walk can be recorded
    const noTour = new Session();
    noTour.setPr(fakePr());
    expect(noTour.toRecord().tour).toBeUndefined();
  });

  it('replay restores everything under the same record id, from the overview (DD-32)', () => {
    const rec = s.toRecord(NOW);
    const r = new Session({ now: () => new Date(NOW.getTime() + 5000) });
    r.loadRecord(JSON.parse(JSON.stringify(rec)) as ReviewRecord, 'replay');
    expect(r.recordId).toBe(rec.recordId);
    expect(r.replayOf).toBeUndefined();
    expect(r.toRecord().parentId).toBeUndefined();
    expect(r.tour!.steps.map((x) => x.id)).toEqual(s.tour!.steps.map((x) => x.id));
    for (const st of s.tour!.steps) {
      const c = r.getStep(st.id)!;
      expect(c.anchor).toEqual(st.anchor);
      expect(c.verdict).toBe(st.verdict);
      expect(c.editedBody).toBe(st.editedBody);
      expect(c.answer).toBe(st.answer);
      expect(c.thread).toEqual(st.thread);
    }
    expect(r.notes).toEqual(s.notes);
    expect(r.currentStepId).toBe('overview');
    expect(r.pendingEventCount).toBe(0);
  });

  it('resume keeps the record id and has no parent', () => {
    const rec = s.toRecord(NOW);
    const r = new Session({ now: () => NOW });
    r.loadRecord(rec, 'resume');
    expect(r.recordId).toBe(rec.recordId);
    expect(r.replayOf).toBeUndefined();
    expect(r.toRecord(NOW)).toEqual(rec);
  });

  it('sections completed earlier do not emit sectionDone again', async () => {
    s.setVerdict('s2', 'accepted');
    const rec = s.toRecord(NOW);
    const r = new Session({ now: () => NOW });
    r.loadRecord(rec, 'replay');
    const res = await r.awaitHuman(0);
    expect(res.events).toEqual([]);
    // finishing section 1 still reports it
    r.setVerdict('s5', 'accepted');
    r.setCurrent('s6');
    const after = await r.awaitHuman(0);
    expect(after.events.filter((e) => e.type === 'sectionDone')).toHaveLength(1);
  });

  it('markSubmitted is kept in the record', () => {
    const info = { url: 'https://x/pr/1#r', at: NOW.toISOString(), event: 'COMMENT' as const };
    s.markSubmitted(info);
    const rec = s.toRecord(NOW);
    expect(rec.submissions).toEqual([info]);
    expect(rec.submitted).toBeUndefined();
    expect(rec.status).toBe('completed');
  });

  it('newRecordId and missingShas', () => {
    expect(newRecordId(NOW, () => 0.5)).toMatch(/^rec-[0-9a-z]+-iiii$/);
    expect(newRecordId(NOW)).toMatch(/^rec-[0-9a-z]+-[0-9a-z]{4}$/);
    const rec = s.toRecord(NOW);
    expect(missingShas(rec, () => true)).toEqual([]);
    expect(missingShas(rec, (sha) => sha === rec.pr.baseSha)).toEqual([rec.pr.headSha]);
    expect(missingShas(rec, () => false)).toEqual([rec.pr.headSha, rec.pr.baseSha]);
  });

  it('isReviewRecord accepts a record and rejects junk without throwing', () => {
    expect(isReviewRecord(s.toRecord(NOW))).toBe(true);
    for (const junk of [undefined, null, 1, 'x', [], {}, { v: 1 }, { v: 2, recordId: 'a' },
      { v: 2, recordId: 'a', pr: null, tour: {}, notes: [] },
      { v: 2, recordId: 'a', pr: { baseSha: 'x', headSha: 'y' }, tour: { steps: 1 }, notes: [] },
      { v: 2, recordId: 'a', pr: { baseSha: 'x', headSha: 'y' }, tour: { steps: [] } }]) {
      expect(isReviewRecord(junk)).toBe(false);
    }
  });

  it('judgedCount counts issues and questions, not withdrawn ones', () => {
    expect(judgedCount(s.tour!)).toEqual({ judged: 4, total: 4 });
    s.applyEdits([{ op: 'withdraw', id: 's5', reason: 'x' }]);
    expect(judgedCount(s.tour!)).toEqual({ judged: 3, total: 3 });
  });
});

describe('deeper record guard (R3)', () => {
  const base = (): Record<string, any> => ({
    v: 3, recordId: 'rec-1', createdAt: 'x', updatedAt: 'x', status: 'open',
    pr: { id: 'p', spec: { host: 'git' }, baseSha: 'a', headSha: 'b', repoRoot: '.' },
    tour: { sections: [], steps: [{ id: 's1', kind: 'issue' }] },
    notes: [],
  });

  it('accepts a minimal record and defaults commits, thread and notes on restore', () => {
    const raw = base();
    delete raw.notes;
    expect(isReviewRecord(raw)).toBe(true);
    const rec = restoreRecord(raw, '/r')!;
    expect(rec.pr.commits).toEqual([]);
    expect(rec.tour!.steps[0].thread).toEqual([]);
    expect(rec.notes).toEqual([]);
  });

  it('rejects structurally broken records', () => {
    const noSpec = base(); delete noSpec.pr.spec;
    const noSections = base(); delete noSections.tour.sections;
    const badStep = base(); badStep.tour.steps = [null];
    const stepNoKind = base(); stepNoKind.tour.steps = [{ id: 's1' }];
    const badThread = base(); badThread.tour.steps = [{ id: 's1', kind: 'issue', thread: 3 }];
    const badNote = base(); badNote.notes = [{ body: 'x' }];
    for (const r of [noSpec, noSections, badStep, stepNoKind, badThread, badNote]) expect(isReviewRecord(r)).toBe(false);
  });
});
