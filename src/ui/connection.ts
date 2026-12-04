// v1.3 (DD-40): GitHub connection — server setting, VS Code account or PAT, Connect/Disconnect, silent token lookup.
// CONTRACT (lead): the exported surface is fixed; Dev H implements. Rules:
//  - background callers use client() (silent: getSession({silent:true}), never prompts);
//  - client({interactive:true}) may prompt (createIfNone) — only for Connect and explicit GitHub actions;
//  - token order: PAT in context.secrets 'scriptedreview.github.token:<server origin>', then the VS Code account
//    ('github' for https://github.com, 'github-enterprise' when setting github-enterprise.uri has the same origin);
//  - globalState 'scriptedreview.github.disconnected:<origin>' = true after Disconnect (account session ignored until Connect);
//  - the token is never logged; errors go through redact().
import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { GitHubClient, endpointFor, redact, type GitHubEndpoint } from '../host/githubApi';
import { fetchViewer } from '../host/githubQueries';
import { findRepoRoot, Git, listRemotes } from '../core/git';
import { parseRemoteSlug } from '../core/submit';
import { parseRemoteUrl } from '../core/prSource';

export interface ConnectionState {
  connected: boolean;
  server: string;                 // web origin
  login?: string;
  source?: 'pat' | 'account';
}

export interface WorkspaceRepo { owner: string; repo: string; repoRoot: string; remote: string }

const DEFAULT_SERVER = 'https://github.com';
const PAT_PREFIX = 'scriptedreview.github.token:';
const DISCONNECTED_PREFIX = 'scriptedreview.github.disconnected:';

const patKey = (ep: GitHubEndpoint): string => `${PAT_PREFIX}${ep.server}`;
const disconnectedKey = (ep: GitHubEndpoint): string => `${DISCONNECTED_PREFIX}${ep.server}`;

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).origin.toLowerCase(); } catch { return undefined; }
}

/** The VS Code authentication provider for this server, or undefined when VS Code has none for it. */
function accountProviderFor(ep: GitHubEndpoint): string | undefined {
  if (ep.server === DEFAULT_SERVER) return 'github';
  const enterprise = vscode.workspace.getConfiguration('github-enterprise').get<string>('uri');
  if (originOf(enterprise) === ep.server.toLowerCase()) return 'github-enterprise';
  return undefined;
}

function errorText(e: unknown, token?: string): string {
  const text = e instanceof Error ? e.message : String(e);
  return redact(text, token);
}

/** github.com and www.github.com are the same host; other hosts must match exactly. */
function sameHost(remoteHost: string, webHost: string): boolean {
  const norm = (h: string) => (h.toLowerCase() === 'www.github.com' ? 'github.com' : h.toLowerCase());
  return norm(remoteHost) === norm(webHost);
}

interface FoundToken { token: string; source: 'pat' | 'account' }

interface LoginCache { server: string; token: string; promise: Promise<string | undefined> }

