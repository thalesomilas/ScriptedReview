import { describe, it, expect } from 'vitest';
import { playbookPrompt } from '../../src/core/playbook';

describe('playbookPrompt (FR-52, DD-11)', () => {
  const prompt = playbookPrompt({ target: '#42', mode: 'quick' });

  it('mentions the target and the mode', () => {
    expect(prompt).toContain('#42');
    expect(prompt).toMatch(/quick/);
  });

  it('tells the agent to call prwalker_awaitHuman', () => {
    expect(prompt).toMatch(/prwalker_?awaitHuman/i);
  });

  it('is under 350 words', () => {
    const words = prompt.trim().split(/\s+/).length;
    expect(words).toBeLessThan(350);
  });

  it('renders the full mode when asked', () => {
    expect(playbookPrompt({ target: 'main..feature', mode: 'full' })).toMatch(/full/);
  });
});
