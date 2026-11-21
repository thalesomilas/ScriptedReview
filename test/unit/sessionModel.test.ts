import { describe, it, expect, beforeEach } from 'vitest';
import { Session } from '../../src/core/session';
import type { SessionChange } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-21T10:00:00.000Z');

describe('Session: modify, skipped, notes, check, migration', () => {
  let s: Session;
  beforeEach(() => {
    s = new Session({ now: () => NOW });
    s.setPr(fakePr());
    s.startTour(tourInput([
      section('Auth', [context(1), issue(5), issue(6)]),
      section('Worker', [issue(20), context(21)]),
    ]));
  });

  it('the overview body is the setting as markdown and the setting is stored', () => {
    const t = s.tour!;
    expect(t.setting.designChange).toMatch(/null checks/);
    expect(t.steps[0].body).toContain('## Domain');
    expect(t.steps[0].body).toContain('## Existing design');
    expect(t.steps[0].body).toContain('## Design change');
    expect(JSON.stringify(t)).not.toContain('intent');
  });

  it('modify sets the reviewer text and verdict modified', () => {
    s.setVerdict('s2', 'rejected', 'nit');
    s.modify('s2', '  My wording  ');
    expect(s.getStep('s2')).toMatchObject({ verdict: 'modified', editedBody: 'My wording' });
    expect(s.getStep('s2')!.rejectReason).toBeUndefined();
  });

  it('modify with empty or unchanged text is a no-op', () => {
    const original = s.getStep('s2')!.body;
    s.modify('s2', '   ');
    s.modify('s2', ` ${original} `);
    expect(s.getStep('s2')).toMatchObject({ verdict: 'pending' });
    expect(s.getStep('s2')!.editedBody).toBeUndefined();
  });

  it('skipped counts as judged', async () => {
    s.setVerdict('s2', 'skipped');
    const r = await s.awaitHuman(0);
    expect(r.progress.judged).toBe(1);
    expect(r.verdicts).toEqual([{ stepId: 's2', verdict: 'skipped' }]);
  });

  it('addNote queues a note event and does not affect completion or progress', async () => {
    const changes: SessionChange[] = [];
    s.onDidChange((c) => changes.push(c));
    const n = s.addNote({ file: 'a.ts', line: 3 }, 'hmm');
    expect(n).toMatchObject({ id: 'n1', body: 'hmm', thread: [] });
    expect(s.addNote({ file: 'a.ts', line: 4 }, 'again').id).toBe('n2');
    expect(changes.some((c) => c.kind === 'notes')).toBe(true);
    const r = await s.awaitHuman(0);
    expect(r.events.filter((e) => e.type === 'note')).toHaveLength(2);
    expect(r.events[0]).toMatchObject({ type: 'note', noteId: 'n1', text: 'hmm' });
    expect(r.progress).toMatchObject({ judged: 0, total: 3 });
    expect(r.events.some((e) => e.type === 'sectionDone')).toBe(false);
  });

  it('requestCheck lists judged steps in walk order with text capped at 400 chars', async () => {
    s.setVerdict('s4', 'skipped');
    s.setVerdict('s3', 'rejected', 'nit');
    s.modify('s2', 'x'.repeat(500));
    const items = s.requestCheck();
    expect(items.map((i) => `${i.stepId}:${i.verdict}`)).toEqual(['s2:modified', 's3:rejected', 's4:skipped']);
    expect(items[0].text).toHaveLength(400);
    expect(items[1].reason).toBe('nit');
    const r = await s.awaitHuman(0);
    expect(r.events.find((e) => e.type === 'check')).toMatchObject({ type: 'check', items });
  });

  it('reply targets a step or a note and reports unknown ids', () => {
    const n = s.addNote({ file: 'a.ts', line: 3 }, 'q');
    expect(s.reply(n.id, 'answer')).toBe(true);
    expect(s.notes[0].thread).toMatchObject([{ author: 'llm', body: 'answer' }]);
    expect(s.reply('s2', 'ok')).toBe(true);
    expect(s.reply('zzz', 'no')).toBe(false);
  });

  it('restores v1 data: intent becomes a setting, unsure becomes skipped', () => {
    const v1 = JSON.parse(JSON.stringify(s.toJSON()));
    v1.v = 1;
    delete v1.notes;
    delete v1.recordId;
    v1.tour.intent = 'Old intent text.';
    delete v1.tour.setting;
    v1.tour.steps[2].verdict = 'unsure';
    const old = new Session({ now: () => NOW });
    old.restore(v1);
    expect(old.tour!.setting).toEqual({ domain: '', existingDesign: '', designChange: 'Old intent text.' });
    expect(old.getStep('s2')!.verdict).toBe('skipped');
    expect(old.notes).toEqual([]);
    expect(old.toJSON()).toMatchObject({ v: 2 });
  });

  it('toJSON and restore round-trip notes and record fields', () => {
    s.addNote({ file: 'a.ts', line: 3 }, 'keep');
    const copy = new Session({ now: () => NOW });
    copy.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(copy.notes).toEqual(s.notes);
    expect(copy.recordId).toBe(s.recordId);
  });
});
