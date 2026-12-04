import { describe, it, expect } from 'vitest';
import { stepMarkdown, overviewMarkdown, verdictIcon, actionBar, ACTION_COMMANDS, sanitizeMarkdown, locationLink } from '../../src/core/render';
import { Session } from '../../src/core/session';
import type { Step, Tour, Verdict } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

function buildTour(): Tour {
  const s = new Session({ now: () => new Date('2026-11-21T10:00:00.000Z') });
  s.setPr(fakePr({ title: 'Harden session parsing' }));
  return s.startTour(
    tourInput(
      [
        section('Auth session', [
          context(3, { title: 'Where sessions are created' }),
          issue(88, {
            title: 'Token is compared with ==',
            body: 'The comparison is not constant time.',
            severity: 'major',
            confidence: 'high',
            category: 'security',
            why: 'Timing side channel leaks the token byte by byte.',
            verify: 'Check that verifyToken is called on untrusted input.',
            suggestion: 'if (!timingSafeEqual(a, b)) throw new Error("bad token");',
            evidence: [{ file: 'src/auth/session.ts', line: 80, note: 'caller' }],
          }),
        ]),
        section('Worker', [issue(20, { title: 'Nit: naming' })]),
      ],
      { setting: { domain: 'Auth.', existingDesign: 'Tokens are compared directly.', designChange: 'Hardens session token checks.' } },
    ),
  );
}

describe('stepMarkdown (FR-31)', () => {
  it('renders severity, confidence, category, why and verify', () => {
    const tour = buildTour();
    const step = tour.steps.find((st) => st.title === 'Token is compared with ==')!;
    const md = stepMarkdown(step, tour);
    expect(md.toLowerCase()).toContain('major');
    expect(md).toContain('high');
    expect(md).toContain('security');
    expect(md).toContain('Timing side channel leaks the token byte by byte.');
    expect(md).toContain('Check that verifyToken is called on untrusted input.');
  });

  it('renders evidence as a scriptedreview.openLocation command link', () => {
    const tour = buildTour();
    const step = tour.steps.find((st) => st.title === 'Token is compared with ==')!;
    const md = stepMarkdown(step, tour);
    expect(md).toContain('command:scriptedreview.openLocation');
    expect(md).toContain('src/auth/session.ts');
  });

  it('renders the suggestion as a fenced code block', () => {
    const tour = buildTour();
    const step = tour.steps.find((st) => st.title === 'Token is compared with ==')!;
    const md = stepMarkdown(step, tour);
    expect(md).toMatch(/```[\s\S]*timingSafeEqual[\s\S]*```/);
  });

  it('shows the reason of a withdrawn step', () => {
    const s = new Session({ now: () => new Date('2026-11-21T10:00:00.000Z') });
    s.setPr(fakePr());
    s.startTour(tourInput([section('Worker', [issue(20, { title: 'Nit: naming' })])]));
    s.applyEdits([{ op: 'withdraw', id: 's1', reason: 'user rejects nits' }]);
    const withdrawn = s.getStep('s1')!;
    const md = stepMarkdown(withdrawn, s.tour!);
    expect(md.toLowerCase()).toContain('withdrawn');
    expect(md).toContain('user rejects nits');
  });
});

describe('overviewMarkdown', () => {
  it('lists the sections and the key hints', () => {
    const tour = buildTour();
    const md = overviewMarkdown(fakePr({ title: 'Harden session parsing' }), tour);
    expect(md).toContain('Auth session');
    expect(md).toContain('Worker');
    expect(md).toContain('Hardens session token checks.');
  });

  it('has a "How to walk" section that names the buttons and no shortcut', () => {
    const tour = buildTour();
    const md = overviewMarkdown(fakePr({ title: 'Harden session parsing' }), tour);
    expect(md).toContain('How to walk');
    expect(md).toContain('**Finish Review**');
    expect(md).not.toContain('Alt+');
  });
});

