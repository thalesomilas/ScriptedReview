import * as vscode from 'vscode';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import type { ChangedFile, FileDiff, PrInfo } from '../core/types';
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

const ICONS: Record<string, string> = {
  added: 'diff-added', deleted: 'diff-removed', renamed: 'diff-renamed', modified: 'diff-modified',
};

export class ChangesView implements vscode.TreeDataProvider<ChangedFile>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ChangedFile | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ChangedFile>;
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
    this.view = vscode.window.createTreeView<ChangedFile>('prwalker.changes', { treeDataProvider: this });
    this.disposables.push(
      deps.session.onDidChange((c) => {
        if (c.kind === 'cursor' || c.kind === 'waiting') return;
        this.schedule();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => void this.decorateAll()),
      vscode.commands.registerCommand('prwalker.openChangedFile', (file?: string) => this.open(file)),
    );
    this.updateChrome();
    void this.decorateAll();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    this.added.dispose(); this.removed.dispose(); this.view.dispose(); this.emitter.dispose();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.emitter.fire(undefined);
      this.updateChrome();
      void this.decorateAll();
    }, 50);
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

  // ---- tree
  private fileSteps(pr: PrInfo, f: ChangedFile) {
    const tour = this.deps.session.tour;
    return (tour?.steps ?? []).filter((s) =>
      (s.kind === 'issue' || s.kind === 'question') && s.verdict !== 'withdrawn' &&
      s.anchor && (s.anchor.file === f.path || s.anchor.file === f.oldPath));
  }

  private reviewed(pr: PrInfo, f: ChangedFile): boolean | undefined {
    const steps = this.fileSteps(pr, f);
    if (!steps.length) return undefined;
    return steps.every((s) => s.verdict !== 'pending' || (s.kind === 'question' && !!s.answer));
  }

  private updateChrome(): void {
    const pr = this.deps.session.pr;
    if (!pr) { this.view.message = undefined; return; }
    let total = 0; let done = 0;
    for (const f of pr.files) {
      const r = this.reviewed(pr, f);
      if (r === undefined) continue;
      total++; if (r) done++;
    }
    this.view.message = total ? `reviewed ${done}/${total} files with findings` : `${pr.files.length} changed files`;
  }

  getChildren(): ChangedFile[] { return this.deps.session.pr?.files ?? []; }

  getTreeItem(f: ChangedFile): vscode.TreeItem {
    const pr = this.deps.session.pr!;
    const item = new vscode.TreeItem(path.posix.basename(f.path), vscode.TreeItemCollapsibleState.None);
    item.id = `file:${pr.id}:${f.path}`;
    const dir = path.posix.dirname(f.path);
    const stat = f.binary ? 'binary' : `+${f.additions} −${f.deletions}`;
    const r = this.reviewed(pr, f);
    item.description = `${r === true ? '✓ ' : ''}${stat}${dir && dir !== '.' ? ` · ${dir}` : ''}`;
    const rev = r === true ? 'reviewed' : r === false ? 'has pending findings' : 'no findings';
    item.tooltip = `${f.path}${f.oldPath ? ` (renamed from ${f.oldPath})` : ''}\n${f.status} · ${stat} · ${rev}`;
    item.iconPath = new vscode.ThemeIcon(ICONS[f.status] ?? 'diff-modified');
    item.contextValue = 'file';
    item.command = { command: 'prwalker.openChangedFile', title: 'Open Diff', arguments: [f.path] };
    return item;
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
