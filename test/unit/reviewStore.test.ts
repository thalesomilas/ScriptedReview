import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from '../../src/core/session';
import { reportMarkdown } from '../../src/core/format';
import { saveRecord, writeFileAtomic } from '../../src/state/recordStore';
import {
  RECORD_FILE, REPORT_FILE, deleteReview, findReviewDir, listReviews, loadReview, reviewKey, saveReview, settled,
} from '../../src/state/reviewStore';
import type { PrInfo, ReviewRecord } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const HEAD = '280dd01ea'.padEnd(40, 'f');
const spec = (over: Partial<PrInfo['spec']>): PrInfo => fakePr({ headSha: HEAD, spec: { host: 'git', ...over } });

describe('reviewKey (DD-27)', () => {
  it('github and gitlab use the number', () => {
    expect(reviewKey(spec({ host: 'github', number: 42, headRef: 'x' }))).toBe('pr-42@280dd01');
    expect(reviewKey(spec({ host: 'gitlab', number: 7 }))).toBe('mr-7@280dd01');
  });

  it('git uses the cleaned head ref', () => {
    expect(reviewKey(spec({ headRef: 'feature/improvements' }))).toBe('feature-improvements@280dd01');
    expect(reviewKey(spec({ headRef: 'refs/heads/feat/x' }))).toBe('feat-x@280dd01');
    expect(reviewKey(spec({ headRef: 'refs/scriptedreview/pr-5' }))).toBe('pr-5@280dd01');
    expect(reviewKey(spec({ headRef: 'refs/remotes/origin/dev' }))).toBe('dev@280dd01');
    expect(reviewKey(spec({ headRef: 'a b//c:d' }))).toBe('a-b-c-d@280dd01');
    expect(reviewKey(spec({ headRef: '..weird..' }))).toBe('weird@280dd01');
    expect(reviewKey(spec({ headRef: 'v1.2_x-y' }))).toBe('v1.2_x-y@280dd01');
  });

  it('a github host without a number falls back to the ref', () => {
    expect(reviewKey(spec({ host: 'github', headRef: 'topic' }))).toBe('topic@280dd01');
  });

  it('caps the name at 60 characters and falls back to head', () => {
    const key = reviewKey(spec({ headRef: 'x'.repeat(100) }));
    expect(key).toBe(`${'x'.repeat(60)}@280dd01`);
    expect(reviewKey(spec({ headRef: '' }))).toBe('head@280dd01');
    expect(reviewKey(spec({}))).toBe('head@280dd01');
    expect(reviewKey(spec({ headRef: '///' }))).toBe('head@280dd01');
  });
});

function session(pr: PrInfo, now = new Date('2026-11-21T10:00:00.000Z')): Session {
  const s = new Session({ now: () => now });
  s.setPr(pr);
  s.startTour(tourInput([section('A', [issue(5), context(1)])]));
  return s;
}

