import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import type { PrLink } from '../core/types';
import { searchPrs } from '../host/githubQueries';
import type { GitHubConnection } from './connection';
import type { InboxView, SavedReview } from './inbox';
import type { PrActions } from './openPr';
import { defaultBranch, revParse } from '../core/git';

const SAFE_REF = /^[A-Za-z0-9._/@+-]+$/;

type FindItem = vscode.QuickPickItem & (
  | { what: 'open'; target: string; owner?: string; repo?: string; number?: number }
  | { what: 'saved'; saved: SavedReview }
  | { what: 'search'; text: string }
);

/** What the typed text names: "57", "#57", a PR URL, or "base..head". */
function parseTarget(value: string): { target: string; label: string; number?: number; owner?: string; repo?: string } | undefined {
  const v = value.trim();
  if (!v) return undefined;
  const n = /^#?(\d+)$/.exec(v);
  if (n) return { target: n[1], label: `#${n[1]}`, number: Number(n[1]) };
  const u = /^https?:\/\/[^\s/]+\/([^\s/]+)\/([^\s/]+)\/pull\/(\d+)/i.exec(v);
  if (u) return { target: v, label: `#${u[3]}`, number: Number(u[3]), owner: u[1], repo: u[2] };
  if (/^[A-Za-z0-9._/@~^+-]*\.{2,3}[A-Za-z0-9._/@~^+-]*$/.test(v)) return { target: v, label: v };
  return undefined;
}

const STATE_TEXT: Record<string, string> = { APPROVE: 'approved', REQUEST_CHANGES: 'changes requested', COMMENT: 'commented' };

