import { describe, it, expect } from 'vitest';
import { formatPrSummary, formatFileDiff, formatValidation, exportMarkdown } from '../../src/core/format';
import { Session } from '../../src/core/session';
import type { ChangedFile, FileDiff, PrInfo, ValidationResult } from '../../src/core/types';
import { context, fakePr, issue, section, tourInput } from './helpers/fixtures';

const exp = (s: Session) => exportMarkdown(s.pr!, s.tour!);

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

function bigPr(n: number): PrInfo {
  const files: ChangedFile[] = Array.from({ length: n }, (_, i) => ({
    path: `src/feature/module-${String(i).padStart(3, '0')}/component.ts`, // typical 40-char paths
    status: i % 7 === 0 ? 'added' : 'modified',
    additions: i + 1,
    deletions: i % 3,
    binary: false,
    hunks: 1,
  }));
  return fakePr({
    title: 'Refactor the feature module across many components',
    body: 'Moves the feature module onto the new loader and trims the old helpers. '.repeat(6),
    author: 'someone',
    commits: Array.from({ length: 5 }, (_, i) => ({ sha: `${i}`.padStart(40, '0'), subject: `refactor step ${i} of the loader move` })),
    files,
  });
}

describe('formatPrSummary (QR-04, FR-10)', () => {
  it('a 50-file PR summary is under 3072 bytes', () => {
    const text = formatPrSummary(bigPr(50));
    expect(bytes(text)).toBeLessThan(3072);
    expect(text).toContain('module-000');
  });

  it("caps the file list and says 'more' when there are too many files", () => {
    const text = formatPrSummary(bigPr(400));
    expect(text).toMatch(/more/);
    expect(bytes(text)).toBeLessThan(16 * 1024);
  });

  it('does not include hunks', () => {
    const text = formatPrSummary(bigPr(3));
    expect(text).not.toMatch(/^@@/m);
  });
});

describe('formatFileDiff (DD-13, FR-11)', () => {
  const diffLinePattern = /^\s*\d*\|\s*\d*\|[ +-] /;

  const smallFd: FileDiff = {
    path: 'src/a.ts',
    status: 'modified',
    binary: false,
    hunks: [
      {
        baseStart: 1,
        baseCount: 3,
        headStart: 1,
        headCount: 3,
        header: '',
        lines: [
          { op: ' ', text: 'line one', baseLine: 1, headLine: 1 },
          { op: '-', text: 'old two', baseLine: 2 },
          { op: '+', text: 'new two', headLine: 2 },
          { op: ' ', text: 'line three', baseLine: 3, headLine: 3 },
        ],
      },
    ],
  };

  it('renders each diff line as BASE|HEAD|op text', () => {
    const out = formatFileDiff(smallFd);
    // Diff lines start with the two line-number columns; the '# path' header does not.
    const lines = out.text.split('\n').filter((l) => /^\s*\d*\|/.test(l));
    expect(lines.length).toBe(4);
    for (const l of lines) expect(l).toMatch(diffLinePattern);
    expect(out.text).toMatch(/^\s*1\|\s*1\|  line one$/m);
  });

  it('pages a large diff and returns a nextCursor that continues the output', () => {
    const big: FileDiff = {
      path: 'big.ts',
      status: 'added',
      binary: false,
      hunks: [
        {
          baseStart: 0,
          baseCount: 0,
          headStart: 1,
          headCount: 1200,
          header: '',
          lines: Array.from({ length: 1200 }, (_, i) => ({ op: '+' as const, text: `x${i + 1}`, headLine: i + 1 })),
        },
      ],
    };
    const first = formatFileDiff(big);
    expect(first.nextCursor).toBeDefined();
    expect(first.text).toMatch(/\+ x1$/m);
    expect(first.text).not.toMatch(/\+ x1200$/m);

    // Follow the cursor until the end: every line appears exactly once, in order.
    const pages: string[] = [first.text];
    let cursor = first.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 10) {
      const page = formatFileDiff(big, cursor);
      pages.push(page.text);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(pages.length).toBeGreaterThan(1);
    const all = pages.join('\n');
    for (const n of [1, 400, 401, 1199, 1200]) {
      expect(all.match(new RegExp(`\\+ x${n}$`, 'gm'))?.length).toBe(1);
    }
  });

  it('a small diff has no nextCursor', () => {
    expect(formatFileDiff(smallFd).nextCursor).toBeUndefined();
  });
});

describe('formatValidation', () => {
  it('lists ERRORS with paths and messages', () => {
    const result: ValidationResult = {
      ok: false,
      errors: [{ path: 'sections[0].steps[4].body', message: '143 words, max 100 — move detail into evidence or split' }],
      warnings: [],
    };
    const text = formatValidation(result);
    expect(text).toMatch(/ERROR/);
    expect(text).toContain('sections[0].steps[4].body');
    expect(text).toContain('143 words');
  });
});

describe('exportMarkdown (FR-60)', () => {
  function reviewedSession(): Session {
    const s = new Session({ now: () => new Date('2026-11-21T10:00:00.000Z') });
    s.setPr(fakePr({ title: 'Add parser guards' }));
    s.startTour(
      tourInput([
        section('Parser', [
          context(1, { title: 'Parser flow' }),
          issue(10, { title: 'Accepted finding title', body: 'Accepted body text.' }),
          issue(11, { title: 'Rejected nit title', body: 'Rejected body text.', severity: 'nit', confidence: 'high' }),
          issue(12, { title: 'Skipped finding title', body: 'Skipped body text.' }),
          issue(13, { title: 'Another rejected title', body: 'Another body.' }),
          { kind: 'question', title: 'Is the cache shared?', body: 'Please confirm.', anchor: { file: 'a.ts', line: 14 }, question: { text: 'Shared?', options: ['yes', 'no'] } },
        ]),
      ]),
    );
    s.setVerdict('s2', 'accepted');
    s.setVerdict('s3', 'rejected', 'nit');
    s.setVerdict('s4', 'skipped');
    s.setVerdict('s5', 'rejected', 'nit');
    s.answer('s6', 'Yes, it is shared across threads.'); // s6 is the question step
    return s;
  }

  it('contains accepted findings in full with file:line', () => {
    const md = exp(reviewedSession());
    expect(md).toContain('Accepted finding title');
    expect(md).toContain('Accepted body text.');
    expect(md).toContain('a.ts:10');
  });

  it('omits the full text of rejected findings and counts rejects per reason', () => {
    const md = exp(reviewedSession());
    expect(md).not.toContain('Rejected nit title');
    expect(md).not.toContain('Rejected body text.');
    expect(md).toMatch(/nit[^\n]*\b2\b|\b2\b[^\n]*nit/);
  });

  it('lists skipped titles and answered questions', () => {
    const md = exp(reviewedSession());
    expect(md).toContain('Skipped finding title');
    expect(md).toContain('Yes, it is shared across threads.');
  });
});
