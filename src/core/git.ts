import { execFile } from 'child_process';
import * as path from 'path';
import type { IGit } from './types';

const REF_RE = /^[A-Za-z0-9._\/@^~+-]+$/;
const MAX_BUFFER = 64 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

export function assertSafeRef(ref: string): void {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new Error("Empty git ref — pass a branch, tag or sha such as 'main' or 'origin/feature'.");
  }
  if (ref.startsWith('-')) throw new Error(`Ref '${ref}' starts with '-' — pass a branch, tag or sha, not an option.`);
  if (!REF_RE.test(ref)) {
    throw new Error(`Ref '${ref}' has unsupported characters — use only letters, digits and . _ / @ ^ ~ + -`);
  }
  if (ref.includes('..')) {
    throw new Error(`Ref '${ref}' contains '..' — pass single refs; give base and head as separate fields.`);
  }
}

export function normalizePath(p: string): string {
  if (typeof p !== 'string' || p.length === 0) throw new Error('Empty path — pass a repo-relative path from the PR file list.');
  if (p.includes('\0')) throw new Error('Path contains a NUL character — pass a plain repo-relative path.');
  const n = p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n)) throw new Error(`Path '${p}' is absolute — pass a path relative to the repo root.`);
  if (n.startsWith('-')) throw new Error(`Path '${p}' starts with '-' — pass a repo-relative path.`);
  if (n.split('/').includes('..')) throw new Error(`Path '${p}' contains '..' — pass a path inside the repo.`);
  return n;
}

export function assertSafePath(p: string): void {
  normalizePath(p);
}

