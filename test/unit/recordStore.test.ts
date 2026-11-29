// DD-18: review records on disk. Uses a temporary folder, no vscode.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { saveRecord, loadRecord, listRecords, writeRecordFile, recordFileName } from '../../src/state/recordStore';
import type { Note, PrInfo, ReviewRecord, Step, Tour } from '../../src/core/types';

function step(s: Partial<Step> & Pick<Step, 'id' | 'kind' | 'title' | 'verdict'>): Step {
  return { body: 'body', sectionIndex: 0, thread: [], visited: true, ...s } as Step;
}

function makeRecord(recordId: string, updatedAt: string, steps: Step[] = [], over: Partial<ReviewRecord> = {}): ReviewRecord {
  const pr: PrInfo = {
    id: 'github#42',
    spec: { host: 'github', number: 42 },
    repoRoot: '/repo',
    baseSha: 'b'.repeat(40),
    headSha: 'h'.repeat(40),
    commits: [],
    files: [],
    loadedAt: '2026-11-01T00:00:00.000Z',
  };
  const tour: Tour = {
    id: `tour-${recordId}`,
    prId: 'github#42',
    title: `Title ${recordId}`,
    setting: { domain: 'd', existingDesign: 'e', designChange: 'c' },
    mode: 'quick',
    sections: [],
    steps,
    createdAt: '2026-11-01T00:00:00.000Z',
  };
  const notes: Note[] = [];
  return {
    v: 3 as unknown as 4,
    status: 'open',
    recordId,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt,
    pr,
    tour,
    notes,
    ...over,
  };
}

describe('recordStore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptedreview-records-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('round trips a record through save and load', async () => {
    const rec = makeRecord('r1', '2026-11-02T00:00:00.000Z', [
      step({ id: 's1', kind: 'issue', title: 'A', verdict: 'accepted' }),
    ]);
    rec.notes.push({ id: 'n1', anchor: { file: 'a.ts', line: 3 }, body: 'hi', createdAt: rec.updatedAt, thread: [] });
    await saveRecord(dir, rec);
    expect(await loadRecord(dir, 'r1')).toEqual(rec);
    expect(await fs.readdir(dir)).toEqual(['r1.json']);
  });

  it('creates a missing folder on save', async () => {
    const nested = path.join(dir, 'a', 'b');
    await saveRecord(nested, makeRecord('r1', '2026-11-02T00:00:00.000Z'));
    expect(await loadRecord(nested, 'r1')).toBeDefined();
  });

  it('keeps overlapping saves of the same record consistent', async () => {
    const recs = [1, 2, 3, 4, 5].map((i) => makeRecord('r1', `2026-11-0${i}T00:00:00.000Z`));
    await Promise.all(recs.map((r) => saveRecord(dir, r)));
    expect(await loadRecord(dir, 'r1')).toEqual(recs[recs.length - 1]);
    expect(await fs.readdir(dir)).toEqual(['r1.json']);
  });

  it('lists records newest first and summarises judged, total and submitted', async () => {
    const a = makeRecord('a', '2026-11-01T10:00:00.000Z', [
      step({ id: 's1', kind: 'issue', title: 'accepted', verdict: 'accepted' }),
      step({ id: 's2', kind: 'issue', title: 'pending', verdict: 'pending' }),
      step({ id: 's3', kind: 'question', title: 'answered', verdict: 'pending', answer: 'yes' }),
      step({ id: 's4', kind: 'question', title: 'open question', verdict: 'pending' }),
      step({ id: 's5', kind: 'issue', title: 'withdrawn', verdict: 'withdrawn' }),
      step({ id: 's6', kind: 'context', title: 'context', verdict: 'pending' }),
    ]);
    const b = makeRecord('b', '2026-11-03T10:00:00.000Z', [], {
      submitted: { url: 'https://github.com/o/r/pull/42#pullrequestreview-1', at: '2026-11-03T11:00:00.000Z', event: 'COMMENT' },
    });
    const c = makeRecord('c', '2026-11-02T10:00:00.000Z', [], { parentId: 'a' });
    for (const r of [a, b, c]) await saveRecord(dir, r);

    const list = await listRecords(dir);
    expect(list.map((s) => s.recordId)).toEqual(['b', 'c', 'a']);
    expect(list[0]).toMatchObject({ recordId: 'b', submitted: true, judged: 0, total: 0, prId: 'github#42', title: 'Title b' });
    expect(list[1]).toMatchObject({ recordId: 'c', submitted: false, parentId: 'a' });
    expect(list[2]).toEqual({
      recordId: 'a',
      prId: 'github#42',
      title: 'Title a',
      updatedAt: '2026-11-01T10:00:00.000Z',
      judged: 2,
      total: 4,
      submitted: false,
      file: path.join(dir, 'a.json'),
    });
  });

  it('skips invalid JSON, wrong shapes and files whose record id does not match the name', async () => {
    await saveRecord(dir, makeRecord('good', '2026-11-02T00:00:00.000Z'));
    await fs.writeFile(path.join(dir, 'broken.json'), '{ not json', 'utf8');
    await fs.writeFile(path.join(dir, 'shape.json'), JSON.stringify({ v: 1, recordId: 'shape' }), 'utf8');
    await saveRecord(dir, makeRecord('other', '2026-11-02T00:00:00.000Z'));
    await fs.rename(path.join(dir, 'other.json'), path.join(dir, 'renamed.json'));

    const list = await listRecords(dir);
    expect(list.map((s) => s.recordId)).toEqual(['good']);
    expect(await loadRecord(dir, 'broken')).toBeUndefined();
    expect(await loadRecord(dir, 'shape')).toBeUndefined();
    expect(await loadRecord(dir, 'renamed')).toBeUndefined();
  });

  it('loadRecord returns undefined for a missing record', async () => {
    expect(await loadRecord(dir, 'nope')).toBeUndefined();
  });

  it('refuses a record id with a path separator or ".."', async () => {
    const rec = makeRecord('x', '2026-11-02T00:00:00.000Z');
    for (const bad of ['../evil', 'sub/dir', 'sub\\dir', '..', '']) {
      await expect(saveRecord(dir, { ...rec, recordId: bad })).rejects.toThrow();
      expect(() => recordFileName(bad)).toThrow();
    }
    await expect(loadRecord(dir, '../evil')).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('writeRecordFile writes atomically to an arbitrary path', async () => {
    const rec = makeRecord('export', '2026-11-02T00:00:00.000Z');
    const file = path.join(dir, 'exports', 'copy.json');
    await writeRecordFile(file, rec);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(rec);
    expect(await fs.readdir(path.join(dir, 'exports'))).toEqual(['copy.json']);
  });

  it('lists an empty array for a missing folder', async () => {
    expect(await listRecords(path.join(dir, 'does-not-exist'))).toEqual([]);
  });

  it('recordFileName appends .json', () => {
    expect(recordFileName('r-1')).toBe('r-1.json');
  });
});
