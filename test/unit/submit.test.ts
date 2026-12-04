// FR-62, DD-21: GitHub review payload built from a record, and remote URL parsing.
import { describe, it, expect } from 'vitest';
import { buildReviewPayload, parseRemoteSlug } from '../../src/core/submit';
import type { Note, PrInfo, ReviewRecord, Step, Tour } from '../../src/core/types';

const NOW = '2026-11-21T10:00:00.000Z';

function step(s: Partial<Step> & Pick<Step, 'id' | 'kind' | 'title' | 'verdict'>): Step {
  return { body: `${s.title} body`, sectionIndex: 0, thread: [], visited: true, ...s } as Step;
}

function note(id: string, anchor: Note['anchor'], body: string): Note {
  return { id, anchor, body, createdAt: NOW, thread: [] };
}

function record(steps: Step[], notes: Note[] = []): ReviewRecord {
  const pr: PrInfo = {
    id: 'github#42',
    spec: { host: 'github', number: 42, url: 'https://github.com/o/r/pull/42' },
    repoRoot: '/repo',
    baseSha: 'b'.repeat(40),
    headSha: 'h'.repeat(40),
    title: 'Add cache',
    commits: [],
    files: [],
    loadedAt: NOW,
  };
  const tour: Tour = {
    id: 't1',
    prId: 'github#42',
    title: 'Cache layer',
    setting: { domain: 'HTTP cache', existingDesign: 'Per-request map.', designChange: 'Adds a TTL cache.' },
    mode: 'full',
    sections: [{ title: 'Core', stepIds: steps.map((s) => s.id) }],
    steps,
    createdAt: NOW,
  };
  return { v: 4, status: 'open', recordId: 'r1', createdAt: NOW, updatedAt: NOW, pr, tour, notes };
}

// Lines of the diff: head and base sides, per file.
const DIFF = new Set([
  'src/a.ts|head|10', 'src/a.ts|head|12', 'src/a.ts|head|15', 'src/a.ts|head|20', 'src/a.ts|head|21',
  'src/a.ts|head|22', 'src/a.ts|head|30', 'src/a.ts|head|31', 'src/a.ts|head|32', 'src/a.ts|head|33',
  'src/a.ts|head|50', 'src/b.ts|head|50', 'src/a.ts|base|5', 'src/a.ts|base|7', 'src/a.ts|base|8', 'src/a.ts|base|9',
]);
const lineInDiff = (path: string, side: 'base' | 'head', line: number) => DIFF.has(`${path}|${side}|${line}`);

function fixture(): ReviewRecord {
  const steps: Step[] = [
    step({ id: 's1', kind: 'overview', title: 'Overview', body: 'Scenario', verdict: 'pending' }),
    step({ id: 's2', kind: 'context', title: 'Context', verdict: 'pending', anchor: { file: 'src/a.ts', line: 12 } }),
    step({
      id: 's3', kind: 'issue', title: 'Cache never expires', body: 'The map grows forever.', verdict: 'accepted',
      anchor: { file: 'src/a.ts', line: 10 }, severity: 'major', category: 'bug',
      why: 'Memory grows with traffic.', verify: 'Run the load test.', suggestion: 'const ttl = 60;',
    }),
    step({
      id: 's4', kind: 'issue', title: 'Race in put', body: 'Original text.', verdict: 'modified',
      editedBody: 'Reviewer wording of the race.', anchor: { file: 'src/a.ts', line: 20, endLine: 22 },
      severity: 'minor', category: 'design',
    }),
    step({ id: 's5', kind: 'issue', title: 'Rejected idea', verdict: 'rejected', rejectReason: 'nit', anchor: { file: 'src/a.ts', line: 30 } }),
    step({ id: 's6', kind: 'issue', title: 'Skipped idea', verdict: 'skipped', anchor: { file: 'src/a.ts', line: 31 } }),
    step({ id: 's7', kind: 'issue', title: 'Pending idea', verdict: 'pending', anchor: { file: 'src/a.ts', line: 32 } }),
    step({ id: 's8', kind: 'issue', title: 'Withdrawn idea', verdict: 'withdrawn', anchor: { file: 'src/a.ts', line: 33 } }),
    step({ id: 's9', kind: 'question', title: 'Why a map?', verdict: 'pending', anchor: { file: 'src/a.ts', line: 12 }, question: { text: 'Why a map?' } }),
    step({
      id: 's10', kind: 'issue', title: 'Base side problem', verdict: 'accepted',
      anchor: { file: 'src/a.ts', line: 5, side: 'base' }, severity: 'nit', category: 'readability',
    }),
    step({ id: 's11', kind: 'issue', title: 'Outside the diff', verdict: 'accepted', anchor: { file: 'src/a.ts', line: 40 } }),
    step({
      id: 's12', kind: 'issue', title: 'Range leaves the diff', verdict: 'accepted',
      anchor: { file: 'src/b.ts', line: 50, endLine: 60 }, severity: 'blocker', category: 'security',
    }),
    step({ id: 's13', kind: 'skim', title: 'Skim', verdict: 'pending', files: ['src/a.ts'] }),
  ];
  const notes: Note[] = [
    note('n1', { file: 'src/a.ts', line: 15 }, 'Please keep this in sync with the loader.'),
    note('n2', { file: 'src/a.ts', line: 7, endLine: 9, side: 'base' }, 'Old range still matters.\nMore detail here.'),
    note('n3', { file: 'src/a.ts', line: 99 }, 'A far away remark'),
  ];
  return record(steps, notes);
}

