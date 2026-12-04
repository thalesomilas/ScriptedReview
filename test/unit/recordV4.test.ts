import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { formatAwait, formatPrSummary, reportMarkdown } from '../../src/core/format';
import { detectHost } from '../../src/core/prSource';
import { continuePrompt, playbookPrompt } from '../../src/core/playbook';
import { isReviewRecord, judgedCount, portableRecord, restoreRecord, submissionsOf } from '../../src/core/record';
import { Session } from '../../src/core/session';
import { buildReviewPayload, parseRemoteSlug } from '../../src/core/submit';
import { prLinkFor } from '../../src/core/loader';
import { RECORD_FILE, listReviews, loadReview, saveReview, toLocalReviewInfo } from '../../src/state/reviewStore';
import type { AwaitResult, ReviewRecord } from '../../src/core/types';
import { fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-22T10:00:00.000Z');
const A = { file: 'a.ts', line: 3 };
const ghPr = () => fakePr({ id: 'github#42', title: 'Fix token refresh', headSha: 'a'.repeat(40), spec: { host: 'github', number: 42, headRef: 'refs/scriptedreview/pr/42' }, link: { server: 'https://github.com', owner: 'acme', repo: 'widgets', number: 42 } });

function noWalk(): Session {
  const s = new Session({ now: () => NOW });
  s.setPr(ghPr());
  s.addNote(A, 'Why a retry here?');
  return s;
}

describe('record v4', () => {
  it('upgrades v3 submitted to submissions and writes v4', () => {
    const s = new Session({ now: () => NOW });
    s.setPr(fakePr());
    s.startTour(tourInput([section('S', [issue(1)])]));
    const v3 = JSON.parse(JSON.stringify(s.toRecord())) as Record<string, unknown>;
    v3.v = 3;
    v3.submitted = { url: 'https://x/r', at: 'then', event: 'REQUEST_CHANGES' };
    const up = restoreRecord(v3, '/repo')!;
    expect(up.v).toBe(4);
    expect(up.submissions).toEqual([{ event: 'REQUEST_CHANGES', url: 'https://x/r', at: 'then' }]);
    expect(up.submitted).toBeUndefined();
    expect(portableRecord(v3 as unknown as ReviewRecord)).toMatchObject({ v: 4, submissions: [{ event: 'REQUEST_CHANGES' }] });
    expect(portableRecord(v3 as unknown as ReviewRecord).submitted).toBeUndefined();
  });

  it('keeps existing submissions over submitted', () => {
    expect(submissionsOf({ submitted: { url: 'old', at: 'a', event: 'COMMENT' }, submissions: [{ event: 'APPROVE', url: 'new', at: 'b' }] })).toEqual([{ event: 'APPROVE', url: 'new', at: 'b' }]);
    expect(submissionsOf({})).toEqual([]);
  });

  it('accepts v2, v3 and v4, with or without a tour, and rejects bad optional parts', () => {
    const rec = noWalk().toRecord();
    expect(isReviewRecord(rec)).toBe(true);
    for (const v of [2, 3, 4]) expect(isReviewRecord({ ...rec, v })).toBe(true);
    expect(isReviewRecord({ ...rec, v: 5 })).toBe(false);
    expect(isReviewRecord({ ...rec, tour: { sections: [] } })).toBe(false);
    expect(isReviewRecord({ ...rec, submissions: 'x' })).toBe(false);
    expect(isReviewRecord({ ...rec, drafts: {} })).toBe(false);
  });

  it('portableRecord and restoreRecord handle a record without a tour', () => {
    const rec = noWalk().toRecord();
    const disk = portableRecord(rec);
    expect(disk.pr.repoRoot).toBe('.');
    expect(disk.tour).toBeUndefined();
    const back = restoreRecord(JSON.parse(JSON.stringify(disk)), '/work')!;
    expect(back.pr.repoRoot).toBe('/work');
    expect(back.tour).toBeUndefined();
    expect(back.notes).toHaveLength(1);
    expect(judgedCount(undefined)).toEqual({ judged: 0, total: 0 });
  });

  it('writes no empty drafts or submissions', () => {
    const disk = portableRecord(noWalk().toRecord());
    expect('drafts' in disk).toBe(false);
    expect('submissions' in disk).toBe(false);
  });
});

describe('reviewStore with v4 records', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'prw-v4-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('summarises a review without a walk: PR title, link, submissions', async () => {
    const s = noWalk();
    s.addSubmission({ event: 'COMMENT', reviewId: 3, url: 'https://x/r', at: 'x' });
    const dir = await saveReview(root, s.toRecord(), reportMarkdown(s.toRecord()));
    const [sum] = await listReviews(root);
    expect(sum).toMatchObject({
      title: 'Fix token refresh', prLabel: 'PR #42', judged: 0, total: 0, status: 'completed', submitted: true, stepTitles: [], legacy: false,
      link: { server: 'https://github.com', owner: 'acme', repo: 'widgets', number: 42 },
    });
    expect(sum.submissions).toEqual([{ event: 'COMMENT', reviewId: 3, url: 'https://x/r', at: 'x' }]);
    expect(sum.branch).toBeUndefined();
    const raw = JSON.parse(await fs.readFile(path.join(dir, RECORD_FILE), 'utf8')) as ReviewRecord;
    expect(raw.v).toBe(4);
    expect(raw.tour).toBeUndefined();
    const loaded = await loadReview(path.join(dir, RECORD_FILE), '/work');
    expect(loaded?.notes[0].body).toBe('Why a retry here?');
  });

  it('falls back to the label when there is neither a walk nor a PR title', async () => {
    const s = new Session({ now: () => NOW });
    s.setPr(fakePr({ id: 'git:main..topic', spec: { host: 'git', headRef: 'refs/heads/topic' } }));
    s.addNote(A, 'x');
    await saveReview(root, s.toRecord(), '');
    const [sum] = await listReviews(root);
    expect(sum.title).toBe('topic');
    expect(sum.branch).toBe('topic');
    expect(sum.link).toBeUndefined();
  });

  it('converts a summary to the inbox type', async () => {
    const s = noWalk();
    await saveReview(root, s.toRecord(), '');
    const [sum] = await listReviews(root);
    const info = toLocalReviewInfo(sum);
    expect(info).toMatchObject({ recordId: sum.recordId, key: 'pr-42@aaaaaaa', file: sum.file, title: 'Fix token refresh', status: 'open', judged: 0, total: 0, legacy: false, headSha: 'a'.repeat(40) });
    expect(info.link?.number).toBe(42);
    expect(info.submissions).toEqual([]);
  });

  it('still summarises a v3 record with submitted', async () => {
    const s = new Session({ now: () => NOW });
    s.setPr(fakePr());
    s.startTour(tourInput([section('S', [issue(1)])]));
    const v3 = JSON.parse(JSON.stringify(s.toRecord())) as Record<string, unknown>;
    v3.v = 3;
    v3.submitted = { url: 'u', at: 'a', event: 'APPROVE' };
    await fs.mkdir(path.join(root, 'old@1'), { recursive: true });
    await fs.writeFile(path.join(root, 'old@1', RECORD_FILE), JSON.stringify(v3));
    const [sum] = await listReviews(root);
    expect(sum.submitted).toBe(true);
    expect(sum.submissions).toEqual([{ event: 'APPROVE', url: 'u', at: 'a' }]);
    expect(sum.title).toBe('Add null checks');
  });
});