function gitError(err: { code?: unknown; message: string }, stderr: string, gitPath: string): Error {
  if (err.code === 'ENOENT') return new Error(`git executable not found ('${gitPath}') — install git or set 'git.path'.`);
  return new Error(stderr.trim() || err.message);
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

export class Git implements IGit {
  private readonly counts = new Map<string, Promise<number | undefined>>();

  constructor(
    readonly repoRoot: string,
    private readonly gitPath = 'git',
    private readonly debug?: (m: string) => void,
  ) {}

  run(args: string[]): Promise<string> {
    this.debug?.(`git ${args.join(' ')}`);
    return new Promise((resolve, reject) => {
      execFile(
        this.gitPath,
        ['-c', 'core.quotepath=off', ...args],
        {
          cwd: this.repoRoot,
          maxBuffer: MAX_BUFFER,
          encoding: 'utf8',
          windowsHide: true,
          timeout: TIMEOUT_MS,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        },
        (err, stdout, stderr) => (err ? reject(gitError(err, String(stderr), this.gitPath)) : resolve(stdout)),
      );
    });
  }

  async show(sha: string, p: string): Promise<string | undefined> {
    assertSafeRef(sha);
    const file = normalizePath(p);
    try {
      return await this.run(['show', `${sha}:${file}`]);
    } catch (e) {
      if (e instanceof Error && e.message.includes('executable not found')) throw e;
      return undefined;
    }
  }

  lineCount(sha: string, p: string): Promise<number | undefined> {
    const key = `${sha}:${p}`;
    let hit = this.counts.get(key);
    if (!hit) {
      hit = this.show(sha, p).then((t) => (t === undefined ? undefined : countLines(t)));
      this.counts.set(key, hit);
    }
    return hit;
  }

  revParse(ref: string): Promise<string | undefined> {
    return revParse(this, ref);
  }
  fetch(remote: string, refspec: string): Promise<void> {
    return fetchRef(this, remote, refspec);
  }
  mergeBase(a: string, b: string): Promise<string> {
    return mergeBase(this, a, b);
  }
  remotes(): Promise<{ name: string; url: string }[]> {
    return listRemotes(this);
  }
  defaultBranch(remote: string): Promise<string | undefined> {
    return defaultBranch(this, remote);
  }
  log(range: string, max = 50): Promise<{ sha: string; subject: string }[]> {
    return gitLog(this, range, max);
  }
}

export async function revParse(g: IGit, ref: string): Promise<string | undefined> {
  assertSafeRef(ref);
  try {
    return (await g.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function fetchRef(g: IGit, remote: string, refspec: string): Promise<void> {
  assertSafeRef(remote);
  if (refspec.startsWith('-') || /[\s\0]/.test(refspec)) throw new Error(`Invalid refspec '${refspec}'.`);
  await g.run(['fetch', '--no-tags', '--quiet', '--no-recurse-submodules', remote, refspec]);
}

export async function mergeBase(g: IGit, a: string, b: string): Promise<string> {
  assertSafeRef(a);
  assertSafeRef(b);
  try {
    return (await g.run(['merge-base', a, b])).trim().split('\n')[0];
  } catch {
    throw new Error(`No common ancestor between '${a}' and '${b}' — check the base ref, or fetch more history ('git fetch --unshallow').`);
  }
}

export async function listRemotes(g: IGit): Promise<{ name: string; url: string }[]> {
  let out = '';
  try {
    out = await g.run(['config', '--get-regexp', '^remote\\..*\\.url$']);
  } catch {
    return [];
  }
  const res: { name: string; url: string }[] = [];
  for (const line of out.split('\n')) {
    const m = /^remote\.(.+)\.url\s+(.+)$/.exec(line.trim());
    if (m) res.push({ name: m[1], url: m[2] });
  }
  return res;
}

export async function defaultBranch(g: IGit, remote: string): Promise<string | undefined> {
  assertSafeRef(remote);
  try {
    const out = (await g.run(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`])).trim();
    return out.startsWith(`${remote}/`) ? out.slice(remote.length + 1) : out || undefined;
  } catch {
    return undefined;
  }
}

export async function gitLog(g: IGit, range: string, max = 50): Promise<{ sha: string; subject: string }[]> {
  if (range.startsWith('-')) throw new Error('Invalid range.');
  const out = await g.run(['log', '--format=%H%x09%s', '-n', String(max), range, '--']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf('\t');
      return { sha: l.slice(0, i), subject: l.slice(i + 1) };
    });
}

export function findRepoRoot(dir: string, gitPath = 'git'): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(gitPath, ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', windowsHide: true }, (err, stdout) => {
      const out = String(stdout).trim();
      resolve(err || !out ? undefined : path.resolve(out));
    });
  });
}

// ---------------------------------------------------------------- v1.4 blob check (DD-46)

const BLOB_CHUNK = 100; // paths per git call (Windows command-line length)

function chunks<T>(list: readonly T[], size = BLOB_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Blob ids of `paths` at a commit or tree (repository-relative posix paths). Paths missing there are absent from the map. */
export async function blobsAt(g: IGit, treeish: string, paths: readonly string[]): Promise<Map<string, string>> {
  assertSafeRef(treeish);
  const safe = paths.map(normalizePath);
  const out = new Map<string, string>();
  for (const part of chunks(safe)) {
    const text = await g.run(['ls-tree', '-r', '-z', '--full-tree', treeish, '--', ...part]);
    for (const entry of text.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const [, type, sha] = entry.slice(0, tab).split(' ');
      if (type === 'blob' && sha) out.set(entry.slice(tab + 1), sha);
    }
  }
  return out;
}

/**
 * Blob ids of the working-tree files (as `git hash-object` computes them, with the path's clean filters, so CRLF
 * checkouts compare equal). Files missing from the working tree are absent from the map.
 */
export async function workingBlobs(g: IGit, paths: readonly string[], exists: (absPath: string) => boolean): Promise<Map<string, string>> {
  const present = paths.map(normalizePath).filter((p) => exists(path.join(g.repoRoot, p)));
  const out = new Map<string, string>();
  for (const part of chunks(present)) {
    const ids = (await g.run(['hash-object', '--', ...part])).split('\n').map((l) => l.trim()).filter(Boolean);
    if (ids.length !== part.length) throw new Error('git hash-object returned an unexpected number of ids');
    part.forEach((p, i) => out.set(p, ids[i]));
  }
  return out;
}

/** Paths whose blob in `other` equals their blob at `head` (both maps from blobsAt/workingBlobs). */
export function sameBlobs(paths: readonly string[], head: ReadonlyMap<string, string>, other: ReadonlyMap<string, string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    const h = head.get(p);
    if (h !== undefined && other.get(p) === h) out.add(p);
  }
  return out;
}