/** Find… (DD-36): one QuickPick for a PR number or URL, saved reviews, and a GitHub search. Replaces Open a Saved Review and Search Reviews. */
export function registerFind(deps: ExtensionDeps, parts: { connection: GitHubConnection; inbox: InboxView; actions: PrActions }): void {
  const { connection, inbox, actions } = parts;

  const savedItem = (r: SavedReview): FindItem => {
    const s = r.summary;
    const last = s.submissions?.[s.submissions.length - 1];
    const state = [s.status === 'completed' ? 'completed' : 'in progress', last ? STATE_TEXT[last.event] : ''].filter(Boolean).join(' · ');
    return {
      what: 'saved', saved: r,
      label: s.title || s.prLabel,
      description: `${s.prLabel} @${s.headSha.slice(0, 7)} · ${state}${s.total ? ` · ${s.judged}/${s.total}` : ''}`,
      detail: s.stepTitles.join(' · ') || undefined,
    };
  };

  /** The title of a PR for the "Open pull request" row (silent, best effort). */
  async function titleOf(t: { number?: number; owner?: string; repo?: string }): Promise<string | undefined> {
    if (t.number === undefined) return undefined;
    const client = await connection.client();
    if (!client) return undefined;
    let owner = t.owner; let repo = t.repo;
    if (!owner || !repo) {
      const root = (await deps.getGit()).repoRoot;
      const hit = (await connection.workspaceRepos()).find((r) => path.resolve(r.repoRoot) === path.resolve(root));
      owner = hit?.owner; repo = hit?.repo;
    }
    if (!owner || !repo) return undefined;
    const d = await client.rest<{ title?: unknown }>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${t.number}`);
    return typeof d?.title === 'string' ? d.title : undefined;
  }

  /**
   * Local branches to review without GitHub (newest first, the current one on top), each against the default base
   * (the remote HEAD, else main or master). Best effort: no rows when git cannot tell the base.
   */
  async function localBranches(): Promise<FindItem[]> {
    try {
      const git = await deps.getGit();
      const remote = vscode.workspace.getConfiguration('scriptedreview').get<string>('defaultRemote', 'origin') || 'origin';
      let base = await defaultBranch(git, remote);
      if (!base) for (const c of ['main', 'master']) if (await revParse(git, c)) { base = c; break; }
      if (!base) return [];
      const current = (await git.run(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
      const out = await git.run(['for-each-ref', '--sort=-committerdate', '--count=30', '--format=%(refname:short)', 'refs/heads']);
      const names = out.split('\n').map((s) => s.trim())
        .filter((b) => b && b !== base && !b.startsWith('-') && SAFE_REF.test(b));
      names.sort((a, b) => Number(b === current) - Number(a === current));
      return names.map((b) => ({
        what: 'open' as const, target: `${base}..${b}`,
        label: `$(git-branch) Review branch ${b}`,
        description: `${b === current ? 'current branch · ' : ''}against ${base} · no GitHub needed`,
      }));
    } catch (e) {
      deps.log.debug(`local branches not listed: ${String(e)}`);
      return [];
    }
  }

  async function searchGitHub(text: string): Promise<boolean> {
    const client = await connection.client();
    if (!client) return false;
    const repos = [...new Set((await connection.workspaceRepos()).map((r) => `${r.owner}/${r.repo}`))];
    if (!repos.length) { actions.info('No workspace repository is on this GitHub server.'); return false; }
    const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Searching GitHub…' }, () => searchPrs(client, repos, text));
    if (!found.length) { actions.info(`No pull requests match “${text}”.`); return false; }
    const pick = await vscode.window.showQuickPick(
      found.map((f) => ({ label: `#${f.link.number} ${f.title}`, description: `${f.author} · ${f.state.toLowerCase()} · ${f.link.owner}/${f.link.repo}`, link: f.link as PrLink })),
      { title: `Search GitHub: ${text}`, placeHolder: 'Pick a pull request to open' });
    return pick ? actions.openPullRequest(pick.link) : false;
  }

  async function find(): Promise<boolean> {
    await inbox.reloadSaved().catch(() => undefined);
    const saved = inbox.reviews().map(savedItem);
    const branches = await localBranches();
    const qp = vscode.window.createQuickPick<FindItem>();
    qp.title = 'Find';
    qp.placeholder = 'A local branch, base..head, a PR number or URL, or text from a saved review';
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    let seq = 0;
    let timer: NodeJS.Timeout | undefined;
    const render = (value: string): void => {
      const items: FindItem[] = [];
      const t = parseTarget(value);
      const mySeq = ++seq;
      if (t) {
        const row: FindItem = {
          what: 'open', target: t.target, owner: t.owner, repo: t.repo, number: t.number,
          label: t.number !== undefined ? `$(git-pull-request) Open pull request ${t.label}` : `$(git-compare) Open range ${t.label}`, alwaysShow: true,
        };
        items.push(row);
        if (t.number !== undefined) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            void titleOf(t).then((title) => {
              if (title && mySeq === seq) { row.description = title; qp.items = [...qp.items]; }
            }).catch(() => undefined);
          }, 250);
        }
      }
      items.push(...branches, ...saved);
      const text = value.trim();
      let connected = false;
      try { connected = connection.state.connected; } catch { connected = false; }
      if (connected && text && !/^#?\d+$/.test(text)) {
        items.push({ what: 'search', text, label: `$(search) Search GitHub for “${text}”`, alwaysShow: true });
      }
      qp.items = items;
    };
    render('');
    return new Promise<boolean>((resolve) => {
      let done = false;
      let accepted = false;
      const finish = (v: boolean) => { if (done) return; done = true; if (timer) clearTimeout(timer); qp.dispose(); resolve(v); };
      qp.onDidChangeValue(render);
      qp.onDidAccept(() => {
        const pick = qp.selectedItems[0];
        accepted = true;
        qp.hide();
        if (!pick) { finish(false); return; }
        const run = async (): Promise<boolean> => {
          if (pick.what === 'open') return actions.openPullRequest(pick.target);
          if (pick.what === 'saved') { await actions.loadSaved(pick.saved, 'resume'); return true; }
          return searchGitHub(pick.text);
        };
        run().then(finish, (e) => {
          deps.log.error(`find failed: ${e instanceof Error ? e.message : String(e)}`);
          void vscode.window.showErrorMessage(`ScriptedReview: ${e instanceof Error ? e.message : String(e)}`);
          finish(false);
        });
      });
      qp.onDidHide(() => { if (!accepted) finish(false); });
      qp.show();
    });
  }

  deps.context.subscriptions.push(vscode.commands.registerCommand('scriptedreview.find', async () => {
    try { return await find(); } catch (e) {
      deps.log.error(`find failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }));
}
