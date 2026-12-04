import * as vscode from 'vscode';

/** Count badge for the Reviews list: ① … ⑨, then "9+" (FileDecoration badges are two characters at most). */
export function countBadge(n: number): string {
  if (n <= 0) return '';
  return n <= 9 ? String.fromCharCode(0x2460 + n - 1) : '9+';
}

/**
 * A FileDecorationProvider for the tree rows of one custom scheme (`scriptedreview-item:` for the Reviews list,
 * `scriptedreview-row:` for the Review view). Views call `set` with the decorations of all their rows.
 */
export class RowDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private map = new Map<string, vscode.FileDecoration>();
  private readonly reg: vscode.Disposable;

  constructor(readonly scheme: string) {
    this.reg = vscode.window.registerFileDecorationProvider(this);
  }

  uri(kind: string, id: string): vscode.Uri {
    return vscode.Uri.from({ scheme: this.scheme, path: `/${kind}/${encodeURIComponent(id)}` });
  }

  set(entries: Array<[vscode.Uri, vscode.FileDecoration]>): void {
    const next = new Map(entries.map(([u, d]) => [u.toString(), d]));
    const changed = [...new Set([...this.map.keys(), ...next.keys()])].filter((k) => {
      const a = this.map.get(k); const b = next.get(k);
      return !a || !b || a.badge !== b.badge || a.tooltip !== b.tooltip;
    });
    this.map = next;
    if (changed.length) this.emitter.fire(changed.map((k) => vscode.Uri.parse(k)));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    return uri.scheme === this.scheme ? this.map.get(uri.toString()) : undefined;
  }

  dispose(): void { this.reg.dispose(); this.emitter.dispose(); }
}