describe('parseRemoteSlug', () => {
  it('reads https URLs with and without .git, a trailing slash, or user info', () => {
    expect(parseRemoteSlug('https://github.com/octo/repo')).toEqual({ host: 'github', owner: 'octo', repo: 'repo' });
    expect(parseRemoteSlug('https://github.com/octo/repo.git')).toEqual({ host: 'github', owner: 'octo', repo: 'repo' });
    expect(parseRemoteSlug('https://user@github.com/octo/repo/')).toEqual({ host: 'github', owner: 'octo', repo: 'repo' });
  });

  it('reads scp-style and ssh URLs', () => {
    expect(parseRemoteSlug('git@github.com:octo/repo.git')).toEqual({ host: 'github', owner: 'octo', repo: 'repo' });
    expect(parseRemoteSlug('ssh://git@github.com/octo/repo.git')).toEqual({ host: 'github', owner: 'octo', repo: 'repo' });
  });

  it('matches the host case-insensitively and keeps owner and repo as written', () => {
    expect(parseRemoteSlug('https://GitHub.COM/Octo/Repo')).toEqual({ host: 'github', owner: 'Octo', repo: 'Repo' });
  });

  it('returns host other for a valid owner and repo on another host', () => {
    expect(parseRemoteSlug('https://gitlab.com/group/project')).toEqual({ host: 'other', owner: 'group', repo: 'project' });
    expect(parseRemoteSlug('git@git.example.com:team/app.git')).toEqual({ host: 'other', owner: 'team', repo: 'app' });
  });

  it('returns undefined for garbage and never throws', () => {
    for (const bad of ['', '   ', 'not a url', 'https://github.com/only-owner', 'https://github.com/a/b/c',
      'https://github.com/o/..', 'https://github.com/o/r with space', 'file:///tmp/x/y', '../local/path', 'C:/x/y']) {
      expect(parseRemoteSlug(bad), bad).toBeUndefined();
    }
    expect(() => parseRemoteSlug('https://[bad')).not.toThrow();
    expect(parseRemoteSlug('https://[bad')).toBeUndefined();
  });
});

