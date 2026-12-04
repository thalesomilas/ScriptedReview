export interface HostMeta { title: string; body: string; author: string; webUrl: string }

export interface FetchResponseLike { ok: boolean; json(): Promise<unknown> }
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchResponseLike>;

const TIMEOUT_MS = 5000;

async function getJson(fetchImpl: FetchLike, url: string, headers: Record<string, string>): Promise<Record<string, unknown> | undefined> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: ctl.signal });
    if (!res.ok) return undefined;
    const data = await res.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export async function fetchGitHubMeta(
  fetchImpl: FetchLike,
  args: { projectPath: string; number: number; token?: string; apiUrl?: string },
): Promise<HostMeta | undefined> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'scriptedreview' };
  if (args.token) headers.Authorization = `Bearer ${args.token}`;
  const api = args.apiUrl ?? 'https://api.github.com';
  const d = await getJson(fetchImpl, `${api}/repos/${args.projectPath}/pulls/${args.number}`, headers);
  if (!d || !str(d.title)) return undefined;
  return { title: str(d.title), body: str(d.body), author: str(obj(d.user).login), webUrl: str(d.html_url) };
}

export async function fetchGitLabMeta(
  fetchImpl: FetchLike,
  args: { hostname: string; projectPath: string; number: number; token?: string; apiUrl?: string },
): Promise<HostMeta | undefined> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (args.token) headers['PRIVATE-TOKEN'] = args.token;
  const api = (args.apiUrl || `https://${args.hostname}/api/v4`).replace(/\/+$/, '');
  const id = encodeURIComponent(args.projectPath);
  const d = await getJson(fetchImpl, `${api}/projects/${id}/merge_requests/${args.number}`, headers);
  if (!d || !str(d.title)) return undefined;
  return { title: str(d.title), body: str(d.description), author: str(obj(d.author).username), webUrl: str(d.web_url) };
}
