import { describe, it, expect } from 'vitest';
import { validateTour, validateEdits } from '../../src/core/tourValidate';
import { Session } from '../../src/core/session';
import { DEFAULT_LIMITS, type LineCountResolver, type StepInput, type TourInput } from '../../src/core/types';
import { issue, context, section, tourInput } from './helpers/fixtures';

const lines: LineCountResolver = (_side, file) => ({ 'a.ts': 100, 'b.ts': 20 } as Record<string, number>)[file];

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

const tour = (steps: StepInput[], over: Partial<TourInput> = {}): TourInput =>
  tourInput([section('Core', steps)], over);

const paths = (r: { errors: { path: string }[] }) => r.errors.map((e) => e.path);

describe('validateTour: valid input', () => {
  it('accepts a valid quick tour', () => {
    const r = validateTour(tour([issue(10), context(5)]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
  });
});

describe('validateTour: caps (FR-22)', () => {
  it('rejects more steps than maxSteps', () => {
    const steps = Array.from({ length: 21 }, () => context(1, { body: 'short' }));
    const r = validateTour(tour(steps), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it('rejects more issues than maxIssues', () => {
    const steps = Array.from({ length: 11 }, (_, i) => issue(i + 1));
    const r = validateTour(tour(steps), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => /issue/i.test(e.message))).toBe(true);
  });

  it('rejects more questions than maxQuestions', () => {
    const q = (i: number): StepInput => ({
      kind: 'question',
      title: `Question ${i}`,
      body: 'Is this reachable?',
      anchor: { file: 'a.ts', line: i },
      question: { text: 'Is this reachable?' },
    });
    const r = validateTour(tour([q(1), q(2), q(3), q(4)]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('rejects a body over 100 words and names the path', () => {
    const r = validateTour(tour([issue(10, { body: words(101) })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(paths(r)).toContain('sections[0].steps[0].body');
  });

  it('accepts a body of exactly 100 words', () => {
    const r = validateTour(tour([issue(10, { body: words(100) })]), DEFAULT_LIMITS, lines);
    expect(paths(r)).not.toContain('sections[0].steps[0].body');
  });

  it('rejects a context body over 60 words', () => {
    const r = validateTour(tour([context(5, { body: words(61) })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(paths(r)).toContain('sections[0].steps[0].body');
  });

  it('rejects a title over 12 words', () => {
    const r = validateTour(tour([issue(10, { title: words(13) })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(paths(r)).toContain('sections[0].steps[0].title');
  });
});

describe('validateTour: issue fields (FR-21)', () => {
  it.each(['severity', 'confidence', 'category', 'why'] as const)('rejects an issue missing %s', (field) => {
    const step = issue(10, { [field]: undefined } as Partial<StepInput>);
    const r = validateTour(tour([step]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(paths(r).some((p) => p.includes(field) || r.errors.some((e) => e.message.includes(field)))).toBe(true);
  });

  it('rejects minor severity with low confidence (FR-22)', () => {
    const r = validateTour(tour([issue(10, { severity: 'minor', confidence: 'low' })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('rejects nit severity with low confidence (FR-22)', () => {
    const r = validateTour(tour([issue(10, { severity: 'nit', confidence: 'low' })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('accepts minor severity with medium confidence', () => {
    const r = validateTour(tour([issue(10, { severity: 'minor', confidence: 'medium' })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(true);
  });
});

describe('validateTour: anchors (FR-23)', () => {
  it('rejects a line beyond the end of the file', () => {
    const r = validateTour(tour([issue(101)]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(paths(r).some((p) => p.startsWith('sections[0].steps[0].anchor'))).toBe(true);
  });

  it('rejects an unknown file', () => {
    const r = validateTour(tour([issue(1, { anchor: { file: 'zz.ts', line: 1 } })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('zz.ts'))).toBe(true);
  });

  it('rejects endLine smaller than line', () => {
    const r = validateTour(tour([issue(10, { anchor: { file: 'a.ts', line: 10, endLine: 9 } })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('warns, not errors, when an issue is far from the changed ranges', () => {
    const changed = () => [[1, 5]] as Array<[number, number]>;
    const r = validateTour(tour([issue(90)]), DEFAULT_LIMITS, lines, changed);
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings.length).toBeGreaterThan(0);
  });
});

describe('validateTour: kinds and questions', () => {
  it('rejects a question with more than 4 options', () => {
    const step: StepInput = {
      kind: 'question',
      title: 'Which path?',
      body: 'Which caller applies?',
      anchor: { file: 'a.ts', line: 3 },
      question: { text: 'Which?', options: ['a', 'b', 'c', 'd', 'e'] },
    };
    const r = validateTour(tour([step]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('rejects a skim step without files', () => {
    const step: StepInput = { kind: 'skim', title: 'Generated code', body: 'Lockfile churn.' };
    const r = validateTour(tour([step]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('accepts a skim step with files', () => {
    const step: StepInput = { kind: 'skim', title: 'Generated code', body: 'Lockfile churn.', files: ['b.ts'] };
    expect(validateTour(tour([step]), DEFAULT_LIMITS, lines).ok).toBe(true);
  });

  it("rejects kind 'overview' supplied by the LLM", () => {
    const step = { kind: 'overview', title: 'Intro', body: 'Overview.' } as unknown as StepInput;
    const r = validateTour(tour([step]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('rejects duplicate step ids', () => {
    const r = validateTour(tour([issue(1, { id: 'x1' }), issue(2, { id: 'x1' })]), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => /dup|unique|twice|already/i.test(e.message))).toBe(true);
  });
});

describe('validateTour: messages', () => {
  it('reports the exact path of the bad field, with a fix hint', () => {
    const r = validateTour(tour([issue(10), issue(11, { body: words(150) })]), DEFAULT_LIMITS, lines);
    const err = r.errors.find((e) => e.path === 'sections[0].steps[1].body');
    expect(err).toBeDefined();
    expect(err!.message).toContain('—');
  });

  it('every error carries a non-empty path and message', () => {
    const r = validateTour(tour([issue(999, { severity: undefined } as Partial<StepInput>)]), DEFAULT_LIMITS, lines);
    expect(r.errors.length).toBeGreaterThan(0);
    for (const e of r.errors) {
      expect(e.path.length).toBeGreaterThan(0);
      expect(e.message.length).toBeGreaterThan(0);
    }
  });
});

describe('validateTour: mode (FR-24)', () => {
  it.each(['quick', 'full'] as const)('accepts mode %s', (mode) => {
    const r = validateTour(tour([issue(10)], { mode }), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(true);
  });

  it('rejects an unknown mode and names the path', () => {
    const r = validateTour(tour([issue(10)], { mode: 'deep' as never }), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(paths(r)).toContain('mode');
  });
});

describe('validateEdits', () => {
  const makeTour = () => {
    const s = new Session({ now: () => new Date('2026-11-21T10:00:00.000Z') });
    s.setPr({
      id: 'git:main..feature',
      spec: { host: 'git' },
      repoRoot: '/repo',
      baseSha: 'b'.repeat(40),
      headSha: 'h'.repeat(40),
      commits: [],
      files: [],
      loadedAt: '2026-11-21T00:00:00.000Z',
    });
    return s.startTour(tour([issue(10), issue(11)]));
  };

  it('rejects an update of an unknown id', () => {
    const r = validateEdits([{ op: 'update', id: 'nope', patch: { title: 'x' } }], makeTour(), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it('rejects a withdraw without a reason', () => {
    const t = makeTour();
    const r = validateEdits([{ op: 'withdraw', id: t.steps[1].id, reason: '' }], t, DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });

  it('accepts a withdraw with a reason', () => {
    const t = makeTour();
    const r = validateEdits([{ op: 'withdraw', id: t.steps[1].id, reason: 'user rejects nits' }], t, DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(true);
  });

  it('rejects an add that exceeds the issue cap', () => {
    const s = new Session({ now: () => new Date('2026-11-21T10:00:00.000Z') });
    s.setPr({ id: 'git:x', spec: { host: 'git' }, repoRoot: '/r', baseSha: 'b', headSha: 'h', commits: [], files: [], loadedAt: 'x' });
    const full = s.startTour(tour(Array.from({ length: 10 }, (_, i) => issue(i + 1))));
    const r = validateEdits([{ op: 'add', afterId: full.steps[1].id, step: issue(20) }], full, DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
  });
});
