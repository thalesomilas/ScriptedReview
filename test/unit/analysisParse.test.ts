import { describe, expect, it } from 'vitest';
import { AnalyzerParseError, parseAnalyzerOutput, parseSarif } from '../../src/core/analysisParse';

describe('parseAnalyzerOutput', () => {
  it('returns [] for empty output in every format', () => {
    for (const f of ['sarif', 'gcc', 'tsc', 'eslint-json', 'cargo-json', 'dart-json'] as const) expect(parseAnalyzerOutput(f, '  \n', 't')).toEqual([]);
  });

  it('gcc: clang-tidy and cppcheck lines, Windows drives, notes dropped', () => {
    const out = parseAnalyzerOutput('gcc', [
      'src/a.cpp:12:5: warning: use nullptr [modernize-use-nullptr]',
      'src/a.cpp:12:5: note: expanded from macro',
      'C:\\repo\\b.cpp:3:1: error: unknown type name [clang-diagnostic-error]',
      'c.cpp:7:2: fatal error: file not found',
      'd.cpp:9:3: style: variable scope can be reduced [variableScope]',
      'd.cpp:10: warning: plain',
      'garbage line',
    ].join('\n'), 'clang-tidy');
    expect(out).toHaveLength(5);
    expect(out[0]).toMatchObject({ tool: 'clang-tidy', file: 'src/a.cpp', line: 12, column: 5, level: 'warning', ruleId: 'modernize-use-nullptr', message: 'use nullptr' });
    expect(out[1]).toMatchObject({ file: 'C:\\repo\\b.cpp', level: 'error', ruleId: 'clang-diagnostic-error' });
    expect(out[2]).toMatchObject({ level: 'error', message: 'file not found' });
    expect(out[3]).toMatchObject({ level: 'note', ruleId: 'variableScope' });
    expect(out[4]).toMatchObject({ line: 10, level: 'warning' });
  });

  it('gcc: cppcheck levels', () => {
    const lv = (k: string) => parseAnalyzerOutput('gcc', `a.c:1:1: ${k}: m [id]`, 'cppcheck')[0].level;
    expect([lv('error'), lv('warning'), lv('portability'), lv('style'), lv('performance'), lv('information')]).toEqual(['error', 'warning', 'warning', 'note', 'note', 'note']);
  });

  it('tsc', () => {
    const out = parseAnalyzerOutput('tsc', "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\nnoise\nb.ts(1,1): warning TS6133: unused", 'tsc');
    expect(out).toEqual([
      { tool: 'tsc', ruleId: 'TS2322', level: 'error', message: "Type 'string' is not assignable to type 'number'.", file: 'src/a.ts', line: 12, column: 5 },
      { tool: 'tsc', ruleId: 'TS6133', level: 'warning', message: 'unused', file: 'b.ts', line: 1, column: 1 },
    ]);
  });

  const ESLINT = JSON.stringify([
    { filePath: '/r/a.js', messages: [
      { ruleId: 'semi', severity: 1, message: 'Missing semicolon.', line: 2, column: 4, endLine: 2, fix: { range: [10, 10], text: ';' } },
      { ruleId: 'no-undef', severity: 2, message: 'x is not defined', line: 1, column: 1 },
      { ruleId: null, severity: 2, fatal: true, message: 'Parsing error', line: 3, column: 1 },
      { message: 'no line' },
    ] },
    { filePath: '/r/clean.js', messages: [] },
  ]);
  it('eslint-json: levels and fatal errors; fixes only with content', () => {
    const out = parseAnalyzerOutput('eslint-json', ESLINT, 'eslint');
    expect(out.map((f) => [f.ruleId, f.level])).toEqual([['semi', 'warning'], ['no-undef', 'error'], [undefined, 'error']]);
    expect(out[0].edits).toBeUndefined();
    const withContent = parseAnalyzerOutput('eslint-json', ESLINT, 'eslint', { content: () => 'a\nbb\nccc\nddd\nee;\n' });
    expect(withContent[0].edits).toEqual([{ startLine: 4, startColumn: 2, endLine: 4, endColumn: 2, text: ';' }]);
  });
  it('eslint-json: throws when the output is not JSON', () => {
    expect(() => parseAnalyzerOutput('eslint-json', 'oops', 'eslint')).toThrow(AnalyzerParseError);
  });

  it('cargo-json: primary span, help url and machine-applicable edits', () => {
    const msg = {
      reason: 'compiler-message',
      message: {
        level: 'warning', message: 'unneeded `return` statement', code: { code: 'clippy::needless_return' },
        spans: [{ file_name: 'src/lib.rs', line_start: 5, line_end: 5, column_start: 5, column_end: 13, is_primary: true, suggested_replacement: null }],
        children: [
          { message: 'for further information visit https://rust-lang.github.io/x', spans: [] },
          { message: 'remove `return`', spans: [{ file_name: 'src/lib.rs', line_start: 5, line_end: 5, column_start: 5, column_end: 13, is_primary: true, suggested_replacement: 'x', suggestion_applicability: 'MachineApplicable' }] },
        ],
      },
    };
    const other = { reason: 'compiler-message', message: { level: 'warning', message: '2 warnings emitted', spans: [], children: [] } };
    const text = [JSON.stringify({ reason: 'compiler-artifact' }), JSON.stringify(msg), JSON.stringify(other), 'not json'].join('\n');
    const out = parseAnalyzerOutput('cargo-json', text, 'clippy');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ruleId: 'clippy::needless_return', level: 'warning', file: 'src/lib.rs', line: 5, helpUri: 'https://rust-lang.github.io/x' });
    expect(out[0].edits).toEqual([{ startLine: 5, startColumn: 5, endLine: 5, endColumn: 13, text: 'x' }]);
  });

  it('dart-json', () => {
    const text = JSON.stringify({ version: 1, diagnostics: [
      { code: 'unused_import', severity: 'WARNING', problemMessage: 'Unused import', documentation: 'https://dart.dev/x', location: { file: '/r/lib/a.dart', range: { start: { line: 1, column: 8 }, end: { line: 1, column: 20 } } } },
      { code: 'x', severity: 'ERROR', problemMessage: 'bad', location: { file: 'b.dart', range: { start: { line: 2, column: 1 }, end: { line: 3, column: 1 } } } },
      { code: 'y', severity: 'INFO', problemMessage: 'meh', location: { file: 'c.dart', range: { start: { line: 4, column: 1 } } } },
      { code: 'broken' },
    ] });
    const out = parseAnalyzerOutput('dart-json', text, 'dart');
    expect(out.map((f) => f.level)).toEqual(['warning', 'error', 'note']);
    expect(out[0]).toMatchObject({ ruleId: 'unused_import', helpUri: 'https://dart.dev/x', line: 1, column: 8 });
    expect(out[1].endLine).toBe(3);
    expect(() => parseAnalyzerOutput('dart-json', '{"a":1}', 'dart')).toThrow(AnalyzerParseError);
  });
});

