import { describe, expect, it } from 'vitest';
import {
  PRESETS, buildArgs, capFindings, fingerprintOf, lineRanges, lineSuggestion, mergeFindings, normalizeFindings, selectPresets, toRepoPath,
} from '../../src/core/analysis';
import { parseUnifiedDiff } from '../../src/core/diffParse';
import { suggestOutcome } from '../../src/core/outcome';
import { buildReviewPayload } from '../../src/core/submit';
import { formatAwait, formatFileDiff, formatPrSummary, reportMarkdown } from '../../src/core/format';
import { isReviewRecord, portableRecord, restoreRecord } from '../../src/core/record';
import type { AnalysisState, AwaitResult, ChangedFile, Finding, FindingInput, PrInfo, RawFinding, ReviewRecord } from '../../src/core/types';
import { DEFAULT_ANALYSIS_LIMITS } from '../../src/core/types';

const cf = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({ path, status: 'modified', additions: 1, deletions: 0, binary: false, ...over });

describe('PRESETS', () => {
  it('lists the DD-47 presets in order', () => {
    expect(PRESETS.map((p) => p.name)).toEqual(['ruff', 'eslint', 'biome', 'tsc', 'clang-tidy', 'cppcheck', 'clippy', 'pmd', 'checkstyle', 'dart', 'semgrep']);
    expect(PRESETS.find((p) => p.name === 'eslint')?.runsRepoCode).toBe(true);
    expect(PRESETS.find((p) => p.name === 'clippy')?.runsRepoCode).toBe(true);
    expect(PRESETS.find((p) => p.name === 'checkstyle')?.needsPath).toBe(true);
  });
});

describe('selectPresets', () => {
  const base = { enabled: PRESETS.map((p) => p.name), custom: [], paths: {} };
  it('applies by extension, ignores deleted and binary files', () => {
    const plan = selectPresets([cf('a.py'), cf('b.js', { status: 'deleted' }), cf('c.ts', { binary: true })], { ...base, exists: () => true });
    expect(plan.run.map((r) => r.spec.name)).toEqual(['ruff', 'semgrep']);
    expect(plan.run[0].files).toEqual(['a.py']);
  });
  it('matches extensions case-insensitively', () => {
    expect(selectPresets([cf('A.PY')], { ...base, exists: () => false }).run.map((r) => r.spec.name)).toEqual(['ruff']);
  });
  it('needs a marker; the first existing one fills config', () => {
    const none = selectPresets([cf('x.ts')], { ...base, exists: () => false });
    expect(none.run).toEqual([]);
    const some = selectPresets([cf('x.ts')], { ...base, exists: (p) => p === 'eslint.config.mjs' || p === 'tsconfig.json' });
    expect(some.run.map((r) => [r.spec.name, r.config])).toEqual([['eslint', 'eslint.config.mjs'], ['tsc', 'tsconfig.json']]);
  });
  it('leaves disabled presets out but always considers custom ones', () => {
    const custom = { name: 'mine', extensions: ['.py'], mode: 'stdin' as const, command: 'mine', args: [], format: 'gcc' as const };
    const plan = selectPresets([cf('a.py')], { enabled: [], custom: [custom], exists: () => true, paths: {} });
    expect(plan.run.map((r) => r.spec.name)).toEqual(['mine']);
  });
  it('skips checkstyle with a hint when its path is not set', () => {
    const exists = (p: string) => p === 'checkstyle.xml';
    const without = selectPresets([cf('A.java')], { ...base, exists });
    expect(without.run.map((r) => r.spec.name)).toEqual(['pmd']);
    expect(without.skipped).toEqual([{ name: 'checkstyle', reason: 'checkstyle: set scriptedreview.analysis.paths.checkstyle to the Checkstyle jar' }]);
    const withPath = selectPresets([cf('A.java')], { ...base, exists, paths: { checkstyle: '/x/cs.jar' } });
    expect(withPath.run.map((r) => r.spec.name)).toEqual(['pmd', 'checkstyle']);
  });
});