export class GitHubConnection implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ConnectionState>();
  readonly onDidChange = this.emitter.event;
  private readonly subs: vscode.Disposable[] = [];
  private last: ConnectionState = { connected: false, server: DEFAULT_SERVER };
  private loginCache: LoginCache | undefined;

  constructor(private readonly deps: ExtensionDeps) {
    this.subs.push(
      vscode.authentication.onDidChangeSessions((e) => {
        const id = e.provider.id;
        if (id === 'github' || id === 'github-enterprise') this.kick();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('scriptedreview.github.server') || e.affectsConfiguration('github-enterprise.uri')) this.kick();
      }),
    );
    // Silent probe at start-up, so the views can show the state without a prompt.
    this.kick();
  }

  get state(): ConnectionState { return this.last; }

  /** Endpoint from scriptedreview.github.server (default https://github.com). Throws GitHubError 'invalid' for a bad value. */
  endpoint(): GitHubEndpoint {
    const raw = vscode.workspace.getConfiguration('scriptedreview').get<string>('github.server') || DEFAULT_SERVER;
    return endpointFor(raw);
  }

  /** A client with a token, or undefined when not connected. Silent unless interactive. Updates state (login is fetched once and cached). */
  async client(opts?: { interactive?: boolean }): Promise<GitHubClient | undefined> {
    let ep: GitHubEndpoint;
    try {
      ep = this.endpoint();
    } catch (e) {
      this.deps.log.warn(`GitHub server setting is invalid: ${errorText(e)}`);
      this.publish({ connected: false, server: this.last.server });
      return undefined;
    }
    const found = await this.findToken(ep, opts?.interactive === true);
    if (!found) {
      this.publish({ connected: false, server: ep.server });
      return undefined;
    }
    const client = new GitHubClient({ endpoint: ep, token: found.token });
    const login = await this.viewerLogin(client, ep, found.token);
    this.publish({ connected: true, server: ep.server, login, source: found.source });
    return client;
  }

  /** QuickPick: Sign in with VS Code (recommended) · Use a personal access token… · Disconnect (when connected). */
  async connect(): Promise<void> {
    let ep: GitHubEndpoint;
    try {
      ep = this.endpoint();
    } catch (e) {
      void vscode.window.showErrorMessage(`ScriptedReview: ${errorText(e)}`);
      return;
    }
    const provider = accountProviderFor(ep);
    const connected = this.last.connected;
    const items: Array<vscode.QuickPickItem & { action: 'account' | 'pat' | 'disconnect' }> = [
      {
        label: '$(account) Sign in with VS Code (recommended)',
        description: ep.server,
        detail: provider
          ? 'Uses your GitHub account in VS Code. Revoke it from the Accounts menu.'
          : `Needs the setting github-enterprise.uri = ${ep.server} (VS Code's GitHub Enterprise setting).`,
        action: 'account',
      },
      {
        label: '$(key) Use a personal access token…',
        detail: 'Classic token with the repo scope, or a fine-grained token with Pull requests read and write and Metadata read.',
        action: 'pat',
      },
    ];
    if (connected) {
      items.push({ label: '$(debug-disconnect) Disconnect', description: this.last.login ? `@${this.last.login}` : undefined, action: 'disconnect' });
    }
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Connect to GitHub',
      placeHolder: connected && this.last.login ? `Connected as @${this.last.login}` : 'Choose how ScriptedReview signs in to GitHub',
      ignoreFocusOut: true,
    });
    if (!pick) return;
    if (pick.action === 'disconnect') { await this.disconnect(); return; }
    if (pick.action === 'account') await this.connectAccount(ep, provider);
    else await this.connectPat(ep);
  }

  async disconnect(): Promise<void> {
    let ep: GitHubEndpoint | undefined;
    try { ep = this.endpoint(); } catch { ep = undefined; }
    if (ep) {
      await this.deps.context.secrets.delete(patKey(ep));
      await this.deps.context.globalState.update(disconnectedKey(ep), true);
    }
    this.loginCache = undefined;
    this.publish({ connected: false, server: ep?.server ?? this.last.server });
    void vscode.window.showInformationMessage('Disconnected from GitHub');
  }

  /** owner/repo of every workspace folder repo whose remote (scriptedreview.defaultRemote, else any) is on this server. */
  async workspaceRepos(): Promise<WorkspaceRepo[]> {
    let ep: GitHubEndpoint;
    try { ep = this.endpoint(); } catch { return []; }
    const gitPath = vscode.workspace.getConfiguration('git').get<string>('path') || 'git';
    const preferred = vscode.workspace.getConfiguration('scriptedreview').get<string>('defaultRemote') || 'origin';
    const out: WorkspaceRepo[] = [];
    const roots = new Set<string>();
    const seen = new Set<string>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        const root = await findRepoRoot(folder.uri.fsPath, gitPath);
        if (!root || roots.has(root)) continue;
        roots.add(root);
        const remotes = await listRemotes(new Git(root, gitPath));
        const onServer = remotes.flatMap((r) => {
          const host = parseRemoteUrl(r.url)?.hostname;
          const slug = parseRemoteSlug(r.url);
          if (!host || !slug || !sameHost(host, ep.webHost)) return [];
          return [{ name: r.name, owner: slug.owner, repo: slug.repo }];
        });
        const pick = onServer.find((r) => r.name === preferred) ?? onServer[0];
        if (!pick) continue;
        const key = `${pick.owner}/${pick.repo}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ owner: pick.owner, repo: pick.repo, repoRoot: root, remote: pick.name });
      } catch (e) {
        this.deps.log.debug(`workspace repo scan skipped ${folder.uri.fsPath}: ${errorText(e)}`);
      }
    }
    return out;
  }

  dispose(): void {
    for (const s of this.subs.splice(0)) s.dispose();
    this.emitter.dispose();
  }

  // ------------------------------------------------------------------ internals

  private kick(): void {
    void this.client().catch((e) => this.deps.log.debug(`GitHub state refresh failed: ${errorText(e)}`));
  }

  private publish(next: ConnectionState): void {
    const prev = this.last;
    this.last = next;
    if (prev.connected !== next.connected || prev.login !== next.login || prev.source !== next.source || prev.server !== next.server) {
      this.emitter.fire(next);
    }
  }

  private async findToken(ep: GitHubEndpoint, interactive: boolean): Promise<FoundToken | undefined> {
    const pat = await this.deps.context.secrets.get(patKey(ep));
    if (pat) return { token: pat, source: 'pat' };
    if (this.deps.context.globalState.get<boolean>(disconnectedKey(ep)) === true) return undefined;
    const provider = accountProviderFor(ep);
    if (!provider) return undefined;
    try {
      const session = interactive
        ? await vscode.authentication.getSession(provider, ['repo'], { createIfNone: true })
        : await vscode.authentication.getSession(provider, ['repo'], { silent: true });
      return session ? { token: session.accessToken, source: 'account' } : undefined;
    } catch (e) {
      // A silent call fails when there is no session; an interactive call fails when the user cancels.
      this.deps.log.debug(`GitHub account not used: ${errorText(e)}`);
      return undefined;
    }
  }

  /** The login is fetched once per server and token; a failure leaves it unknown. */
  private viewerLogin(client: GitHubClient, ep: GitHubEndpoint, token: string): Promise<string | undefined> {
    const cached = this.loginCache;
    if (cached && cached.server === ep.server && cached.token === token) return cached.promise;
    const promise = fetchViewer(client).catch((e) => {
      this.deps.log.debug(`GitHub login not known: ${errorText(e, token)}`);
      return undefined;
    });
    this.loginCache = { server: ep.server, token, promise };
    return promise;
  }

  private async connectAccount(ep: GitHubEndpoint, provider: string | undefined): Promise<void> {
    if (!provider) {
      void vscode.window.showInformationMessage(
        `ScriptedReview: set github-enterprise.uri to ${ep.server} to sign in with VS Code, or use a personal access token.`);
      return;
    }
    try {
      await vscode.authentication.getSession(provider, ['repo'], { createIfNone: true });
    } catch (e) {
      // The user cancelled the sign-in. Nothing to report, and Disconnect stays in force.
      this.deps.log.debug(`GitHub sign-in not completed: ${errorText(e)}`);
      return;
    }
    await this.deps.context.globalState.update(disconnectedKey(ep), false);
    // The reviewer chose the VS Code account: a saved PAT would otherwise win (DD-40 order), so remove it.
    await this.deps.context.secrets.delete(patKey(ep));
    this.loginCache = undefined;
    const client = await this.client();
    if (client) void vscode.window.showInformationMessage(`Connected to GitHub${this.last.login ? ` as @${this.last.login}` : ''}`);
  }

  private async connectPat(ep: GitHubEndpoint): Promise<void> {
    const input = await vscode.window.showInputBox({
      title: `GitHub token for ${ep.server}`,
      prompt: 'Classic token with the repo scope, or fine-grained with Pull requests read and write and Metadata read. It is stored in VS Code secret storage.',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'Paste a token'),
    });
    if (input === undefined) return;
    const token = input.trim();
    if (!token) return;
    let login: string | undefined;
    try {
      login = await fetchViewer(new GitHubClient({ endpoint: ep, token }));
    } catch (e) {
      void vscode.window.showErrorMessage(`ScriptedReview: GitHub did not accept the token. ${errorText(e, token)}`);
      return;
    }
    await this.deps.context.secrets.store(patKey(ep), token);
    this.loginCache = { server: ep.server, token, promise: Promise.resolve(login) };
    await this.client();
    void vscode.window.showInformationMessage(`Connected to GitHub${login ? ` as @${login}` : ''} with a personal access token`);
  }
}
