// v1.4 spec check (DD-51, DD-52, QR-04): analysis lines in loadPR summary, getDiff trailer and the report.
// Black-box: written from docs/dd.md DD-51/DD-52. Dev A's optional params: formatPrSummary opts.findings and
// formatFileDiff's 4th argument (findings of the file). Adapt the option name here if the implementation differs.
import { describe, it, expect } from 'vitest';
import { formatFileDiff, formatPrSummary, reportMarkdown } from '../../src/core/format';
import type { AnalysisState, FileDiff, Finding, PrInfo, ReviewRecord } from '../../src/core/types';

const NOW = '2026-11-22T10:00:00.000Z';

function pr(): PrInfo {
  return {
    id: 'github#42',
    spec: { host: 'github', number: 42 } as PrInfo['spec'],
    repoRoot: '/repo',
    baseSha: 'b'.repeat(40),
    headSha: 'h'.repeat(40),
    title: 'Add cache',
    commits: [{ sha: 'c'.repeat(40), subject: 'first' }],
    files: [{ path: 'app/main.py', status: 'modified', additions: 3, deletions: 1, binary: false }],
    loadedAt: NOW,
  };
}

function finding(id: string, over: Partial<Finding> = {}): Finding {
  return {
    id,
    fingerprint: `${id}-fp`,
    tool: 'ruff',
    source: 'local',
    ruleId: 'F401',
    level: 'warning',
    message: "'os' imported but unused",
    anchor: { file: 'app/main.py', line: 42 },
    verdict: 'pending',
    thread: [],
    ...over,
  };
}

const sampleFindings: Finding[] = [
  finding('sa:1', { tool: 'ruff', level: 'error' }),
  finding('sa:2', { tool: 'ruff', anchor: { file: 'app/main.py', line: 50 } }),
  finding('sa:3', { tool: 'eslint', ruleId: 'no-unused-vars', anchor: { file: 'app/main.py', line: 42 } }),
];

function fileDiff(lines: number): FileDiff {
  const body = Array.from({ length: lines }, (_, i) => ({ op: '+' as const, text: `line ${i}`, headLine: i + 1 }));
  return {
    path: 'app/main.py',
    status: 'modified',
    binary: false,
    hunks: [{ baseStart: 1, baseCount: 0, headStart: 1, headCount: lines, header: '', lines: body }],
  };
}

describe('formatPrSummary analysis line (DD-51)', () => {
  it('with findings, adds one analysis line under 200 characters with the counts per tool and "do not repeat"', () => {
    const text = formatPrSummary(pr(), 300, { findings: sampleFindings } as never);
    const lines = text.split('\n').filter((l) => l.startsWith('analysis:'));
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line.length).toBeLessThan(200);
    expect(line).toContain('3 findings');
    expect(line).toContain('ruff 2');
    expect(line).toContain('eslint 1');
    expect(line).toContain('do not repeat');
  });

  it('without findings there is no analysis line', () => {
    const text = formatPrSummary(pr());
    expect(text.split('\n').some((l) => l.startsWith('analysis:'))).toBe(false);
  });
});

describe('formatFileDiff analysis trailer (DD-51)', () => {
  it('the first page ends with an analysis section listing the file findings', () => {
    const fd = fileDiff(3);
    const { text } = formatFileDiff(fd, undefined, 400, sampleFindings as never);
    const i = text.indexOf('\nanalysis:');
    expect(i).toBeGreaterThan(0);
    expect(text.slice(i)).toContain('sa:1');
  });

  it('a finding line has the form "sa:3 L42 warning ruff F401 — message"', () => {
    const fd = fileDiff(3);
    const { text } = formatFileDiff(fd, undefined, 400, [finding('sa:3', { tool: 'ruff', ruleId: 'F401', message: "'os' imported but unused" })] as never);
    expect(text).toMatch(/^sa:3 L42 warning ruff F401 — 'os' imported but unused/m);
  });

  it('shows at most 30 finding lines and then "more"', () => {
    const many = Array.from({ length: 35 }, (_, i) => finding(`sa:${i + 1}`, { anchor: { file: 'app/main.py', line: i + 1 } }));
    const { text } = formatFileDiff(fileDiff(40), undefined, 400, many as never);
    const findingLines = text.split('\n').filter((l) => /^sa:\d+ L\d+ /.test(l));
    expect(findingLines.length).toBeLessThanOrEqual(30);
    expect(text.slice(text.indexOf('analysis:'))).toMatch(/more/);
  });

  it('cuts a long message to 120 characters', () => {
    const long = `${'x'.repeat(130)} TAILMARK ${'y'.repeat(200)}`;
    const { text } = formatFileDiff(fileDiff(3), undefined, 400, [finding('sa:9', { message: long })] as never);
    const line = text.split('\n').find((l) => l.startsWith('sa:9 '));
    expect(line).toBeDefined();
    expect(line!.includes('TAILMARK')).toBe(false);
    expect(line!.length).toBeLessThanOrEqual(160);
  });

  it('a later page (cursor) has no analysis trailer', () => {
    const fd = fileDiff(10);
    const first = formatFileDiff(fd, undefined, 3, sampleFindings as never);
    expect(first.nextCursor).toBeDefined();
    const second = formatFileDiff(fd, first.nextCursor, 3, sampleFindings as never);
    expect(second.text.includes('\nanalysis:')).toBe(false);
  });
});

describe('reportMarkdown static analysis section (DD-52)', () => {
  function rec(): ReviewRecord {
    const analysis: AnalysisState = {
      headSha: 'h'.repeat(40),
      seq: 3,
      runs: [
        { tool: 'ruff', source: 'local', status: 'ok', reported: 2, kept: 2, at: NOW },
        { tool: 'clippy', source: 'local', status: 'skipped', detail: '7 files differ from the PR head', reported: 0, kept: 0, at: NOW },
      ],
      findings: [
        finding('sa:1', { verdict: 'accepted', ruleId: 'F401', message: 'unused import one' }),
        finding('sa:2', { verdict: 'rejected', rejectReason: 'nit', ruleId: 'E501', message: 'long line two' }),
        finding('sa:3', { verdict: 'pending', ruleId: 'F811', message: 'redefined three' }),
      ],
    };
    return {
      v: 4, recordId: 'r1', createdAt: NOW, updatedAt: NOW, status: 'open', pr: pr(), notes: [], analysis,
    };
  }

  it('has a "Static analysis" section with the runs', () => {
    const md = reportMarkdown(rec());
    expect(md).toMatch(/^#+ Static analysis/m);
    const section = md.slice(md.search(/^#+ Static analysis/m));
    expect(section).toContain('ruff');
    expect(section).toContain('clippy');
  });

  it('lists the findings grouped by verdict', () => {
    const md = reportMarkdown(rec());
    const section = md.slice(md.search(/^#+ Static analysis/m));
    expect(section).toContain('unused import one');
    expect(section).toContain('long line two');
    expect(section).toContain('redefined three');
    expect(section.indexOf('unused import one')).toBeLessThan(section.indexOf('redefined three'));
    expect(section).toMatch(/Accepted/);
    expect(section).toMatch(/Rejected/);
    expect(section).toMatch(/Pending/);
  });
});