describe('buildArgs', () => {
  const spec = (n: string) => PRESETS.find((p) => p.name === n)!;
  it('{file} for stdin tools', () => {
    expect(buildArgs(spec('ruff'), { file: 'src/a.py' })).toEqual(['check', '--output-format=sarif', '--no-cache', '--stdin-filename', 'src/a.py', '-']);
  });
  it('{files} expands to ./-prefixed arguments', () => {
    expect(buildArgs(spec('clang-tidy'), { files: ['a.cpp', 'src/b.cpp'] })).toEqual(['--quiet', './a.cpp', './src/b.cpp']);
    expect(buildArgs(spec('clang-tidy'), { files: [] })).toEqual(['--quiet']);
  });
  it('keeps the cppcheck template untouched and substitutes {fileList}', () => {
    const a = buildArgs(spec('cppcheck'), { files: ['a.c'], fileList: '/tmp/list.txt' });
    expect(a).toContain('--template={file}:{line}:{column}: {severity}: {message} [{id}]');
    expect(a).toContain('--file-list=/tmp/list.txt');
  });
  it('fills config, jar and pmdRuleset', () => {
    expect(buildArgs(spec('checkstyle'), { jar: 'cs.jar', config: 'checkstyle.xml', files: ['A.java'] })).toEqual(['-jar', 'cs.jar', '-f', 'sarif', '-c', 'checkstyle.xml', './A.java']);
    expect(buildArgs(spec('pmd'), { pmdRuleset: 'rs.xml', fileList: 'l' })).toContain('rs.xml');
  });
  it('throws on a missing value and on an unsafe path', () => {
    expect(() => buildArgs(spec('tsc'), {})).toThrow();
    expect(() => buildArgs(spec('ruff'), {})).toThrow();
    expect(() => buildArgs(spec('clang-tidy'), { files: ['../x.c'] })).toThrow();
    expect(() => buildArgs(spec('ruff'), { file: '../x.py' })).toThrow();
  });
});

describe('toRepoPath', () => {
  const win = { repoRoot: 'C:\\Work\\Repo' };
  const posix = { repoRoot: '/home/u/repo' };
  it('handles Windows paths in any drive case and separator', () => {
    expect(toRepoPath('C:\\Work\\Repo\\src\\a.ts', win)).toBe('src/a.ts');
    expect(toRepoPath('c:/work/repo/src/a.ts', win)).toBe('src/a.ts');
    expect(toRepoPath('C:\\Other\\a.ts', win)).toBeUndefined();
  });
  it('handles file URIs', () => {
    expect(toRepoPath('file:///C:/Work/Repo/x%20y/a.ts', win)).toBe('x y/a.ts');
    expect(toRepoPath('file:///home/u/repo/a.py', posix)).toBe('a.py');
    expect(toRepoPath('file:///etc/passwd', posix)).toBeUndefined();
  });
  it('handles posix, relative, ./ and .. paths', () => {
    expect(toRepoPath('/home/u/repo/src/a.py', posix)).toBe('src/a.py');
    expect(toRepoPath('src/a.py', posix)).toBe('src/a.py');
    expect(toRepoPath('./src/a.py', posix)).toBe('src/a.py');
    expect(toRepoPath('src/../lib/a.py', posix)).toBe('lib/a.py');
    expect(toRepoPath('../a.py', posix)).toBeUndefined();
    expect(toRepoPath('src/a.py', { ...posix, cwd: '/home/u/repo/sub' })).toBe('sub/src/a.py');
    expect(toRepoPath('/home/u/repo', posix)).toBeUndefined();
  });
  it('maps stdin names to stdinFile', () => {
    for (const n of ['-', '<stdin>', 'stdin']) expect(toRepoPath(n, { ...posix, stdinFile: 'a/b.py' })).toBe('a/b.py');
    expect(toRepoPath('-', posix)).toBeUndefined();
  });
});

const DIFF = `diff --git a/a.py b/a.py
--- a/a.py
+++ b/a.py
@@ -1,4 +1,5 @@
 one
-two
+TWO
+three
 four
 five
`;

