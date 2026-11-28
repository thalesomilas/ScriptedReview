// v1.4 spec check (DD-46, DD-49, QR-22): line filter, normalisation, fingerprints, suggestions and caps.
// Black-box: written from the design text and the doc comments of core/analysis.ts.
import { describe, it, expect } from 'vitest';
import {
  capFindings, fingerprintOf, lineRanges, lineSuggestion, normalizeFindings,
} from '../../src/core/analysis';
import { DEFAULT_ANALYSIS_LIMITS } from '../../src/core/types';
import type { AnalysisLimits, ChangedFile, FileDiff, FindingInput, RawFinding } from '../../src/core/types';

const inRanges = (r: Array<[number, number]> | 'all', n: number): boolean =>
  r === 'all' ? true : r.some(([a, b]) => n >= a && n <= b);

function diff(): FileDiff {
  return {
    path: 'src/a.ts',
    status: 'modified',
    binary: false,
    hunks: [
      {
        baseStart: 10, baseCount: 3, headStart: 10, headCount: 4, header: '',
        lines: [
          { op: ' ', text: 'ctx', baseLine: 10, headLine: 10 },
          { op: '-', text: 'old', baseLine: 11 },
          { op: '+', text: 'new1', headLine: 11 },
          { op: '+', text: 'new2', headLine: 12 },
          { op: ' ', text: 'ctx2', baseLine: 12, headLine: 13 },
        ],
      },
      {
        baseStart: 40, baseCount: 2, headStart: 40, headCount: 3, header: 'fn',
        lines: [
          { op: ' ', text: 'a', baseLine: 40, headLine: 40 },
          { op: '+', text: 'b', headLine: 41 },
          { op: ' ', text: 'c', baseLine: 41, headLine: 42 },
        ],
      },
    ],
  };
}

describe('lineRanges (DD-46 line filter)', () => {
  it("'added' covers the changed head lines only", () => {
    const r = lineRanges(diff(), 'added');
    expect(inRanges(r, 11)).toBe(true);
    expect(inRanges(r, 12)).toBe(true);
    expect(inRanges(r, 41)).toBe(true);
    expect(inRanges(r, 10)).toBe(false);
    expect(inRanges(r, 13)).toBe(false);
    expect(inRanges(r, 42)).toBe(false);
  });

  it("'diffContext' covers the head hunks, including context lines", () => {
    const r = lineRanges(diff(), 'diffContext');
    expect(inRanges(r, 10)).toBe(true);
    expect(inRanges(r, 13)).toBe(true);
    expect(inRanges(r, 42)).toBe(true);
    expect(inRanges(r, 30)).toBe(false);
    expect(inRanges(r, 50)).toBe(false);
  });

  it("'file' means every line of the file", () => {
    expect(lineRanges(diff(), 'file')).toBe('all');
  });
});

describe('fingerprintOf (DD-49)', () => {
  it('is tool|rule|file|line|message with the message whitespace collapsed', () => {
    const fp = fingerprintOf({ tool: 'ruff', ruleId: 'F401', anchor: { file: 'a.ts', line: 3 }, message: 'a   b\n c' } as never);
    expect(fp).toBe('ruff|F401|a.ts|3|a b c');
  });

  it('gives the same fingerprint for the same finding with different spacing, and a different one for another line', () => {
    const base = { tool: 'ruff', ruleId: 'F401', anchor: { file: 'a.ts', line: 3 } };
    expect(fingerprintOf({ ...base, message: 'x  y' } as never)).toBe(fingerprintOf({ ...base, message: ' x y ' } as never));
    expect(fingerprintOf({ ...base, message: 'x' } as never)).not.toBe(fingerprintOf({ ...base, anchor: { file: 'a.ts', line: 4 }, message: 'x' } as never));
  });
});

describe('lineSuggestion (DD-46, DD-52)', () => {
  const content = 'one\ntwo\nthree\nfour';

  it('builds the whole replacement line for a single-line edit', () => {
    expect(lineSuggestion(content, [{ startLine: 2, startColumn: 1, endLine: 2, endColumn: 4, text: 'TWO' }])).toEqual({
      line: 2, endLine: 2, text: 'TWO',
    });
  });

  it('builds a multi-line replacement across the lines the edit touches', () => {
    expect(lineSuggestion(content, [{ startLine: 2, startColumn: 1, endLine: 3, endColumn: 6, text: 'X' }])).toEqual({
      line: 2, endLine: 3, text: 'X',
    });
  });

  it('returns undefined for overlapping edits', () => {
    expect(lineSuggestion(content, [
      { startLine: 2, startColumn: 1, endLine: 2, endColumn: 3, text: 'A' },
      { startLine: 2, startColumn: 2, endLine: 2, endColumn: 4, text: 'B' },
    ])).toBeUndefined();
  });

  it('returns undefined for an edit outside the content', () => {
    expect(lineSuggestion(content, [{ startLine: 9, startColumn: 1, endLine: 9, endColumn: 2, text: 'x' }])).toBeUndefined();
  });
});

