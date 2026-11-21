import type { FileDiff, FileStatus, Hunk, Side } from './types';

const ESC: Record<number, number> = { 110: 10, 116: 9, 114: 13, 34: 34, 92: 92, 97: 7, 98: 8, 102: 12, 118: 11 };

export function unquoteGitPath(s: string): string {
  if (!s.startsWith('"')) return s;
  const src = Buffer.from(s.endsWith('"') && s.length > 1 ? s.slice(1, -1) : s.slice(1), 'utf8');
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== 92) { out.push(src[i]); continue; }
    const c = src[++i];
    if (c >= 48 && c <= 55) {
      let v = 0, n = 0;
      while (n < 3 && src[i] >= 48 && src[i] <= 55) { v = v * 8 + (src[i] - 48); i++; n++; }
      i--;
      out.push(v & 255);
    } else out.push(ESC[c] ?? c);
  }
  return Buffer.from(out).toString('utf8');
}

function stripPrefix(p: string): string {
  return /^[ab]\//.test(p) ? p.slice(2) : p;
}

function readQuoted(s: string): { tok: string; rest: string } {
  let i = 1;
  while (i < s.length && !(s[i] === '"' && s[i - 1] !== '\\')) i++;
  return { tok: s.slice(0, i + 1), rest: s.slice(i + 2) };
}

function parseGitHeader(rest: string): { oldPath: string; newPath: string } {
  if (rest.startsWith('"')) {
    const { tok, rest: r } = readQuoted(rest);
    return { oldPath: stripPrefix(unquoteGitPath(tok)), newPath: stripPrefix(unquoteGitPath(r)) };
  }
  const q = rest.indexOf(' "');
  if (q > 0) return { oldPath: stripPrefix(rest.slice(0, q)), newPath: stripPrefix(unquoteGitPath(rest.slice(q + 1))) };
  const n = (rest.length - 1) / 2;
  if (Number.isInteger(n) && rest.slice(0, n) === rest.slice(n + 1)) {
    return { oldPath: stripPrefix(rest.slice(0, n)), newPath: stripPrefix(rest.slice(n + 1)) };
  }
  const i = rest.lastIndexOf(' b/');
  return i > 0
    ? { oldPath: stripPrefix(rest.slice(0, i)), newPath: stripPrefix(rest.slice(i + 1)) }
    : { oldPath: rest, newPath: rest };
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

export function parseUnifiedDiff(text: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let hunk: Hunk | undefined;
  let bLeft = 0, hLeft = 0, bNo = 0, hNo = 0;

  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (hunk && line.startsWith('\\')) continue;
    if (hunk && (bLeft > 0 || hLeft > 0)) {
      const c = line[0];
      if (c === '+') { hunk.lines.push({ op: '+', text: line.slice(1), headLine: hNo++ }); hLeft--; continue; }
      if (c === '-') { hunk.lines.push({ op: '-', text: line.slice(1), baseLine: bNo++ }); bLeft--; continue; }
      if (c === ' ' || line === '') {
        hunk.lines.push({ op: ' ', text: line.slice(1), baseLine: bNo++, headLine: hNo++ });
        bLeft--; hLeft--;
        continue;
      }
    }
    if (line.startsWith('diff --git ')) {
      const { oldPath, newPath } = parseGitHeader(line.slice(11));
      cur = { path: newPath, status: 'modified', binary: false, hunks: [] };
      if (oldPath !== newPath) cur.oldPath = oldPath;
      out.push(cur);
      hunk = undefined; bLeft = hLeft = 0;
      continue;
    }
    if (!cur) continue;
    const m = HUNK_RE.exec(line);
    if (m) {
      hunk = {
        baseStart: +m[1], baseCount: m[2] === undefined ? 1 : +m[2],
        headStart: +m[3], headCount: m[4] === undefined ? 1 : +m[4],
        header: m[5], lines: [],
      };
      cur.hunks.push(hunk);
      bLeft = hunk.baseCount; hLeft = hunk.headCount; bNo = hunk.baseStart; hNo = hunk.headStart;
    } else applyMeta(cur, line);
  }
  return out;
}

function applyMeta(fd: FileDiff, line: string): void {
  const set = (s: FileStatus) => { fd.status = s; };
  if (line.startsWith('new file mode')) { set('added'); delete fd.oldPath; }
  else if (line.startsWith('deleted file mode')) { set('deleted'); delete fd.oldPath; }
  else if (line.startsWith('rename from ')) { set('renamed'); fd.oldPath = unquoteGitPath(line.slice(12)); }
  else if (line.startsWith('rename to ')) fd.path = unquoteGitPath(line.slice(10));
  else if (line.startsWith('copy from ')) { set('copied'); fd.oldPath = unquoteGitPath(line.slice(10)); }
  else if (line.startsWith('copy to ')) fd.path = unquoteGitPath(line.slice(8));
  else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) fd.binary = true;
}

export interface NumstatEntry { path: string; oldPath?: string; additions: number; deletions: number; binary: boolean }
export interface NameStatusEntry { status: FileStatus; path: string; oldPath?: string }

export function parseNumstatZ(text: string): NumstatEntry[] {
  const parts = text.split('\0');
  const out: NumstatEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([^]*)$/.exec(parts[i]);
    if (!m) continue;
    const binary = m[1] === '-';
    const e: NumstatEntry = { path: m[3], additions: binary ? -1 : +m[1], deletions: binary ? -1 : +m[2], binary };
    if (m[3] === '') { e.oldPath = parts[++i]; e.path = parts[++i]; }
    out.push(e);
  }
  return out;
}

const STATUS: Record<string, FileStatus> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange' };

export function parseNameStatusZ(text: string): NameStatusEntry[] {
  const parts = text.split('\0');
  const out: NameStatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].replace(/^\n+/, '');
    if (!code) continue;
    const status = STATUS[code[0]];
    if (!status) continue;
    if (status === 'renamed' || status === 'copied') {
      out.push({ status, oldPath: parts[i + 1], path: parts[i + 2] });
      i += 2;
    } else out.push({ status, path: parts[++i] });
  }
  return out;
}

export function changedRanges(fd: FileDiff, side: Side): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const op = side === 'head' ? '+' : '-';
  for (const h of fd.hunks) {
    let open: [number, number] | undefined;
    for (const l of h.lines) {
      const n = side === 'head' ? l.headLine : l.baseLine;
      if (l.op === op && n !== undefined) {
        if (open && n === open[1] + 1) open[1] = n;
        else { open = [n, n]; ranges.push(open); }
      } else if (l.op !== op) open = undefined;
    }
  }
  return ranges;
}