describe('lineRanges', () => {
  const [fd] = parseUnifiedDiff(DIFF);
  it('added = changed head lines, diffContext = hunk range, file = all', () => {
    expect(lineRanges(fd, 'added')).toEqual([[2, 3]]);
    expect(lineRanges(fd, 'diffContext')).toEqual([[1, 5]]);
    expect(lineRanges(fd, 'file')).toBe('all');
  });
  it('skips hunks without head lines', () => {
    const del = parseUnifiedDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +0,0 @@\n-x\n-y\n');
    expect(lineRanges(del[0], 'diffContext')).toEqual([]);
  });
});

describe('lineSuggestion', () => {
  const content = 'import os\nimport sys\nx = 1\n';
  it('replaces a whole line', () => {
    expect(lineSuggestion(content, [{ startLine: 1, startColumn: 1, endLine: 2, endColumn: 1, text: '' }])).toEqual({ line: 1, endLine: 2, text: 'import sys' });
  });
  it('applies an inline edit and returns the whole line', () => {
    expect(lineSuggestion('a = foo(1)\n', [{ startLine: 1, startColumn: 5, endLine: 1, endColumn: 8, text: 'bar' }])).toEqual({ line: 1, endLine: 1, text: 'a = bar(1)' });
  });
  it('applies several non-overlapping edits', () => {
    const r = lineSuggestion('abcdef\n', [
      { startLine: 1, startColumn: 5, endLine: 1, endColumn: 6, text: 'X' },
      { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, text: 'Y' },
    ]);
    expect(r?.text).toBe('YbcdXf');
  });
  it('is undefined on overlap and out of range', () => {
    expect(lineSuggestion('abcdef\n', [
      { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text: '' },
      { startLine: 1, startColumn: 3, endLine: 1, endColumn: 5, text: '' },
    ])).toBeUndefined();
    expect(lineSuggestion('abc\n', [{ startLine: 5, startColumn: 1, endLine: 5, endColumn: 2, text: '' }])).toBeUndefined();
    expect(lineSuggestion('abc\n', [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 9, text: '' }])).toBeUndefined();
    expect(lineSuggestion('abc\n', [])).toBeUndefined();
  });
  it('drops the carriage return of CRLF content', () => {
    expect(lineSuggestion('ab\r\ncd\r\n', [{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 2, text: 'X' }])?.text).toBe('Xb');
  });
});

const raw = (over: Partial<RawFinding> = {}): RawFinding => ({ tool: 'ruff', ruleId: 'F401', level: 'warning', message: 'unused', file: '/repo/a.py', line: 2, ...over });

describe('normalizeFindings', () => {
  const ctx = {
    repoRoot: '/repo',
    prFiles: [cf('a.py'), cf('gone.py', { status: 'deleted' })],
    ranges: (f: string) => (f === 'a.py' ? ([[2, 3]] as Array<[number, number]>) : undefined),
  };
  it('normalises paths, filters lines and files, dedupes and counts reported', () => {
    const r = normalizeFindings(
      [raw(), raw(), raw({ line: 9 }), raw({ file: '/repo/gone.py' }), raw({ file: '/elsewhere/x.py' }), raw({ file: '/repo/b.py' })],
      'local', ctx,
    );
    expect(r.reported).toBe(3);
    expect(r.inputs).toHaveLength(1);
    expect(r.inputs[0]).toMatchObject({ tool: 'ruff', source: 'local', anchor: { file: 'a.py', line: 2, side: 'head' }, fingerprint: 'ruff|F401|a.py|2|unused' });
  });
  it('keeps only http(s) help links and caps the message', () => {
    const r = normalizeFindings([raw({ helpUri: 'javascript:alert(1)' }), raw({ line: 3, helpUri: 'https://x.dev/r', message: 'm'.repeat(800) })], 'local', ctx);
    expect(r.inputs[0].helpUri).toBeUndefined();
    expect(r.inputs[1].helpUri).toBe('https://x.dev/r');
    expect(r.inputs[1].message.length).toBeLessThanOrEqual(500);
  });
  it('honours keepFile and the "all" range', () => {
    expect(normalizeFindings([raw()], 'local', { ...ctx, keepFile: () => false }).inputs).toEqual([]);
    expect(normalizeFindings([raw({ line: 99 })], 'local', { ...ctx, ranges: () => 'all' }).inputs).toHaveLength(1);
  });
  it('builds a suggestion when the edit starts on the finding line and widens the anchor', () => {
    const content = 'x\nimport os\nimport sys\n';
    const r = normalizeFindings(
      [raw({ edits: [{ startLine: 2, startColumn: 1, endLine: 3, endColumn: 1, text: '' }] })],
      'local', { ...ctx, headContent: () => content },
    );
    expect(r.inputs[0].suggestion).toBe('import sys');
    expect(r.inputs[0].anchor).toMatchObject({ line: 2, endLine: 3 });
  });
});