describe('reviewStore on disk', () => {
  let root: string;
  let legacy: string;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'prw-reviews-'));
    root = path.join(base, '.pr');
    legacy = path.join(base, 'legacy');
  });
  afterEach(async () => { await fs.rm(path.dirname(root), { recursive: true, force: true }); });

  it('saves a portable review.json and review.md', async () => {
    const pr = fakePr({
      headSha: HEAD, repoRoot: 'C:\\Users\\someone\\secret\\repo', spec: { host: 'git', headRef: 'feature/improvements' },
      files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0, binary: false, hunks: 3 }],
    });
    const s = session(pr);
    const rec = s.toRecord();
    const dir = await saveReview(root, rec, '# report\n');
    expect(path.basename(dir)).toBe('feature-improvements@280dd01');
    const text = await fs.readFile(path.join(dir, RECORD_FILE), 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).not.toContain('someone');
    expect(text).not.toContain('secret');
    const saved = JSON.parse(text) as ReviewRecord;
    expect(saved.pr.repoRoot).toBe('.');
    expect(saved.pr.files[0].hunks).toBeUndefined();
    expect(saved.tour!.steps[0].body).toBe('');
    expect(await fs.readFile(path.join(dir, REPORT_FILE), 'utf8')).toBe('# report\n');
    expect(rec.pr.repoRoot).toContain('secret'); // the input is untouched
  });

  it('writes the same record to the same folder, and finds it by id', async () => {
    const s = session(spec({ headRef: 'topic' }));
    const d1 = await saveReview(root, s.toRecord(), 'one');
    s.setVerdict('s1', 'accepted');
    const d2 = await saveReview(root, s.toRecord(), 'two');
    expect(d2).toBe(d1);
    expect(await findReviewDir(root, s.recordId!)).toBe(d1);
    expect(await fs.readFile(path.join(d1, REPORT_FILE), 'utf8')).toBe('two');
    expect(await findReviewDir(root, 'rec-missing')).toBeUndefined();
  });

  it('gives another record with the same key a numbered folder', async () => {
    const a = session(spec({ headRef: 'topic' }), new Date('2026-11-21T10:00:00.000Z'));
    const b = session(spec({ headRef: 'topic' }), new Date('2026-11-21T11:00:00.000Z'));
    const c = session(spec({ headRef: 'topic' }), new Date('2026-11-21T12:00:00.000Z'));
    const [da, db, dc] = await Promise.all([a, b, c].map((x) => saveReview(root, x.toRecord(), 'r')));
    expect([da, db, dc].map((d) => path.basename(d)).sort()).toEqual(['topic@280dd01', 'topic@280dd01-2', 'topic@280dd01-3']);
    expect(await saveReview(root, b.toRecord(), 'again')).toBe(db);
  });

  it('reuses a folder without review.json, and finds a record by scanning when the cache is cold', async () => {
    await fs.mkdir(path.join(root, 'topic@280dd01'), { recursive: true });
    const s = session(spec({ headRef: 'topic' }));
    const dir = await saveReview(root, s.toRecord(), 'r');
    expect(path.basename(dir)).toBe('topic@280dd01');
    expect(await findReviewDir(`${root}${path.sep}.`, s.recordId!)).toBe(dir);
  });

  it('lists reviews and legacy records, newest first', async () => {
    const gh = session(fakePr({ headSha: HEAD, spec: { host: 'github', number: 42 } }), new Date('2026-11-21T10:00:00.000Z'));
    gh.setCurrent('s2');
    gh.setVerdict('s1', 'accepted');
    gh.markSubmitted({ url: 'u', at: 'x', event: 'COMMENT' });
    const gl = session(fakePr({ headSha: HEAD, spec: { host: 'gitlab', number: 7 } }), new Date('2026-11-21T11:00:00.000Z'));
    const br = session(spec({ headRef: 'refs/heads/feature/improvements' }), new Date('2026-11-21T09:00:00.000Z'));
    const bare = session(spec({}), new Date('2026-11-21T08:00:00.000Z'));
    await saveReview(root, gh.toRecord(), reportMarkdown(gh.toRecord()));
    await saveReview(root, gl.toRecord(), '');
    await saveReview(root, br.toRecord(), 'r');
    await fs.rm(path.join(root, 'mr-7@280dd01', REPORT_FILE));
    await fs.mkdir(path.join(root, 'junk'), { recursive: true });
    await fs.writeFile(path.join(root, 'junk', RECORD_FILE), '{nope');
    await fs.writeFile(path.join(root, 'stray.txt'), 'x');
    const old = session(spec({ headRef: 'old' }), new Date('2026-11-20T10:00:00.000Z')).toRecord() as unknown as Record<string, unknown>;
    old.v = 2;
    delete old.status;
    await saveRecord(legacy, old as unknown as ReviewRecord);
    await saveRecord(legacy, bare.toRecord());

    const list = await listReviews(root, legacy);
    expect(list.map((r) => r.prLabel)).toEqual(['MR !7', 'PR #42', 'feature/improvements', HEAD.slice(0, 7), 'old']);
    const [mr, pr, branch, noRef, oldSum] = list;
    expect(mr).toMatchObject({ key: 'mr-7@280dd01', legacy: false, status: 'open', judged: 0, total: 1, submitted: false });
    expect(pr).toMatchObject({ key: 'pr-42@280dd01', judged: 1, total: 1, submitted: true, title: 'Add null checks', headSha: HEAD });
    expect(pr.report).toBe(path.join(root, 'pr-42@280dd01', REPORT_FILE));
    expect(pr.stepTitles).toEqual(['Null check missing', 'How the cache is wired']);
    expect(pr.file).toBe(path.join(root, 'pr-42@280dd01', RECORD_FILE));
    expect(branch.dir).toBe(path.join(root, 'feature-improvements@280dd01'));
    expect(noRef).toMatchObject({ legacy: true, dir: legacy });
    expect(noRef.key).toBe(noRef.recordId);
    expect(oldSum).toMatchObject({ legacy: true, status: 'open' });
    expect(path.basename(oldSum.file)).toBe(`${oldSum.recordId}.json`);
  });

  it('shows completed status and time', async () => {
    const s = session(spec({ headRef: 'topic' }));
    s.setCurrent('overview');
    s.setCurrent('s2');
    s.setVerdict('s1', 'accepted');
    await saveReview(root, s.toRecord(), '');
    const [r] = await listReviews(root);
    expect(r).toMatchObject({ status: 'completed', completedAt: '2026-11-21T10:00:00.000Z' });
  });

  it('lists nothing for a missing folder', async () => {
    expect(await listReviews(path.join(root, 'nope'))).toEqual([]);
    expect(await listReviews(path.join(root, 'nope'), path.join(root, 'nope2'))).toEqual([]);
  });

  it('loads a v3 review with repoRoot and the overview rebuilt', async () => {
    const s = session(spec({ headRef: 'topic' }));
    const full = s.toRecord();
    const dir = await saveReview(root, full, '');
    const rec = await loadReview(path.join(dir, RECORD_FILE), '/work/repo');
    expect(rec?.pr.repoRoot).toBe('/work/repo');
    expect(rec?.tour?.steps[0].body).toBe(full.tour!.steps[0].body);
    expect(rec?.tour?.steps[0].body).toContain('A request parser');
    expect(rec?.status).toBe('open');
  });

  it('loads a v2 legacy file as an open v4 record', async () => {
    const raw = session(spec({ headRef: 'topic' })).toRecord() as unknown as Record<string, unknown>;
    raw.v = 2;
    delete raw.status;
    delete raw.cursor;
    await saveRecord(legacy, raw as unknown as ReviewRecord);
    const file = path.join(legacy, `${raw.recordId as string}.json`);
    const rec = await loadReview(file, '/work/repo');
    expect(rec).toMatchObject({ v: 4, status: 'open' });
    expect(rec?.pr.repoRoot).toBe('/work/repo');
  });

  it('loadReview gives undefined for missing, broken or foreign files', async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'bad.json'), '{"v":3,"recordId":""}');
    await fs.writeFile(path.join(root, 'text.json'), 'nope');
    expect(await loadReview(path.join(root, 'bad.json'), '/r')).toBeUndefined();
    expect(await loadReview(path.join(root, 'text.json'), '/r')).toBeUndefined();
    expect(await loadReview(path.join(root, 'missing.json'), '/r')).toBeUndefined();
  });

  it('deletes the review folder and forgets it', async () => {
    const s = session(spec({ headRef: 'topic' }));
    const dir = await saveReview(root, s.toRecord(), 'r');
    const [sum] = await listReviews(root);
    await deleteReview(sum);
    await expect(fs.access(dir)).rejects.toThrow();
    expect(await findReviewDir(root, s.recordId!)).toBeUndefined();
    const again = await saveReview(root, s.toRecord(), 'r');
    expect(again).toBe(dir);
  });

  it('deletes only the file of a legacy record', async () => {
    const rec = session(spec({ headRef: 'topic' })).toRecord();
    await saveRecord(legacy, rec);
    await fs.writeFile(path.join(legacy, 'other.txt'), 'keep');
    const [sum] = await listReviews(root, legacy);
    await deleteReview(sum);
    expect((await fs.readdir(legacy))).toEqual(['other.txt']);
  });

  it('refuses to delete a folder that does not match the review file', async () => {
    const victim = path.join(path.dirname(root), 'victim');
    await fs.mkdir(victim, { recursive: true });
    await fs.writeFile(path.join(victim, 'file.txt'), 'x');
    const other = path.join(root, 'k');
    await expect(deleteReview({ dir: victim, file: path.join(other, RECORD_FILE), legacy: false })).rejects.toThrow();
    await expect(deleteReview({ dir: victim, file: path.join(victim, 'file.txt'), legacy: false })).rejects.toThrow();
    expect(await fs.readdir(victim)).toEqual(['file.txt']);
  });
});