describe('reportMarkdown (v4)', () => {
  it('works without a walk and shows submissions and posted links', () => {
    const s = noWalk();
    s.setPosted('n1', { commentId: 5, url: 'https://github.com/acme/widgets/pull/42#discussion_r5' });
    s.addSubmission({ event: 'REQUEST_CHANGES', url: 'https://github.com/acme/widgets/pull/42#pullrequestreview-1', at: '2026-11-22T10:05:00Z' });
    const md = reportMarkdown(s.toRecord(), 'pr-42@aaaaaaa');
    expect(md).toContain('# Review: Fix token refresh');
    expect(md).toContain('## Submissions (1)');
    expect(md).toContain('2026-11-22 10:05 UTC · Request changes · https://github.com/acme/widgets/pull/42#pullrequestreview-1');
    expect(md).toContain('Why a retry here? — [posted](https://github.com/acme/widgets/pull/42#discussion_r5)');
    expect(md).toContain('no walk with Copilot');
    expect(md).not.toContain('## Setting');
    expect(md).not.toContain('/repo');
  });

  it('marks posted findings in a walk', () => {
    const s = new Session({ now: () => NOW });
    s.setPr(ghPr());
    s.startTour(tourInput([section('S', [issue(5), issue(6)])]));
    s.setVerdict('s1', 'accepted');
    s.setPosted('s1', { commentId: 1, url: 'https://x/c1' });
    const md = reportMarkdown(s.toRecord());
    expect(md).toContain('[posted](https://x/c1)');
    expect(md.match(/\[posted\]/g)).toHaveLength(1);
  });
});