const input = (file: string, line: number, over: Partial<FindingInput> = {}): FindingInput => {
  const base = { tool: 'ruff', ruleId: 'F401', message: 'm', anchor: { file, line, side: 'head' as const } };
  return { fingerprint: fingerprintOf(base), source: 'local', level: 'warning', ...base, ...over };
};

describe('capFindings', () => {
  it('drops below minLevel, dedupes, sorts errors first then file order then line', () => {
    const files = [cf('b.py'), cf('a.py')];
    const { kept, dropped } = capFindings(
      [input('a.py', 1), input('b.py', 5), input('b.py', 2), input('a.py', 9, { level: 'error', ruleId: 'E1' }), input('a.py', 3, { level: 'note', ruleId: 'N' }), input('b.py', 2)],
      files, DEFAULT_ANALYSIS_LIMITS,
    );
    expect(kept.map((k) => `${k.anchor.file}:${k.anchor.line}`)).toEqual(['a.py:9', 'b.py:2', 'b.py:5', 'a.py:1']);
    expect(dropped).toEqual({ ruff: 1 });
  });
  it('limits per rule and in total', () => {
    const many = Array.from({ length: 8 }, (_, i) => input('a.py', i + 1));
    expect(capFindings(many, [cf('a.py')], DEFAULT_ANALYSIS_LIMITS).kept).toHaveLength(5);
    const diff = Array.from({ length: 8 }, (_, i) => input('a.py', i + 1, { ruleId: `R${i}` }));
    const r = capFindings(diff, [cf('a.py')], { ...DEFAULT_ANALYSIS_LIMITS, maxFindings: 3 });
    expect(r.kept).toHaveLength(3);
    expect(r.dropped.ruff).toBe(5);
  });
});

