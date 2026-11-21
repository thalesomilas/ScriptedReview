import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { DOC_SCHEME, GIT_SCHEME, parseGitUri } from './uris';
import { overviewMarkdown } from '../core/render';
import { exportMarkdown } from '../core/format';

export function registerContentProviders(deps: ExtensionDeps): void {
  const { session, log, context } = deps;
  const docChange = new vscode.EventEmitter<vscode.Uri>();

  const gitProvider: vscode.TextDocumentContentProvider = {
    async provideTextDocumentContent(uri) {
      const p = parseGitUri(uri);
      if (!p || p.empty) return '';
      try {
        const git = await deps.getGit();
        return (await git.show(p.sha, p.path)) ?? '';
      } catch (e) {
        log.warn(`git show failed for ${p.sha}:${p.path}: ${String(e)}`);
        return '';
      }
    },
  };
  const docProvider: vscode.TextDocumentContentProvider = {
    onDidChange: docChange.event,
    provideTextDocumentContent(uri) {
      const tour = session.tour;
      if (!tour) return '_No tour loaded._';
      try {
        if (uri.path === '/export.md' && session.pr) return exportMarkdown(session.pr, tour, session.notes);
        return overviewMarkdown(session.pr, tour);
      } catch (e) {
        log.warn(`doc render failed: ${String(e)}`);
        return '_Could not render._';
      }
    },
  };
  const sub = session.onDidChange((c) => {
    if (c.kind === 'tour' || c.kind === 'step' || c.kind === 'cleared') {
      docChange.fire(vscode.Uri.from({ scheme: DOC_SCHEME, path: '/overview.md' }));
      docChange.fire(vscode.Uri.from({ scheme: DOC_SCHEME, path: '/export.md' }));
    }
  });
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, gitProvider),
    vscode.workspace.registerTextDocumentContentProvider(DOC_SCHEME, docProvider),
    docChange, { dispose: () => sub.dispose() },
  );
}
