import { describe, it, expect } from 'vitest';
import { exportMarkdown, formatAwait } from '../../src/core/format';
import { Session } from '../../src/core/session';
import { fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-21T10:00:00.000Z');

describe('exportMarkdown sections (setting, modified, notes)', () => {
  it('orders the sections and keeps it compact', () => {
    const s = new Session({ now: () => NOW });
    s.setPr(fakePr({ title: 'T' }));
    s.startTour(tourInput([section('A', [
      issue(1, { title: 'Acc', body: 'Acc body.' }),
      issue(2, { title: 'Mod', body: 'Mod original.' }),
      issue(3, { title: 'Skp', body: 'Skp body.' }),
      issue(4, { title: 'Rej', body: 'Rej body.' }),
      { kind: 'question', title: 'Q', body: 'b', anchor: { file: 'a.ts', line: 5 }, question: { text: 'Shared?' } },
    ])]));
    s.setVerdict('s1', 'accepted');
    s.modify('s2', 'Reviewer wording.');
    s.setVerdict('s3', 'skipped');
    s.setVerdict('s4', 'rejected', 'disagree');
    s.answer('s5', 'Yes.');
    const n = s.addNote({ file: 'a.ts', line: 9 }, 'Look here');
    s.reply(n.id, 'Done looking.');
    const md = exportMarkdown(s.pr!, s.tour!, s.notes);
    const heads = md.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.replace(/ \(\d+\)$/, ''));
    expect(heads).toEqual(['## Setting', '## Accepted', '## Skipped', '## Answered questions', '## Your notes', '## Rejected']);
    expect(md).toContain('Design change: Adds null checks');
    expect(md).toContain('Reviewer wording.');
    expect(md).not.toContain('Mod original.');
    expect(md).toContain('- Skp');
    expect(md).not.toContain('Skp body');
    expect(md).toContain('a.ts:9');
    expect(md).toContain('Copilot: Done looking.');
    expect(md).toMatch(/disagree: 1/);
    expect(md).not.toContain('Rej body');
  });
});

describe('formatAwait note and check lines', () => {
  it('shows note lines with the anchor and a next: hint', async () => {
    const s = new Session({ now: () => NOW });
    s.setPr(fakePr());
    s.startTour(tourInput([section('A', [issue(1)])]));
    s.addNote({ file: 'a.ts', line: 12 }, 'why this?');
    const text = formatAwait(await s.awaitHuman(0), s.tour);
    expect(text).toContain('- note n1 on a.ts:12: "why this?"');
    expect(text).toMatch(/next: answer with scriptedreview_reply on the note id/);
  });

  it('shows check summary and compact item lines', async () => {
    const s = new Session({ now: () => NOW });
    s.setPr(fakePr());
    s.startTour(tourInput([section('A', [issue(1), issue(2), issue(3)])]));
    s.setVerdict('s1', 'rejected', 'nit');
    s.modify('s2', 'y'.repeat(300));
    s.setVerdict('s3', 'skipped');
    s.requestCheck();
    const text = formatAwait(await s.awaitHuman(0), s.tour);
    expect(text).toContain('- check: 3 judged (accepted 0, modified 1, rejected 1, skipped 1); see items:');
    expect(text).toContain('  s1 rejected (nit)');
    expect(text).toContain(`  s2 modified: "${'y'.repeat(120)}…"`);
    expect(text).toContain('  s3 skipped');
    expect(text).toMatch(/next: answer each check item with scriptedreview_reply on its id, agreeing or explaining why not; you may update the scenario with scriptedreview_editTour/);
  });
});
