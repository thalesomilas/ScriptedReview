// v1.4 spec check (DD-47, DD-48, QR-20): path normalisation, argument building and preset selection.
// Black-box: written from the design text and the doc comments of core/analysis.ts.
import { describe, it, expect } from 'vitest';
import { PRESETS, buildArgs, selectPresets, toRepoPath } from '../../src/core/analysis';
import type { AnalyzerSpec, ChangedFile } from '../../src/core/types';

function spec(over: Partial<AnalyzerSpec> & Pick<AnalyzerSpec, 'name' | 'args'>): AnalyzerSpec {
  return {
    extensions: ['.ts'],
    mode: 'workspace',
    scope: 'files',
    command: over.name,
    format: 'gcc',
    ...over,
  } as AnalyzerSpec;
}

function file(p: string, over: Partial<ChangedFile> = {}): ChangedFile {
  return { path: p, status: 'modified', additions: 1, deletions: 0, binary: false, ...over };
}

describe('toRepoPath (DD-46 path normalisation)', () => {
  const repoRoot = '/repo';

  it('turns a posix absolute path inside the root into a repository path', () => {
    expect(toRepoPath('/repo/src/a.ts', { repoRoot })).toBe('src/a.ts');
  });

  it('accepts ./ prefixed and plain relative paths', () => {
    expect(toRepoPath('./src/a.ts', { repoRoot })).toBe('src/a.ts');
    expect(toRepoPath('src/a.ts', { repoRoot })).toBe('src/a.ts');
  });

  it('resolves a relative path against the tool working directory', () => {
    expect(toRepoPath('a.ts', { repoRoot, cwd: '/repo/src' })).toBe('src/a.ts');
  });

  it('turns backslashes into slashes', () => {
    expect(toRepoPath('src\\a.ts', { repoRoot })).toBe('src/a.ts');
  });

  it('decodes file:// URIs with %20', () => {
    expect(toRepoPath('file:///repo/src/Util%20Tools.java', { repoRoot })).toBe('src/Util Tools.java');
  });

  it('handles a Windows root with any drive-letter case and either slash', () => {
    expect(toRepoPath('C:\\repo\\src\\b.cc', { repoRoot: 'C:\\repo' })).toBe('src/b.cc');
    expect(toRepoPath('c:\\repo\\src\\b.cc', { repoRoot: 'C:\\repo' })).toBe('src/b.cc');
    expect(toRepoPath('C:/repo/src/b.cc', { repoRoot: 'c:\\repo' })).toBe('src/b.cc');
    expect(toRepoPath('file:///C:/repo/src/b.cc', { repoRoot: 'c:\\repo' })).toBe('src/b.cc');
  });

  it('returns undefined for paths outside the repository', () => {
    expect(toRepoPath('/other/x.ts', { repoRoot })).toBeUndefined();
    expect(toRepoPath('../x.ts', { repoRoot })).toBeUndefined();
    expect(toRepoPath('/repo2/x.ts', { repoRoot })).toBeUndefined();
  });

  it('maps the stdin names to the stdin display file', () => {
    for (const raw of ['-', '<stdin>', 'stdin']) {
      expect(toRepoPath(raw, { repoRoot, stdinFile: 'src/app.py' }), raw).toBe('src/app.py');
    }
  });
});

describe('buildArgs (QR-20: a PR file name never becomes an option)', () => {
  it('fills {file} with the repository path', () => {
    const s = spec({ name: 'ruff', args: ['check', '--output-format=sarif', '--stdin-filename', '{file}', '-'] });
    expect(buildArgs(s, { file: 'src/app.py' })).toEqual([
      'check', '--output-format=sarif', '--stdin-filename', 'src/app.py', '-',
    ]);
  });

  it('expands {files} to one ./-prefixed argument per file', () => {
    const s = spec({ name: 'biome', args: ['lint', '--reporter=sarif', '{files}'] });
    expect(buildArgs(s, { files: ['src/a.ts', 'src/b c.ts'] })).toEqual([
      'lint', '--reporter=sarif', './src/a.ts', './src/b c.ts',
    ]);
  });

  it('a file name that starts with a dash is refused before it can become an option', () => {
    const s = spec({ name: 'biome', args: ['lint', '{files}'] });
    expect(() => buildArgs(s, { files: ['--fix.py'] })).toThrow();
  });

  it('drops an argument that is only {files} when the list is empty', () => {
    const s = spec({ name: 'biome', args: ['lint', '{files}'] });
    expect(buildArgs(s, { files: [] })).toEqual(['lint']);
  });

  it('throws for an unsafe path such as a parent directory escape', () => {
    const s = spec({ name: 'biome', args: ['lint', '{files}'] });
    expect(() => buildArgs(s, { files: ['../x.ts'] })).toThrow();
  });

  it('substitutes {fileList} with the temporary list file', () => {
    const s = spec({ name: 'pmd', args: ['check', '--file-list', '{fileList}'] });
    expect(buildArgs(s, { fileList: '/storage/list.txt' })).toEqual(['check', '--file-list', '/storage/list.txt']);
    const combined = spec({ name: 'cppcheck', args: ['--quiet', '--file-list={fileList}'] });
    expect(buildArgs(combined, { fileList: '/storage/list.txt' })).toEqual(['--quiet', '--file-list=/storage/list.txt']);
  });

  it('keeps the cppcheck template argument literally (its own placeholders are not ScriptedReview placeholders)', () => {
    const template = '--template={file}:{line}:{column}: {severity}: {message} [{id}]';
    const s = spec({ name: 'cppcheck', args: ['--quiet', template, '--file-list={fileList}'] });
    const out = buildArgs(s, { fileList: '/storage/list.txt' });
    expect(out[1]).toBe(template);
  });
});

