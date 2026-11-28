// v1.4 spec check (DD-46, FR-122): CI results from check-run annotations and code-scanning alerts.
// Black-box: written from docs/dd.md DD-46 and the doc comments of host/githubChecks.ts. The client is a stub.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fetchCiFindings, parseAnnotations, parseCodeScanningAlerts } from '../../src/host/githubChecks';
import { GitHubError } from '../../src/host/githubApi';
import type { PrLink } from '../../src/core/types';

const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'analysis', name), 'utf8'));
const LINK: PrLink = { server: 'https://github.com', owner: 'example', repo: 'shop', number: 42 };
const SHA = 'd'.repeat(40);

describe('parseAnnotations (DD-46)', () => {
  it('maps failure to error, warning to warning and notice to note', () => {
    const out = parseAnnotations(fixture('github-annotations.json'), 'ruff');
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ level: 'error', file: 'src/app.py', line: 3 });
    expect(out[1]).toMatchObject({ level: 'warning', file: 'src/app.py', line: 10, endLine: 12 });
    expect(out[2]).toMatchObject({ level: 'note', file: 'src/util.py', line: 4 });
  });

  it('uses the annotation title as the rule, and nothing when the title is empty', () => {
    const out = parseAnnotations(fixture('github-annotations.json'), 'ruff');
    expect(out[0].ruleId).toBe('F401');
    expect(out[1].ruleId).toBeUndefined();
    expect(out[2].ruleId).toBe('naming');
  });

  it('uses the given tool name and the annotation message', () => {
    const out = parseAnnotations(fixture('github-annotations.json'), 'ruff');
    expect(out.every((f) => f.tool === 'ruff')).toBe(true);
    expect(out[0].message).toBe("'os' imported but unused");
  });
});

describe('parseCodeScanningAlerts (DD-46)', () => {
  it('maps the rule severity and the most recent location', () => {
    const out = parseCodeScanningAlerts(fixture('github-code-scanning.json'));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      tool: 'CodeQL',
      ruleId: 'js/sql-injection',
      level: 'error',
      file: 'src/db.js',
      line: 18,
      message: 'This query depends on a user-provided value.',
      helpUri: 'https://codeql.github.com/codeql-query-help/javascript/js-sql-injection/',
    });
  });

  it('severity none is a note, and a missing help_uri falls back to html_url', () => {
    const out = parseCodeScanningAlerts(fixture('github-code-scanning.json'));
    expect(out[1].level).toBe('note');
    expect(out[1].helpUri).toBe('https://github.com/example/shop/security/code-scanning/8');
  });
});

type Call = { method: string; path: string };

function stubClient(handler: (method: string, p: string) => unknown | Promise<unknown>): { client: unknown; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    rest: async (method: string, p: string) => {
      calls.push({ method, path: p });
      return handler(method, p);
    },
  };
  return { client, calls };
}

const runsJson = (count: number, withAnnotations: number[]) => ({
  total_count: count,
  check_runs: Array.from({ length: count }, (_, i) => ({
    id: 100 + i,
    name: `check-${i}`,
    output: { annotations_count: withAnnotations.includes(i) ? 2 : 0 },
  })),
});

describe('fetchCiFindings (DD-46, FR-122)', () => {
  it('reads annotations only for check runs that have some, one call per run', async () => {
    const { client, calls } = stubClient((_m, p) => {
      if (p.includes('/commits/') && p.includes('check-runs')) return runsJson(3, [0, 2]);
      if (p.includes('/annotations')) return fixture('github-annotations.json');
      if (p.includes('code-scanning')) return [];
      return [];
    });
    const out = await fetchCiFindings(client as never, LINK, SHA);
    const annotationCalls = calls.filter((c) => c.path.includes('/annotations'));
    expect(annotationCalls.map((c) => c.path)).toEqual([
      expect.stringContaining('/check-runs/100/annotations'),
      expect.stringContaining('/check-runs/102/annotations'),
    ]);
    expect(annotationCalls.every((c) => c.method === 'GET')).toBe(true);
    expect(out.some((r) => r.tool === 'check-1')).toBe(false);
  });

  it('asks for the head commit check runs and the PR code-scanning alerts', async () => {
    const { client, calls } = stubClient((_m, p) => {
      if (p.includes('check-runs') && p.includes('/commits/')) return runsJson(0, []);
      return [];
    });
    await fetchCiFindings(client as never, LINK, SHA);
    expect(calls.some((c) => c.path.includes(`/repos/example/shop/commits/${SHA}/check-runs`))).toBe(true);
    expect(calls.some((c) => c.path.includes('/code-scanning/alerts') && c.path.includes('pr=42') && c.path.includes('state=open'))).toBe(true);
  });

  it('reads at most 10 check runs', async () => {
    const { client, calls } = stubClient((_m, p) => {
      if (p.includes('check-runs') && p.includes('/commits/')) return runsJson(12, Array.from({ length: 12 }, (_, i) => i));
      if (p.includes('/annotations')) return [];
      return [];
    });
    await fetchCiFindings(client as never, LINK, SHA);
    expect(calls.filter((c) => c.path.includes('/annotations'))).toHaveLength(10);
  });

  it('a 403 from code scanning marks that source unavailable and keeps the check runs', async () => {
    const { client } = stubClient((_m, p) => {
      if (p.includes('check-runs') && p.includes('/commits/')) return runsJson(1, [0]);
      if (p.includes('/annotations')) return fixture('github-annotations.json');
      if (p.includes('code-scanning')) throw new GitHubError('Advanced Security is off', 'forbidden', 403);
      return [];
    });
    const out = await fetchCiFindings(client as never, LINK, SHA);
    const cs = out.find((r) => r.tool === 'GitHub code scanning');
    expect(cs?.status).toBe('unavailable');
    expect(out.find((r) => r.tool === 'check-0')?.status).toBe('ok');
  });

  it('a 404 from code scanning is unavailable too', async () => {
    const { client } = stubClient((_m, p) => {
      if (p.includes('code-scanning')) throw new GitHubError('not found', 'notFound', 404);
      return [];
    });
    const out = await fetchCiFindings(client as never, LINK, SHA);
    expect(out.find((r) => r.tool === 'GitHub code scanning')?.status).toBe('unavailable');
  });

  it('another error gives status failed with a detail, and does not throw', async () => {
    const { client } = stubClient((_m, p) => {
      if (p.includes('code-scanning')) throw new GitHubError('server exploded', 'server', 500);
      return [];
    });
    const out = await fetchCiFindings(client as never, LINK, SHA);
    const cs = out.find((r) => r.tool === 'GitHub code scanning');
    expect(cs?.status).toBe('failed');
    expect(cs?.detail).toBeTruthy();
  });

  it('never throws, even when every call fails with a plain error', async () => {
    const { client } = stubClient(() => {
      throw new Error('network down');
    });
    await expect(fetchCiFindings(client as never, LINK, SHA)).resolves.toBeDefined();
  });

  it('code-scanning alerts come back as findings of the GitHub code scanning source', async () => {
    const { client } = stubClient((_m, p) => {
      if (p.includes('check-runs') && p.includes('/commits/')) return runsJson(0, []);
      if (p.includes('code-scanning')) return fixture('github-code-scanning.json');
      return [];
    });
    const out = await fetchCiFindings(client as never, LINK, SHA);
    const cs = out.find((r) => r.tool === 'GitHub code scanning');
    expect(cs?.status).toBe('ok');
    expect(cs?.findings).toHaveLength(2);
  });
});
