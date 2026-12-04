// Composition root: wiring only. Owned by the lead.
import * as vscode from 'vscode';
import { Session } from './core/session';
import { Git, findRepoRoot } from './core/git';
import { registerTools } from './tools';
import { activateUi, type UiParts } from './ui';
import type { IGit } from './core/types';
import type { GitHubClient } from './host/githubApi';

export interface ExtensionDeps {
  context: vscode.ExtensionContext;
  session: Session;
  log: vscode.LogOutputChannel;
  /** Resolves the git repo for the PR under review (or the first workspace folder repo). Throws a user-readable Error if none. */
  getGit(): Promise<IGit>;
  /** Writes a pending review save and waits for saves in flight (set by the UI; used before a loaded tour is replaced). */
  flushReview?(): Promise<unknown>;
  // v1.3 hooks, set by the UI (ui/index.ts) and used by tools (loadPR):
  /** GitHub client from the connection (DD-40). Silent unless interactive. undefined when not connected. */
  githubClient?(opts?: { interactive?: boolean }): Promise<GitHubClient | undefined>;
  /** Configured GitHub server (web origin and host), so the loader can link PRs on GHES (pr.link). */
  githubServer?(): { server: string; webHost: string };
  /** The reviewer's unresolved threads of the open PR for the loadPR summary of a "changes since" review (DD-42). */
  openThreadsForSummary?(): Promise<Array<{ id: string; path: string; line?: number; text: string }> | undefined>;
}

/** Exported API (used by the integration tests). */
export interface ExtensionApi extends ExtensionDeps { ui?: UiParts }

let gitCache: Map<string, Git> = new Map();

export async function activate(context: vscode.ExtensionContext): Promise<ExtensionApi> {
  const log = vscode.window.createOutputChannel('ScriptedReview', { log: true });
  const session = new Session();
  context.subscriptions.push(log);

  const getGit = async (): Promise<IGit> => {
    const gitPath = vscode.workspace.getConfiguration('git').get<string>('path') || 'git';
    // Prefer the repo of the loaded PR so content stays consistent.
    const known = session.pr?.repoRoot;
    const candidates = known ? [known] : (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    for (const dir of candidates) {
      const root = await findRepoRoot(dir, gitPath);
      if (root) {
        let g = gitCache.get(root);
        if (!g) { g = new Git(root, gitPath, (m) => log.debug(m)); gitCache.set(root, g); }
        return g;
      }
    }
    throw new Error('No git repository found in the workspace. Open the repository folder first.');
  };

  const deps: ExtensionDeps = { context, session, log, getGit };
  registerTools(deps);
  const ui = activateUi(deps);
  uiParts = ui;
  log.info('ScriptedReview activated');
  return { ...deps, ui };
}

let uiParts: UiParts | undefined;

export async function deactivate(): Promise<void> {
  gitCache = new Map();
  try { await uiParts?.writer.flush(); } catch { /* best effort */ }
}