describe('mergeFindings', () => {
  const run = { tool: 'ruff', source: 'local' as const, status: 'ok' as const, reported: 1, kept: 1, at: 'x' };
  it('numbers new findings and keeps judged ones on replace', () => {
    const s1 = mergeFindings(undefined, [run], [input('a.py', 1), input('a.py', 2)], 'replace', 'H');
    expect(s1.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
    s1.findings[0].verdict = 'accepted';
    s1.findings[0].thread.push({ author: 'human', body: 'q', at: 'a' });
    s1.findings[1].verdict = 'rejected';
    const s2 = mergeFindings(s1, [run, run], [input('a.py', 1), input('a.py', 7)], 'replace', 'H');
    expect(s2.findings.map((f) => [f.id, f.verdict, f.gone ?? false])).toEqual([['sa:1', 'accepted', false], ['sa:2', 'rejected', true], ['sa:3', 'pending', false]]);
    expect(s2.findings[0].thread).toHaveLength(1);
    expect(s2.runs).toHaveLength(2);
    const s3 = mergeFindings(s2, [], [], 'replace', 'H');
    expect(s3.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
  });
  it('add appends unknown fingerprints only and appends runs', () => {
    const s1 = mergeFindings(undefined, [run], [input('a.py', 1)], 'replace', 'H');
    const s2 = mergeFindings(s1, [run], [input('a.py', 1), input('a.py', 5)], 'add', 'H');
    expect(s2.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
    expect(s2.runs).toHaveLength(2);
  });
  it('starts empty on another head', () => {
    const s1 = mergeFindings(undefined, [run], [input('a.py', 1)], 'replace', 'H1');
    const s2 = mergeFindings(s1, [], [input('a.py', 1)], 'replace', 'H2');
    expect(s2).toMatchObject({ headSha: 'H2', seq: 1 });
  });
});

// ---- record, submit, outcome, format

const PR: PrInfo = {
  id: 'p#1', spec: { host: 'github', number: 1 } as PrInfo['spec'], repoRoot: '/repo', baseSha: 'b'.repeat(40), headSha: 'h'.repeat(40),
  commits: [], files: [cf('a.py')], loadedAt: '2026-01-01T00:00:00Z',
};
const fnd = (id: string, over: Partial<Finding> = {}): Finding => ({
  ...input('a.py', 2), id, verdict: 'accepted', thread: [], ...over,
} as Finding);
const rec = (findings: Finding[], runs: AnalysisState['runs'] = []): ReviewRecord => ({
  v: 4, recordId: 'rec-1', createdAt: 'a', updatedAt: 'b', status: 'open', pr: PR, notes: [], analysis: { headSha: PR.headSha, seq: findings.length, runs, findings },
});

describe('record guard', () => {
  it('accepts a good analysis and rejects a malformed one', () => {
    expect(isReviewRecord(rec([fnd('sa:1')]))).toBe(true);
    expect(isReviewRecord({ ...rec([]), analysis: { runs: [], findings: [{ id: 1 }] } })).toBe(false);
    expect(isReviewRecord({ ...rec([]), analysis: { runs: {}, findings: [] } })).toBe(false);
    expect(isReviewRecord({ ...rec([]), analysis: 'x' })).toBe(false);
  });
  it('portableRecord drops an empty analysis; restoreRecord fills thread', () => {
    expect(portableRecord(rec([])).analysis).toBeUndefined();
    expect(portableRecord(rec([fnd('sa:1')])).analysis?.findings).toHaveLength(1);
    const bad = JSON.parse(JSON.stringify(rec([fnd('sa:1')])));
    delete bad.analysis.findings[0].thread;
    expect(restoreRecord(bad, '/r')?.analysis?.findings[0].thread).toEqual([]);
  });
});

describe('buildReviewPayload with findings', () => {
  const all = () => true;
  it('posts accepted and modified findings only, with rule link and suggestion block', () => {
    const f1 = fnd('sa:1', { helpUri: 'https://docs/F401', suggestion: 'import sys' });
    const f2 = fnd('sa:2', { verdict: 'modified', editedBody: 'my words', anchor: { file: 'a.py', line: 4, side: 'head' } });
    const f3 = fnd('sa:3', { verdict: 'rejected' });
    const f4 = fnd('sa:4', { verdict: 'pending' });
    const f5 = fnd('sa:5', { gone: true });
    const f6 = fnd('sa:6', { posted: { commentId: 1, url: 'u' } });
    const p = buildReviewPayload(rec([f1, f2, f3, f4, f5, f6]), { event: 'COMMENT', lineInDiff: all });
    expect(p.comments).toHaveLength(2);
    expect(p.items.map((i) => i.id)).toEqual(['sa:1', 'sa:2']);
    expect(p.comments[0].body).toBe('**ruff · F401** (warning) — m\n\n[Rule documentation](https://docs/F401)\n\n```suggestion\nimport sys\n```');
    expect(p.comments[1].body).toBe('**ruff · F401** (warning) — my words');
    expect(p.counts).toMatchObject({ findings: 2, skippedFindings: 3 });
    expect(p.body).toContain('0 findings, 0 notes, 2 analyzer findings.');
  });
  it('omits the rule and keeps the old sentence without findings', () => {
    const p = buildReviewPayload(rec([fnd('sa:1', { ruleId: undefined })]), { event: 'COMMENT', lineInDiff: all });
    expect(p.comments[0].body.startsWith('**ruff** (warning)')).toBe(true);
    const none = buildReviewPayload(rec([]), { event: 'COMMENT', lineInDiff: all });
    expect(none.body).toBe('ScriptedReview review of p#1: 0 findings, 0 notes.');
  });
  it('moves a finding outside the diff to the body and drops a suggestion whose range is outside', () => {
    const f = fnd('sa:1', { suggestion: 'a\nb', anchor: { file: 'a.py', line: 2, endLine: 3, side: 'head' } });
    const p = buildReviewPayload(rec([f]), { event: 'COMMENT', lineInDiff: (_p, _s, line) => line === 2 });
    expect(p.comments[0].body).not.toContain('suggestion');
    expect(buildReviewPayload(rec([f]), { event: 'COMMENT', lineInDiff: () => false }).moved).toHaveLength(1);
  });
});

describe('suggestOutcome with findings', () => {
  it('an accepted error finding requests changes; a warning does not', () => {
    const err = fnd('sa:1', { level: 'error' });
    expect(suggestOutcome(rec([err]), new Set(['sa:1']))).toBe('REQUEST_CHANGES');
    expect(suggestOutcome(rec([fnd('sa:1')]), new Set(['sa:1']))).toBe('COMMENT');
    expect(suggestOutcome(rec([{ ...err, verdict: 'rejected' }]), new Set())).toBe('APPROVE');
    expect(suggestOutcome(rec([err]), new Set())).toBe('APPROVE');
  });
});

describe('format with findings', () => {
  const [fd] = parseUnifiedDiff(DIFF);
  it('adds one analysis line to the PR summary, under 200 characters', () => {
    const list = [fnd('sa:1'), fnd('sa:2', { tool: 'clang-tidy' }), fnd('sa:3', { gone: true })];
    const lines = formatPrSummary(PR, 300, { findings: list }).split('\n').filter((l) => l.startsWith('analysis:'));
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThan(200);
    expect(lines[0]).toContain('2 findings on changed lines (ruff 1, clang-tidy 1)');
    expect(formatPrSummary(PR, 300, { findings: [] })).not.toContain('analysis:');
  });
  it('lists findings on the first page of a file only, at most 30', () => {
    const many = Array.from({ length: 33 }, (_, i) => fnd(`sa:${i + 1}`, { anchor: { file: 'a.py', line: i + 1 }, message: `msg   ${'w '.repeat(100)}` }));
    const t = formatFileDiff(fd, undefined, 400, many).text;
    const lines = t.split('\n').filter((l) => /^sa:\d+ L/.test(l));
    expect(lines).toHaveLength(30);
    expect(lines[0]).toMatch(/^sa:1 L1 warning ruff F401 — msg w w/);
    expect(lines[0].endsWith('… [accepted]') || lines[0].includes('…')).toBe(true);
    expect(t).toContain('… 3 more');
    const paged = formatFileDiff(fd, undefined, 2, many);
    expect(paged.nextCursor).toBeDefined();
    expect(formatFileDiff(fd, paged.nextCursor, 2, many).text).not.toContain('analysis:');
    expect(formatFileDiff(fd).text).not.toContain('analysis:');
  });
  it('names tool, rule, level and anchor on a question about a finding', () => {
    const r: AwaitResult = { event: 'events', events: [{ type: 'question', stepId: 'sa:3', text: 'why?', at: 'x' }], verdicts: [], progress: { judged: 0, total: 0 } };
    const f = fnd('sa:3', { message: 'something is off' });
    expect(formatAwait(r, undefined, { findings: [f] })).toContain('- question sa:3 ruff F401 warning a.py:2 — something is off: why?');
    expect(formatAwait(r)).toContain('- question on sa:3: why?');
  });
  it('writes a Static analysis section in the report', () => {
    const run = { tool: 'ruff', source: 'local' as const, status: 'ok' as const, reported: 8, kept: 6, at: 'x', detail: 'lines checked' };
    const md = reportMarkdown(rec([
      fnd('sa:1'),
      fnd('sa:2', { verdict: 'modified', editedBody: 'edited text' }),
      fnd('sa:3', { verdict: 'rejected', rejectReason: 'falsePositive' as Finding['rejectReason'], posted: undefined }),
      fnd('sa:4', { verdict: 'pending', posted: { commentId: 1, url: 'https://gh/1' } }),
    ], [run]));
    expect(md).toContain('## Static analysis');
    expect(md).toContain('- ruff (local): ok · 8 reported, 6 kept — lines checked');
    expect(md).toContain('### Accepted (1)');
    expect(md).toContain('### Modified (1)');
    expect(md).toContain('edited text');
    expect(md).toContain('### Rejected (1)');
    expect(md).toContain('[posted](https://gh/1)');
    expect(reportMarkdown({ ...rec([]), analysis: undefined })).not.toContain('Static analysis');
  });
});
