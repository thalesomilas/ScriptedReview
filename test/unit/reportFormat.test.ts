import { describe, it, expect } from 'vitest';
import { formatAwait, reportMarkdown } from '../../src/core/format';
import { continuePrompt } from '../../src/core/playbook';
import { isReviewRecord, portableRecord, restoreRecord } from '../../src/core/record';
import { Session } from '../../src/core/session';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-21T19:53:20.000Z');
const REPO = 'C:\\Users\\someone\\secret\\repo';

function review(): Session {
  const s = new Session({ now: () => NOW });
  s.setPr(fakePr({
    repoRoot: REPO,
    baseSha: 'abcdef0123'.padEnd(40, '0'),
    headSha: '280dd01ea'.padEnd(40, 'f'),
    spec: { host: 'git', baseRef: 'main', headRef: 'refs/heads/feature/improvements' },
    files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0, binary: false, hunks: 2 }],
  }));
  s.startTour(tourInput([section('Auth', [
    issue(5, { title: 'Acc one', body: 'Original text.' }),
    issue(6, { title: 'Mod one', body: 'Before.' }),
    issue(7, { title: 'Open one' }),
    issue(8, { title: 'Skip one' }),
    issue(9, { title: 'Rej one' }),
    { kind: 'question', title: 'Shared?', body: 'Confirm.', anchor: { file: 'a.ts', line: 9 }, question: { text: 'Is it shared?' } },
    context(1, { title: 'Wiring' }),
    context(2, { title: 'Unread' }),
  ])]));
  s.setVerdict('s1', 'accepted');
  s.modify('s2', 'Reviewer wording.');
  s.setVerdict('s4', 'skipped');
  s.setVerdict('s5', 'rejected', 'disagree');
  s.answer('s6', 'Yes.');
  s.setCurrent('overview');
  s.setCurrent('s7');
  const n = s.addNote({ file: 'a.ts', line: 9 }, 'Look here');
  s.reply(n.id, 'Done looking.');
  return s;
}

describe('reportMarkdown (FR-95, DD-31)', () => {
  it('prints facts, one count line and the sections for an open review', () => {
    const md = reportMarkdown(review().toRecord(), 'feature-improvements@280dd01');
    const lines = md.split('\n');
    expect(lines[0]).toBe('# Review: Add null checks');
    expect(md).toContain('- PR: main..feature/improvements');
    expect(md).toContain('- Commits: `abcdef0..280dd01e`'.replace('280dd01e', '280dd01'));
    expect(md).toContain('- Review key: `feature-improvements@280dd01`');
    expect(md).toContain('- Status: In progress');
    expect(md).toContain('- 1 accepted · 1 modified · 1 rejected · 1 skipped · 1 open · 1/2 context steps read · 1 comments');
    const heads = lines.filter((l) => l.startsWith('## ')).map((l) => l.replace(/ \(.*\)$/, ''));
    expect(heads).toEqual([
      '## Setting', '## Accepted and modified findings', '## Open findings', '## Skipped',
      '## Answered questions', '## Your comments', '## Rejected', '## Context read',
    ]);
    expect(md).toContain('Reviewer wording.');
    expect(md).not.toContain('Before.');
    expect(md).toContain('Why: Throws a TypeError for empty input.');
    expect(md).toContain('- **Open one** `a.ts:7`');
    expect(md).toContain('Copilot: Done looking.');
    expect(md).toContain('- disagree (1): Rej one');
    expect(md).toContain('- ✓ Wiring — `a.ts:1`');
    expect(md).toContain('- Unread — `a.ts:2`');
  });

  it('shows the completion time for a completed review and never prints the repo root', () => {
    const s = review();
    s.setVerdict('s3', 'accepted');
    s.setCurrent('s8');
    const rec = s.toRecord();
    expect(rec.status).toBe('completed');
    const md = reportMarkdown(rec);
    expect(md).toContain('- Status: Completed on 2026-11-21 19:53 UTC');
    expect(md).not.toContain('Review key');
    expect(md).not.toContain('## Open findings');
    expect(md).toContain('0 open · 2/2 context steps read');
    expect(md).not.toContain('someone');
    expect(md).not.toContain('secret');
  });

  it('names a PR by number and prefers the web url', () => {
    const s = review();
    const rec = s.toRecord();
    rec.pr.spec = { host: 'github', number: 42 };
    expect(reportMarkdown(rec)).toContain('- PR: PR #42');
    rec.pr.spec = { host: 'gitlab', number: 7 };
    expect(reportMarkdown(rec)).toContain('- PR: MR !7');
    rec.pr.webUrl = 'https://example.test/pull/42';
    expect(reportMarkdown(rec)).toContain('- PR: https://example.test/pull/42');
  });
});