describe('formatAwait thread events and PR summary threads', () => {
  const result = (over: Partial<AwaitResult> = {}): AwaitResult => ({
    event: 'events', verdicts: [], progress: { judged: 0, total: 0 },
    events: [{ type: 'thread', threadId: 'gh:PRRT_1', path: 'src/session.ts', line: 88, comments: [{ author: 'you', body: 'Why is the token reused?' }, { author: 'alice', body: 'Fixed\nin 3c4d' }], at: 'x' }],
    ...over,
  });

  it('renders the id, location and comments, and tells the agent what to do', () => {
    const text = formatAwait(result());
    expect(text).toContain('- thread gh:PRRT_1 src/session.ts:88:');
    expect(text).toContain('  you: Why is the token reused?');
    expect(text).toContain('  alice: Fixed in 3c4d');
    const next = text.split('\n').find((l) => l.startsWith('next:'))!;
    expect(next).toContain('read the code at the PR head');
    expect(next).toContain('scriptedreview_reply');
    expect(next).toContain('draft');
  });

  it('handles a thread without a line, and does not stop the agent on tourDone with a thread', () => {
    const r = result({ events: [{ type: 'thread', threadId: 'gh:T', path: 'a.ts', comments: [], at: 'x' }, { type: 'tourDone', at: 'x' }] });
    const text = formatAwait(r);
    expect(text).toContain('- thread gh:T a.ts:');
    expect(text).not.toContain('tour finished');
  });

  it('the PR summary has no threads section by default and lists up to ten with 30 words', () => {
    const pr = fakePr();
    expect(formatPrSummary(pr)).not.toContain('threads');
    const threads = Array.from({ length: 12 }, (_, i) => ({ id: `gh:T${i}`, path: 'a.ts', line: i + 1, text: Array.from({ length: 40 }, (_, j) => `w${j}`).join(' ') }));
    const text = formatPrSummary(pr, 300, { threads: [...threads, { id: 'gh:X', path: 'b.ts', text: 'no line' }] });
    expect(text).toContain('threads (13');
    expect(text.match(/^- gh:T\d+ a\.ts:\d+ — /gm)).toHaveLength(10);
    expect(text).toContain('- gh:T0 a.ts:1 — w0 w1');
    expect(text).toContain('w29…');
    expect(text).not.toContain('w30');
    expect(text).toContain('- … 3 more');
    expect(text.indexOf('threads (')).toBeLessThan(text.indexOf('next: scriptedreview_getDiff'));
    expect(formatPrSummary(pr, 300, { threads: [] })).not.toContain('threads (');
  });
});

describe('playbook (v1.3)', () => {
  it('continuePrompt mentions thread drafts', () => {
    expect(continuePrompt()).toMatch(/thread/);
    expect(continuePrompt()).toMatch(/draft/);
  });

  it('playbookPrompt adds the second-round text only when asked', () => {
    const plain = playbookPrompt({ target: 'PR 42', mode: 'quick' });
    const round = playbookPrompt({ target: 'PR 42', mode: 'quick', sinceReview: '@1a2b3c4' });
    expect(plain).not.toContain('second round');
    expect(round).toContain('second round');
    expect(round).toContain('@1a2b3c4');
    expect(round).toMatch(/Resolve or a reply draft/);
    for (const p of [plain, round]) {
      expect(p).toMatch(/draft/);
      expect(p).toMatch(/Never submit, post or resolve/);
    }
  });
});

