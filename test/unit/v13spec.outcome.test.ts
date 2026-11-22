// v1.3 spec check (DD-38): the suggested review outcome. Written from the design text. Pure, no network.
import { describe, it, expect } from 'vitest';
import { suggestOutcome } from '../../src/core/outcome';
import type { Note, Step, Tour } from '../../src/core/types';

function step(id: string, over: Partial<Step> = {}): Step {
  return {
    id,
    sectionIndex: 0,
    kind: 'issue',
    title: 'Null check missing',
    body: 'The parser can return null here.',
    anchor: { file: 'src/parse.ts', line: 10 },
    severity: 'major',
    confidence: 'high',
    category: 'bug',
    verdict: 'pending',
    thread: [],
    visited: true,
    ...over,
  };
}

function tour(steps: Step[]): Tour {
  return {
    id: 't1',
    prId: 'pr-42',
    title: 'Fix token refresh',
    setting: { domain: 'Auth', existingDesign: 'Tokens refresh lazily.', designChange: 'Refresh earlier.' },
    mode: 'quick',
    sections: [],
    steps,
    createdAt: '2026-11-22T10:00:00.000Z',
  };
}

const note = (id: string): Note => ({
  id,
  anchor: { file: 'src/parse.ts', line: 3 },
  body: 'Nice split.',
  createdAt: '2026-11-22T10:00:00.000Z',
  thread: [],
});

describe('suggestOutcome (DD-38)', () => {
  it('suggests REQUEST_CHANGES when an accepted blocker is going to be posted', () => {
    const rec = { tour: tour([step('s1', { severity: 'blocker', verdict: 'accepted' })]), notes: [] };
    expect(suggestOutcome(rec, new Set(['s1']))).toBe('REQUEST_CHANGES');
  });

  it('suggests REQUEST_CHANGES when a modified major finding is going to be posted', () => {
    const rec = { tour: tour([step('s1', { severity: 'major', verdict: 'modified', editedBody: 'Reworded.' })]), notes: [] };
    expect(suggestOutcome(rec, new Set(['s1']))).toBe('REQUEST_CHANGES');
  });

  it('suggests APPROVE when nothing is posted and no finding is open', () => {
    const rec = { tour: tour([step('s1', { verdict: 'rejected', rejectReason: 'false-positive' })]), notes: [] };
    expect(suggestOutcome(rec, new Set())).toBe('APPROVE');
  });

  it('suggests APPROVE for a review with no steps and no notes', () => {
    expect(suggestOutcome({ notes: [] }, new Set())).toBe('APPROVE');
  });

  it('suggests COMMENT when an open finding is still pending', () => {
    const rec = { tour: tour([step('s1', { severity: 'major', verdict: 'pending' })]), notes: [] };
    expect(suggestOutcome(rec, new Set())).toBe('COMMENT');
  });

  it('suggests COMMENT when only minor findings are going to be posted', () => {
    const rec = { tour: tour([step('s1', { severity: 'minor', verdict: 'accepted' })]), notes: [] };
    expect(suggestOutcome(rec, new Set(['s1']))).toBe('COMMENT');
  });

  it('suggests COMMENT for standalone comments (posted notes) with no findings', () => {
    expect(suggestOutcome({ notes: [note('n1')] }, new Set(['n1']))).toBe('COMMENT');
  });
});
