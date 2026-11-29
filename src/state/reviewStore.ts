// v1.2 (DD-27): reviews in the repository's .pr folder. Node fs and path only: no vscode import.
// Layout: <reviewsRoot>/<key>/review.json (ReviewRecord v4, portable) and review.md (report).
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isReviewRecord, judgedCount, portableRecord, restoreRecord, submissionsOf } from '../core/record';
import type { LocalReviewInfo, PrInfo, PrLink, ReviewRecord, ReviewStatus, Submission } from '../core/types';
import { listRecords, loadRecord as loadLegacyRecord, writeFileAtomic } from './recordStore';

export const RECORD_FILE = 'review.json';
export const REPORT_FILE = 'review.md';

export interface ReviewSummary {
  recordId: string;
  key: string;              // folder name, e.g. "feature-improvements@280dd01" or "pr-42@1a2b3c4-2"; legacy: the record id
  dir: string;              // absolute folder (legacy: the extension storage folder)
  file: string;             // absolute path of review.json (legacy: <recordId>.json)
  report?: string;          // absolute path of review.md when it exists (never for legacy)
  title: string;            // walk title; the PR title or prLabel when the review has no walk
  prId: string;
  prLabel: string;          // "PR #42", "MR !42", or the head branch, e.g. "feature/improvements"
  headSha: string;
  status: ReviewStatus;
  updatedAt: string;
  completedAt?: string;
  openAtFinish?: number;     // findings left open when the reviewer finished it as completed
  judged: number;
  total: number;
  submitted: boolean;
  submissions: Submission[];  // v1.3, oldest first (a v3 `submitted` is one entry)
  link?: PrLink;            // v1.3: the GitHub PR, when known
  branch?: string;          // v1.3: head branch of a git-range review
  parentId?: string;
  legacy: boolean;          // true for v1.1 records in the extension storage
  stepTitles: string[];     // titles of the non-overview, non-withdrawn steps (for the Reviews search)
}

const KEY_MAX = 60;
const REF_PREFIXES = [/^refs\/heads\//, /^refs\/scriptedreview\//, /^refs\/remotes\/[^/]+\//];

function stripRef(ref: string): string {
  let out = ref;
  for (const p of REF_PREFIXES) out = out.replace(p, '');
  return out;
}

/** Folder key without the collision suffix: pr-42@1a2b3c4, mr-7@1a2b3c4, feature-improvements@280dd01, head@280dd01. */
export function reviewKey(pr: PrInfo): string {
  const head7 = pr.headSha.slice(0, 7);
  const { host, number } = pr.spec;
  if (host === 'github' && number !== undefined) return `pr-${number}@${head7}`;
  if (host === 'gitlab' && number !== undefined) return `mr-${number}@${head7}`;
  const name = stripRef(pr.spec.headRef ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, KEY_MAX)
    .replace(/^[-.]+|[-.]+$/g, '');
  return `${name || 'head'}@${head7}`;
}

function prLabel(pr: PrInfo): string {
  const { host, number } = pr.spec;
  if (host === 'github' && number !== undefined) return `PR #${number}`;
  if (host === 'gitlab' && number !== undefined) return `MR !${number}`;
  const ref = stripRef(pr.spec.headRef ?? '');
  return ref || pr.headSha.slice(0, 7);
}

// Which folder holds which record id. Saves are serialised so two new records cannot pick one folder.
const dirCache = new Map<string, string>();
let saveChain: Promise<unknown> = Promise.resolve();

const cacheKey = (root: string, recordId: string): string => `${path.resolve(root)}|${recordId}`;

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

async function recordIdIn(dir: string): Promise<string | undefined> {
  const raw = await readJson(path.join(dir, RECORD_FILE)) as { recordId?: unknown } | undefined;
  return typeof raw?.recordId === 'string' ? raw.recordId : undefined;
}

async function subfolders(root: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));
  } catch {
    return [];
  }
}

export async function findReviewDir(reviewsRoot: string, recordId: string): Promise<string | undefined> {
  const ck = cacheKey(reviewsRoot, recordId);
  const cached = dirCache.get(ck);
  if (cached && (await recordIdIn(cached)) === recordId) return cached;
  dirCache.delete(ck);
  for (const dir of await subfolders(path.resolve(reviewsRoot))) {
    if ((await recordIdIn(dir)) === recordId) {
      dirCache.set(ck, dir);
      return dir;
    }
  }
  return undefined;
}

