// Plain-object fixtures for core tests. No vscode import.
import type { PrInfo, SectionInput, StepInput, TourInput } from '../../../src/core/types';

export function fakePr(over: Partial<PrInfo> = {}): PrInfo {
  return {
    id: 'git:main..feature',
    spec: { host: 'git', baseRef: 'main', headRef: 'feature' },
    repoRoot: '/repo',
    baseSha: 'b'.repeat(40),
    headSha: 'h'.repeat(40),
    commits: [{ sha: 'c'.repeat(40), subject: 'first commit' }],
    files: [],
    loadedAt: '2026-11-21T00:00:00.000Z',
    ...over,
  };
}

/** A valid issue step anchored to a.ts:line (head side). */
export function issue(line: number, over: Partial<StepInput> = {}): StepInput {
  return {
    kind: 'issue',
    title: 'Null check missing',
    body: 'The parser can return null here and the caller dereferences it.',
    anchor: { file: 'a.ts', line },
    severity: 'major',
    confidence: 'high',
    category: 'bug',
    why: 'Throws a TypeError for empty input.',
    ...over,
  };
}

export function context(line: number, over: Partial<StepInput> = {}): StepInput {
  return {
    kind: 'context',
    title: 'How the cache is wired',
    body: 'The cache is created once and shared by both readers.',
    anchor: { file: 'a.ts', line },
    ...over,
  };
}

export function section(title: string, steps: StepInput[]): SectionInput {
  return { title, steps };
}

export function tourInput(sections: SectionInput[], over: Partial<TourInput> = {}): TourInput {
  return {
    title: 'Add null checks',
    setting: {
      domain: 'A request parser feeding a worker pool.',
      existingDesign: 'The parser returns null on empty input and callers assume a value.',
      designChange: 'Adds null checks to the parser and the caller.',
    },
    mode: 'quick',
    sections,
    ...over,
  };
}
