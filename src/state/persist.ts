import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';

const KEY = 'scriptedreview.session';

export function registerPersistence(deps: ExtensionDeps): void {
  const { context, session, log } = deps;
  let timer: NodeJS.Timeout | undefined;
  let restoring = false;

  const save = () => {
    try {
      const data = session.pr || session.tour ? session.toJSON() : undefined;
      void context.workspaceState.update(KEY, data);
    } catch (e) { log.error(`persist save failed: ${String(e)}`); }
  };
  const sub = session.onDidChange(() => {
    if (restoring) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, 500);
  });
  context.subscriptions.push({
    dispose: () => { sub.dispose(); if (timer) { clearTimeout(timer); save(); } },
  });

  const data = context.workspaceState.get<unknown>(KEY);
  if (!data) return;
  restoring = true;
  try {
    session.restore(data);
  } catch (e) {
    log.error(`persist restore failed: ${String(e)}`);
    restoring = false;
    return;
  }
  restoring = false;
  void verify(deps, save);
}

async function verify(deps: ExtensionDeps, save: () => void): Promise<void> {
  const { session, log } = deps;
  const pr = session.pr;
  if (!pr) return;
  try {
    const git = await deps.getGit();
    for (const sha of [pr.baseSha, pr.headSha]) await git.run(['cat-file', '-e', `${sha}^{commit}`]);
  } catch (e) {
    log.warn(`restored tour is stale: ${String(e)}`);
    const tour = session.tour;
    if (tour) {
      tour.stale = true;
      save(); // the session emits no change for this flag, so persist it explicitly
      void vscode.commands.executeCommand('setContext', 'scriptedreview.active', false);
    }
    void vscode.window.showWarningMessage('ScriptedReview: the restored review refers to commits that are no longer available. The tour is marked stale; export is still possible.');
  }
}
