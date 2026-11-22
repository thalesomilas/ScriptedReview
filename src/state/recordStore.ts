// Review records on disk (DD-18). Node fs and path only: no vscode import. The extension passes its
// storage folder in; tests pass a temporary folder.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ReviewRecord } from '../core/types';

export interface RecordSummary {
  recordId: string;
  prId: string;
  title: string;
  updatedAt: string;
  judged: number;
  total: number;
  submitted: boolean;
  parentId?: string;
  file: string;
}

const EXT = '.json';

export function recordFileName(recordId: string): string {
  if (!recordId || /[\\/\0]/.test(recordId) || recordId.includes('..')) {
    throw new Error(`Invalid record id: ${JSON.stringify(recordId)}`);
  }
  return `${recordId}${EXT}`;
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** Shape check for a parsed record. `expectedId` is the record id the file name gives. */
function isRecord(value: unknown, expectedId: string): value is ReviewRecord {
  const r = obj(value);
  if (!r || (r.v !== 2 && r.v !== 3 && r.v !== 4) || r.recordId !== expectedId) return false;
  const pr = obj(r.pr);
  if (!pr || typeof pr.baseSha !== 'string' || typeof pr.headSha !== 'string') return false;
  if (r.tour !== undefined) {
    const tour = obj(r.tour);
    if (!tour || !Array.isArray(tour.steps)) return false;
  }
  return Array.isArray(r.notes);
}

// Writes to the same file are chained, so two overlapping saves of one record cannot clash on the
// shared ".tmp" name.
const writeQueues = new Map<string, Promise<void>>();

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_BACKOFF_MS = [50, 100, 200];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Renames, retrying up to 3 times with backoff on transient Windows errors (AV scanners, indexers). */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= RENAME_BACKOFF_MS.length || !RETRY_CODES.has(code)) throw err;
      await sleep(RENAME_BACKOFF_MS[attempt]);
    }
  }
}

/** Writes text to `file` through a unique temp file and a rename; writes to one file never overlap. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  const target = path.resolve(file);
  const run = async (): Promise<void> => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await fs.writeFile(tmp, text, 'utf8');
      await renameRetry(tmp, target);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  };
  const prev = writeQueues.get(target) ?? Promise.resolve();
  const next = prev.then(run);
  const tail = next.catch(() => undefined); // the queue itself never rejects
  writeQueues.set(target, tail);
  try {
    await next;
  } finally {
    if (writeQueues.get(target) === tail) writeQueues.delete(target);
  }
}

export function writeRecordFile(file: string, rec: ReviewRecord): Promise<void> {
  return writeFileAtomic(file, JSON.stringify(rec, null, 2));
}

export async function saveRecord(dir: string, rec: ReviewRecord): Promise<void> {
  await writeRecordFile(path.join(dir, recordFileName(rec.recordId)), rec);
}

async function readRecordFile(file: string, expectedId: string): Promise<ReviewRecord | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(data, expectedId) ? data : undefined;
}

export async function loadRecord(dir: string, recordId: string): Promise<ReviewRecord | undefined> {
  const file = path.join(dir, recordFileName(recordId));
  return readRecordFile(file, recordId);
}

function summarise(rec: ReviewRecord, file: string): RecordSummary {
  let judged = 0;
  let total = 0;
  for (const raw of rec.tour?.steps ?? []) {
    const step = obj(raw);
    if (!step) continue;
    const isJudgeable = (step.kind === 'issue' || step.kind === 'question') && step.verdict !== 'withdrawn';
    if (!isJudgeable) continue;
    total++;
    const answered = step.kind === 'question' && !!step.answer;
    if (step.verdict !== 'pending' || answered) judged++;
  }
  const summary: RecordSummary = {
    recordId: rec.recordId,
    prId: typeof rec.tour?.prId === 'string' ? rec.tour.prId : rec.pr.id,
    title: typeof rec.tour?.title === 'string' ? rec.tour.title : '',
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
    judged,
    total,
    submitted: !!rec.submitted || (rec.submissions?.length ?? 0) > 0,
    file,
  };
  if (rec.parentId !== undefined) summary.parentId = rec.parentId;
  return summary;
}

/** Summaries of every valid record in `dir`, newest first. A missing folder gives []. Invalid files are skipped. */
export async function listRecords(dir: string): Promise<RecordSummary[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const out: RecordSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(EXT)) continue;
    const file = path.join(dir, name);
    const rec = await readRecordFile(file, name.slice(0, -EXT.length));
    if (rec) out.push(summarise(rec, file));
  }
  out.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
  });
  return out;
}