describe('selectPresets (DD-47)', () => {
  const noMarkers = () => false;
  const base = { enabled: ['ruff'], custom: [] as AnalyzerSpec[], exists: noMarkers, paths: {} as Record<string, string> };

  it('matches extensions case-insensitively', () => {
    const plan = selectPresets([file('src/App.PY')], { ...base });
    expect(plan.run.map((r) => r.spec.name)).toEqual(['ruff']);
    expect(plan.run[0].files).toEqual(['src/App.PY']);
  });

  it('ignores deleted and binary files', () => {
    const plan = selectPresets(
      [file('src/gone.py', { status: 'deleted' }), file('img/logo.py', { binary: true, additions: -1, deletions: -1 })],
      { ...base },
    );
    expect(plan.run).toEqual([]);
  });

  it('leaves out a preset with no matching file silently', () => {
    const plan = selectPresets([file('README.md')], { ...base });
    expect(plan.run).toEqual([]);
    expect(plan.skipped.some((s) => s.name === 'ruff')).toBe(false);
  });

  it('needs its marker: no marker, no run; the marker fills config', () => {
    const eslint = PRESETS.find((p) => p.name === 'eslint');
    expect(eslint?.markers?.length).toBeGreaterThan(0);
    const none = selectPresets([file('src/a.js')], { enabled: ['eslint'], custom: [], exists: () => false, paths: {} });
    expect(none.run).toEqual([]);
    const withMarker = selectPresets([file('src/a.js')], {
      enabled: ['eslint'],
      custom: [],
      exists: (p) => p === 'eslint.config.mjs',
      paths: {},
    });
    expect(withMarker.run).toHaveLength(1);
    expect(withMarker.run[0].config).toBe('eslint.config.mjs');
  });

  it('leaves out a disabled preset', () => {
    const plan = selectPresets([file('src/a.py')], { ...base, enabled: [] });
    expect(plan.run).toEqual([]);
  });

  it('skips checkstyle with a reason when scriptedreview.analysis.paths has no entry for it', () => {
    const plan = selectPresets([file('src/main/java/App.java')], {
      enabled: ['checkstyle'],
      custom: [],
      exists: (p) => p === 'checkstyle.xml',
      paths: {},
    });
    expect(plan.run).toEqual([]);
    const skipped = plan.skipped.find((s) => s.name === 'checkstyle');
    expect(skipped?.reason).toBeTruthy();
  });

  it('runs checkstyle when its path is set', () => {
    const plan = selectPresets([file('src/main/java/App.java')], {
      enabled: ['checkstyle'],
      custom: [],
      exists: (p) => p === 'checkstyle.xml',
      paths: { checkstyle: 'C:/tools/checkstyle.jar' },
    });
    expect(plan.run.map((r) => r.spec.name)).toEqual(['checkstyle']);
  });

  it('includes a custom analyzer even when it is not in the enabled list', () => {
    const custom = spec({ name: 'mytool', extensions: ['.foo'], args: ['{files}'], format: 'gcc' });
    const plan = selectPresets([file('data/x.foo')], { enabled: [], custom: [custom], exists: () => false, paths: {} });
    expect(plan.run.map((r) => r.spec.name)).toEqual(['mytool']);
    expect(plan.run[0].files).toEqual(['data/x.foo']);
  });
});

describe('PRESETS (DD-47)', () => {
  it('contains the eleven presets in the design order', () => {
    expect(PRESETS.map((p) => p.name)).toEqual([
      'ruff', 'eslint', 'biome', 'tsc', 'clang-tidy', 'cppcheck', 'clippy', 'pmd', 'checkstyle', 'dart', 'semgrep',
    ]);
  });

  it('marks eslint and clippy as running repository code, and no other preset', () => {
    const byName = (n: string) => PRESETS.find((p) => p.name === n);
    expect(byName('eslint')?.runsRepoCode).toBe(true);
    expect(byName('clippy')?.runsRepoCode).toBe(true);
    for (const p of PRESETS.filter((x) => x.name !== 'eslint' && x.name !== 'clippy')) {
      expect(p.runsRepoCode, p.name).toBeFalsy();
    }
  });
});
