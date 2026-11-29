import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Git } from '../../src/core/git';
import { loadPr, getFileDiff } from '../../src/core/loader';
import { makeFixtureRepo, makeRepo, type TempRepo } from './helpers/gitRepo';

const OPTS = { hostSetting: 'git' as const, defaultRemote: 'origin' };

describe('loadPr in git mode (FR-01, FR-04, FR-05, FR-07)', () => {
  let repo: TempRepo & { initialSha: string; featureSha: string; mainTipSha: string };
  let git: Git;

  beforeAll(() => {
    repo = makeFixtureRepo();
    git = new Git(repo.root);
  });

  afterAll(() => repo?.cleanup());

  it('pins both sides to SHAs and uses the merge-base as the diff base', async () => {
    const pr = await loadPr(git, { head: 'feature', base: 'main' }, OPTS);
    expect(pr.headSha).toBe(repo.featureSha);
    expect(pr.baseSha).toBe(repo.initialSha);
    expect(pr.baseSha).not.toBe(repo.mainTipSha);
    expect(pr.repoRoot).toBeTruthy();
  });

  it('reports every changed file with the right status', async () => {
    const pr = await loadPr(git, { head: 'feature', base: 'main' }, OPTS);
    const byPath = new Map(pr.files.map((f) => [f.path, f]));

    expect(byPath.get('src/a.ts')?.status).toBe('modified');
    expect(byPath.get('src/a.ts')?.additions).toBeGreaterThan(0);

    expect(byPath.get('src/added.ts')?.status).toBe('added');

    expect(byPath.get('src/gone.ts')?.status).toBe('deleted');

    const renamed = byPath.get('src/renamed.ts');
    expect(renamed?.status).toBe('renamed');
    expect(renamed?.oldPath).toBe('src/old.ts');

    const bin = byPath.get('img.bin');
    expect(bin?.binary).toBe(true);
    expect(bin?.additions).toBe(-1);
    expect(bin?.deletions).toBe(-1);
  });

  it('lists non-ASCII paths unescaped', async () => {
    const pr = await loadPr(git, { head: 'feature', base: 'main' }, OPTS);
    expect(pr.files.map((f) => f.path)).toContain('src/grüße.ts');
  });

  it('lists the commits between the merge-base and head', async () => {
    const pr = await loadPr(git, { head: 'feature', base: 'main' }, OPTS);
    expect(pr.commits.map((c) => c.subject)).toEqual(['feature work']);
    expect(pr.commits[0].sha).toBe(repo.featureSha);
  });

  it('does not modify the working tree, index or current branch (FR-05)', async () => {
    const branchBefore = repo.git('rev-parse', '--abbrev-ref', 'HEAD');
    const statusBefore = repo.git('status', '--porcelain');
    const headBefore = repo.git('rev-parse', 'HEAD');

    await loadPr(git, { head: 'feature', base: 'main' }, OPTS);

    expect(repo.git('rev-parse', '--abbrev-ref', 'HEAD')).toBe(branchBefore);
    expect(repo.git('status', '--porcelain')).toBe(statusBefore);
    expect(repo.git('rev-parse', 'HEAD')).toBe(headBefore);
  });

  it('getFileDiff returns hunks with base/head numbers for a modified file', async () => {
    const pr = await loadPr(git, { head: 'feature', base: 'main' }, OPTS);
    const fd = await getFileDiff(git, pr, 'src/a.ts', 3);
    expect(fd.path).toBe('src/a.ts');
    expect(fd.hunks.length).toBeGreaterThanOrEqual(1);
    const changed = fd.hunks.flatMap((h) => h.lines).filter((l) => l.op === '+');
    expect(changed.some((l) => l.text === 'a five changed' && l.headLine === 5)).toBe(true);
  });
});

describe('loadPr for a GitHub PR from a local "remote" (FR-02)', () => {
  let repo: TempRepo;
  let remote: TempRepo;

  beforeAll(() => {
    // Bare remote that carries the PR head under refs/pull/5/head.
    remote = makeRepo('scriptedreview-remote-');
    remote.write('a.txt', 'one\n');
    remote.commit('base');
    remote.git('checkout', '-q', '-b', 'pr-branch');
    remote.write('a.txt', 'one\ntwo\n');
    remote.commit('pr change');
    remote.git('checkout', '-q', 'main');

    const bare = join(remote.root, '..', `${remote.root.split(/[\\/]/).pop()}.git`);
    execFileSync('git', ['clone', '-q', '--bare', remote.root, bare]);
    (remote as TempRepo & { bare: string }).bare = bare;

    // Local clone-like repo whose main is the same commit as the remote's main,
    // so the merge-base of the PR head is well defined.
    repo = makeRepo('scriptedreview-local-');
    repo.git('remote', 'add', 'origin', bare);
    repo.git('fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
    const mainSha = repo.git('rev-parse', 'refs/remotes/origin/main');
    repo.git('update-ref', 'refs/heads/main', mainSha);
    repo.git('checkout', '-q', 'main');
  });

  afterAll(() => {
    repo?.cleanup();
    remote?.cleanup();
  });

  it('fetches refs/pull/5/head into refs/scriptedreview/pr/5 and loads it', async () => {
    const bare = (remote as TempRepo & { bare: string }).bare;
    // Publish the PR head to the remote under refs/pull/5/head.
    execFileSync('git', ['-C', bare, 'update-ref', 'refs/pull/5/head', execFileSync('git', ['-C', remote.root, 'rev-parse', 'pr-branch'], { encoding: 'utf8' }).trim()]);

    const git = new Git(repo.root);
    const pr = await loadPr(git, { pr: '5' }, { hostSetting: 'github', defaultRemote: 'origin' });

    expect(pr.spec.host).toBe('github');
    expect(pr.spec.number).toBe(5);
    expect(pr.files.map((f) => f.path)).toContain('a.txt');
    expect(repo.git('rev-parse', '--verify', 'refs/scriptedreview/pr/5')).toBe(pr.headSha);
  });
});
