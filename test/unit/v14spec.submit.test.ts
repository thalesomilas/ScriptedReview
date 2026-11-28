// v1.4 spec check (DD-52, DD-38): analyzer findings in the review payload and the suggested outcome.
// Black-box: written from docs/dd.md DD-52. Findings are plain objects shaped like core/types.ts Finding.
import { describe, it, expect } from 'vitest';
import { buildReviewPayload } from '../../src/core/submit';
import { suggestOutcome } from '../../src/core/outcome';
import type { Finding, PrInfo, ReviewRecord, Step, Tour } from '../../src/core/types';

const NOW = '2026-11-22T10:00:00.000Z';
const ALL_IN_DIFF = () => true;

function finding(id: string, over: Partial<Finding> = {}): Finding {
  return {
    id,
    fingerprint: `${id}-fp`,
    tool: 'ruff',
    source: 'local',
    ruleId: 'F401',
    level: 'warning',
    message: "'os' imported but unused",
    anchor: { file: 'app/main.py', line: 3 },
    helpUri: 'https://docs.astral.sh/ruff/rules/unused-import',
    verdict: 'accepted',
    thread: [],
    ...over,
  };
}

function pr(): PrInfo {
  return {
    id: 'github#42',
    spec: { host: 'github', number: 42, url: 'https://github.com/o/r/pull/42' } as PrInfo['spec'],
    repoRoot: '/repo',
    baseSha: 'b'.repeat(40),
    headSha: 'h'.repeat(40),
    title: 'Add cache',
    commits: [],
    files: [],
    loadedAt: NOW,
  };
}

function record(findings?: Finding[], steps: Step[] = []): ReviewRecord {
  const tour: Tour = {
    id: 't1', prId: 'github#42', title: 'Add cache',
    setting: { domain: 'Cache', existingDesign: 'None.', designChange: 'Adds a cache.' },
    mode: 'quick', sections: [], steps, createdAt: NOW,
  };
  const rec: ReviewRecord = {
    v: 4, recordId: 'r1', createdAt: NOW, updatedAt: NOW, status: 'open', pr: pr(), tour, notes: [],
  };
  if (findings) rec.analysis = { headSha: 'h'.repeat(40), seq: findings.length, runs: [], findings };
  return rec;
}

describe('buildReviewPayload with findings (DD-52)', () => {
  it('posts only accepted and modified findings that are not gone and not posted yet', () => {
    const rec = record([
      finding('sa:1', { verdict: 'accepted' }),
      finding('sa:2', { verdict: 'modified', editedBody: 'Edited text', anchor: { file: 'app/main.py', line: 5 } }),
      finding('sa:3', { verdict: 'rejected', rejectReason: 'false-positive', anchor: { file: 'app/main.py', line: 6 } }),
      finding('sa:4', { verdict: 'pending', anchor: { file: 'app/main.py', line: 7 } }),
      finding('sa:5', { verdict: 'skipped', anchor: { file: 'app/main.py', line: 8 } }),
      finding('sa:6', { verdict: 'accepted', gone: true, anchor: { file: 'app/main.py', line: 9 } }),
      finding('sa:7', { verdict: 'accepted', posted: { commentId: 1, url: 'https://x' }, anchor: { file: 'app/main.py', line: 10 } }),
    ]);
    const p = buildReviewPayload(rec, { event: 'COMMENT', lineInDiff: ALL_IN_DIFF });
    expect(p.items.map((i) => i.id)).toEqual(['sa:1', 'sa:2']);
    expect(p.comments).toHaveLength(2);
    expect(p.comments.every((c) => c.path === 'app/main.py' && c.side === 'RIGHT')).toBe(true);
  });

  it('the comment body names the tool, the rule, the level and the rule link', () => {
    const p = buildReviewPayload(record([finding('sa:1')]), { event: 'COMMENT', lineInDiff: ALL_IN_DIFF });
    const body = p.comments[0].body;
    expect(body).toContain('ruff');
    expect(body).toContain('F401');
    expect(body).toContain('warning');
    expect(body).toContain('https://docs.astral.sh/ruff/rules/unused-import');
  });

  it('a modified finding is posted with the reviewer text', () => {
    const p = buildReviewPayload(record([finding('sa:2', { verdict: 'modified', editedBody: 'Edited text' })]), {
      event: 'COMMENT', lineInDiff: ALL_IN_DIFF,
    });
    expect(p.comments[0].body).toContain('Edited text');
  });

  it('a finding with a suggestion gets a suggestion block', () => {
    const p = buildReviewPayload(record([finding('sa:1', { suggestion: 'import sys' })]), { event: 'COMMENT', lineInDiff: ALL_IN_DIFF });
    expect(p.comments[0].body).toContain('```suggestion\nimport sys\n```');
  });

  it('counts findings and skipped findings', () => {
    const p = buildReviewPayload(record([
      finding('sa:1', { verdict: 'accepted' }),
      finding('sa:2', { verdict: 'rejected', rejectReason: 'nit', anchor: { file: 'app/main.py', line: 6 } }),
    ]), { event: 'COMMENT', lineInDiff: ALL_IN_DIFF });
    expect(p.counts.findings).toBe(1);
    expect(typeof p.counts.skippedFindings).toBe('number');
  });

  it('with no analyzer findings the body and comments equal the record without analysis', () => {
    const steps: Step[] = [{
      id: 's1', sectionIndex: 0, kind: 'issue', title: 'Null check', body: 'Null here.', anchor: { file: 'app/main.py', line: 3 },
      severity: 'major', confidence: 'high', category: 'bug', verdict: 'accepted', thread: [], visited: true,
    } as Step];
    const without = buildReviewPayload(record(undefined, steps), { event: 'COMMENT', lineInDiff: ALL_IN_DIFF });
    const empty = buildReviewPayload(record([], steps), { event: 'COMMENT', lineInDiff: ALL_IN_DIFF });
    expect(empty.body).toBe(without.body);
    expect(empty.comments).toEqual(without.comments);
    expect(empty.items).toEqual(without.items);
  });
});

describe('suggestOutcome with findings (DD-52, DD-38)', () => {
  const asRec = (findings: Finding[]) =>
    ({ notes: [], analysis: { headSha: 'h'.repeat(40), seq: findings.length, runs: [], findings } }) as unknown as Parameters<typeof suggestOutcome>[0];

  it('an accepted error-level finding suggests REQUEST_CHANGES', () => {
    const rec = asRec([finding('sa:1', { level: 'error', verdict: 'accepted' })]);
    expect(suggestOutcome(rec, new Set(['sa:1']))).toBe('REQUEST_CHANGES');
  });

  it('an accepted warning-only finding does not suggest REQUEST_CHANGES', () => {
    const rec = asRec([finding('sa:1', { level: 'warning', verdict: 'accepted' })]);
    expect(suggestOutcome(rec, new Set(['sa:1']))).not.toBe('REQUEST_CHANGES');
  });
});
