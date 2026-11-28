import { describe, expect, it } from 'vitest';
import { Session } from '../../src/core/session';
import type { AnalysisRun, FindingInput, PrInfo, SessionChange, TourInput } from '../../src/core/types';

const PR: PrInfo = {
  id: 'p#1', spec: { host: 'github', number: 1 } as PrInfo['spec'], repoRoot: '/repo', baseSha: 'b'.repeat(40), headSha: 'h'.repeat(40),
  commits: [], files: [{ path: 'a.py', status: 'modified', additions: 1, deletions: 0, binary: false }], loadedAt: '2026-01-01T00:00:00Z',
};
const run: AnalysisRun = { tool: 'ruff', source: 'local', status: 'ok', reported: 2, kept: 2, at: '2026-01-01T00:00:00Z' };
const fi = (line: number, over: Partial<FindingInput> = {}): FindingInput => ({
  fingerprint: `ruff|F401|a.py|${line}|m`, tool: 'ruff', source: 'local', ruleId: 'F401', level: 'warning', message: 'm', anchor: { file: 'a.py', line, side: 'head' }, ...over,
});
const TOUR: TourInput = {
  title: 't', mode: 'quick', setting: { domain: 'd', existingDesign: 'e', designChange: 'c' },
  sections: [{ title: 's', steps: [{ kind: 'issue', title: 'bug', body: 'b', anchor: { file: 'a.py', line: 1 } } as never] }],
};

function setup(): { s: Session; changes: SessionChange[] } {
  const s = new Session({ now: () => new Date('2026-01-01T00:00:00Z') });
  const changes: SessionChange[] = [];
  s.onDidChange((c) => changes.push(c));
  s.setPr(PR);
  s.setAnalysis([run], [fi(1), fi(2)], 'replace');
  changes.length = 0;
  return { s, changes };
}

describe('Session analysis', () => {
  it('needs an open PR; sets headSha, creates the review and emits analysis', () => {
    const s = new Session();
    s.setAnalysis([run], [fi(1)], 'replace');
    expect(s.analysis).toBeUndefined();
    const t = setup();
    expect(t.s.analysis).toMatchObject({ headSha: PR.headSha, seq: 2 });
    expect(t.s.findings.map((f) => f.id)).toEqual(['sa:1', 'sa:2']);
    expect(t.s.hasReview).toBe(true);
    t.s.setAnalysis([], [fi(3)], 'add');
    expect(t.changes).toContainEqual({ kind: 'analysis' });
    expect(t.s.getFinding('sa:3')?.verdict).toBe('pending');
  });

  it('a finding verdict queues no event, no delta and emits finding', () => {
    const { s, changes } = setup();
    s.setVerdict('sa:1', 'accepted');
    expect(s.getFinding('sa:1')?.verdict).toBe('accepted');
    expect(changes).toEqual([{ kind: 'finding', id: 'sa:1' }]);
    expect(s.pendingEventCount).toBe(0);
    s.setVerdict('sa:1', 'rejected', 'falsePositive' as never);
    expect(s.getFinding('sa:1')).toMatchObject({ verdict: 'rejected', rejectReason: 'falsePositive' });
    s.setVerdict('sa:1', 'skipped');
    expect(s.getFinding('sa:1')?.rejectReason).toBeUndefined();
    s.setVerdict('sa:9', 'accepted'); // unknown: ignored
  });

  it('modify sets editedBody and verdict; a later verdict clears it', () => {
    const { s } = setup();
    s.modify('sa:2', '  my text ');
    expect(s.getFinding('sa:2')).toMatchObject({ verdict: 'modified', editedBody: 'my text' });
    s.modify('sa:2', '   ');
    expect(s.getFinding('sa:2')?.editedBody).toBe('my text');
    s.setVerdict('sa:2', 'accepted');
    expect(s.getFinding('sa:2')?.editedBody).toBeUndefined();
  });

  it('ask queues a question event, reply adds an llm message', async () => {
    const { s } = setup();
    s.ask('sa:1', 'why?');
    expect(s.pendingEventCount).toBe(1);
    expect(s.getFinding('sa:1')?.thread).toHaveLength(1);
    expect(s.reply('sa:1', 'because')).toBe(true);
    expect(s.reply('sa:9', 'x')).toBe(false);
    expect(s.getFinding('sa:1')?.thread.map((m) => m.author)).toEqual(['human', 'llm']);
    const r = await s.awaitHuman(0);
    expect(r.events).toMatchObject([{ type: 'question', stepId: 'sa:1', text: 'why?' }]);
    expect(r.verdicts).toEqual([]);
  });

  it('findings do not count in openCount, complete or progress', async () => {
    const { s } = setup();
    s.startTour(TOUR);
    expect(s.openCount).toBe(1);
    s.setVerdict('s1', 'accepted');
    expect(s.openCount).toBe(0);
    const r = await s.awaitHuman(0);
    expect(r.progress).toMatchObject({ judged: 1, total: 1 });
    expect(r.verdicts.map((v) => v.stepId)).toEqual(['s1']);
  });

  it('setFindingVerdicts is bulk, ignores unknown ids and emits analysis once', () => {
    const { s, changes } = setup();
    s.setFindingVerdicts(['sa:1', 'sa:2', 'sa:7'], 'accepted');
    expect(s.findings.map((f) => f.verdict)).toEqual(['accepted', 'accepted']);
    expect(changes).toEqual([{ kind: 'analysis' }]);
  });

  it('setPosted accepts finding ids', () => {
    const { s } = setup();
    s.setPosted('sa:1', { commentId: 5, url: 'https://gh/5' });
    expect(s.getFinding('sa:1')?.posted).toEqual({ commentId: 5, url: 'https://gh/5' });
  });

  it('clearAnalysis removes everything; the same PR and head keeps it; another head resets', () => {
    const { s } = setup();
    s.setPr({ ...PR });
    expect(s.findings).toHaveLength(2);
    s.setPr({ ...PR, headSha: 'x'.repeat(40) });
    expect(s.analysis).toBeUndefined();
    s.setAnalysis([run], [fi(1)], 'replace');
    s.clearAnalysis();
    expect(s.analysis).toBeUndefined();
  });

  it('round-trips through toJSON/restore and toRecord/loadRecord', () => {
    const { s } = setup();
    s.setVerdict('sa:1', 'accepted');
    s.ask('sa:2', 'hm');
    const copy = new Session();
    copy.restore(JSON.parse(JSON.stringify(s.toJSON())));
    expect(copy.analysis).toEqual(s.analysis);
    expect(copy.hasReview).toBe(true);
    const rec = s.toRecord();
    expect(rec.analysis?.findings).toHaveLength(2);
    const loaded = new Session();
    loaded.loadRecord(JSON.parse(JSON.stringify(rec)), 'resume');
    expect(loaded.analysis).toEqual(s.analysis);
    loaded.setAnalysis([], [fi(8)], 'add');
    expect(loaded.getFinding('sa:3')).toBeDefined();
  });

  it('a record without analysis loads clean and clears the old analysis', () => {
    const { s } = setup();
    const other = new Session();
    other.setPr(PR);
    other.startTour(TOUR);
    s.loadRecord(other.toRecord(), 'resume');
    expect(s.analysis).toBeUndefined();
    expect(s.toRecord().analysis).toBeUndefined();
  });

  it('a run with no findings still creates the review', () => {
    const s = new Session();
    s.setPr(PR);
    s.setAnalysis([{ ...run, status: 'skipped', kept: 0 }], [], 'replace');
    expect(s.hasReview).toBe(true);
    expect(s.toRecord().analysis?.runs).toHaveLength(1);
  });
});