async function allocateDir(root: string, rec: ReviewRecord): Promise<string> {
  const base = reviewKey(rec.pr);
  for (let n = 1; ; n++) {
    const dir = path.join(root, n === 1 ? base : `${base}-${n}`);
    const holder = await recordIdIn(dir);
    if (holder === rec.recordId) return dir;
    // A review.json that cannot be parsed still belongs to somebody: never overwrite it.
    if (holder === undefined && !(await exists(path.join(dir, RECORD_FILE)))) return dir;
  }
}

/** Resolves when every queued and in-flight saveReview has finished (successfully or not). */
export async function settled(): Promise<void> {
  let chain: Promise<unknown>;
  do {
    chain = saveChain;
    await chain;
  } while (chain !== saveChain);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Regex matching `p` with either slash style; case-insensitive on Windows. */
function pathPattern(p: string): RegExp | undefined {
  const trimmed = p.replace(/[\\/]+$/, '');
  if (trimmed.length < 2 || trimmed === '.') return undefined;
  const src = trimmed.split(/[\\/]+/).map(escapeRe).join('[\\\\/]+');
  return new RegExp(`${src}(?![A-Za-z0-9_-])`, process.platform === 'win32' ? 'gi' : 'g');
}

/** Deep copy of `value` with the repo root replaced by "." and the home folder by "~" in every string (R15). */
function scrub<T>(value: T, repoRoot: string): T {
  const rules: Array<[RegExp, string]> = [];
  const root = pathPattern(repoRoot);
  if (root) rules.push([root, '.']);
  let home: RegExp | undefined;
  try { home = pathPattern(os.homedir()); } catch { home = undefined; }
  if (home) rules.push([home, '~']);
  const apply = (s: string): string => rules.reduce((acc, [re, to]) => acc.replace(re, () => to), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return apply(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x);
      return o;
    }
    return v;
  };
  return walk(value) as T;
}

/**
 * Writes review.json (portable: repoRoot ".", no files[].hunks, empty overview body) and review.md atomically.
 * Reuses the folder that already holds rec.recordId; otherwise allocates reviewKey(rec.pr) with a -2, -3 … suffix
 * if that folder holds another record. Absolute repo and home paths are scrubbed from both files.
 * Returns the absolute folder path; rejects when a write fails.
 */
