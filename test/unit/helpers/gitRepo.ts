// Temp-repo helpers for git-layer tests. Uses the real git CLI via execFile (no shell).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface TempRepo {
  root: string;
  /** Runs git in the repo and returns trimmed stdout. Throws on non-zero exit. */
  git(...args: string[]): string;
  write(rel: string, content: string | Buffer): void;
  /** Stages everything (adds, modifications, deletions) and commits. Returns the new sha. */
  commit(message: string): string;
  cleanup(): void;
}

export function makeRepo(prefix = 'scriptedreview-test-'): TempRepo {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    }).replace(/\r?\n$/, '');

  git('init', '-b', 'main');
  git('config', 'user.name', 'ScriptedReview Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');

  return {
    root,
    git,
    write(rel, content) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    },
    commit(message) {
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function numbered(prefix: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n';
}

/**
 * Fixture used by git/loader tests.
 *  main:    initial commit, then one more commit (so merge-base != main tip)
 *  feature: branched from initial. Changes:
 *    - src/a.ts        modified (line 5)
 *    - src/added.ts    added
 *    - src/gone.ts     deleted
 *    - src/old.ts      renamed to src/renamed.ts (one line changed, rename detected)
 *    - img.bin         binary, modified
 *    - src/grüße.ts    non-ASCII path, modified
 * The repo is left checked out on 'main'.
 */
export function makeFixtureRepo(): TempRepo & { initialSha: string; featureSha: string; mainTipSha: string } {
  const r = makeRepo('scriptedreview-fixture-');
  r.write('src/a.ts', numbered('a', 10));
  r.write('src/old.ts', numbered('old', 12));
  r.write('src/gone.ts', 'gone 1\ngone 2\n');
  r.write('src/grüße.ts', 'export const g = 1;\n');
  r.write('img.bin', Buffer.from([0, 1, 2, 3, 0, 255, 254]));
  const initialSha = r.commit('initial');

  r.git('checkout', '-q', '-b', 'feature');
  r.write('src/a.ts', numbered('a', 10).replace('a 5\n', 'a five changed\n'));
  r.write('src/added.ts', 'export const added = true;\n');
  rmSync(join(r.root, 'src/gone.ts'));
  renameSync(join(r.root, 'src/old.ts'), join(r.root, 'src/renamed.ts'));
  r.write('src/renamed.ts', numbered('old', 12).replace('old 3\n', 'renamed 3\n'));
  r.write('img.bin', Buffer.from([9, 9, 0, 7]));
  r.write('src/grüße.ts', 'export const g = 2;\n');
  const featureSha = r.commit('feature work');

  r.git('checkout', '-q', 'main');
  r.write('main-only.txt', 'main moved on\n');
  const mainTipSha = r.commit('main moves on');

  return Object.assign(r, { initialSha, featureSha, mainTipSha });
}
