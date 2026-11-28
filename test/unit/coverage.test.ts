// 3.4: blind-spot marks. Which changed files the walk covers, and the overview section built from it.
import { describe, expect, it } from 'vitest';
import { coverageOf, overviewMarkdown } from '../../src/core/render';
import { Session } from '../../src/core/session';
import type { ChangedFile, SessionChange, StepInput } from '../../src/core/types';
import { fakePr, issue, section, tourInput } from './helpers/fixtures';

const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({ path, status: 'modified', additions: 10, deletions: 2, binary: false, ...over });
const FILES = [file('a.ts'), file('skim.json'), file('new.ts', { status: 'renamed', oldPath: 'old.ts' }), file('gone.ts'), file('r.ts'), file('u.ts')];
const skim: StepInput = { kind: 'skim', title: 'Generated', body: 'Mechanical.', files: ['skim.json'] };

function walk(readBefore: string[] = []): Session {
  const s = new Session();
  s.setPr(fakePr({ files: FILES }));
  for (const f of readBefore) s.noteRead(f);
  s.startTour(tourInput([section('A', [issue(1), skim, issue(1, { anchor: { file: 'old.ts', line: 1 } }), issue(1, { anchor: { file: 'gone.ts', line: 1 } })])]));
  return s;
}

describe('coverageOf', () => {
  it('anchored, skim and renamed files are walk; the rest are read or unread', () => {
    const s = walk(['r.ts']);
    const m = coverageOf(FILES, s.tour!);
    expect(Object.fromEntries(m)).toEqual({ 'a.ts': 'walk', 'skim.json': 'walk', 'new.ts': 'walk', 'gone.ts': 'walk', 'r.ts': 'read', 'u.ts': 'unread' });
  });

  it('a withdrawn step does not cover its file', () => {
    const tour = walk(['r.ts']).tour!;
    const step = tour.steps.find((x) => x.anchor?.file === 'gone.ts')!;
    step.verdict = 'withdrawn';
    expect(coverageOf(FILES, tour).get('gone.ts')).toBe('unread');
  });

  it('is unknown without readFiles', () => {
    const tour = { ...walk().tour!, readFiles: undefined };
    expect(coverageOf(FILES, tour).get('u.ts')).toBe('unknown');
  });
});

describe('overviewMarkdown: Not in this walk', () => {
  it('lists unread files with counts', () => {
    const s = walk(['r.ts']);
    const md = overviewMarkdown(s.pr, s.tour!);
    expect(md).toContain('## Not in this walk');
    expect(md).toContain('Copilot did not read the diff of 1 of 6 changed files (12 of 72 changed lines)');
    expect(md).toContain('Copilot read 1 more and raised nothing.');
    expect(md).toContain('- `u.ts` +10 −2');
  });

  it('says "No step covers" for an older walk', () => {
    const s = walk();
    const tour = { ...s.tour!, readFiles: undefined };
    expect(overviewMarkdown(s.pr, tour)).toContain('No step covers 2 of 6');
  });

  it('has no section when every file is walked or read', () => {
    const s = walk(['r.ts', 'u.ts']);
    expect(overviewMarkdown(s.pr, s.tour!)).not.toContain('Not in this walk');
  });

  it('adds "and N more" past 20 files', () => {
    const many = Array.from({ length: 25 }, (_, i) => file(`f${i}.ts`));
    const s = new Session();
    s.setPr(fakePr({ files: many }));
    s.startTour(tourInput([section('A', [issue(1)])]));
    expect(overviewMarkdown(s.pr, s.tour!)).toContain('and 5 more');
  });
});

describe('Session reads', () => {
  it('a read before startTour lands in readFiles', () => {
    expect(walk(['r.ts']).tour!.readFiles).toEqual(['r.ts']);
  });

  it('a later read is appended once, with one change event', () => {
    const s = walk(['r.ts']);
    const changes: SessionChange[] = [];
    s.onDidChange((c) => changes.push(c));
    s.noteRead('u.ts');
    s.noteRead('u.ts');
    expect(s.tour!.readFiles).toEqual(['r.ts', 'u.ts']);
    expect(changes).toEqual([{ kind: 'step', stepId: 'overview' }]);
  });

  it('setPr to another head clears the reads', () => {
    const s = walk(['r.ts']);
    s.setPr(fakePr({ files: FILES, headSha: 'z'.repeat(40) }));
    expect(s.tour).toBeUndefined();
    s.startTour(tourInput([section('A', [issue(1)])]));
    expect(s.tour!.readFiles).toEqual([]);
  });

  it('a restored walk without readFiles stays unknown', () => {
    const json = walk(['r.ts']).toJSON() as { tour: { readFiles?: string[] } };
    delete json.tour.readFiles;
    const s = new Session();
    s.restore(json);
    s.noteRead('u.ts');
    expect(s.tour!.readFiles).toBeUndefined();
    expect(coverageOf(FILES, s.tour!).get('u.ts')).toBe('unknown');
  });
});
