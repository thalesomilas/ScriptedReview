// 3.5: the pure "needs you" queue behind Next and the status bar count.
import { describe, expect, it } from 'vitest';
import { needsYou } from '../../src/core/queue';
import { Session } from '../../src/core/session';
import type { AnalysisRun, FindingInput } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const run: AnalysisRun = { tool: 'ruff', source: 'local', status: 'ok', reported: 3, kept: 3, at: '2026-01-01T00:00:00Z' };
const fi = (file: string, line: number): FindingInput => ({
  fingerprint: `ruff|F401|${file}|${line}|m`, tool: 'ruff', source: 'local', ruleId: 'F401', level: 'warning', message: 'm', anchor: { file, line, side: 'head' },
});

function walk(): Session {
  const s = new Session();
  s.setPr(fakePr());
  s.startTour(tourInput([section('A', [issue(1), context(2), issue(3), issue(4)])]));
  return s;
}
const stepIds = (s: Session) => s.tour!.steps.filter((x) => x.kind === 'issue').map((x) => x.id);

describe('needsYou', () => {
  it('lists open steps after the current one first, then the earlier ones', () => {
    const s = walk();
    const [a, b, c] = stepIds(s);
    s.setCurrent(b);
    expect(needsYou(s.tour, b, [], []).map((n) => n.id)).toEqual([c, a, b]);
  });

  it('leaves out context, judged and withdrawn steps', () => {
    const s = walk();
    const [a, b, c] = stepIds(s);
    s.setVerdict(a, 'accepted');
    s.setVerdict(c, 'skipped');
    expect(needsYou(s.tour, undefined, [], []).map((n) => n.id)).toEqual([b]);
  });

  it('then lists pending findings by file and line, without judged or gone ones', () => {
    const s = new Session();
    s.setPr(fakePr());
    s.setAnalysis([run], [fi('b.py', 1), fi('a.py', 9), fi('a.py', 2), fi('c.py', 1)], 'replace');
    s.setVerdict('sa:4', 'accepted');
    expect(needsYou(undefined, undefined, s.findings, []).map((n) => n.id)).toEqual(['sa:3', 'sa:2', 'sa:1']);
    const gone = s.findings.map((f) => (f.id === 'sa:3' ? { ...f, gone: true } : f));
    expect(needsYou(undefined, undefined, gone, []).map((n) => n.id)).toEqual(['sa:2', 'sa:1']);
  });

  it('lists a thread once, after steps and findings; with no walk only findings and threads', () => {
    const s = walk();
    const out = needsYou(s.tour, undefined, [], ['T1', 'T1', 'T2']);
    expect(out.filter((n) => n.kind === 'thread').map((n) => n.id)).toEqual(['T1', 'T2']);
    expect(out.slice(0, 3).every((n) => n.kind === 'step')).toBe(true);
    expect(needsYou(undefined, undefined, [], ['T1']).map((n) => n.kind)).toEqual(['thread']);
  });

  it('is empty with nothing open', () => {
    expect(needsYou(undefined, undefined, [], [])).toEqual([]);
  });
});
