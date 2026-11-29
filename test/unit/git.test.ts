import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Git, assertSafeRef, assertSafePath, findRepoRoot } from '../../src/core/git';
import { makeRepo, type TempRepo } from './helpers/gitRepo';

describe('assertSafeRef', () => {
  it.each(['main', 'feature/x', 'v1.2', 'HEAD~1', 'refs/scriptedreview/pr/4'])('accepts %s', (ref) => {
    expect(() => assertSafeRef(ref)).not.toThrow();
  });

  it.each(['; rm -rf .', '-x', '$(cmd)', 'a b', ''])('rejects %j', (ref) => {
    expect(() => assertSafeRef(ref)).toThrow();
  });
});

describe('assertSafePath', () => {
  it.each(['../x', '/abs', 'C:\\abs', '-p'])('rejects %s', (p) => {
    expect(() => assertSafePath(p)).toThrow();
  });

  it('accepts a normal relative path', () => {
    expect(() => assertSafePath('src/a.ts')).not.toThrow();
  });
});

describe('Git against a temp repository', () => {
  let repo: TempRepo;
  let initialSha: string;
  let featureSha: string;

  beforeAll(() => {
    repo = makeRepo('scriptedreview-git-');
    repo.write('src/a.ts', 'one\ntwo\nthree\n');
    repo.write('src/grüße.ts', 'ü content\n');
    initialSha = repo.commit('initial');

    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('src/a.ts', 'one\nTWO\nthree\nfour\n');
    repo.git('rm', '-q', 'src/grüße.ts');
    repo.write('src/added.ts', 'new\n');
    featureSha = repo.commit('feature');
    repo.git('checkout', '-q', 'main');

    mkdirSync(join(repo.root, 'deep', 'er'), { recursive: true });
  });

  afterAll(() => repo?.cleanup());

  it('show returns file content at a sha', async () => {
    const git = new Git(repo.root);
    expect(await git.show(initialSha, 'src/a.ts')).toBe('one\ntwo\nthree\n');
    expect(await git.show(featureSha, 'src/a.ts')).toBe('one\nTWO\nthree\nfour\n');
  });

  it('show returns undefined for a path that does not exist at that sha', async () => {
    const git = new Git(repo.root);
    expect(await git.show(initialSha, 'src/added.ts')).toBeUndefined();
    expect(await git.show(featureSha, 'src/grüße.ts')).toBeUndefined();
  });

  it('show handles a non-ASCII path', async () => {
    const git = new Git(repo.root);
    expect(await git.show(initialSha, 'src/grüße.ts')).toBe('ü content\n');
  });

  it('lineCount counts lines at a sha and is undefined when missing', async () => {
    const git = new Git(repo.root);
    expect(await git.lineCount(initialSha, 'src/a.ts')).toBe(3);
    expect(await git.lineCount(featureSha, 'src/a.ts')).toBe(4);
    expect(await git.lineCount(featureSha, 'nope.ts')).toBeUndefined();
  });

  it('run passes argument arrays to git and returns stdout', async () => {
    const git = new Git(repo.root);
    const out = await git.run(['rev-parse', 'feature']);
    expect(out.trim()).toBe(featureSha);
  });

  it('run rejects with stderr on a non-zero exit', async () => {
    const git = new Git(repo.root);
    await expect(git.run(['rev-parse', '--verify', 'refs/heads/does-not-exist'])).rejects.toBeDefined();
  });

  it('findRepoRoot works from a subdirectory', async () => {
    const root = await findRepoRoot(join(repo.root, 'deep', 'er'));
    expect(root).toBeDefined();
    // Normalise separators and case for Windows temp paths and symlinked tmp dirs.
    const norm = (p: string | undefined) => (p ?? '').replace(/\\/g, '/').toLowerCase();
    expect(norm(root)).toBe(norm(repo.root));
  });

  it('findRepoRoot returns undefined for a directory that does not exist', async () => {
    const root = await findRepoRoot(join(repo.root, 'missing-' + Date.now()));
    expect(root).toBeUndefined();
  });
});