describe('actionBar (FR-80, FR-81, DD-24)', () => {
  const link = (command: string, args: unknown, title: string, icon: string, label: string) =>
    `[$(${icon}) ${label}](command:${command}?${encodeURIComponent(JSON.stringify(args))} "${title}")`;

  function issueStep(): { step: Step; tour: Tour } {
    const tour = buildTour();
    return { step: tour.steps.find((st) => st.title === 'Token is compared with ==')!, tour };
  }

  it('issue: verdict links in order, then the navigation line', () => {
    const { step, tour } = issueStep();
    const lines = actionBar(step, tour).split('\n\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe([
      link('scriptedreview.accept', [step.id], 'Accept (Alt+A)', 'check', 'Accept'),
      link('scriptedreview.reject', [step.id], 'Reject (Alt+R)', 'close', 'Reject'),
      link('scriptedreview.modify', [step.id], 'Modify (Alt+M)', 'edit', 'Modify'),
      link('scriptedreview.skip', [step.id], 'Skip (Alt+S)', 'debug-step-over', 'Skip'),
    ].join(' · '));
    expect(lines[1]).toBe([
      link('scriptedreview.prev', [step.id], 'Previous (Alt+[)', 'arrow-left', 'Previous'),
      link('scriptedreview.next', [step.id], 'Next (Alt+])', 'arrow-right', 'Next'),
      link('scriptedreview.ask', [step.id], 'Ask Copilot (Alt+Q)', 'comment-discussion', 'Ask Copilot'),
      link('scriptedreview.addNote', [step.id], 'Add my comment (Alt+N)', 'comment', 'Add my comment'),
    ].join(' · '));
  });

  it('makes the current verdict bold', () => {
    const { step, tour } = issueStep();
    const md = actionBar({ ...step, verdict: 'modified' }, tour);
    expect(md).toContain('[$(edit) **Modify**](');
    expect(md).toContain('[$(check) Accept](');
    expect(md).not.toContain('**Accept**');
  });

  it('question: Answer link on line 1, no verdict links', () => {
    const { step, tour } = issueStep();
    const q: Step = { ...step, kind: 'question', verdict: 'pending' };
    const lines = actionBar(q, tour).split('\n\n');
    expect(lines[0]).toBe(link('scriptedreview.answer', [q.id], 'Answer', 'reply', 'Answer'));
    expect(lines[1]).toContain('scriptedreview.next');
    expect(actionBar(q, tour)).not.toContain('scriptedreview.accept');
  });

  it('context step: only the navigation line, no verdict links', () => {
    const tour = buildTour();
    const ctx = tour.steps.find((st) => st.kind === 'context')!;
    const md = actionBar(ctx, tour);
    expect(md.split('\n\n')).toHaveLength(1);
    expect(md).not.toContain('scriptedreview.accept');
    expect(md).not.toContain('scriptedreview.answer');
    expect(md).toContain('scriptedreview.ask');
  });

  it('withdrawn step: only Previous and Next', () => {
    const { step, tour } = issueStep();
    const md = actionBar({ ...step, verdict: 'withdrawn' }, tour);
    expect(md).toContain('scriptedreview.prev');
    expect(md).toContain('scriptedreview.next');
    expect(md).not.toContain('scriptedreview.ask');
    expect(md).not.toContain('scriptedreview.accept');
    expect(md).not.toContain('scriptedreview.addNote');
  });

  it('overview step: empty', () => {
    const tour = buildTour();
    const ov = tour.steps.find((st) => st.kind === 'overview')!;
    expect(actionBar(ov, tour)).toBe('');
  });

  it('passes the step id so that the args decode back to [id] for an unusual id', () => {
    const { step, tour } = issueStep();
    const id = 'x "y" [z] a/b?c=d';
    const md = actionBar({ ...step, id }, tour);
    const m = /\(command:scriptedreview\.accept\?([^ ]+) "/.exec(md);
    expect(m).not.toBeNull();
    expect(JSON.parse(decodeURIComponent(m![1]))).toEqual([id]);
  });

  it('ACTION_COMMANDS is exactly the set of commands the bar links to', () => {
    const tour = buildTour();
    const issue = tour.steps.find((st) => st.kind === 'issue')!;
    const steps: Step[] = [
      issue,
      { ...issue, kind: 'question' },
      tour.steps.find((st) => st.kind === 'context')!,
      { ...issue, verdict: 'withdrawn' },
    ];
    const used = new Set<string>();
    for (const st of steps) {
      for (const m of actionBar(st, tour).matchAll(/command:([\w.]+)\?/g)) used.add(m[1]);
    }
    expect([...used].sort()).toEqual([...ACTION_COMMANDS].sort());
  });
});

