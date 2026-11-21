import { describe, it, expect } from 'vitest';
import { parseUnifiedDiff, changedRanges } from '../../src/core/diffParse';

const MODIFIED = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@',
  ' line one',
  '-old two',
  '+new two',
  ' line three',
  '@@ -10,2 +10,3 @@ function foo() {',
  ' ctx ten',
  '+added eleven',
  ' ctx twelve',
  '',
].join('\n');

const ADDED = [
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,2 @@',
  '+export const a = 1;',
  '+export const b = 2;',
  '',
].join('\n');

const DELETED = [
  'diff --git a/src/gone.ts b/src/gone.ts',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/src/gone.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-gone 1',
  '-gone 2',
  '',
].join('\n');

const RENAMED = [
  'diff --git a/src/old.ts b/src/renamed.ts',
  'similarity index 90%',
  'rename from src/old.ts',
  'rename to src/renamed.ts',
  'index 5555555..6666666 100644',
  '--- a/src/old.ts',
  '+++ b/src/renamed.ts',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '-old',
  '+renamed',
  '',
].join('\n');

const PURE_RENAME = [
  'diff --git a/x.ts b/y.ts',
  'similarity index 100%',
  'rename from x.ts',
  'rename to y.ts',
  '',
].join('\n');

const BINARY = [
  'diff --git a/img.bin b/img.bin',
  'index 7777777..8888888 100644',
  'Binary files a/img.bin and b/img.bin differ',
  '',
].join('\n');

const NO_NEWLINE = [
  'diff --git a/x.txt b/x.txt',
  'index 1..2 100644',
  '--- a/x.txt',
  '+++ b/x.txt',
  '@@ -1 +1 @@',
  '-a',
  '\\ No newline at end of file',
  '+a',
  '\\ No newline at end of file',
  '',
].join('\n');

const covers = (ranges: Array<[number, number]> | undefined, n: number): boolean =>
  (ranges ?? []).some(([s, e]) => n >= s && n <= e);

describe('parseUnifiedDiff', () => {
  it('parses a modified file with two hunks and base/head line numbers', () => {
    const [fd] = parseUnifiedDiff(MODIFIED);
    expect(fd.path).toBe('src/a.ts');
    expect(fd.status).toBe('modified');
    expect(fd.binary).toBe(false);
    expect(fd.hunks).toHaveLength(2);

    const [h1, h2] = fd.hunks;
    expect(h1.baseStart).toBe(1);
    expect(h1.headStart).toBe(1);
    expect(h2.baseStart).toBe(10);
    expect(h2.headStart).toBe(10);
    expect(h2.header).toContain('function foo()');

    const h1l = h1.lines;
    expect(h1l.map((l) => l.op)).toEqual([' ', '-', '+', ' ']);
    expect(h1l[0]).toMatchObject({ op: ' ', text: 'line one', baseLine: 1, headLine: 1 });
    expect(h1l[1]).toMatchObject({ op: '-', text: 'old two', baseLine: 2 });
    expect(h1l[1].headLine).toBeUndefined();
    expect(h1l[2]).toMatchObject({ op: '+', text: 'new two', headLine: 2 });
    expect(h1l[2].baseLine).toBeUndefined();
    expect(h1l[3]).toMatchObject({ op: ' ', text: 'line three', baseLine: 3, headLine: 3 });

    const h2l = h2.lines;
    expect(h2l[0]).toMatchObject({ op: ' ', text: 'ctx ten', baseLine: 10, headLine: 10 });
    expect(h2l[1]).toMatchObject({ op: '+', text: 'added eleven', headLine: 11 });
    expect(h2l[2]).toMatchObject({ op: ' ', text: 'ctx twelve', baseLine: 11, headLine: 12 });
  });

  it('parses an added file', () => {
    const [fd] = parseUnifiedDiff(ADDED);
    expect(fd.path).toBe('src/new.ts');
    expect(fd.status).toBe('added');
    expect(fd.oldPath).toBeUndefined();
    expect(fd.hunks[0].lines.map((l) => l.headLine)).toEqual([1, 2]);
    expect(fd.hunks[0].lines.every((l) => l.baseLine === undefined)).toBe(true);
  });

  it('parses a deleted file using the base path', () => {
    const [fd] = parseUnifiedDiff(DELETED);
    expect(fd.path).toBe('src/gone.ts');
    expect(fd.status).toBe('deleted');
    expect(fd.hunks[0].lines.map((l) => l.baseLine)).toEqual([1, 2]);
    expect(fd.hunks[0].lines.every((l) => l.headLine === undefined)).toBe(true);
  });

  it('parses a renamed file with oldPath and similarity', () => {
    const [fd] = parseUnifiedDiff(RENAMED);
    expect(fd.status).toBe('renamed');
    expect(fd.path).toBe('src/renamed.ts');
    expect(fd.oldPath).toBe('src/old.ts');
    expect(fd.hunks).toHaveLength(1);
  });

  it('parses a pure rename with no hunks', () => {
    const [fd] = parseUnifiedDiff(PURE_RENAME);
    expect(fd.status).toBe('renamed');
    expect(fd.path).toBe('y.ts');
    expect(fd.oldPath).toBe('x.ts');
    expect(fd.hunks).toEqual([]);
  });

  it('marks binary files and has no hunks', () => {
    const [fd] = parseUnifiedDiff(BINARY);
    expect(fd.path).toBe('img.bin');
    expect(fd.binary).toBe(true);
    expect(fd.hunks).toEqual([]);
  });

  it('ignores "\\ No newline at end of file" markers', () => {
    const [fd] = parseUnifiedDiff(NO_NEWLINE);
    const lines = fd.hunks[0].lines;
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.text.includes('No newline'))).toBe(false);
    expect(lines.map((l) => l.op)).toEqual(['-', '+']);
  });

  it('parses several files in one diff text', () => {
    const files = parseUnifiedDiff([MODIFIED, ADDED, DELETED, BINARY].join('\n'));
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'src/new.ts', 'src/gone.ts', 'img.bin']);
  });

  it('returns an empty list for empty input', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });
});

describe('changedRanges', () => {
  it('covers the changed head lines of a modified file', () => {
    const [fd] = parseUnifiedDiff(MODIFIED);
    const head = changedRanges(fd, 'head');
    expect(covers(head, 2)).toBe(true); // '+new two'
    expect(covers(head, 11)).toBe(true); // '+added eleven'
    expect(covers(head, 5)).toBe(false); // unchanged
  });

  it('covers the changed base lines of a modified file', () => {
    const [fd] = parseUnifiedDiff(MODIFIED);
    const base = changedRanges(fd, 'base');
    expect(covers(base, 2)).toBe(true); // '-old two'
    expect(covers(base, 1)).toBe(false);
  });

  it('covers every head line of an added file', () => {
    const [fd] = parseUnifiedDiff(ADDED);
    const head = changedRanges(fd, 'head');
    expect(covers(head, 1)).toBe(true);
    expect(covers(head, 2)).toBe(true);
  });
});
