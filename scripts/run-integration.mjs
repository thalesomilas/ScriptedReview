// Runs integration tests in the cached VS Code (.vscode-test) or VSCODE_EXECUTABLE_PATH.
// A fixture git repo (main + feature) is recreated on every run and opened as the workspace.
import { runTests } from '@vscode/test-electron';
import { resolve } from 'node:path';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = resolve('.');
const fixtureDir = resolve('.vscode-test/fixture-repo');
const cached = resolve('.vscode-test/vscode-win32-x64-archive-1.147.0/Code.exe');
const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH || (existsSync(cached) ? cached : undefined);

function git(...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=ScriptedReview Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
  ).trim();
}

function commitAll(message) {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
}

/** main + feature: a modified, added, deleted, renamed, binary file and a non-ASCII path. */
function prepareFixtureRepo() {
  rmSync(fixtureDir, { recursive: true, force: true });
  mkdirSync(fixtureDir, { recursive: true });
  git('init', '-q', '-b', 'main');

  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n';
  const write = (rel, content) => {
    const abs = resolve(fixtureDir, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  };

  write('src/a.ts', `export function greet(): string {\n  return 'hi';\n}\n\n${lines('a', 6)}`);
  write('src/old.ts', lines('old', 12));
  write('src/gone.ts', 'gone 1\ngone 2\n');
  write('src/grüße.ts', 'export const g = 1;\n');
  write('img.bin', Buffer.from([0, 1, 2, 3, 0, 255, 254]));
  write('README.md', '# Fixture\n');
  commitAll('initial');

  git('checkout', '-q', '-b', 'feature');
  write('src/a.ts', `export function greet(): string {\n  return 'hello';\n}\n\n${lines('a', 6)}`);
  write('src/added.ts', 'export const added = true;\n');
  rmSync(resolve(fixtureDir, 'src/gone.ts'));
  renameSync(resolve(fixtureDir, 'src/old.ts'), resolve(fixtureDir, 'src/renamed.ts'));
  write('src/renamed.ts', lines('old', 12).replace('old 3\n', 'renamed 3\n'));
  write('img.bin', Buffer.from([9, 9, 0, 7]));
  write('src/grüße.ts', 'export const g = 2;\n');
  commitAll('feature work');

  git('checkout', '-q', 'main');
  write('main-only.txt', 'main moved on\n');
  commitAll('main moves on');
  git('checkout', '-q', 'feature');
}

prepareFixtureRepo();
// When launched from inside VS Code (e.g. its terminal), this makes Code.exe behave as plain Node.
delete process.env.ELECTRON_RUN_AS_NODE;

try {
  await runTests({
    vscodeExecutablePath,
    version: vscodeExecutablePath ? undefined : 'stable',
    extensionDevelopmentPath: root,
    extensionTestsPath: resolve('out/test/integration/index.js'),
    launchArgs: [
      fixtureDir,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--user-data-dir',
      resolve('.vscode-test/user-data-scriptedreview'),
    ],
  });
} catch (e) {
  console.error('Integration tests failed', e);
  process.exit(1);
}
