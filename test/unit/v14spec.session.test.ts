// v1.4 spec check (DD-49): findings in the Session. Black-box: written from docs/dd.md DD-49 and the ISession comments.
import { describe, it, expect } from 'vitest';
import { Session } from '../../src/core/session';
import { isReviewRecord, restoreRecord } from '../../src/core/record';
import type { AnalysisRun, FindingInput, SessionChange } from '../../src/core/types';
import { fakePr, issue, section, tourInput } from './helpers/fixtures';

const NOW = new Date('2026-11-22T10:00:00.000Z');
const HEAD = 'h'.repeat(40);

function fresh(): { s: Session; seen: SessionChange[] } {
  const s = new Session({ now: () => NOW });
  const seen: SessionChange[] = [];
  s.onDidChange((c) => seen.push(c));
  return { s, seen };
}

const pr = (over: Parameters<typeof fakePr>[0] = {}) => fakePr({ id: 'github#42', repoRoot: '/repo', ...over });

function finding(file: string, line: number, message = 'unused import'): FindingInput {
  return {
    fingerprint: `ruff|F401|${file}|${line}|${message}`,
    tool: 'ruff',
    source: 'local',
    ruleId: 'F401',
    level: 'warning',
    message,
    anchor: { file, line },
    helpUri: 'https://docs.astral.sh/ruff/rules/unused-import',
  };
}

const run: AnalysisRun = { tool: 'ruff', source: 'local', status: 'ok', reported: 2, kept: 2, at: NOW.toISOString() };

/** A session with a PR, a one-issue walk and two findings. */
function withFindings(): { s: Session; seen: SessionChange[] } {
  const f = fresh();
  f.s.setPr(pr({ headSha: HEAD }));
  f.s.startTour(tourInput([section('Parser', [issue(3)])]));
  f.s.setAnalysis([run], [finding('a.ts', 3), finding('a.ts', 4, 'other')], 'replace');
  return f;
}

describe('setAnalysis (DD-49)', () => {
  it('needs an open PR: without one nothing is stored', () => {
    const { s } = fresh();
    s.setAnalysis([run], [finding('a.ts', 3)], 'replace');
    expect(s.findings).toEqual([]);
  });

  it('stores findings with sa: ids, pending verdicts and the PR head', () => {
    const { s } = withFindings();
    expect(s.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
    expect(s.getFinding('sa:1')).toMatchObject({ verdict: 'pending', anchor: { file: 'a.ts', line: 3 } });
    expect(s.analysis?.headSha).toBe(HEAD);
  });

  it('creates the review when a finding or a run is stored', () => {
    const { s, seen } = fresh();
    s.setPr(pr({ headSha: HEAD }));
    expect(s.hasReview).toBe(false);
    s.setAnalysis([run], [finding('a.ts', 3)], 'replace');
    expect(s.hasReview).toBe(true);
    expect(seen.some((c) => c.kind === 'analysis')).toBe(true);
  });
});

describe('verdicts and asks on findings (DD-49)', () => {
  it('setVerdict on a finding changes only that finding: no verdict delta, no event, openCount and complete unchanged', async () => {
    const { s } = withFindings();
    const openBefore = s.openCount;
    const completeBefore = s.complete;
    s.setVerdict('sa:1', 'accepted');
    expect(s.getFinding('sa:1')?.verdict).toBe('accepted');
    expect(s.openCount).toBe(openBefore);
    expect(s.complete).toBe(completeBefore);
    const r = await s.awaitHuman(0);
    expect(r.verdicts).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it('a rejected finding keeps the reject reason', () => {
    const { s } = withFindings();
    s.setVerdict('sa:2', 'rejected', 'false-positive');
    expect(s.getFinding('sa:2')).toMatchObject({ verdict: 'rejected', rejectReason: 'false-positive' });
  });

  it('modify on a finding sets modified and editedBody', () => {
    const { s } = withFindings();
    s.modify('sa:1', 'Drop the import.');
    expect(s.getFinding('sa:1')).toMatchObject({ verdict: 'modified', editedBody: 'Drop the import.' });
  });

  it('ask on a finding queues a question event with stepId sa:n', async () => {
    const { s } = withFindings();
    s.ask('sa:1', 'Is this used by the test runner?');
    const r = await s.awaitHuman(0);
    expect(r.event).toBe('events');
    expect(r.events).toContainEqual(expect.objectContaining({ type: 'question', stepId: 'sa:1', text: 'Is this used by the test runner?' }));
  });

  it('reply on a finding adds an llm message to its thread and returns true', () => {
    const { s } = withFindings();
    expect(s.reply('sa:1', 'The import is unused in this file.')).toBe(true);
    expect(s.getFinding('sa:1')?.thread.at(-1)).toMatchObject({ author: 'llm', body: 'The import is unused in this file.' });
  });

  it('setFindingVerdicts changes many findings at once, ignores unknown ids and emits analysis once', () => {
    const { s, seen } = withFindings();
    const before = seen.length;
    const analysisBefore = seen.filter((c) => c.kind === 'analysis').length;
    s.setFindingVerdicts(['sa:1', 'sa:2', 'sa:99'], 'rejected', 'nit');
    expect(s.getFinding('sa:1')).toMatchObject({ verdict: 'rejected', rejectReason: 'nit' });
    expect(s.getFinding('sa:2')).toMatchObject({ verdict: 'rejected', rejectReason: 'nit' });
    expect(seen.filter((c) => c.kind === 'analysis').length - analysisBefore).toBe(1);
    expect(seen.length).toBeGreaterThan(before);
  });

  it('clearAnalysis removes every finding and run', () => {
    const { s } = withFindings();
    s.clearAnalysis();
    expect(s.findings).toEqual([]);
    expect(s.analysis?.runs ?? []).toEqual([]);
  });
});

describe('record and persistence of findings (DD-49)', () => {
  it('toRecord keeps the analysis and restoreRecord / isReviewRecord accept it', () => {
    const { s } = withFindings();
    s.setVerdict('sa:1', 'accepted');
    const rec = s.toRecord(NOW);
    expect(rec.analysis?.findings).toHaveLength(2);
    const json = JSON.parse(JSON.stringify(rec));
    expect(isReviewRecord(json)).toBe(true);
    const back = restoreRecord(json, '/repo');
    expect(back?.analysis?.findings.map((f) => [f.id, f.verdict])).toEqual([['sa:1', 'accepted'], ['sa:2', 'pending']]);
  });

  it('toJSON and restore keep the analysis', () => {
    const { s } = withFindings();
    s.setVerdict('sa:2', 'skipped');
    const other = new Session({ now: () => NOW });
    other.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(other.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
    expect(other.getFinding('sa:2')?.verdict).toBe('skipped');
  });

  it('setPr with the same PR id and head keeps the findings', () => {
    const { s } = withFindings();
    s.setPr(pr({ headSha: HEAD }));
    expect(s.findings).toHaveLength(2);
  });

  it('setPr with the same PR id and another head clears the findings', () => {
    const { s } = withFindings();
    s.setPr(pr({ headSha: 'c'.repeat(40) }));
    expect(s.findings).toEqual([]);
  });
});
