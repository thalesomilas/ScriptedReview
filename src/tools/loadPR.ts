import * as vscode from 'vscode';
import { fetchGitHubMeta, fetchGitLabMeta, type FetchLike } from '../core/hostMeta';
import { formatPrSummary } from '../core/format';
import { loadPr } from '../core/loader';
import type { Host, LoadPrInput, PrSpec } from '../core/types';
import { cfg, guarded, isRec, type Deps, type Handler, type Prepare } from './common';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (isRec(v) ? v : {});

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
      // v1.3 (DD-40): the connection of the Reviews view (silent), when it is for this remote's host.
      let client;
      try { client = await deps.githubClient?.({ interactive: false }); } catch { client = undefined; }
      if (client && (!remote || remote.hostname.toLowerCase() === client.endpoint.webHost)) {
        try {
          const d = rec(await client.rest<unknown>('GET', `/repos/${projectPath.split('/').map(encodeURIComponent).join('/')}/pulls/${spec.number}`));
          if (text(d.title)) return { title: text(d.title), body: text(d.body), author: text(rec(d.user).login), webUrl: text(d.html_url) };
        } catch { /* fall back to the plain path below */ }
        return undefined;
      }
      const host = remote?.hostname.toLowerCase();
      if (host && host !== 'github.com' && host !== 'www.github.com') return undefined; // never send a github.com token elsewhere
      return fetchGitHubMeta(fetchImpl, { projectPath, number: spec.number, token: await githubToken() });
    }
    if (spec.host === 'gitlab' && remote) {
      const token = await deps.context.secrets.get('scriptedreview.gitlabToken');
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
    const githubServer = deps.githubServer?.();
    const pr = await loadPr(git, parseInput(input), { hostSetting, defaultRemote, fetchMeta: makeFetchMeta(deps), githubServer });
    // The same PR at the same head keeps the session (DD-35); setPr keeps tour, notes, drafts and record.
    const cur = deps.session.pr;
    const same = !!cur && cur.id === pr.id && cur.headSha === pr.headSha;
    // A review that is loaded is replaced: write its pending changes first.
    if (!same && (deps.session.tour || deps.session.hasReview)) { try { await deps.flushReview?.(); } catch { /* best effort */ } }
    deps.session.setPr(pr);
    let threads;
    if (deps.session.basedOn) {
      try { threads = await deps.openThreadsForSummary?.(); } catch { threads = undefined; }
    }
    return formatPrSummary(pr, undefined, { threads, findings: deps.session.findings.filter((f) => !f.gone) });
  });

export const prepareInvocation: Prepare = (input) => {
  const i = parseInput(input);
  const target = i.pr ?? (i.head ? `${i.base ?? 'default base'}..${i.head}` : 'the change set');
  return { invocationMessage: `Loading ${target} (read-only)…` };
};