describe('normalizeFindings (DD-46, DD-49)', () => {
  const prFiles: ChangedFile[] = [
    file('src/a.ts'),
    file('src/b.ts', { status: 'deleted' }),
    file('src/c.ts'),
    file('src/d.ts'),
  ];
  const ranges = (f: string) => {
    if (f === 'src/a.ts') return [[11, 12]] as Array<[number, number]>;
    if (f === 'src/c.ts') return 'all' as const;
    if (f === 'src/d.ts') return undefined;
    return undefined;
  };
  const raw = (over: Partial<RawFinding>): RawFinding => ({
    tool: 'ruff', ruleId: 'F401', level: 'error', message: 'unused', file: '/repo/src/a.ts', line: 11, ...over,
  });
  const ctx = (over: Record<string, unknown> = {}) => ({ repoRoot: '/repo', prFiles, ranges, ...over });

  it('keeps a finding on an in-range PR line with its repository path', () => {
    const { inputs } = normalizeFindings([raw({})], 'local', ctx());
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ tool: 'ruff', ruleId: 'F401', level: 'error', source: 'local', anchor: { file: 'src/a.ts', line: 11 } });
  });

  it('drops a finding outside the line ranges but counts it as reported', () => {
    const { inputs, reported } = normalizeFindings([raw({ line: 30 })], 'local', ctx());
    expect(inputs).toHaveLength(0);
    expect(reported).toBe(1);
  });

  it('drops findings in deleted files, in files that are not in the PR and outside the repository', () => {
    const { inputs, reported } = normalizeFindings([
      raw({ file: 'src/b.ts', line: 1 }),
      raw({ file: 'lib/other.ts', line: 1 }),
      raw({ file: '/elsewhere/x.ts', line: 1 }),
    ], 'local', ctx());
    expect(inputs).toHaveLength(0);
    expect(reported).toBe(0);
  });

  it('drops files that keepFile rejects (the blob check, QR-21)', () => {
    const { inputs } = normalizeFindings([raw({ file: 'src/c.ts', line: 5 })], 'local', ctx({ keepFile: (f: string) => f !== 'src/c.ts' }));
    expect(inputs).toHaveLength(0);
  });

  it('normalises backslash paths and dedupes the same finding by fingerprint', () => {
    const { inputs } = normalizeFindings([raw({}), raw({ file: '\\repo\\src\\a.ts' })], 'local', ctx());
    expect(inputs).toHaveLength(1);
    expect(inputs[0].anchor.file).toBe('src/a.ts');
  });

  it('keeps helpUri only when it is http or https', () => {
    const { inputs } = normalizeFindings([
      raw({ line: 11, message: 'one', helpUri: 'javascript:alert(1)' }),
      raw({ line: 12, message: 'two', helpUri: 'https://docs.example.com/rule' }),
    ], 'local', ctx());
    const byMsg = new Map(inputs.map((i) => [i.message, i]));
    expect(byMsg.get('one')?.helpUri).toBeUndefined();
    expect(byMsg.get('two')?.helpUri).toBe('https://docs.example.com/rule');
  });

  it('trims the message and caps it at 500 characters', () => {
    const { inputs } = normalizeFindings([raw({ message: `  ${'m'.repeat(600)}  ` })], 'local', ctx());
    expect(inputs[0].message.length).toBe(500);
    expect(inputs[0].message.startsWith('m')).toBe(true);
  });

  it('counts reported findings in PR files before the line filter', () => {
    const { inputs, reported } = normalizeFindings([
      raw({ line: 11 }), raw({ line: 99, message: 'far' }), raw({ file: 'src/c.ts', line: 3, message: 'c' }), raw({ file: 'src/d.ts', line: 2, message: 'd' }),
    ], 'local', ctx());
    expect(inputs).toHaveLength(2);
    expect(reported).toBe(4);
  });

  it('adds a suggestion from the edits when the edit starts on the finding line', () => {
    const head = 'const a = 1;\nconst x = 1;\n';
    const { inputs } = normalizeFindings([raw({
      line: 2, file: 'src/c.ts', message: 'rename',
      edits: [{ startLine: 2, startColumn: 7, endLine: 2, endColumn: 8, text: 'y' }],
    })], 'local', ctx({ headContent: (f: string) => (f === 'src/c.ts' ? head : undefined) }));
    expect(inputs[0].suggestion).toBe('const y = 1;');
    expect(inputs[0].anchor.line).toBe(2);
    expect(inputs[0].anchor.endLine ?? 2).toBe(2);
  });

  it('gives no suggestion when the edit starts on another line', () => {
    const head = 'a\nb\n';
    const { inputs } = normalizeFindings([raw({
      line: 1, file: 'src/c.ts', message: 'other',
      edits: [{ startLine: 2, startColumn: 1, endLine: 2, endColumn: 2, text: 'B' }],
    })], 'local', ctx({ headContent: () => head }));
    expect(inputs[0].suggestion).toBeUndefined();
  });
});