export function saveReview(reviewsRoot: string, rec: ReviewRecord, report: string): Promise<string> {
  const run = async (): Promise<string> => {
    const root = path.resolve(reviewsRoot);
    const repoRoot = rec.pr.repoRoot;
    const portable = scrub(portableRecord(rec), repoRoot);
    const dir = (await findReviewDir(root, rec.recordId)) ?? (await allocateDir(root, rec));
    dirCache.set(cacheKey(root, rec.recordId), dir);
    summaryCache.delete(path.join(dir, RECORD_FILE));
    await writeFileAtomic(path.join(dir, RECORD_FILE), `${JSON.stringify(portable, null, 2)}\n`);
    await writeFileAtomic(path.join(dir, REPORT_FILE), scrub(report, repoRoot));
    summaryCache.delete(path.join(dir, RECORD_FILE));
    return dir;
  };
  const next = saveChain.then(run);
  saveChain = next.catch(() => undefined);
  return next;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function summarise(rec: ReviewRecord, where: { key: string; dir: string; file: string; report?: string; legacy: boolean }): ReviewSummary {
  const { judged, total } = judgedCount(rec.tour);
  const label = prLabel(rec.pr);
  const walkTitle = typeof rec.tour?.title === 'string' ? rec.tour.title : '';
  const submissions = submissionsOf(rec);
  const s: ReviewSummary = {
    recordId: rec.recordId,
    ...where,
    title: walkTitle || (typeof rec.pr.title === 'string' && rec.pr.title ? rec.pr.title : label),
    prId: typeof rec.tour?.prId === 'string' ? rec.tour.prId : rec.pr.id,
    prLabel: label,
    headSha: rec.pr.headSha,
    status: rec.status === 'completed' ? 'completed' : 'open', // v2 has no status
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
    judged,
    total,
    submitted: submissions.length > 0,
    submissions,
    stepTitles: (rec.tour?.steps ?? []).filter((x) => x.kind !== 'overview' && x.verdict !== 'withdrawn').map((x) => x.title),
  };
  if (!where.report) delete s.report;
  if (rec.completedAt) s.completedAt = rec.completedAt;
  if (rec.openAtFinish) s.openAtFinish = rec.openAtFinish;
  if (rec.parentId !== undefined) s.parentId = rec.parentId;
  if (rec.pr.link) s.link = rec.pr.link;
  else if (rec.pr.spec.number === undefined && rec.pr.spec.headRef) s.branch = stripRef(rec.pr.spec.headRef);
  return s;
}

/** The inbox's view of a local review (DD-37). */
export function toLocalReviewInfo(s: ReviewSummary): LocalReviewInfo {
  const info: LocalReviewInfo = {
    recordId: s.recordId,
    key: s.key,
    file: s.file,
    title: s.title,
    headSha: s.headSha,
    status: s.status,
    updatedAt: s.updatedAt,
    judged: s.judged,
    total: s.total,
    submissions: s.submissions,
    legacy: s.legacy,
  };
  if (s.link) info.link = s.link;
  if (s.branch) info.branch = s.branch;
  return info;
}

const summaryCache = new Map<string, { mtimeMs: number; size: number; summary: ReviewSummary }>();

/** Summaries of every valid review in reviewsRoot and, if given, legacy v1.1 records in legacyDir. Newest first. Missing folders give []. Unreadable records are skipped (reported through onSkip). */
export async function listReviews(reviewsRoot: string, legacyDir?: string, onSkip?: (where: string, err: unknown) => void): Promise<ReviewSummary[]> {
  const out: ReviewSummary[] = [];
  for (const dir of await subfolders(path.resolve(reviewsRoot))) {
    const file = path.join(dir, RECORD_FILE);
    try {
      const report = path.join(dir, REPORT_FILE);
      const reportFile = (await exists(report)) ? report : undefined;
      let st;
      try { st = await fs.stat(file); } catch { continue; }
      const hit = summaryCache.get(file);
      let summary: ReviewSummary;
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) summary = { ...hit.summary };
      else {
        const raw = await readJson(file);
        if (!isReviewRecord(raw)) continue;
        summary = summarise(raw, { key: path.basename(dir), dir, file, legacy: false });
        summaryCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, summary: { ...summary } });
      }
      if (reportFile) summary.report = reportFile;
      else delete summary.report;
      out.push(summary);
    } catch (err) {
      onSkip?.(dir, err);
    }
  }
  if (legacyDir) {
    for (const l of await listRecords(legacyDir)) {
      try {
        const rec = await loadLegacyRecord(legacyDir, l.recordId);
        if (rec) out.push(summarise(rec, { key: l.recordId, dir: legacyDir, file: l.file, legacy: true }));
      } catch (err) {
        onSkip?.(l.file, err);
      }
    }
  }
  out.sort((a, b) => (a.updatedAt === b.updatedAt ? (a.key < b.key ? -1 : 1) : a.updatedAt < b.updatedAt ? 1 : -1));
  return out;
}

/**
 * Reads a review.json (or a legacy <id>.json) and returns a complete in-memory v4 record: repoRoot set to the
 * given repo root, overview body rebuilt from the setting, v2 upgraded (status 'open'). Undefined if invalid.
 */
export async function loadReview(file: string, repoRoot: string): Promise<ReviewRecord | undefined> {
  return restoreRecord(await readJson(file), repoRoot);
}

/** Removes a review: our files in its folder (then the folder if empty) for .pr reviews, the single file for legacy ones. */
export async function deleteReview(summary: Pick<ReviewSummary, 'dir' | 'file' | 'legacy'>): Promise<void> {
  const opts = { force: true, maxRetries: 3, retryDelay: 50 };
  if (summary.legacy) {
    await settled();
    await fs.rm(summary.file, opts);
    return;
  }
  if (path.basename(summary.file) !== RECORD_FILE || path.dirname(path.resolve(summary.file)) !== path.resolve(summary.dir)) {
    throw new Error(`Refusing to delete ${summary.dir}: it is not a ScriptedReview review folder.`);
  }
  await settled(); // a save in flight would recreate the files
  const dir = path.resolve(summary.dir);
  summaryCache.delete(path.join(dir, RECORD_FILE));
  let names: string[] = [];
  try { names = await fs.readdir(dir); } catch { /* folder already gone */ }
  const ours = (n: string): boolean =>
    n === RECORD_FILE || n === REPORT_FILE || (n.endsWith('.tmp') && (n.startsWith(`${RECORD_FILE}.`) || n.startsWith(`${REPORT_FILE}.`)));
  for (const n of names) if (ours(n)) await fs.rm(path.join(dir, n), opts);
  try {
    await fs.rmdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw err;
  }
  for (const [k, v] of dirCache) if (v === dir) dirCache.delete(k);
}
