// v1.4 spec check (DD-47, DD-49): analyzer output parsers on recorded tool outputs. Black-box: written from the
// design text and the doc comments in core/analysisParse.ts, not from the implementation.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AnalyzerParseError, parseAnalyzerOutput, parseSarif } from '../../src/core/analysisParse';
import { toRepoPath } from '../../src/core/analysis';
import type { AnalyzerFormat } from '../../src/core/types';

const fixture = (name: string): string => fs.readFileSync(path.join(__dirname, 'fixtures', 'analysis', name), 'utf8');

const RUFF_REV = '1111111111111111111111111111111111111111';

describe('SARIF parser (DD-46, DD-47)', () => {
  it('flattens one entry per run with the driver name and the provenance revision', () => {
    const runs = parseSarif(fixture('ruff.sarif'), 'fallback');
    expect(runs).toHaveLength(1);
    expect(runs[0].tool).toBe('ruff');
    expect(runs[0].revisionId).toBe(RUFF_REV);
    expect(runs[0].findings).toHaveLength(3);
  });

  it('maps levels: result level first, then the rule default, then warning', () => {
    const [{ findings }] = parseSarif(fixture('ruff.sarif'), 'fallback');
    const byRule = new Map(findings.map((f) => [f.ruleId, f]));
    expect(byRule.get('F401')?.level).toBe('error'); // explicit result level
    expect(byRule.get('E501')?.level).toBe('warning'); // no result level: rule defaultConfiguration
    expect(byRule.get('I001')?.level).toBe('warning');
  });

  it('keeps the rule link as helpUri and the region start line', () => {
    const [{ findings }] = parseSarif(fixture('ruff.sarif'), 'fallback');
    const f401 = findings.find((f) => f.ruleId === 'F401');
    expect(f401).toMatchObject({
      file: 'app/main.py',
      line: 3,
      column: 8,
      helpUri: 'https://docs.astral.sh/ruff/rules/unused-import',
      message: '`os` imported but unused',
    });
  });

  it('turns a fix with a replacement into edits for the same file', () => {
    const [{ findings }] = parseSarif(fixture('ruff.sarif'), 'fallback');
    const e501 = findings.find((f) => f.ruleId === 'E501');
    expect(e501?.edits).toEqual([
      expect.objectContaining({ startLine: 42, startColumn: 89, endLine: 42, endColumn: 89, text: '\n    ' }),
    ]);
    expect(findings.find((f) => f.ruleId === 'F401')?.edits).toBeUndefined();
  });

  it('resolves ruleIndex into the driver rules and reads absolute file:/// URIs with %20 decoded', () => {
    const [{ tool, findings }] = parseSarif(fixture('checkstyle.sarif'), 'checkstyle');
    expect(tool).toBe('Checkstyle');
    const lineLength = findings.find((f) => f.message.startsWith('Line is longer'));
    expect(lineLength).toMatchObject({ ruleId: 'LineLength', level: 'warning', line: 14 });
    expect(lineLength?.file).toMatch(/^(file:\/\/\/repo\/|\/repo\/)src\/main\/java\/app\/Main\.java$/);
    // The parser keeps the URI as printed; toRepoPath decodes it (DD-46).
    const star = findings.find((f) => f.ruleId === 'AvoidStarImport');
    expect(toRepoPath(star?.file ?? '', { repoRoot: '/repo' })).toBe('src/main/java/app/Util Tools.java');
  });

  it('skips a result without a region and keeps the others', () => {
    const [{ findings }] = parseSarif(fixture('checkstyle.sarif'), 'checkstyle');
    expect(findings).toHaveLength(2);
    expect(findings.some((f) => f.message.startsWith('File-level'))).toBe(false);
  });

  it('reads a PMD result without level from the rule default and skips a result without region', () => {
    const [{ tool, findings }] = parseSarif(fixture('pmd.sarif'), 'pmd');
    expect(tool).toBe('PMD');
    expect(findings).toHaveLength(2);
    expect(findings.find((f) => f.ruleId === 'UnusedLocalVariable')?.level).toBe('error');
    expect(findings.find((f) => f.ruleId === 'EmptyCatchBlock')?.level).toBe('note');
    expect(findings.find((f) => f.ruleId === 'EmptyCatchBlock')?.helpUri).toMatch(/pmd_rules_java_errorprone/);
  });

  it('resolves a relative artifact uri against originalUriBaseIds (absolute path or file URI)', () => {
    const [{ findings }] = parseSarif(fixture('semgrep.sarif'), 'semgrep');
    expect(findings).toHaveLength(1);
    expect(['/repo/src/db.js', 'file:///repo/src/db.js']).toContain(findings[0].file);
    expect(findings[0]).toMatchObject({ line: 18, level: 'error' });
  });

  it('maps SARIF level none to note', () => {
    const text = JSON.stringify({
      version: '2.1.0',
      runs: [{ tool: { driver: { name: 'x', rules: [] } }, results: [
        { ruleId: 'R', level: 'none', message: { text: 'quiet' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a.py' }, region: { startLine: 1 } } }] },
      ] }],
    });
    expect(parseSarif(text, 'x')[0].findings[0].level).toBe('note');
  });

  it('throws AnalyzerParseError for text that is not SARIF', () => {
    expect(() => parseSarif('this is not sarif', 'ruff')).toThrow(AnalyzerParseError);
  });
});

describe('parseAnalyzerOutput: every format', () => {
  it('returns [] for empty or whitespace-only output in every format', () => {
    const formats: AnalyzerFormat[] = ['sarif', 'gcc', 'tsc', 'eslint-json', 'cargo-json', 'dart-json'];
    for (const f of formats) {
      expect(parseAnalyzerOutput(f, '', 'tool'), f).toEqual([]);
      expect(parseAnalyzerOutput(f, '  \n\t ', 'tool'), f).toEqual([]);
    }
  });

  it('sarif: uses the driver name for the tool when present', () => {
    const out = parseAnalyzerOutput('sarif', fixture('ruff.sarif'), 'ruff');
    expect(out).toHaveLength(3);
    expect(out.every((f) => f.tool === 'ruff')).toBe(true);
  });

  it('gcc: clang-tidy lines with rule in brackets, note lines dropped, Windows paths allowed', () => {
    const out = parseAnalyzerOutput('gcc', fixture('clang-tidy.txt'), 'clang-tidy');
    expect(out).toHaveLength(4);
    const nullptr = out.find((f) => f.ruleId === 'modernize-use-nullptr');
    expect(nullptr).toMatchObject({ file: '/repo/src/a.cpp', line: 12, column: 5, level: 'warning', message: 'use nullptr' });
    expect(out.some((f) => f.message.includes('expanded from here') || f.message.includes('consider initializing'))).toBe(false);
    const win = out.find((f) => f.file.startsWith('C:'));
    expect(win).toMatchObject({ file: 'C:\\repo\\src\\b.cc', line: 3, column: 1, level: 'error' });
  });

  it('gcc: cppcheck severities map to DD-49 (error → error, warning and portability → warning, style and performance → note)', () => {
    const out = parseAnalyzerOutput('gcc', fixture('cppcheck.txt'), 'cppcheck');
    expect(out).toHaveLength(4);
    const level = (rule: string) => out.find((f) => f.ruleId === rule)?.level;
    expect(level('nullPointer')).toBe('error');
    expect(level('AssignmentIntegerToAddress')).toBe('warning');
    expect(level('unreadVariable')).toBe('note');
    expect(level('passedByValue')).toBe('note');
  });

  it('tsc: file(line,col) error TSnnnn lines, rule is the TS code', () => {
    const out = parseAnalyzerOutput('tsc', fixture('tsc.txt'), 'tsc');
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({
      tool: 'tsc',
      ruleId: 'TS2322',
      level: 'error',
      file: 'src/a.ts',
      line: 12,
      column: 5,
      message: "Type 'string' is not assignable to type 'number'.",
    });
  });

  it('eslint-json: severity 2 is error, 1 is warning, a fatal message with null ruleId is kept', () => {
    const out = parseAnalyzerOutput('eslint-json', fixture('eslint.json'), 'eslint');
    expect(out).toHaveLength(3); // clean.js has no messages
    const unused = out.find((f) => f.ruleId === 'no-unused-vars');
    expect(unused).toMatchObject({ level: 'error', file: '/repo/src/app.js', line: 4, column: 7, endLine: 4 });
    expect(out.find((f) => f.ruleId === 'semi')?.level).toBe('warning');
    const fatal = out.find((f) => f.file === '/repo/src/broken.js');
    expect(fatal).toMatchObject({ level: 'error', line: 2 });
    expect(fatal?.ruleId).toBeUndefined();
  });

  it('eslint-json: fix ranges become edits only when the file content is given', () => {
    const without = parseAnalyzerOutput('eslint-json', fixture('eslint.json'), 'eslint');
    expect(without.find((f) => f.ruleId === 'semi')?.edits).toBeUndefined();
    const content = 'x'.repeat(200);
    const withContent = parseAnalyzerOutput('eslint-json', fixture('eslint.json'), 'eslint', {
      content: (file) => (file === '/repo/src/app.js' ? content : undefined),
    });
    const semi = withContent.find((f) => f.ruleId === 'semi');
    expect(semi?.edits).toHaveLength(1);
    expect(semi?.edits?.[0]).toMatchObject({ text: ';' });
  });

  it('eslint-json: a bad entry is skipped and the others are kept', () => {
    const text = JSON.stringify([
      { filePath: '/repo/a.js', messages: [
        { ruleId: 'bad', severity: 2, message: 'no line', line: 'bad' },
        { ruleId: 'good', severity: 2, message: 'ok', line: 1, column: 1 },
      ] },
    ]);
    const out = parseAnalyzerOutput('eslint-json', text, 'eslint');
    expect(out.map((f) => f.ruleId)).toEqual(['good']);
  });

  it('eslint-json: garbage throws AnalyzerParseError', () => {
    expect(() => parseAnalyzerOutput('eslint-json', 'Oops: not json', 'eslint')).toThrow(AnalyzerParseError);
  });

  it('cargo-json: only compiler-message lines count; artifacts and build-finished are ignored', () => {
    const out = parseAnalyzerOutput('cargo-json', fixture('clippy.jsonl'), 'clippy');
    expect(out).toHaveLength(3);
    expect(out.every((f) => f.tool === 'clippy')).toBe(true);
  });

  it('cargo-json: clippy rule, level, help link, and a MachineApplicable replacement as an edit', () => {
    const out = parseAnalyzerOutput('cargo-json', fixture('clippy.jsonl'), 'clippy');
    const ret = out.find((f) => f.ruleId === 'clippy::needless_return');
    expect(ret).toMatchObject({
      level: 'warning',
      file: 'src/lib.rs',
      line: 7,
      column: 5,
      helpUri: 'https://rust-lang.github.io/rust-clippy/master/index.html#needless_return',
    });
    expect(ret?.edits?.[0]).toMatchObject({ startLine: 7, startColumn: 5, text: 'x' });
    const redundant = out.find((f) => f.ruleId === 'clippy::redundant_clone');
    expect(redundant?.edits).toBeUndefined();
    expect(out.find((f) => f.ruleId === 'E0425')?.level).toBe('error');
  });

  it('dart-json: severity WARNING and ERROR, rule = code, 1-based line and column', () => {
    const out = parseAnalyzerOutput('dart-json', fixture('dart.json'), 'dart');
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      tool: 'dart',
      ruleId: 'unused_import',
      level: 'warning',
      file: '/abs/lib/main.dart',
      line: 1,
      column: 8,
      message: "Unused import: 'dart:io'.",
      helpUri: 'https://dart.dev/diagnostics/unused_import',
    });
    expect(out[1]).toMatchObject({ ruleId: 'undefined_identifier', level: 'error', line: 5 });
  });

  it('dart-json and sarif: garbage throws AnalyzerParseError', () => {
    expect(() => parseAnalyzerOutput('dart-json', '{not json', 'dart')).toThrow(AnalyzerParseError);
    expect(() => parseAnalyzerOutput('sarif', '<html>500</html>', 'ruff')).toThrow(AnalyzerParseError);
  });

  it('a gcc line with a bad shape is ignored, not fatal', () => {
    const out = parseAnalyzerOutput('gcc', 'nonsense line\n/repo/a.c:1:1: warning: ok [r1]\n', 'x');
    expect(out.map((f) => f.ruleId)).toEqual(['r1']);
  });
});
