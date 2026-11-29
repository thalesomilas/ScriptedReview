import * as vscode from 'vscode';

export const GIT_SCHEME = 'scriptedreview-git';
export const DOC_SCHEME = 'scriptedreview-doc';

export interface ParsedGitUri { repoRoot: string; sha: string; path: string; empty: boolean }

export function gitUri(repoRoot: string, sha: string, posixPath: string): vscode.Uri {
  const p = posixPath.startsWith('/') ? posixPath : '/' + posixPath;
  return vscode.Uri.from({
    scheme: GIT_SCHEME, path: p,
    query: new URLSearchParams({ sha, root: Buffer.from(repoRoot, 'utf8').toString('base64url') }).toString(),
  });
}

export function emptyUri(posixPath: string): vscode.Uri {
  const p = posixPath.startsWith('/') ? posixPath : '/' + posixPath;
  return vscode.Uri.from({ scheme: GIT_SCHEME, path: p, query: 'empty=1' });
}

export function parseGitUri(uri: vscode.Uri): ParsedGitUri | undefined {
  if (uri.scheme !== GIT_SCHEME) return undefined;
  const q = new URLSearchParams(uri.query);
  const path = uri.path.replace(/^\//, '');
  if (q.get('empty')) return { repoRoot: '', sha: '', path, empty: true };
  const sha = q.get('sha'); const root = q.get('root');
  if (!sha || !root) return undefined;
  return { repoRoot: Buffer.from(root, 'base64url').toString('utf8'), sha, path, empty: false };
}

export function docUri(name: 'overview.md' | 'export.md' | 'pr.md'): vscode.Uri {
  return vscode.Uri.from({ scheme: DOC_SCHEME, path: '/' + name });
}

/** The read-only page of an outdated GitHub thread (diff excerpt and comments). */
export function threadDocUri(threadId: string): vscode.Uri {
  return vscode.Uri.from({ scheme: DOC_SCHEME, path: '/thread.md', query: new URLSearchParams({ id: threadId }).toString() });
}
