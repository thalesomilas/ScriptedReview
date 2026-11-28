import { describe, expect, it } from 'vitest';
import { GitHubClient, GitHubError, endpointFor, type FetchFn } from '../../src/host/githubApi';
import { fetchCiFindings, parseAnnotations, parseCodeScanningAlerts } from '../../src/host/githubChecks';

const link = { server: 'https://github.com', owner: 'o', repo: 'r', number: 7 };
const SHA = 'a'.repeat(40);

function client(routes: Record<string, { status?: number; body?: unknown }>, calls: string[] = []): GitHubClient {
  const fetch: FetchFn = async (url) => {
    const path = url.replace('https://api.github.com', '');
    calls.push(path);
    const hit = Object.entries(routes).find(([k]) => path.startsWith(k));
    const res = hit?.[1] ?? { status: 404, body: { message: 'Not Found' } };
    return new Response(JSON.stringify(res.body ?? {}), { status: res.status ?? 200 });
  };
  return new GitHubClient({ endpoint: endpointFor('github.com'), token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', fetch });
}

describe('parseAnnotations', () => {
  it('maps levels, rule and ranges and skips bad entries', () => {
    const out = parseAnnotations([
      { path: 'a.py', start_line: 3, end_line: 5, annotation_level: 'failure', title: 'E1', message: 'boom' },
      { path: 'b.py', start_line: 1, annotation_level: 'warning', message: 'w' },
      { path: 'c.py', start_line: 2, annotation_level: 'notice', message: 'n' },
      { path: 'd.py', message: 'no line' }, null, 5, { start_line: 1, message: 'no path' },
    ], 'lint');
    expect(out.map((f) => [f.file, f.level, f.ruleId, f.endLine])).toEqual([
      ['a.py', 'error', 'E1', 5], ['b.py', 'warning', undefined, undefined], ['c.py', 'note', undefined, undefined]]);
    expect(out[0].tool).toBe('lint');
    expect(parseAnnotations({}, 'x')).toEqual([]);
  });
});

describe('parseCodeScanningAlerts', () => {
  it('maps severity, tool, help uri', () => {
    const out = parseCodeScanningAlerts([
      { tool: { name: 'CodeQL' }, html_url: 'https://github.com/o/r/security/1', rule: { id: 'js/xss', severity: 'error', help_uri: 'https://docs/x' },
        most_recent_instance: { location: { path: 'src/a.js', start_line: 4, end_line: 6 }, message: { text: 'XSS' } } },
      { tool: { name: 'CodeQL' }, html_url: 'javascript:alert(1)', rule: { id: 'r2', severity: 'none', description: 'desc' },
        most_recent_instance: { location: { path: 'b.js', start_line: 1 } } },
      { rule: {}, most_recent_instance: {} },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ tool: 'CodeQL', ruleId: 'js/xss', level: 'error', file: 'src/a.js', line: 4, endLine: 6, helpUri: 'https://docs/x', message: 'XSS' });
    expect(out[1]).toMatchObject({ level: 'note', message: 'desc' });
    expect(out[1].helpUri).toBeUndefined();
  });
});

describe('fetchCiFindings', () => {
  it('reads annotations of check runs that have some, at most ten, plus code scanning', async () => {
    const runs = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, name: `job${i}`, output: { annotations_count: 1 } }));
    runs.push({ id: 999, name: 'quiet', output: { annotations_count: 0 } });
    const calls: string[] = [];
    const c = client({
      [`/repos/o/r/commits/${SHA}/check-runs`]: { body: { check_runs: runs } },
      '/repos/o/r/check-runs/': { body: [{ path: 'a.ts', start_line: 2, annotation_level: 'warning', message: 'm' }] },
      '/repos/o/r/code-scanning/alerts?pr=7&state=open&per_page=100': { body: [] },
    }, calls);
    const res = await fetchCiFindings(c, link, SHA);
    expect(res).toHaveLength(11);
    expect(res[0]).toMatchObject({ tool: 'job0', status: 'ok' });
    expect(res[0].findings).toHaveLength(1);
    expect(res[10]).toMatchObject({ tool: 'GitHub code scanning', status: 'ok', findings: [] });
    expect(calls.filter((p) => p.includes('/annotations?per_page=100'))).toHaveLength(10);
  });
  it('turns 403 and 404 into unavailable, other errors into failed, and never throws', async () => {
    const forbidden = client({
      [`/repos/o/r/commits/${SHA}/check-runs`]: { status: 403, body: { message: 'Resource not accessible' } },
      '/repos/o/r/code-scanning': { status: 404, body: { message: 'no analysis' } },
    });
    const res = await fetchCiFindings(forbidden, link, SHA);
    expect(res.map((r) => [r.tool, r.status])).toEqual([['GitHub checks', 'unavailable'], ['GitHub code scanning', 'unavailable']]);
    const broken = client({
      [`/repos/o/r/commits/${SHA}/check-runs`]: { status: 500, body: { message: 'oops' } },
      '/repos/o/r/code-scanning': { body: [] },
    });
    const r2 = await fetchCiFindings(broken, link, SHA);
    expect(r2[0].status).toBe('failed');
    expect(r2[0].detail).toBeTruthy();
    expect(r2[1].status).toBe('ok');
    const throwing = { rest: async () => { throw new GitHubError('x', 'network'); } } as unknown as GitHubClient;
    expect((await fetchCiFindings(throwing, link, SHA)).every((r) => r.status === 'failed')).toBe(true);
  });
  it('rejects malformed owner, repo and sha without a request', async () => {
    const calls: string[] = [];
    const c = client({}, calls);
    for (const [l, sha] of [[{ ...link, owner: '../x' }, SHA], [{ ...link, repo: 'a/b' }, SHA], [link, 'zz; rm'], [{ ...link, number: 0 }, SHA]] as const) {
      const res = await fetchCiFindings(c, l, sha);
      expect(res[0].status).toBe('failed');
    }
    expect(calls).toEqual([]);
  });
});
