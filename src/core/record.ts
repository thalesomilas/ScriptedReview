// Pure helpers for review records. No vscode import.
import { settingMarkdown } from './render';
import type { ReviewRecord, Submission, Tour } from './types';

/** `rec-<base36 time>-<random4>`; `rand` is injectable for tests. */
export function newRecordId(now: Date, rand: () => number = Math.random): string {
  let suffix = '';
  while (suffix.length < 4) suffix += Math.floor(rand() * 36).toString(36);
  return `rec-${now.getTime().toString(36)}-${suffix.slice(0, 4)}`;
}

/** Pinned SHAs of the record that are not available in the local repository (fetch them before a replay). */
export function missingShas(rec: ReviewRecord, exists: (sha: string) => boolean): string[] {
  const out: string[] = [];
  for (const sha of [rec.pr.headSha, rec.pr.baseSha]) if (!out.includes(sha) && !exists(sha)) out.push(sha);
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Shape guard for a persisted record; never throws. */
export function isReviewRecord(x: unknown): x is ReviewRecord {
  try {
    if (!isObj(x) || (x.v !== 2 && x.v !== 3 && x.v !== 4) || typeof x.recordId !== 'string' || !x.recordId) return false;
    if (!isObj(x.pr) || typeof x.pr.baseSha !== 'string' || typeof x.pr.headSha !== 'string' || !isObj(x.pr.spec)) return false;
    if (x.tour !== undefined) {
      if (!isObj(x.tour) || !Array.isArray(x.tour.sections) || !Array.isArray(x.tour.steps)) return false;
      for (const s of x.tour.steps) {
        if (!isObj(s) || typeof s.id !== 'string' || typeof s.kind !== 'string') return false;
        if (s.thread !== undefined && !Array.isArray(s.thread)) return false;
      }
    }
    if (x.analysis !== undefined) {
      const a = x.analysis;
      if (!isObj(a) || !Array.isArray(a.runs) || !Array.isArray(a.findings)) return false;
      for (const f of a.findings) if (!isObj(f) || typeof f.id !== 'string' || !isObj(f.anchor)) return false;
    }
    if (x.submissions !== undefined && !Array.isArray(x.submissions)) return false;
    if (x.drafts !== undefined && !Array.isArray(x.drafts)) return false;
    if (x.notes !== undefined) {
      if (!Array.isArray(x.notes)) return false;
      for (const n of x.notes) if (!isObj(n) || typeof n.id !== 'string') return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** v3 `submitted` becomes one entry of `submissions` (kept if submissions already exist). Never returns undefined entries. */
export function submissionsOf(rec: Pick<ReviewRecord, 'submitted' | 'submissions'>): Submission[] {
  const list = Array.isArray(rec.submissions) ? rec.submissions.filter((s) => isObj(s) && typeof s.url === 'string') : [];
  if (list.length === 0 && rec.submitted && typeof rec.submitted.url === 'string') {
    return [{ event: rec.submitted.event, url: rec.submitted.url, at: rec.submitted.at }];
  }
  return list;
}

/** Copy for the repository's .pr folder: no absolute path, no lazily filled hunk counts, no overview text (DD-27). */
export function portableRecord(rec: ReviewRecord): ReviewRecord {
  const copy = JSON.parse(JSON.stringify(rec)) as ReviewRecord;
  copy.v = 4;
  const subs = submissionsOf(copy);
  delete copy.submitted;
  if (subs.length > 0) copy.submissions = subs; else delete copy.submissions;
  if (!copy.drafts?.length) delete copy.drafts;
  if (!copy.analysis || (copy.analysis.runs.length === 0 && copy.analysis.findings.length === 0)) delete copy.analysis;
  copy.pr.repoRoot = '.';
  for (const f of copy.pr.files ?? []) delete f.hunks;
  for (const s of copy.tour?.steps ?? []) if (s.id === 'overview' || s.kind === 'overview') s.body = '';
  return copy;
}

/** Inverse of portableRecord for a parsed file: upgrades v2 and v3 to v4, fills repoRoot and the overview body. Undefined if invalid. */
export function restoreRecord(raw: unknown, repoRoot: string): ReviewRecord | undefined {
  if (!isReviewRecord(raw)) return undefined;
  const rec = JSON.parse(JSON.stringify(raw)) as ReviewRecord;
  if ((rec.v as number) === 2) rec.status = 'open';
  rec.v = 4;
  const subs = submissionsOf(rec);
  delete rec.submitted;
  if (subs.length > 0) rec.submissions = subs; else delete rec.submissions;
  if (!Array.isArray(rec.drafts)) delete rec.drafts;
  if (rec.status !== 'completed') rec.status = 'open';
  rec.pr.repoRoot = repoRoot;
  if (!Array.isArray(rec.pr.files)) rec.pr.files = [];
  if (!Array.isArray(rec.pr.commits)) rec.pr.commits = [];
  if (!Array.isArray(rec.notes)) rec.notes = [];
  for (const n of rec.notes) if (!Array.isArray(n.thread)) n.thread = [];
  for (const f of rec.analysis?.findings ?? []) if (!Array.isArray(f.thread)) f.thread = [];
  const setting = rec.tour?.setting;
  for (const s of rec.tour?.steps ?? []) {
    if (!Array.isArray(s.thread)) s.thread = [];
    if ((s.id === 'overview' || s.kind === 'overview') && !s.body && setting) s.body = settingMarkdown(setting);
  }
  return rec;
}

/** Issue steps and question steps that are not withdrawn; judged = a verdict or an answer was given. */
export function judgedCount(tour: Tour | undefined): { judged: number; total: number } {
  const need = (tour?.steps ?? []).filter((s) => (s.kind === 'issue' || s.kind === 'question') && s.verdict !== 'withdrawn');
  const judged = need.filter((s) => s.verdict !== 'pending' || (s.kind === 'question' && s.answer !== undefined)).length;
  return { judged, total: need.length };
}
