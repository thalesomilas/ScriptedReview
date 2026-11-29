import { defaultBranch, fetchRef, gitLog, listRemotes, mergeBase, normalizePath, revParse } from './git';
import { parseNameStatusZ, parseNumstatZ, parseUnifiedDiff } from './diffParse';
import { parseRemoteUrl, parsePrInput, refspecFor } from './prSource';
import { parseRemoteSlug } from './submit';
import type { ChangedFile, FileDiff, Host, IGit, LoadPrInput, PrInfo, PrLink, PrSpec } from './types';

type Remote = { hostname: string; projectPath: string };
export interface HostMetaResult { title?: string; body?: string; author?: string; webUrl?: string }

export interface LoadOpts {
  hostSetting: 'auto' | Host;
  defaultRemote: string;
  fetchMeta?: (spec: PrSpec, remote?: Remote) => Promise<HostMetaResult | undefined>;
  /** v1.3 (DD-40): the configured GitHub server. A PR whose remote host equals webHost gets `pr.link`. */
  githubServer?: { server: string; webHost: string };
}

const MAX_COMMITS = 50;
const MAX_BODY = 2000;
const DIFF_ARGS = ['--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];

export async function loadPr(git: IGit, input: LoadPrInput, opts: LoadOpts): Promise<PrInfo> {
  const remotes = await listRemotes(git);
  const spec = parsePrInput(input, { hostSetting: opts.hostSetting, remotes, defaultRemote: opts.defaultRemote, githubHost: opts.githubServer?.webHost });
  const remote = spec.remote ?? opts.defaultRemote;

  const refspec = refspecFor(spec);
  if (refspec) await fetchPrRef(git, remote, refspec, spec);

  const headSha = await resolveHead(git, spec);
  const baseRef = await resolveBase(git, spec, remote, remotes.length > 0);
  const baseSha = await mergeBase(git, baseRef, headSha);
  spec.baseRef = baseRef;

  const [files, commits] = await Promise.all([
    listFiles(git, baseSha, headSha),
    gitLog(git, `${baseSha}..${headSha}`, MAX_COMMITS),
  ]);

  const remoteUrl = remotes.find((r) => r.name === remote)?.url;
  const meta = await safeMeta(opts, spec, remoteUrl ? parseRemoteUrl(remoteUrl) : undefined);
  const fallback = commitFallback(commits);

  const link = prLinkFor(spec, remoteUrl, opts.githubServer);
  const info: PrInfo = {
    id: spec.number !== undefined ? `${spec.host}#${spec.number}` : `git:${spec.baseRef}..${spec.headRef}`,
    spec,
    repoRoot: git.repoRoot,
    baseSha,
    headSha,
    title: meta?.title || fallback.title,
    body: truncate(meta?.body || fallback.body),
    author: meta?.author || undefined,
    webUrl: meta?.webUrl || spec.url,
    commits,
    files,
    loadedAt: new Date().toISOString(),
  };
  if (link) info.link = link;
  return info;
}

/** The GitHub PR a spec points at, when its remote lives on the configured GitHub host (github.com by default). */
export function prLinkFor(spec: PrSpec, remoteUrl: string | undefined, server?: { server: string; webHost: string }): PrLink | undefined {
  if (spec.host !== 'github' || spec.number === undefined || !remoteUrl) return undefined;
  const webHost = (server?.webHost ?? 'github.com').toLowerCase();
  const origin = (server?.server ?? 'https://github.com').replace(/\/+$/, '');
  const slug = parseRemoteSlug(remoteUrl, webHost);
  const host = parseRemoteUrl(remoteUrl)?.hostname.toLowerCase();
  if (!slug || slug.host !== 'github' || !host) return undefined;
  const onServer = host === webHost || (webHost === 'github.com' && host === 'www.github.com');
  if (!onServer) return undefined;
  return { server: origin, owner: slug.owner, repo: slug.repo, number: spec.number };
}

async function fetchPrRef(git: IGit, remote: string, refspec: string, spec: PrSpec): Promise<void> {
  try {
    await fetchRef(git, remote, refspec);
  } catch (e) {
    throw new Error(
      `Could not fetch ${spec.host === 'gitlab' ? 'MR' : 'PR'} #${spec.number} from remote '${remote}': ${(e as Error).message} — ` +
        `check the number, your network/credentials, or pass 'remote'; or load by refs with head/base instead.`,
    );
  }
}

async function resolveHead(git: IGit, spec: PrSpec): Promise<string> {
  const ref = spec.headRef ?? 'HEAD';
  const sha = await revParse(git, ref);
  if (!sha) throw new Error(`Head ref '${ref}' not found — check the name, or fetch it first ('git fetch <remote> <branch>').`);
  return sha;
}

async function resolveBase(git: IGit, spec: PrSpec, remote: string, hasRemotes: boolean): Promise<string> {
  const candidates: string[] = [];
  const isPr = spec.number !== undefined;
  const name = spec.baseRef ?? (hasRemotes ? await defaultBranch(git, remote) : undefined);
  if (isPr && name && hasRemotes && /^[A-Za-z0-9._\/-]+$/.test(name)) {
    const local = `refs/scriptedreview/base/${name}`;
    try {
      await fetchRef(git, remote, `+refs/heads/${name}:${local}`);
      candidates.push(local);
    } catch {
      // fall back to local refs below
    }
  }
  if (spec.baseRef) candidates.push(spec.baseRef, `${remote}/${spec.baseRef}`);
  else candidates.push(`refs/remotes/${remote}/HEAD`, 'main', 'master');
  for (const c of candidates) {
    if (c.startsWith('-')) continue;
    if (await revParse(git, c)) return c;
  }
  throw new Error(
    spec.baseRef
      ? `Base ref '${spec.baseRef}' not found — pass an existing branch/tag/sha as 'base'.`
      : "Could not determine the base branch (no remote HEAD, 'main' or 'master') — pass 'base' explicitly.",
  );
}

async function listFiles(git: IGit, baseSha: string, headSha: string): Promise<ChangedFile[]> {
  const common = ['diff', '-M', ...DIFF_ARGS];
  const [num, ns] = await Promise.all([
    git.run([...common, '--numstat', '-z', baseSha, headSha, '--']),
    git.run([...common, '--name-status', '-z', baseSha, headSha, '--']),
  ]);
  const stats = new Map(parseNumstatZ(num).map((e) => [e.path, e]));
  return parseNameStatusZ(ns).map((e) => {
    const s = stats.get(e.path);
    const f: ChangedFile = {
      path: e.path,
      status: e.status,
      additions: s?.additions ?? 0,
      deletions: s?.deletions ?? 0,
      binary: s?.binary ?? false,
    };
    if (e.oldPath) f.oldPath = e.oldPath;
    return f;
  });
}

function commitFallback(commits: { subject: string }[]): { title?: string; body?: string } {
  if (commits.length === 0) return {};
  return { title: commits[0].subject, body: commits.length > 1 ? commits.map((c) => `- ${c.subject}`).join('\n') : undefined };
}

function truncate(s: string | undefined): string | undefined {
  if (!s) return undefined;
  return s.length > MAX_BODY ? `${s.slice(0, MAX_BODY)}…` : s;
}

async function safeMeta(opts: LoadOpts, spec: PrSpec, remote?: Remote): Promise<HostMetaResult | undefined> {
  if (!opts.fetchMeta || spec.number === undefined) return undefined;
  try {
    return await opts.fetchMeta(spec, remote);
  } catch {
    return undefined;
  }
}

export async function getFileDiff(git: IGit, pr: PrInfo, file: string, context: number): Promise<FileDiff> {
  const path = normalizePath(file);
  const known = pr.files.find((f) => f.path === path || f.oldPath === path);
  if (!known) throw new Error(`'${file}' is not in this PR — use a path from the scriptedreview_loadPR file list.`);
  const ctx = Math.max(0, Math.min(20, Math.trunc(context)));
  const paths = known.oldPath ? [known.oldPath, known.path] : [known.path];
  const text = await git.run(['diff', '-M', ...DIFF_ARGS, `-U${ctx}`, pr.baseSha, pr.headSha, '--', ...paths]);
  const fd = parseUnifiedDiff(text).find((d) => d.path === known.path);
  const result = fd ?? { path: known.path, oldPath: known.oldPath, status: known.status, binary: known.binary, hunks: [] };
  known.hunks = result.hunks.length;
  return result;
}
