import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { changedRanges } from '../core/diffParse';
import { normalizePath } from '../core/git';
import { getFileDiff } from '../core/loader';
import { DEFAULT_LIMITS } from '../core/types';
import type { ChangedRangesResolver, IGit, LineCountResolver, Limits, PrInfo, Side } from '../core/types';

export type Deps = ExtensionDeps;
export type Token = vscode.CancellationToken;
export type Handler = (deps: Deps, input: unknown, token: Token) => Promise<string>;
export type Prepare = (input: unknown) => vscode.PreparedToolInvocation;

export function toolError(problem: string, fix: string): string {
  return `ERROR: ${problem} FIX: ${fix}`;
}

export function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return toolError(msg.replace(/\s+$/, ''), 'check the input and try again; if it persists, tell the user.');
}

export function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('scriptedreview');
}

export function getLimits(): Limits {
  const c = cfg();
  const n = (key: keyof Limits): number => {
    const v = c.get<number>(`limits.${key}`);
    return typeof v === 'number' && v > 0 ? v : DEFAULT_LIMITS[key];
  };
  return {
    maxSteps: n('maxSteps'),
    maxIssues: n('maxIssues'),
    maxQuestions: n('maxQuestions'),
    maxBodyWords: n('maxBodyWords'),
    maxContextWords: n('maxContextWords'),
    maxTitleWords: n('maxTitleWords'),
    maxSuggestionLines: n('maxSuggestionLines'),
  };
}

export const NO_PR = toolError('no PR is loaded.', "call scriptedreview_loadPR first (with 'pr' or 'head'/'base').");
export const NO_TOUR = toolError('no tour is running.', 'call scriptedreview_startTour first.');

export function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface Ref { side: Side; file: string; issue: boolean }

/** Collects (side, file) pairs from a raw, possibly invalid step. Never throws. */
export function stepRefs(raw: unknown): Ref[] {
  if (!isRec(raw)) return [];
  const out: Ref[] = [];
  const add = (v: unknown, issue: boolean): void => {
    if (!isRec(v) || typeof v.file !== 'string') return;
    out.push({ side: v.side === 'base' ? 'base' : 'head', file: v.file, issue });
  };
  add(raw.anchor, raw.kind === 'issue');
  if (Array.isArray(raw.evidence)) for (const e of raw.evidence) add(e, false);
  if (Array.isArray(raw.files)) {
    for (const f of raw.files) {
      add({ file: f, side: 'head' }, false);
      add({ file: f, side: 'base' }, false);
    }
  }
  return out;
}

const key = (side: Side, file: string): string => `${side}\0${file}`;

export async function buildResolvers(
  git: IGit,
  pr: PrInfo,
  refs: Ref[],
): Promise<{ lines: LineCountResolver; changed: ChangedRangesResolver }> {
  const counts = new Map<string, number | undefined>();
  const ranges = new Map<string, Array<[number, number]> | undefined>();
  const unique = new Map<string, Ref & { path: string }>();
  for (const r of refs) {
    let path: string;
    try { path = normalizePath(r.file); } catch { continue; }
    const k = key(r.side, path);
    const prev = unique.get(k);
    unique.set(k, { ...r, path, issue: r.issue || (prev?.issue ?? false) });
  }
  await Promise.all([...unique.entries()].map(async ([k, r]) => {
    counts.set(k, await git.lineCount(r.side === 'base' ? pr.baseSha : pr.headSha, r.path));
    if (!r.issue) return;
    const f = pr.files.find((x) => x.path === r.path || x.oldPath === r.path);
    if (!f) return;
    try {
      ranges.set(k, changedRanges(await getFileDiff(git, pr, f.path, 0), r.side));
    } catch {
      ranges.set(k, undefined);
    }
  }));
  return {
    lines: (side, file) => counts.get(key(side, file)),
    changed: (side, file) => ranges.get(key(side, file)),
  };
}

export function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

export async function guarded(run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (e) {
    return errorText(e);
  }
}
