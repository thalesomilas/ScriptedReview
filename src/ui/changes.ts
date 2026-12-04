import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import type { FileDiff } from '../core/types';
import { getFileDiff } from '../core/loader';
import { diffTargets } from './walker';
import { parseGitUri } from './uris';

const DIFF_CONTEXT = 3;

export interface LineSets {
  /** Head lines shown in the diff ('+' and ' '). */
  head: Set<number>;
  /** Base lines shown in the diff ('-' and ' '). */
  base: Set<number>;
  added: number[];
  deleted: number[];
  /** First changed line (head numbering where possible). */
  firstLine: number;
}

export function lineSetsOf(fd: FileDiff): LineSets {
  const out: LineSets = { head: new Set(), base: new Set(), added: [], deleted: [], firstLine: 1 };
  let first: number | undefined;
  for (const h of fd.hunks) {
    for (const l of h.lines) {
      if (l.op !== '-' && l.headLine !== undefined) out.head.add(l.headLine);
      if (l.op !== '+' && l.baseLine !== undefined) out.base.add(l.baseLine);
      if (l.op === '+' && l.headLine !== undefined) out.added.push(l.headLine);
      if (l.op === '-' && l.baseLine !== undefined) out.deleted.push(l.baseLine);
      if (first === undefined && l.op !== ' ') first = l.headLine ?? h.headStart;
    }
  }
  out.firstLine = Math.max(1, first ?? fd.hunks[0]?.headStart ?? 1);
  return out;
}

/** Per-file diff line sets at the pinned SHAs; shared by the decorations, the tree and Submit Review. */
export class DiffLineCache {
  private readonly cache = new Map<string, Promise<LineSets | undefined>>();
  private key = '';

  constructor(private readonly deps: ExtensionDeps) {}

  get(file: string): Promise<LineSets | undefined> {
    const pr = this.deps.session.pr;
    if (!pr) return Promise.resolve(undefined);
    const k = `${pr.id}|${pr.baseSha}|${pr.headSha}`;
    if (k !== this.key) { this.cache.clear(); this.key = k; }
    const known = pr.files.find((f) => f.path === file || f.oldPath === file);
    const p = known?.path ?? file;
    let hit = this.cache.get(p);
    if (!hit) {
      hit = (async () => {
        try {
          const git = await this.deps.getGit();
          return lineSetsOf(await getFileDiff(git, pr, p, DIFF_CONTEXT));
        } catch (e) {
          this.deps.log.debug(`diff lines for ${p} failed: ${String(e)}`);
          return undefined;
        }
      })();
      this.cache.set(p, hit);
    }
    return hit;
  }
}

/**
 * Changed-line decorations on the PR documents and the diff opener. (v1.3: the changed-files list is the Files
 * group of the Review view, ui/review.ts.)
 */
export class ChangesView implements vscode.Disposable {
  readonly lines: DiffLineCache;
  private readonly added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
  });
  private readonly removed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
  });
  private readonly disposables: Array<{ dispose(): void }> = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ExtensionDeps) {
    this.lines = new DiffLineCache(deps);
    this.disposables.push(
      deps.session.onDidChange((c) => {
        if (c.kind === 'cursor' || c.kind === 'waiting') return;
        this.schedule();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => void this.decorateAll()),
      vscode.commands.registerCommand('scriptedreview.openChangedFile', (file?: string) => this.open(file)),
    );
    void this.decorateAll();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    this.added.dispose(); this.removed.dispose();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.decorateAll(); }, 50);
  }

  // ---- decorations
  private async decorateAll(): Promise<void> {
    for (const e of vscode.window.visibleTextEditors) {
      try { await this.decorate(e); } catch (err) { this.deps.log.debug(`decorate failed: ${String(err)}`); }
    }
  }

  private async decorate(editor: vscode.TextEditor): Promise<void> {
    const parsed = parseGitUri(editor.document.uri);
    if (!parsed) return;
    const pr = this.deps.session.pr;
    if (!pr || parsed.empty) { editor.setDecorations(this.added, []); editor.setDecorations(this.removed, []); return; }
    const sets = await this.lines.get(parsed.path);
    if (!sets) return;
    const rng = (n: number) => new vscode.Range(n - 1, 0, n - 1, 0);
    const isHead = parsed.sha === pr.headSha;
    const isBase = !isHead && parsed.sha === pr.baseSha;
    editor.setDecorations(this.added, isHead ? sets.added.map(rng) : []);
    editor.setDecorations(this.removed, isBase ? sets.deleted.map(rng) : []);
  }

  /** Opens the diff of a file at its first changed line. */
  async open(file?: string): Promise<void> {
    const pr = this.deps.session.pr;
    if (!pr || !file) return;
    const t = diffTargets(pr, file);
    const sets = await this.lines.get(file);
    const line = Math.max(0, (sets?.firstLine ?? 1) - 1);
    const range = new vscode.Range(line, 0, line, 0);
    const name = path.posix.basename(file);
    if (t.file?.status === 'deleted') {
      await vscode.window.showTextDocument(t.base, { preview: true, selection: range });
    } else if (t.file?.status === 'added') {
      await vscode.window.showTextDocument(t.head, { preview: true, selection: range });
    } else {
      await vscode.commands.executeCommand('vscode.diff', t.base, t.head, `${name} (base ↔ PR)`, { preview: true, selection: range });
    }
  }
}
