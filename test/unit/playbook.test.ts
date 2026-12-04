import { describe, it, expect } from 'vitest';
import { playbookPrompt } from '../../src/core/playbook';
import { DEFAULT_LIMITS } from '../../src/core/types';

describe('playbookPrompt (FR-52, DD-11)', () => {
  const prompt = playbookPrompt({ target: '#42', mode: 'quick' });

  it('mentions the target and the mode', () => {
    expect(prompt).toContain('#42');
    expect(prompt).toMatch(/quick/);
  });

  it('tells the agent to call scriptedreview_awaitHuman', () => {
    expect(prompt).toMatch(/scriptedreview_?awaitHuman/i);
  });

  it('is under 350 words', () => {
    const words = prompt.trim().split(/\s+/).length;
    expect(words).toBeLessThan(350);
  });

  it('renders the full mode when asked', () => {
    expect(playbookPrompt({ target: 'main..feature', mode: 'full' })).toMatch(/full/);
  });
});

describe('playbookPrompt limits (3.1)', () => {
  const DEFAULT_QUICK = 'Review #42 with ScriptedReview as a scenario: sections are acts, steps are scenes. Mode quick: issues and questions only, at most 10 steps.';

  it('states the default caps, as before', () => {
    const p = playbookPrompt({ target: '#42', mode: 'quick' });
    expect(p).toContain('20 steps, 10 issues, 3 questions, 100 words per body');
    expect(p).toContain(DEFAULT_QUICK);
    expect(playbookPrompt({ target: '#42', mode: 'full' })).toContain('up to 20 steps.');
  });

  it('is identical with explicit default limits', () => {
    expect(playbookPrompt({ target: '#42', mode: 'full', limits: DEFAULT_LIMITS })).toBe(playbookPrompt({ target: '#42', mode: 'full' }));
  });

  it('states configured caps', () => {
    const p = playbookPrompt({ target: '#42', mode: 'quick', limits: { ...DEFAULT_LIMITS, maxIssues: 5, maxSteps: 6 } });
    expect(p).toContain('5 issues');
    expect(p).not.toContain('10 issues');
    expect(p).toContain('at most 6 steps');
    expect(p).toContain('6 steps, 5 issues');
  });
});
