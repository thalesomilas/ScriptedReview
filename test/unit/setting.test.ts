import { describe, it, expect } from 'vitest';
import { validateTour, validateEdits } from '../../src/core/tourValidate';
import { Session } from '../../src/core/session';
import { DEFAULT_LIMITS, type LineCountResolver } from '../../src/core/types';
import { issue, context, section, tourInput } from './helpers/fixtures';

const lines: LineCountResolver = (_side, file) => ({ 'a.ts': 100 } as Record<string, number>)[file];
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
const paths = (r: { errors: { path: string }[] }) => r.errors.map((e) => e.path);
const good = { domain: 'Auth service.', existingDesign: 'Sessions live in Redis.', designChange: 'Moves sessions to JWT.' };
const build = (setting: unknown) => ({ ...tourInput([section('Core', [issue(10)])]), setting });

describe('validateTour: setting', () => {
  it('accepts a valid setting and returns it in the tour', () => {
    const r = validateTour(build(good), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(true);
    expect(r.tour?.setting).toEqual(good);
  });

  it('tells the LLM what to add when the setting is missing', () => {
    const r = validateTour(build(undefined), DEFAULT_LIMITS, lines);
    expect(r.ok).toBe(false);
    const e = r.errors.find((x) => x.path === 'setting')!;
    expect(e.message).toMatch(/domain/);
    expect(e.message).toMatch(/existingDesign/);
    expect(e.message).toMatch(/designChange/);
  });

  it('rejects empty parts', () => {
    const r = validateTour(build({ ...good, domain: ' ' }), DEFAULT_LIMITS, lines);
    expect(paths(r)).toEqual(['setting.domain']);
  });

  it('enforces the word caps with instructive messages', () => {
    const r = validateTour(build({ domain: words(41), existingDesign: words(81), designChange: words(95) }), DEFAULT_LIMITS, lines);
    expect(paths(r)).toEqual(['setting.domain', 'setting.existingDesign', 'setting.designChange']);
    expect(r.errors[2].message).toBe('95 words, max 80 — say what changes and why in 2-4 sentences');
    expect(r.errors[0].message).toMatch(/41 words, max 40/);
  });
});

describe('validateEdits: context steps', () => {
  it('lets a context step be added later, and still requires its anchor', () => {
    const s = new Session();
    s.startTour(tourInput([section('Core', [issue(10)])]));
    expect(validateEdits([{ op: 'add', step: context(3) }], s.tour!, DEFAULT_LIMITS, lines).ok).toBe(true);
    const noAnchor = { op: 'add', step: { kind: 'context', title: 'Explain', body: 'Words.' } };
    expect(validateEdits([noAnchor], s.tour!, DEFAULT_LIMITS, lines).ok).toBe(false);
  });
});