describe('buildReviewPayload', () => {
  it('posts accepted and modified findings, using the reviewer text for modified ones', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const modified = p.comments.find((c) => c.line === 22);
    expect(modified).toBeDefined();
    expect(modified!.body).toContain('Reviewer wording of the race.');
    expect(modified!.body).not.toContain('Original text.');
  });

  it('formats the comment body with severity, category, why, verify and the suggestion', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const c = p.comments.find((x) => x.line === 10);
    expect(c).toEqual({
      path: 'src/a.ts',
      line: 10,
      side: 'RIGHT',
      body: [
        '**major · bug** — Cache never expires',
        'The map grows forever.',
        '',
        '**Why:** Memory grows with traffic.',
        '**Verify:** Run the load test.',
        '',
        '**Suggested change:**',
        '```',
        'const ttl = 60;',
        '```',
      ].join('\n'),
    });
  });

  it('does not post rejected, skipped, pending or withdrawn steps, nor questions or context', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const all = [...p.comments.map((c) => c.body), ...p.moved.map((m) => m.body)].join('\n');
    for (const title of ['Rejected idea', 'Skipped idea', 'Pending idea', 'Withdrawn idea', 'Why a map?', 'Skim']) {
      expect(all).not.toContain(title);
    }
    expect(all).not.toContain('Context body');
    expect(p.counts.skippedRejected).toBe(1);
    expect(p.counts.skippedOpen).toBe(2);
    expect(p.counts.questions).toBe(1);
  });

  it('posts every reviewer note as the note body only', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const n1 = p.comments.find((c) => c.body === 'Please keep this in sync with the loader.');
    expect(n1).toEqual({ path: 'src/a.ts', line: 15, side: 'RIGHT', body: 'Please keep this in sync with the loader.' });
    expect(p.counts.notes).toBe(3);
  });

  it('maps base-side anchors to LEFT', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const base = p.comments.find((c) => c.body.includes('Base side problem'));
    expect(base).toMatchObject({ path: 'src/a.ts', line: 5, side: 'LEFT' });
    expect(base).not.toHaveProperty('start_line');
  });

  it('places a multi-line range with start_line, start_side and the end line', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const range = p.comments.find((c) => c.line === 22);
    expect(range).toEqual(expect.objectContaining({ path: 'src/a.ts', start_line: 20, start_side: 'RIGHT', line: 22, side: 'RIGHT' }));
    const baseRange = p.comments.find((c) => c.line === 9);
    expect(baseRange).toEqual(expect.objectContaining({ start_line: 7, start_side: 'LEFT', line: 9, side: 'LEFT' }));
  });

  it('uses the single line when the end of a range is outside the diff', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    const single = p.comments.find((c) => c.path === 'src/b.ts');
    expect(single).toEqual(expect.objectContaining({ line: 50, side: 'RIGHT' }));
    expect(single).not.toHaveProperty('start_line');
  });

  it('moves a line outside the diff into moved and lists it in the review body', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    expect(p.moved).toContainEqual(expect.objectContaining({ title: 'Outside the diff', file: 'src/a.ts', line: 40 }));
    expect(p.comments.some((c) => c.line === 40)).toBe(false);
    expect(p.body).toContain('Comments outside the diff:');
    expect(p.body).toContain('- `src/a.ts:40` — Outside the diff');
    expect(p.body).toContain('- `src/a.ts:99` — A far away remark');
  });

  it('writes the summary paragraph and the design change', () => {
    const p = buildReviewPayload(fixture(), { event: 'REQUEST_CHANGES', lineInDiff });
    expect(p.event).toBe('REQUEST_CHANGES');
    expect(p.body.startsWith('ScriptedReview review of Cache layer: 5 findings, 3 notes.')).toBe(true);
    expect(p.body).toContain('Design change: Adds a TTL cache.');
  });

  it('keeps the counts consistent with the lists', () => {
    const p = buildReviewPayload(fixture(), { event: 'COMMENT', lineInDiff });
    expect(p.comments.length).toBe(p.counts.comments);
    expect(p.moved.length).toBe(p.counts.moved);
    expect(p.counts).toEqual({ comments: 6, moved: 2, skippedRejected: 1, skippedOpen: 2, questions: 1, notes: 3, findings: 0, skippedFindings: 0 });
    // every accepted or modified finding and every note ends up in exactly one of the two lists
    expect(p.comments.length + p.moved.length).toBe(5 + 3);
  });

  it('is deterministic for the same record', () => {
    const rec = fixture();
    expect(buildReviewPayload(rec, { event: 'COMMENT', lineInDiff })).toEqual(buildReviewPayload(rec, { event: 'COMMENT', lineInDiff }));
  });
});
