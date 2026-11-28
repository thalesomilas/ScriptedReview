// v1.4 spec check (DD-49): merging findings on Run Again (replace) and Import SARIF (add).
// Black-box: written from the doc comment of mergeFindings in core/analysis.ts.
import { describe, it, expect } from 'vitest';
import { mergeFindings } from '../../src/core/analysis';
import type { AnalysisRun, AnalysisState, Finding, FindingInput } from '../../src/core/types';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const AT = '2026-11-22T10:00:00.000Z';

function input(file: string, line: number, message = 'msg'): FindingInput {
  return {
    fingerprint: `ruff|F401|${file}|${line}|${message}`,
    tool: 'ruff',
    source: 'local',
    ruleId: 'F401',
    level: 'warning',
    message,
    anchor: { file, line },
  };
}

function judged(id: string, fp: FindingInput, verdict: Finding['verdict']): Finding {
  return { ...fp, id, verdict, thread: [], rejectReason: verdict === 'rejected' ? 'nit' : undefined };
}

const run = (tool: string): AnalysisRun => ({ tool, source: 'local', status: 'ok', reported: 1, kept: 1, at: AT });

describe('mergeFindings replace (Run Again, DD-49)', () => {
  it('a fresh merge numbers the findings from sa:1 and marks them pending', () => {
    const out = mergeFindings(undefined, [run('ruff')], [input('src/a.py', 1), input('src/a.py', 2)], 'replace', HEAD);
    expect(out.headSha).toBe(HEAD);
    expect(out.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
    expect(out.findings.every((f) => f.verdict === 'pending' && f.thread.length === 0)).toBe(true);
    expect(out.seq).toBe(2);
    expect(out.runs).toHaveLength(1);
  });

  it('keeps id, verdict and thread of a finding reported again', () => {
    const fa = input('src/a.py', 1);
    const prev: AnalysisState = {
      headSha: HEAD,
      seq: 1,
      runs: [run('ruff')],
      findings: [{ ...judged('sa:1', fa, 'accepted'), thread: [{ author: 'human', body: 'why?', at: AT }] }],
    };
    const out = mergeFindings(prev, [run('ruff')], [fa], 'replace', HEAD);
    const f = out.findings.find((x) => x.fingerprint === fa.fingerprint);
    expect(f).toMatchObject({ id: 'sa:1', verdict: 'accepted' });
    expect(f?.thread).toEqual([{ author: 'human', body: 'why?', at: AT }]);
  });

  it('removes a pending finding that is no longer reported', () => {
    const prev: AnalysisState = { headSha: HEAD, seq: 1, runs: [], findings: [judged('sa:1', input('src/a.py', 1), 'pending')] };
    const out = mergeFindings(prev, [], [], 'replace', HEAD);
    expect(out.findings).toEqual([]);
  });

  it('keeps a judged finding that is no longer reported, marked gone', () => {
    const prev: AnalysisState = { headSha: HEAD, seq: 1, runs: [], findings: [judged('sa:1', input('src/a.py', 1), 'rejected')] };
    const out = mergeFindings(prev, [], [], 'replace', HEAD);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toMatchObject({ id: 'sa:1', verdict: 'rejected', gone: true });
  });

  it('clears gone when a judged finding is reported again', () => {
    const fa = input('src/a.py', 1);
    const prev: AnalysisState = { headSha: HEAD, seq: 1, runs: [], findings: [{ ...judged('sa:1', fa, 'rejected'), gone: true }] };
    const out = mergeFindings(prev, [], [fa], 'replace', HEAD);
    expect(out.findings[0].gone).toBeFalsy();
  });

  it('never reuses an id: new findings continue after the highest number used', () => {
    const prev: AnalysisState = { headSha: HEAD, seq: 5, runs: [], findings: [judged('sa:1', input('src/a.py', 1), 'pending')] };
    const out = mergeFindings(prev, [], [input('src/z.py', 9)], 'replace', HEAD);
    expect(out.findings.map((f) => f.id)).toEqual(['sa:6']);
    expect(out.seq).toBe(6);
  });

  it('replaces the runs', () => {
    const prev: AnalysisState = { headSha: HEAD, seq: 0, runs: [run('ruff'), run('eslint')], findings: [] };
    const out = mergeFindings(prev, [run('clippy')], [], 'replace', HEAD);
    expect(out.runs.map((r) => r.tool)).toEqual(['clippy']);
  });

  it('a different head starts empty: the old findings and their verdicts are not carried over', () => {
    const fa = input('src/a.py', 1);
    const prev: AnalysisState = { headSha: OTHER_HEAD, seq: 4, runs: [run('ruff')], findings: [judged('sa:1', fa, 'accepted')] };
    const out = mergeFindings(prev, [run('ruff')], [fa], 'replace', HEAD);
    expect(out.headSha).toBe(HEAD);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0].verdict).toBe('pending');
    expect(out.findings[0].thread).toEqual([]);
  });
});

describe('mergeFindings add (Import SARIF, DD-49)', () => {
  it('appends only new fingerprints and leaves known ones as they are', () => {
    const fa = input('src/a.py', 1);
    const prev: AnalysisState = { headSha: HEAD, seq: 1, runs: [run('ruff')], findings: [judged('sa:1', fa, 'accepted')] };
    const out = mergeFindings(prev, [run('semgrep')], [fa, input('src/b.py', 3)], 'add', HEAD);
    expect(out.findings).toHaveLength(2);
    expect(out.findings.find((f) => f.id === 'sa:1')).toMatchObject({ verdict: 'accepted' });
    expect(out.findings.find((f) => f.id === 'sa:2')).toMatchObject({ verdict: 'pending', anchor: { file: 'src/b.py', line: 3 } });
  });

  it('never removes a finding that is not in the imported file', () => {
    const prev: AnalysisState = { headSha: HEAD, seq: 1, runs: [], findings: [judged('sa:1', input('src/a.py', 1), 'pending')] };
    const out = mergeFindings(prev, [], [], 'add', HEAD);
    expect(out.findings.map((f) => f.id)).toEqual(['sa:1']);
  });

  it('appends the runs', () => {
    const prev: AnalysisState = { headSha: HEAD, seq: 0, runs: [run('ruff')], findings: [] };
    const out = mergeFindings(prev, [run('GitHub code scanning')], [], 'add', HEAD);
    expect(out.runs.map((r) => r.tool)).toEqual(['ruff', 'GitHub code scanning']);
  });
});
