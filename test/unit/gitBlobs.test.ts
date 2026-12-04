// v1.4 (DD-46, QR-21): the blob check behind workspace-mode analyzers and CI line validation.
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Git, blobsAt, sameBlobs, workingBlobs } from '../../src/core/git';
import { makeRepo, type TempRepo } from './helpers/gitRepo';

describe('blob check', () => {
  let repo: TempRepo;
  let head: string;
  let git: Git;

  beforeAll(() => {
    repo = makeRepo('scriptedreview-blobs-');
    repo.git('config', 'core.autocrlf', 'false');
    repo.write('x.ts', 'a\nb\n');
    repo.write('d/ü y.py', 'q\n');
    repo.write('same.c', 'int x;\n');
    head = repo.commit('init');
    repo.write('x.ts', 'a\nb\nc\n'); // differs from head in the working tree
    git = new Git(repo.root);
  });
  afterAll(() => repo.cleanup());

  it('reads blob ids at a commit, including non-ASCII paths, and skips missing paths', async () => {
    const m = await blobsAt(git, head, ['x.ts', 'd/ü y.py', 'missing.ts']);
    expect([...m.keys()].sort()).toEqual(['d/ü y.py', 'x.ts']);
    expect(m.get('x.ts')).toMatch(/^[0-9a-f]{40}$/);
  });

  it('finds the files whose working-tree content equals the head', async () => {
    const paths = ['x.ts', 'd/ü y.py', 'same.c', 'gone.ts'];
    const atHead = await blobsAt(git, head, paths);
    const work = await workingBlobs(git, paths, existsSync);
    expect(work.has('gone.ts')).toBe(false);
    expect([...sameBlobs(paths, atHead, work)].sort()).toEqual(['d/ü y.py', 'same.c']);
  });

  it('rejects unsafe refs and paths', async () => {
    await expect(blobsAt(git, '--output=x', ['x.ts'])).rejects.toThrow();
    await expect(blobsAt(git, head, ['../etc/passwd'])).rejects.toThrow();
    await expect(workingBlobs(git, ['-rf'], existsSync)).rejects.toThrow();
  });
});
