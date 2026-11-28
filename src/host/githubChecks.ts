// v1.4 (DD-46): CI results of a GitHub PR: check-run annotations and code-scanning alerts. No 'vscode'.
// Owner: Dev B. Contract by the lead — change signatures only by agreement.
import { GitHubError, type GitHubClient } from './githubApi';
import type { AnalysisRunStatus, FindingLevel, PrLink, RawFinding } from '../core/types';

export interface CiSourceResult {
  tool: string;                // check-run name, or "GitHub code scanning"
  status: AnalysisRunStatus;   // 'ok' | 'unavailable' (403/404) | 'failed'
  detail?: string;
  findings: RawFinding[];      // file = repository path as GitHub gives it
}

const CODE_SCANNING = 'GitHub code scanning';
const MAX_CHECK_RUNS = 10;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined);
const http = (v: unknown): string | undefined => { const s = str(v); return s && /^https?:\/\//i.test(s) ? s : undefined; };

/** Check-run annotations → RawFinding (failure → error, warning → warning, notice → note; rule = title when present). */
export function parseAnnotations(json: unknown, tool: string): RawFinding[] {
  const out: RawFinding[] = [];
  if (!Array.isArray(json)) return out;
  for (const item of json) {
    const a = rec(item);
    const file = str(a.path);
    const line = posInt(a.start_line);
    const message = str(a.message) ?? str(a.title);
    if (!file || !line || !message) continue;
    const sev = str(a.annotation_level);
    const level: FindingLevel = sev === 'failure' ? 'error' : sev === 'warning' ? 'warning' : 'note';
    const end = posInt(a.end_line);
    const f: RawFinding = { tool, level, message, file, line };
    const title = str(a.title);
    if (title) f.ruleId = title;
    if (end && end > line) f.endLine = end;
    const col = posInt(a.start_column);
    if (col) f.column = col;
    out.push(f);
  }
  return out;
}

/** Code-scanning alerts → RawFinding (tool = alert.tool.name; rule.severity error/warning/note, none → note; help = rule.help_uri ?? html_url). */
export function parseCodeScanningAlerts(json: unknown): RawFinding[] {
  const out: RawFinding[] = [];
  if (!Array.isArray(json)) return out;
  for (const item of json) {
    const a = rec(item);
    const loc = rec(rec(a.most_recent_instance).location);
    const file = str(loc.path);
    const line = posInt(loc.start_line);
    const rule = rec(a.rule);
    const message = str(rec(rec(a.most_recent_instance).message).text) ?? str(rule.description) ?? str(rule.name);
    if (!file || !line || !message) continue;
    const sev = str(rule.severity);
    const level: FindingLevel = sev === 'error' ? 'error' : sev === 'warning' ? 'warning' : 'note';
    const f: RawFinding = { tool: str(rec(a.tool).name) ?? CODE_SCANNING, level, message, file, line };
    const id = str(rule.id);
    if (id) f.ruleId = id;
    const end = posInt(loc.end_line);
    if (end && end > line) f.endLine = end;
    const col = posInt(loc.start_column);
    if (col) f.column = col;
    const help = http(rule.help_uri) ?? http(a.html_url);
    if (help) f.helpUri = help;
    out.push(f);
  }
  return out;
}

const SLUG = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-fA-F]{7,64}$/;

function failure(tool: string, e: unknown): CiSourceResult {
  if (e instanceof GitHubError && (e.kind === 'forbidden' || e.kind === 'notFound')) {
    return { tool, status: 'unavailable', detail: e.kind === 'forbidden' ? 'not permitted for this token' : 'not available', findings: [] };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { tool, status: 'failed', detail: msg.slice(0, 200), findings: [] };
}

/**
 * GET /repos/{o}/{r}/commits/{headSha}/check-runs?per_page=100 → runs with output.annotations_count > 0 (at most 10)
 * → GET /repos/{o}/{r}/check-runs/{id}/annotations?per_page=100 (one page each), one result per check run;
 * plus GET /repos/{o}/{r}/code-scanning/alerts?pr={n}&state=open&per_page=100 as one result "GitHub code scanning".
 * A GitHubError 'forbidden' or 'notFound' gives status 'unavailable' for that source; other errors 'failed' with the
 * (already redacted) message. Never throws.
 */
export async function fetchCiFindings(client: GitHubClient, link: PrLink, headSha: string): Promise<CiSourceResult[]> {
  if (!SLUG.test(link.owner) || !SLUG.test(link.repo) || !SHA.test(headSha) || !Number.isInteger(link.number) || link.number < 1) {
    return [{ tool: 'GitHub checks', status: 'failed', detail: 'invalid repository or commit', findings: [] }];
  }
  const repo = `/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}`;
  const results: CiSourceResult[] = [];
  try {
    const res = await client.rest<unknown>('GET', `${repo}/commits/${headSha}/check-runs?per_page=100`);
    const runs = Array.isArray(rec(res).check_runs) ? (rec(res).check_runs as unknown[]) : [];
    const withNotes = runs
      .map(rec)
      .filter((r) => typeof r.id === 'number' && Number.isInteger(r.id) && (posInt(rec(r.output).annotations_count) ?? 0) > 0)
      .slice(0, MAX_CHECK_RUNS);
    for (const r of withNotes) {
      const name = str(r.name) ?? 'GitHub check';
      try {
        const ann = await client.rest<unknown>('GET', `${repo}/check-runs/${r.id as number}/annotations?per_page=100`);
        results.push({ tool: name, status: 'ok', findings: parseAnnotations(ann, name) });
      } catch (e) { results.push(failure(name, e)); }
    }
  } catch (e) { results.push(failure('GitHub checks', e)); }
  try {
    const res = await client.rest<unknown>('GET', `${repo}/code-scanning/alerts?pr=${link.number}&state=open&per_page=100`);
    results.push({ tool: CODE_SCANNING, status: 'ok', findings: parseCodeScanningAlerts(res) });
  } catch (e) { results.push(failure(CODE_SCANNING, e)); }
  return results;
}
