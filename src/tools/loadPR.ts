import * as vscode from 'vscode';
import { fetchGitHubMeta, fetchGitLabMeta, type FetchLike } from '../core/hostMeta';
import { formatPrSummary } from '../core/format';
import { loadPr } from '../core/loader';
import type { Host, LoadPrInput, PrSpec } from '../core/types';
import { cfg, guarded, isRec, type Deps, type Handler, type Prepare } from './common';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function parseInput(input: unknown): LoadPrInput {
  const r = isRec(input) ? input : {};
  return { pr: str(r.pr), head: str(r.head), base: str(r.base), remote: str(r.remote) };
}

async function githubToken(): Promise<string | undefined> {
  try {
    return (await vscode.authentication.getSession('github', ['repo'], { silent: true }))?.accessToken;
  } catch {
    return undefined;
  }
}

export function makeFetchMeta(deps: Deps) {
  const fetchImpl = globalThis.fetch as unknown as FetchLike;
  return async (spec: PrSpec, remote?: { hostname: string; projectPath: string }) => {
    if (!cfg().get<boolean>('fetchMetadata', true) || spec.number === undefined) return undefined;
    const projectPath = remote?.projectPath ?? '';
    if (spec.host === 'github' && projectPath) {
      return fetchGitHubMeta(fetchImpl, { projectPath, number: spec.number, token: await githubToken() });
    }
    if (spec.host === 'gitlab' && remote) {
      const token = await deps.context.secrets.get('prwalker.gitlabToken');
      const apiUrl = cfg().get<string>('gitlabApiUrl') || undefined;
      return fetchGitLabMeta(fetchImpl, { ...remote, number: spec.number, token, apiUrl });
    }
    return undefined;
  };
}

export const handler: Handler = (deps, input) =>
  guarded(async () => {
    const git = await deps.getGit();
    const hostSetting = cfg().get<'auto' | Host>('host', 'auto');
    const defaultRemote = cfg().get<string>('defaultRemote', 'origin') || 'origin';
    const pr = await loadPr(git, parseInput(input), { hostSetting, defaultRemote, fetchMeta: makeFetchMeta(deps) });
    // A tour that is loaded is replaced: write its pending changes first.
    if (deps.session.tour) { try { await deps.flushReview?.(); } catch { /* best effort */ } }
    deps.session.setPr(pr);
    return formatPrSummary(pr);
  });

export const prepareInvocation: Prepare = (input) => {
  const i = parseInput(input);
  const target = i.pr ?? (i.head ? `${i.base ?? 'default base'}..${i.head}` : 'the change set');
  return { invocationMessage: `Loading ${target} (read-only)…` };
};
