// scriptedreview_reply adapter (FR-14, FR-126, QR-19). common.ts imports vscode, so it is mocked here.
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({ workspace: { getConfiguration: () => ({ get: () => undefined }) } }));

import { Session } from '../../src/core/session';
import type { AnalysisRun, FindingInput } from '../../src/core/types';
import { NO_PR, NO_TOUR, type Deps, type Token } from '../../src/tools/common';
import { handler } from '../../src/tools/reply';
import { fakePr, issue, section, tourInput } from './helpers/fixtures';

const run: AnalysisRun = { tool: 'ruff', source: 'local', status: 'ok', reported: 1, kept: 1, at: '2026-01-01T00:00:00Z' };
const finding: FindingInput = {
  fingerprint: 'ruff|F401|a.ts|1|m', tool: 'ruff', source: 'local', ruleId: 'F401', level: 'warning', message: 'm', anchor: { file: 'a.ts', line: 1, side: 'head' },
};

const call = (s: Session, input: unknown): Promise<string> => handler({ session: s } as unknown as Deps, input, {} as Token);

describe('scriptedreview_reply adapter', () => {
  it('gh: thread without a PR is NO_PR', async () => {
    expect(await call(new Session(), { stepId: 'gh:T1', body: 'x' })).toBe(NO_PR);
  });

  it('gh: thread with an empty body is an ERROR and creates no draft', async () => {
    const s = new Session();
    s.setPr(fakePr());
    expect(await call(s, { stepId: 'gh:T1', body: '   ' })).toMatch(/^ERROR: .* FIX: /);
    expect(s.drafts).toHaveLength(0);
  });

  it('gh: thread with a PR and no tour creates a trimmed draft, never "posted"', async () => {
    const s = new Session();
    s.setPr(fakePr());
    const out = await call(s, { stepId: 'gh:T1', body: '  Looks fine.  ', assessment: '  agree   with  it ' });
    expect(out).toContain('OK: draft created');
    expect(out).not.toMatch(/posted/);
    expect(s.drafts[0]).toMatchObject({ threadId: 'T1', body: 'Looks fine.', assessment: 'agree with it' });
  });

  it('a step id with no tour, notes or findings is NO_TOUR', async () => {
    const s = new Session();
    s.setPr(fakePr());
    expect(await call(s, { stepId: 's1', body: 'x' })).toBe(NO_TOUR);
  });

  it('replies on a finding with no tour', async () => {
    const s = new Session();
    s.setPr(fakePr());
    s.setAnalysis([run], [finding], 'replace');
    expect(await call(s, { stepId: 'sa:1', body: 'Because.' })).toContain('OK: reply posted on sa:1');
    expect(s.getFinding('sa:1')?.thread.at(-1)).toMatchObject({ author: 'llm', body: 'Because.' });
  });

  it('an unknown id with a tour lists the step ids', async () => {
    const s = new Session();
    s.setPr(fakePr());
    const tour = s.startTour(tourInput([section('A', [issue(1), issue(2)])]));
    const out = await call(s, { stepId: 'x9', body: 'x' });
    expect(out).toMatch(/^ERROR: unknown step, note or finding 'x9'/);
    expect(out).toContain(tour.steps[0].id);
  });

  it('replies on a step of the tour', async () => {
    const s = new Session();
    s.setPr(fakePr());
    const tour = s.startTour(tourInput([section('A', [issue(1), issue(2)])]));
    const id = tour.steps[1].id;
    expect(await call(s, { stepId: id, body: 'Answer.' })).toContain(`OK: reply posted on ${id}`);
    expect(s.getStep(id)?.thread.at(-1)?.author).toBe('llm');
  });

  it('null input is an ERROR string, not a throw', async () => {
    expect(await call(new Session(), null)).toMatch(/^ERROR: /);
  });
});
