import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { DOC_SCHEME, GIT_SCHEME, parseGitUri } from './uris';
import { overviewMarkdown } from '../core/render';
import { exportMarkdown } from '../core/format';

/** Pages that need the views: the About page (scriptedreview-doc:/pr.md) and the page of an outdated GitHub thread. Set by ui/index.ts. */
export interface DocHooks {
  prPage(): string;
  threadPage(id: string): string | undefined;
}

export function registerContentProviders(deps: ExtensionDeps, hooks: DocHooks): { refreshPrPage(): void } {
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
      try {
        if (uri.path === '/pr.md') return session.pr ? hooks.prPage() : '_No pull request is open._';
        if (uri.path === '/thread.md') return hooks.threadPage(new URLSearchParams(uri.query).get('id') ?? '') ?? '_This thread is no longer there._';
      } catch (e) {
        log.warn(`doc render failed: ${String(e)}`);
        return '_Could not render._';
      }
      const tour = session.tour;
      if (!tour) return '_No walk is loaded._';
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
    if (c.kind === 'pr' || c.kind === 'review' || c.kind === 'cleared') docChange.fire(vscode.Uri.from({ scheme: DOC_SCHEME, path: '/pr.md' }));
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
  return { refreshPrPage: () => docChange.fire(vscode.Uri.from({ scheme: DOC_SCHEME, path: '/pr.md' })) };
}