describe('parseSarif', () => {
  const SARIF = JSON.stringify({
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'Ruff', rules: [
        { id: 'F401', helpUri: 'https://docs.astral.sh/ruff/rules/F401', defaultConfiguration: { level: 'error' } },
        { id: 'E501' },
      ] } },
      versionControlProvenance: [{ revisionId: 'abc123' }],
      originalUriBaseIds: { SRC: { uri: 'file:///repo/' } },
      results: [
        { ruleId: 'F401', level: 'warning', message: { text: 'unused' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a.py', uriBaseId: 'SRC' }, region: { startLine: 3, startColumn: 1, endLine: 4 } } }] },
        { ruleIndex: 0, message: { text: 'by index' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'file:///x/b.py' }, region: { startLine: 1 } } }] },
        { ruleId: 'E501', level: 'none', message: { text: 'long' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'c.py' }, region: { startLine: 2 } } }] },
        { ruleId: 'E501', message: { text: 'no default' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'c.py' }, region: { startLine: 2 } } }] },
        { ruleId: 'X', message: { text: 'no line' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'c.py' } } }] },
        { ruleId: 'FIX', message: { text: 'with fix' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'd.py' }, region: { startLine: 1 } } }],
          fixes: [{ artifactChanges: [{ artifactLocation: { uri: 'd.py' }, replacements: [{ deletedRegion: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 }, insertedContent: { text: 'bar' } }] }] }] },
      ],
    }],
  });
  it('flattens one entry per run with levels, rules, bases, fixes and revision', () => {
    const [run] = parseSarif(SARIF, 'fallback');
    expect(run).toMatchObject({ tool: 'Ruff', revisionId: 'abc123' });
    const f = run.findings;
    expect(f).toHaveLength(5);
    expect(f[0]).toMatchObject({ ruleId: 'F401', level: 'warning', file: 'file:///repo/a.py', line: 3, column: 1, endLine: 4, helpUri: 'https://docs.astral.sh/ruff/rules/F401' });
    expect(f[1]).toMatchObject({ ruleId: 'F401', level: 'error', file: 'file:///x/b.py' });
    expect(f[2].level).toBe('note');
    expect(f[3].level).toBe('warning');
    expect(f[4].edits).toEqual([{ startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, text: 'bar' }]);
  });
  it('uses the fallback tool name and throws on non-SARIF', () => {
    expect(parseSarif('{"runs":[{"results":[]}]}', 'fb')[0].tool).toBe('fb');
    expect(() => parseSarif('nope', 'x')).toThrow(AnalyzerParseError);
    expect(() => parseSarif('{"a":1}', 'x')).toThrow(AnalyzerParseError);
    expect(parseSarif('', 'x')).toEqual([]);
  });
  it('parseAnalyzerOutput sarif flattens runs', () => {
    expect(parseAnalyzerOutput('sarif', SARIF, 'ruff')).toHaveLength(5);
  });
});
