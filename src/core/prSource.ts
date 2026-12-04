import { assertSafeRef } from './git';
import type { Host, LoadPrInput, PrSpec } from './types';

/** `githubHost` (v1.3): the configured GitHub Enterprise Server host, also treated as GitHub. */
export function detectHost(remoteUrl: string, githubHost?: string): Host {
  const host = parseRemoteUrl(remoteUrl)?.hostname.toLowerCase() ?? remoteUrl.toLowerCase();
  if (host === 'github.com' || host === 'www.github.com') return 'github';
  if (githubHost && host === githubHost.toLowerCase()) return 'github';
  if (host.includes('gitlab')) return 'gitlab';
  return 'git';
}

export function parseRemoteUrl(url: string): { hostname: string; projectPath: string } | undefined {
  const u = url.trim();
  const clean = (p: string) => p.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
  if (m) return { hostname: m[1].toLowerCase(), projectPath: clean(m[2]) };
  const s = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(u);
  if (s && !/^[A-Za-z]$/.test(s[1])) return { hostname: s[1].toLowerCase(), projectPath: clean(s[2]) };
  return undefined;
}

export interface ParseOpts {
  hostSetting: 'auto' | Host;
  remotes: { name: string; url: string }[];
  defaultRemote: string;
  /** v1.3: GitHub Enterprise Server host (scriptedreview.github.server) that counts as GitHub for `auto` and PR URLs. */
  githubHost?: string;
}

const HELP = "Pass a PR number ('42', '#42', '!42' for GitLab), a PR/MR URL, or head (and optional base) refs.";

export function parsePrInput(input: LoadPrInput, opts: ParseOpts): PrSpec {
  const pr = input.pr?.trim();
  const head = input.head?.trim();
  const base = input.base?.trim();
  const remoteArg = input.remote?.trim();
  if (remoteArg) assertSafeRef(remoteArg);

  const range = [pr, head].find((v) => v && v.includes('..'));
  if (range) return rangeSpec(range, base, remoteArg ?? opts.defaultRemote);
  if (pr) return prSpec(pr, base, remoteArg, opts);
  if (head) return gitSpec(head, base, remoteArg ?? opts.defaultRemote);
  throw new Error(`Nothing to load — ${HELP}`);
}

function checkRef(ref: string, what: string): string {
  try {
    assertSafeRef(ref);
  } catch (e) {
    throw new Error(`Invalid ${what}: ${(e as Error).message}`);
  }
  return ref;
}

function gitSpec(head: string, base: string | undefined, remote: string): PrSpec {
  const spec: PrSpec = { host: 'git', remote, headRef: checkRef(head, 'head ref') };
  if (base) spec.baseRef = checkRef(base, 'base ref');
  return spec;
}

function rangeSpec(range: string, base: string | undefined, remote: string): PrSpec {
  const m = /^(.*?)\.{2,3}(.*)$/.exec(range);
  if (!m || m[2].includes('..') || (!m[1] && !m[2])) {
    throw new Error(`Invalid range '${range}' — use 'base..head' (or 'base...head') with single refs.`);
  }
  return gitSpec(m[2] || 'HEAD', m[1] || base, remote);
}

function prSpec(pr: string, base: string | undefined, remoteArg: string | undefined, opts: ParseOpts): PrSpec {
  if (/^https?:\/\//i.test(pr)) return urlSpec(pr, base, remoteArg, opts);
  const m = /^([#!]?)(\d+)$/.exec(pr);
  if (!m) throw new Error(`Cannot understand PR '${pr}' — ${HELP}`);
  const number = Number(m[2]);
  if (number < 1) throw new Error(`PR number must be positive — ${HELP}`);
  const remote = remoteArg ?? opts.defaultRemote;
  const host = m[1] === '!' ? 'gitlab' : resolveHost(opts, remote);
  const spec: PrSpec = { host, number, remote, headRef: prRef(host, number) };
  if (base) spec.baseRef = checkRef(base, 'base ref');
  return spec;
}

function resolveHost(opts: ParseOpts, remote: string): Host {
  let host: Host | "auto" = opts.hostSetting;
  if (host === 'auto') {
    const r = opts.remotes.find((x) => x.name === remote) ?? opts.remotes[0];
    host = r ? detectHost(r.url, opts.githubHost) : 'git';
    if (host === 'git') {
      throw new Error(
        `Cannot tell whether remote '${remote}' is GitHub or GitLab — use a PR URL, '!42' for GitLab, or set 'scriptedreview.host' to github or gitlab.`,
      );
    }
  }
  if (host === 'git') {
    throw new Error("A PR number needs a host — set 'scriptedreview.host' to github or gitlab, or pass head/base refs instead.");
  }
  return host;
}

function prRef(host: Host, n: number): string {
  return host === 'gitlab' ? `refs/scriptedreview/mr/${n}` : `refs/scriptedreview/pr/${n}`;
}

function urlSpec(url: string, base: string | undefined, remoteArg: string | undefined, opts: ParseOpts): PrSpec {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Invalid URL '${url}' — paste the full PR/MR URL, e.g. https://github.com/o/r/pull/42`);
  }
  const gh = /^\/(.+?)\/pull\/(\d+)(?:\/|$)/.exec(u.pathname);
  const gl = /^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)(?:\/|$)/.exec(u.pathname);
  const hit = gh ?? gl;
  if (!hit) {
    throw new Error(`URL '${url}' is not a PR/MR link — expected .../pull/<n> (GitHub) or .../-/merge_requests/<n> (GitLab).`);
  }
  const host: Host = gh ? 'github' : 'gitlab';
  const projectPath = hit[1].toLowerCase();
  const hostname = u.hostname.toLowerCase();
  const remote = remoteArg ?? matchRemote(opts.remotes, hostname, projectPath);
  if (!remote) {
    throw new Error(
      `No git remote points to ${hostname}/${projectPath} — add one ('git remote add <name> <url>') or pass 'remote' explicitly.`,
    );
  }
  const number = Number(hit[2]);
  const spec: PrSpec = { host, number, remote, headRef: prRef(host, number), url };
  if (base) spec.baseRef = checkRef(base, 'base ref');
  return spec;
}

function matchRemote(remotes: { name: string; url: string }[], hostname: string, projectPath: string): string | undefined {
  const found = remotes.find((r) => {
    const p = parseRemoteUrl(r.url);
    return p !== undefined && p.hostname === hostname && p.projectPath.toLowerCase() === projectPath;
  });
  return found?.name;
}

export function refspecFor(spec: PrSpec): string | undefined {
  if (spec.number === undefined) return undefined;
  if (spec.host === 'github') return `+refs/pull/${spec.number}/head:refs/scriptedreview/pr/${spec.number}`;
  if (spec.host === 'gitlab') return `+refs/merge-requests/${spec.number}/head:refs/scriptedreview/mr/${spec.number}`;
  return undefined;
}