describe('reviewStore hardening (R3, R4, R12, R13, R15, R16, R2)', () => {
  let root: string;
  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'prw-hard-'));
    root = path.join(base, '.pr');
  });
  afterEach(async () => { await fs.rm(path.dirname(root), { recursive: true, force: true }); });

  it('R15: scrubs the repo root and the home folder from review.json and review.md', async () => {
    const repo = path.join(os.tmpdir(), 'prw-secret-repo');
    const home = os.homedir();
    const pr = fakePr({
      headSha: HEAD, repoRoot: repo, body: `body at ${repo}/src/a.ts and ${home}\\notes.txt`,
      spec: { host: 'git', headRef: 'topic', url: `file:///${repo.replace(/\\/g, '/')}` },
    });
    const s = session(pr);
    s.addNote({ file: 'a.ts', line: 1 }, `see ${repo.replace(/\\/g, '/')}/x and ${home.replace(/\\/g, '/')}/y`);
    const dir = await saveReview(root, s.toRecord(), `report ${repo}\\a.ts ${home}`);
    const json = await fs.readFile(path.join(dir, RECORD_FILE), 'utf8');
    const md = await fs.readFile(path.join(dir, REPORT_FILE), 'utf8');
    for (const text of [json, md]) {
      expect(text.toLowerCase()).not.toContain(repo.toLowerCase().replace(/\\/g, '\\\\'));
      expect(text.toLowerCase()).not.toContain(repo.toLowerCase().replace(/\\/g, '/'));
      expect(text.toLowerCase()).not.toContain(home.toLowerCase().replace(/\\/g, '\\\\'));
      expect(text.toLowerCase()).not.toContain(home.toLowerCase().replace(/\\/g, '/'));
    }
    expect(json).toContain('~');
    expect(json).toContain('./src/a.ts');
  });

  it('R4: an unparseable review.json is taken, so a new record gets the next folder', async () => {
    const bad = path.join(root, 'topic@280dd01');
    await fs.mkdir(bad, { recursive: true });
    await fs.writeFile(path.join(bad, RECORD_FILE), '{ not json', 'utf8');
    const dir = await saveReview(root, session(spec({ headRef: 'topic' })).toRecord(), 'r');
    expect(path.basename(dir)).toBe('topic@280dd01-2');
    expect(await fs.readFile(path.join(bad, RECORD_FILE), 'utf8')).toBe('{ not json');
  });

  it('R3: listReviews skips a bad record and reports it', async () => {
    await saveReview(root, session(spec({ headRef: 'good' })).toRecord(), 'r');
    const bad = path.join(root, 'bad@1');
    await fs.mkdir(bad, { recursive: true });
    await fs.writeFile(path.join(bad, RECORD_FILE), JSON.stringify({ v: 3, recordId: 'x', pr: { baseSha: 'a', headSha: 'b', spec: {} }, tour: { sections: [], steps: [{ id: 1 }] } }), 'utf8');
    const list = await listReviews(root);
    expect(list.map((r) => r.key)).toEqual(['good@280dd01']);
  });

  it('R12: leaves no temp files behind and uses unique temp names', async () => {
    const s = session(spec({ headRef: 'topic' }));
    const dir = await saveReview(root, s.toRecord(), 'r');
    await Promise.all([saveReview(root, s.toRecord(), 'a'), saveReview(root, s.toRecord(), 'b')]);
    expect((await fs.readdir(dir)).sort()).toEqual([RECORD_FILE, REPORT_FILE]);
  });

  it('R12: a failing write rejects and removes its temp file', async () => {
    const dir = path.join(root, 'x');
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, 'file');
    await fs.mkdir(target); // renaming a file over a directory fails
    await expect(writeFileAtomic(target, 'text')).rejects.toBeTruthy();
    expect((await fs.readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('R13: listReviews serves a cached summary until the file changes', async () => {
    const s = session(spec({ headRef: 'topic' }));
    await saveReview(root, s.toRecord(), 'r');
    const first = await listReviews(root);
    expect((await listReviews(root))[0]).toEqual(first[0]);
    s.setVerdict('s1', 'accepted');
    await saveReview(root, s.toRecord(), 'r2');
    expect((await listReviews(root))[0].judged).toBe(1);
  });

  it('R16: delete removes only our files and keeps a folder that holds anything else', async () => {
    const s = session(spec({ headRef: 'topic' }));
    const dir = await saveReview(root, s.toRecord(), 'r');
    await fs.writeFile(path.join(dir, 'mine.txt'), 'keep', 'utf8');
    await fs.writeFile(path.join(dir, `${RECORD_FILE}.123.abc.tmp`), 'x', 'utf8');
    const [sum] = await listReviews(root);
    await deleteReview(sum);
    expect(await fs.readdir(dir)).toEqual(['mine.txt']);
    const other = await saveReview(root, session(spec({ headRef: 'other' })).toRecord(), 'r');
    const [again] = (await listReviews(root)).filter((x) => x.dir === other);
    await deleteReview(again);
    await expect(fs.stat(other)).rejects.toBeTruthy();
  });

  it('R2: settled() waits for queued saves, and deleteReview waits for them too', async () => {
    const s = session(spec({ headRef: 'topic' }));
    const dir = await saveReview(root, s.toRecord(), 'r');
    const [sum] = await listReviews(root);
    s.setVerdict('s1', 'accepted');
    const pending = saveReview(root, s.toRecord(), 'late');
    const del = deleteReview(sum);
    await settled();
    await pending;
    await del;
    await expect(fs.stat(dir)).rejects.toBeTruthy(); // the save ran first, then the delete removed it
  });
});