describe('submit payload (v4)', () => {
  const inDiff = () => true;

  it('works without a tour and returns items parallel to comments', () => {
    const s = noWalk();
    s.addNote({ file: 'b.ts', line: 4, endLine: 6 }, 'Range note');
    const p = buildReviewPayload(s.toRecord(), { event: 'COMMENT', lineInDiff: inDiff });
    expect(p.comments).toHaveLength(2);
    expect(p.items).toEqual([
      { id: 'n1', path: 'a.ts', line: 3, side: 'RIGHT', body: 'Why a retry here?' },
      { id: 'n2', path: 'b.ts', line: 6, side: 'RIGHT', body: 'Range note' },
    ]);
    expect(p.items.map((i) => i.body)).toEqual(p.comments.map((c) => c.body));
    expect(p.body).toContain('ScriptedReview review of Fix token refresh: 0 findings, 2 notes.');
    expect(JSON.stringify(p.comments)).not.toContain('"id"');
  });

  it('skips items that are already posted', () => {
    const s = new Session({ now: () => NOW });
    s.setPr(ghPr());
    s.startTour(tourInput([section('S', [issue(5), issue(6)])]));
    s.setVerdict('s1', 'accepted');
    s.setVerdict('s2', 'accepted');
    const n = s.addNote(A, 'note');
    s.setPosted('s1', { commentId: 1, url: 'u' });
    s.setPosted(n.id, { commentId: 2, url: 'u' });
    const p = buildReviewPayload(s.toRecord(), { event: 'COMMENT', lineInDiff: inDiff });
    expect(p.items.map((i) => i.id)).toEqual(['s2']);
    expect(p.comments).toHaveLength(1);
    expect(p.counts.notes).toBe(0);
  });

  it('items for moved comments are not listed', () => {
    const s = noWalk();
    const p = buildReviewPayload(s.toRecord(), { event: 'COMMENT', lineInDiff: () => false });
    expect(p.items).toEqual([]);
    expect(p.moved).toHaveLength(1);
  });
});

describe('GitHub Enterprise host detection', () => {
  it('detectHost and parseRemoteSlug treat the configured host as GitHub', () => {
    expect(detectHost('https://ghe.example.com/o/r.git')).toBe('git');
    expect(detectHost('https://ghe.example.com/o/r.git', 'ghe.example.com')).toBe('github');
    expect(detectHost('git@GHE.example.com:o/r.git', 'ghe.example.com')).toBe('github');
    expect(parseRemoteSlug('https://ghe.example.com/o/r.git')).toEqual({ host: 'other', owner: 'o', repo: 'r' });
    expect(parseRemoteSlug('https://ghe.example.com/o/r.git', 'ghe.example.com')).toEqual({ host: 'github', owner: 'o', repo: 'r' });
    expect(parseRemoteSlug('https://other.example.com/o/r.git', 'ghe.example.com')?.host).toBe('other');
  });

  it('prLinkFor links GitHub PRs whose remote is on the configured host', () => {
    const spec = { host: 'github' as const, number: 7 };
    expect(prLinkFor(spec, 'https://github.com/Acme/Widgets.git')).toEqual({ server: 'https://github.com', owner: 'Acme', repo: 'Widgets', number: 7 });
    expect(prLinkFor(spec, 'git@github.com:acme/widgets.git')?.repo).toBe('widgets');
    const ghe = { server: 'https://ghe.example.com', webHost: 'ghe.example.com' };
    expect(prLinkFor(spec, 'https://ghe.example.com/o/r.git', ghe)).toEqual({ server: 'https://ghe.example.com', owner: 'o', repo: 'r', number: 7 });
    expect(prLinkFor(spec, 'https://github.com/o/r.git', ghe)).toBeUndefined();
    expect(prLinkFor(spec, 'https://ghe.example.com/o/r.git')).toBeUndefined();
    expect(prLinkFor({ host: 'gitlab', number: 7 }, 'https://gitlab.com/o/r.git')).toBeUndefined();
    expect(prLinkFor({ host: 'git' }, 'https://github.com/o/r.git')).toBeUndefined();
    expect(prLinkFor(spec, undefined)).toBeUndefined();
  });
});

