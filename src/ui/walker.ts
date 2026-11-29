import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import type { ChangedFile, PrInfo, Side, Step } from '../core/types';
import { docUri, emptyUri, gitUri } from './uris';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface DiffTargets { base: vscode.Uri; head: vscode.Uri; file?: ChangedFile }

/** Compute the base/head URIs for a file of the PR. */
export function diffTargets(pr: PrInfo, file: string): DiffTargets {
  const f = pr.files.find((x) => x.path === file || x.oldPath === file);
  const headPath = f?.path ?? file;
  const basePath = f?.oldPath ?? headPath;
  const base = f?.status === 'added' ? emptyUri(headPath) : gitUri(pr.repoRoot, pr.baseSha, basePath);
  const head = f?.status === 'deleted' ? emptyUri(basePath) : gitUri(pr.repoRoot, pr.headSha, headPath);
  return { base, head, file: f };
}

export function stepRange(step: Step): vscode.Range | undefined {
  if (!step.anchor) return undefined;
  const a = step.anchor;
  const start = Math.max(0, a.line - 1);
  const end = Math.max(start, (a.endLine ?? a.line) - 1);
  return new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER);
}

export function stepSide(step: Step): Side { return step.anchor?.side ?? 'head'; }

export class Walker {
  constructor(private readonly deps: ExtensionDeps) {}

  /** The PR page (title, author, description, earlier reviews): a markdown preview (DD-36). */
  async showAbout(): Promise<void> {
    const uri = docUri('pr.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch (e) {
      this.deps.log.debug(`markdown.showPreview failed: ${String(e)}`);
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: true });
    }
  }

  async showOverview(): Promise<void> {
    const uri = docUri('overview.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch (e) {
      this.deps.log.debug(`markdown.showPreview failed: ${String(e)}`);
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: true });
    }
  }

  async openStep(step: Step): Promise<void> {
    const { session, log } = this.deps;
    try {
      session.setCurrent(step.id);
      const tour = session.tour;
      const pr = session.pr;
      const idx = tour ? tour.steps.findIndex((s) => s.id === step.id) + 1 : 0;
      const total = tour?.steps.length ?? 0;

      if (step.kind === 'overview' || !step.anchor || !pr) {
        await this.showOverview();
        return;
      }
      const { base, head } = diffTargets(pr, step.anchor.file);
      const name = step.anchor.file.split('/').pop() ?? step.anchor.file;
      const label = pr.spec.number ? `PR #${pr.spec.number}` : 'PR';
      const title = `${name} (base ↔ ${label}) · Step ${idx}/${total}`;
      await vscode.commands.executeCommand('vscode.diff', base, head, title, { preview: true, preserveFocus: false });

      const side = stepSide(step);
      const target = side === 'base' ? base : head;
      const range = stepRange(step);
      if (!range) return;
      let editor: vscode.TextEditor | undefined;
      for (let i = 0; i < 10 && !editor; i++) {
        editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === target.toString());
        if (!editor) await sleep(60);
      }
      if (!editor) { log.debug(`no editor for ${target.toString()}`); return; }
      editor.selection = new vscode.Selection(range.start, range.start);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    } catch (e) {
      log.error(`openStep failed: ${String(e)}`);
      void vscode.window.showErrorMessage(`ScriptedReview: could not open step (${e instanceof Error ? e.message : String(e)})`);
    }
  }
}