describe('awaitHuman question lines (FR-92)', () => {
  it('carry kind, anchor and the first 60 words of the finding', async () => {
    const s = review();
    const long = Array.from({ length: 80 }, (_, i) => `w${i + 1}`).join(' ');
    s.applyEdits([{ op: 'update', id: 's3', patch: { body: long } }]);
    s.ask('s3', 'Why does this matter?');
    s.ask('s2', 'Is my wording clear?');
    const text = formatAwait(await s.awaitHuman(0), s.tour, { notes: s.notes });
    const line = text.split('\n').find((l) => l.startsWith('- question on s3'))!;
    expect(line).toContain('"Open one" (a.ts:7) [issue: w1 w2');
    expect(line).toContain('w60…');
    expect(line).not.toContain('w61');
    expect(line.endsWith(': Why does this matter?')).toBe(true);
    expect(text).toContain('[issue: Reviewer wording.]: Is my wording clear?');
  });

  it('carry the question text of a question step and the anchor and text of a note', async () => {
    const s = review();
    const n = s.notes[0];
    s.ask('s6', 'More detail?');
    s.ask(n.id, 'Can you check?');
    const text = formatAwait(await s.awaitHuman(0), s.tour, { notes: s.notes });
    expect(text).toContain('[question: asked: Is it shared? | Confirm.]: More detail?');
    expect(text).toContain(`- question on ${n.id} (note a.ts:9) [note: Look here]: Can you check?`);
  });

  it('stays one line per event, and plain without notes', async () => {
    const s = review();
    s.ask(s.notes[0].id, 'x');
    const text = formatAwait(await s.awaitHuman(0), s.tour);
    expect(text).toContain(`- question on ${s.notes[0].id}: x`);
  });
});

describe('continuePrompt (DD-29)', () => {
  const p = continuePrompt();
  it('tells a cold agent what to do', () => {
    expect(p).toMatch(/#scriptedreviewAwaitHuman/);
    expect(p).toMatch(/waitSeconds 0/);
    expect(p).toMatch(/#scriptedreviewReply/);
    expect(p).toMatch(/Read the code at that anchor/);
    expect(p).toMatch(/'next:'/);
    expect(p).toMatch(/Never submit/);
    expect(p.trim().split(/\s+/).length).toBeLessThan(150);
  });
});

describe('portableRecord and restoreRecord (FR-88)', () => {
  it('portableRecord strips path, hunks and overview text without touching the input', () => {
    const rec = review().toRecord();
    const p = portableRecord(rec);
    expect(p.pr.repoRoot).toBe('.');
    expect(p.pr.files.every((f) => f.hunks === undefined)).toBe(true);
    expect(p.tour!.steps[0].body).toBe('');
    expect(p.tour!.steps[1].body).not.toBe('');
    expect(rec.pr.repoRoot).toBe(REPO);
    expect(rec.pr.files[0]?.hunks).toBe(2);
    expect(rec.tour!.steps[0].body).not.toBe('');
    expect(JSON.stringify(p)).not.toContain('secret');
  });

  it('restoreRecord fills repoRoot and the overview body, and upgrades v2', () => {
    const rec = review().toRecord();
    const disk = JSON.parse(JSON.stringify(portableRecord(rec))) as Record<string, unknown>;
    const back = restoreRecord(disk, '/work/repo')!;
    expect(back.pr.repoRoot).toBe('/work/repo');
    expect(back.tour!.steps[0].body).toBe(rec.tour!.steps[0].body);
    expect(back.status).toBe('open');
    disk.v = 2;
    delete disk.status;
    expect(restoreRecord(disk, '/w')).toMatchObject({ v: 4, status: 'open' });
  });

  it('restoreRecord keeps an existing overview body and rejects junk', () => {
    const rec = review().toRecord();
    rec.tour!.steps[0].body = 'Custom.';
    expect(restoreRecord(rec, '/w')!.tour!.steps[0].body).toBe('Custom.');
    expect(restoreRecord({ v: 5 }, '/w')).toBeUndefined();
    expect(restoreRecord(null, '/w')).toBeUndefined();
  });

  it('isReviewRecord accepts v2, v3 and v4 only', () => {
    const rec = review().toRecord();
    expect(isReviewRecord(rec)).toBe(true);
    expect(isReviewRecord({ ...rec, v: 2 })).toBe(true);
    expect(isReviewRecord({ ...rec, v: 3 })).toBe(true);
    expect(isReviewRecord({ ...rec, v: 5 })).toBe(false);
  });
});

describe('report of a review finished with open findings (DD-32)', () => {
  it('says how many findings were left open and still lists them', () => {
    const s = review();
    s.finish('complete');
    const md = reportMarkdown(s.toRecord());
    expect(md).toContain('- Status: Completed on 2026-11-21 19:53 UTC with 1 finding left open');
    expect(md).toContain('## Open findings (1)');
  });
});