describe('verdictIcon', () => {
  it('gives a different icon for each verdict', () => {
    const tour = buildTour();
    const verdicts: Verdict[] = ['pending', 'accepted', 'rejected', 'modified', 'skipped', 'withdrawn'];
    const icons = verdicts.map((v) => verdictIcon({ ...tour.steps[1], verdict: v }));
    expect(new Set(icons).size).toBe(verdicts.length);
    for (const icon of icons) expect(icon.length).toBeGreaterThan(0);
  });
});

describe('sanitizeMarkdown (R9)', () => {
  it('turns an inline command link into its text', () => {
    expect(sanitizeMarkdown('see [click](command:scriptedreview.accept) now')).toBe('see click now');
  });

  it('turns an autolink and drops a reference definition', () => {
    expect(sanitizeMarkdown('go <command:workbench.action.quit> now')).toBe('go command​:workbench.action.quit now');
    expect(sanitizeMarkdown('[x]\n\n[x]: command:evil\ntext')).toBe('[x]\n\ntext');
  });

  it('sees through entity, percent and whitespace tricks', () => {
    expect(sanitizeMarkdown('[a](command&#58;x)')).toBe('a');
    expect(sanitizeMarkdown('[a](command&#x3a;x)')).toBe('a');
    expect(sanitizeMarkdown('[a](command&colon;x)')).toBe('a');
    expect(sanitizeMarkdown('[a](command%3Ax)')).toBe('a');
    expect(sanitizeMarkdown('[a](java\tscript:alert(1))')).toBe('a');
    expect(sanitizeMarkdown('[a](  CoMmAnD:x)')).toBe('a');
    expect(sanitizeMarkdown('[a](file:///etc/passwd)')).toBe('a');
    expect(sanitizeMarkdown('[a](relative/path.md)')).toBe('a');
  });

  it('neutralizes a bare command: in any case', () => {
    const out = sanitizeMarkdown('run CoMmAnD:foo and command:bar');
    expect(out).not.toMatch(/command:/i);
    expect(out.replace(/​/g, '')).toBe('run CoMmAnD:foo and command:bar');
  });

  it('keeps https, http and mailto links', () => {
    const t = '[a](https://example.com/x) [b](http://e.org) [c](mailto:a@b.c) <https://e.org>';
    expect(sanitizeMarkdown(t)).toBe(t);
  });

  it('stepMarkdown sanitizes every agent-authored field but keeps generated links', () => {
    const tour = buildTour();
    const evil = '[x](command:scriptedreview.accept)';
    const base = tour.steps.find((st) => st.kind === 'issue')!;
    const step: Step = {
      ...base, title: evil, body: evil, why: evil, verify: evil, editedBody: evil,
      evidence: [{ file: 'a.ts', line: 1, note: evil }],
      question: { text: evil, options: [evil] }, answer: evil,
    };
    const out = stepMarkdown({ ...step, kind: 'question' }, tour);
    expect(out).not.toContain('](command:scriptedreview.accept)');
    expect(out).toContain('(command:scriptedreview.openLocation?'); // generated evidence link stays
    expect(stepMarkdown({ ...step, verdict: 'withdrawn', withdrawnReason: evil }, tour)).not.toContain('command:');
  });
});

describe('locationLink (R21)', () => {
  it('escapes brackets in the label', () => {
    const link = locationLink('pages/[id].tsx', 4, 'head');
    expect(link.startsWith('[pages/\\[id\\].tsx:4](command:scriptedreview.openLocation?')).toBe(true);
  });

  it('keeps the destination whole when the path has parentheses', () => {
    const link = locationLink('app/(group)/page.tsx', 2, 'head');
    const dest = link.slice(link.indexOf('](') + 2, -1);
    expect(dest).not.toMatch(/[()]/);
    expect(JSON.parse(decodeURIComponent(dest.slice('command:scriptedreview.openLocation?'.length)))).toEqual({ file: 'app/(group)/page.tsx', line: 2, side: 'head' });
  });
});