describe('capFindings (DD-49, QR-22)', () => {
  const limits: AnalysisLimits = { ...DEFAULT_ANALYSIS_LIMITS };
  const prFiles: ChangedFile[] = [file('src/a.ts'), file('src/b.ts')];

  function input(over: Partial<FindingInput> & { line: number; file: string }): FindingInput {
    const { line, file: f, ...rest } = over;
    return {
      fingerprint: `${rest.tool ?? 't'}|${rest.ruleId ?? 'R'}|${f}|${line}|${rest.message ?? 'm'}`,
      tool: 'ruff',
      source: 'local',
      ruleId: 'R',
      level: 'warning',
      message: 'm',
      anchor: { file: f, line },
      ...rest,
    } as FindingInput;
  }

  it('keeps at most maxPerRule findings per tool and rule', () => {
    const many = Array.from({ length: 200 }, (_, i) => input({ file: 'src/a.ts', line: i + 1, ruleId: 'R1', fingerprint: `fp1-${i}` }));
    const { kept, dropped } = capFindings(many, prFiles, limits);
    expect(kept).toHaveLength(5);
    expect(dropped.ruff).toBe(195);
  });

  it('with 400 reported findings: at most 50 kept, errors first, the rest counted per tool', () => {
    const ruff = Array.from({ length: 200 }, (_, i) => input({ file: 'src/a.ts', line: i + 1, ruleId: 'R1', level: 'warning', fingerprint: `r-${i}` }));
    const eslintErr = Array.from({ length: 100 }, (_, i) => input({ tool: 'eslint', file: 'src/b.ts', line: i + 1, ruleId: `E${i}`, level: 'error', fingerprint: `e-${i}` }));
    const eslintNote = Array.from({ length: 100 }, (_, i) => input({ tool: 'eslint', file: 'src/b.ts', line: i + 200, ruleId: `N${i}`, level: 'note', fingerprint: `n-${i}` }));
    const { kept, dropped } = capFindings([...ruff, ...eslintErr, ...eslintNote], prFiles, limits);
    expect(kept.length).toBeLessThanOrEqual(50);
    expect(kept.length).toBe(50);
    expect(kept.every((k) => k.level === 'error')).toBe(true);
    expect(kept.filter((k) => k.tool === 'ruff' && k.ruleId === 'R1')).toHaveLength(0);
    expect(dropped.ruff).toBe(200);
    expect(dropped.eslint).toBe(150);
  });

  it('keeps no more than maxPerRule per tool and rule even when the total cap is not reached', () => {
    const many = Array.from({ length: 12 }, (_, i) => input({ file: 'src/a.ts', line: i + 1, ruleId: 'R1', fingerprint: `x-${i}` }));
    const other = [input({ file: 'src/a.ts', line: 40, ruleId: 'R2', fingerprint: 'y' })];
    const { kept } = capFindings([...many, ...other], prFiles, limits);
    expect(kept.filter((k) => k.ruleId === 'R1')).toHaveLength(5);
    expect(kept.filter((k) => k.ruleId === 'R2')).toHaveLength(1);
  });

  it('orders by level, then PR file order, then line', () => {
    const inputs = [
      input({ file: 'src/a.ts', line: 5, ruleId: 'A', fingerprint: 'a5' }),
      input({ file: 'src/b.ts', line: 9, ruleId: 'B', fingerprint: 'b9' }),
      input({ file: 'src/a.ts', line: 1, ruleId: 'C', fingerprint: 'a1' }),
    ];
    const { kept } = capFindings(inputs, [file('src/b.ts'), file('src/a.ts')], { ...limits, maxFindings: 2 });
    expect(kept.map((k) => `${k.anchor.file}:${k.anchor.line}`)).toEqual(['src/b.ts:9', 'src/a.ts:1']);
  });

  it('applies minLevel and counts what it drops', () => {
    const inputs = [
      input({ file: 'src/a.ts', line: 1, level: 'error', fingerprint: 'e' }),
      input({ file: 'src/a.ts', line: 2, level: 'warning', fingerprint: 'w' }),
      input({ file: 'src/a.ts', line: 3, level: 'note', fingerprint: 'n', tool: 'cppcheck' }),
    ];
    const { kept, dropped } = capFindings(inputs, prFiles, { ...limits, minLevel: 'error' });
    expect(kept.map((k) => k.level)).toEqual(['error']);
    expect(dropped.ruff).toBe(1);
    expect(dropped.cppcheck).toBe(1);
  });
});

function file(p: string, over: Partial<ChangedFile> = {}): ChangedFile {
  return { path: p, status: 'modified', additions: 1, deletions: 0, binary: false, ...over };
}
