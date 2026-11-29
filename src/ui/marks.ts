import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import type { Anchor, Step } from '../core/types';
import { diffTargets, stepRange, stepSide } from './walker';

type MarkKind = 'issue' | 'context' | 'question';
const KINDS: MarkKind[] = ['issue', 'context', 'question'];

interface KindTypes { current: vscode.TextEditorDecorationType; other: vscode.TextEditorDecorationType }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function currentType(kind: MarkKind): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderStyle: 'solid',
    borderWidth: '0 0 0 4px',
    borderColor: new vscode.ThemeColor(`scriptedreview.${kind}Accent`),
    backgroundColor: new vscode.ThemeColor(`scriptedreview.${kind}Tint`),
    overviewRulerColor: new vscode.ThemeColor(`scriptedreview.${kind}Accent`),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
}

function otherType(accent: string): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderStyle: 'solid',
    borderWidth: '0 0 0 2px',
    borderColor: new vscode.ThemeColor(accent),
  });
}

/** One whole-line range from the anchor lines; the first line is split off to carry the label. */
function split(range: vscode.Range, first?: vscode.DecorationOptions['renderOptions']): vscode.DecorationOptions[] {
  const line = range.start.line;
  const firstLine = new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER);
  const out: vscode.DecorationOptions[] = [{ range: firstLine, renderOptions: first }];
  if (range.end.line > line) out.push({ range: new vscode.Range(line + 1, 0, range.end.line, Number.MAX_SAFE_INTEGER) });
  return out;
}

const label = (text: string, color: string, italic: boolean): vscode.DecorationOptions['renderOptions'] => ({
  after: { contentText: text, color: new vscode.ThemeColor(color), margin: '0 0 0 2em', fontStyle: italic ? 'italic' : 'normal' },
});

/**
 * DD-25: marks the lines of steps and reviewer comments in the visible PR editors with a border, a tint and
 * an inline label, so they stand out from the green and red diff colours.
 */
export class LineMarks implements vscode.Disposable {
  private readonly types = new Map<MarkKind, KindTypes>();
  private readonly noteType = otherType('scriptedreview.noteAccent');
  /** v1.3: GitHub threads (DD-36). */
  private readonly threadType = otherType('scriptedreview.threadAccent');
  /** v1.4 (DD-50): static-analysis findings: a 2 px border and an overview-ruler mark; error-level ones also get a label. */
  private readonly findingType = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderStyle: 'solid',
    borderWidth: '0 0 0 2px',
    borderColor: new vscode.ThemeColor('scriptedreview.analysisAccent'),
    overviewRulerColor: new vscode.ThemeColor('scriptedreview.analysisAccent'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
  private readonly findingLabelType = vscode.window.createTextEditorDecorationType({});
  private threadSource: ((uri: vscode.Uri) => vscode.Range[]) | undefined;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ExtensionDeps) {
    for (const k of KINDS) this.types.set(k, { current: currentType(k), other: otherType(`scriptedreview.${k}Accent`) });
    this.disposables.push(
      deps.session.onDidChange((c) => { if (c.kind !== 'waiting' && c.kind !== 'pr') this.schedule(); }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.schedule()),
    );
    this.schedule();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    for (const t of this.types.values()) { t.current.dispose(); t.other.dispose(); }
    this.noteType.dispose();
    this.threadType.dispose();
    this.findingType.dispose();
    this.findingLabelType.dispose();
  }

  /** The GitHub controller tells which lines of a document carry a GitHub thread. */
  setThreadSource(source: (uri: vscode.Uri) => vscode.Range[]): void { this.threadSource = source; }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.apply(); }, 15);
  }

  /** Applies the marks now to every visible editor of a PR document. */
  apply(): void {
    try {
      for (const e of vscode.window.visibleTextEditors) if (e.document.uri.scheme === 'scriptedreview-git') this.decorate(e);
    } catch (e) { this.deps.log.error(`marks failed: ${String(e)}`); }
  }

  private matches(editor: vscode.TextEditor, file: string, side: Anchor['side']): boolean {
    const pr = this.deps.session.pr;
    if (!pr) return false;
    const t = diffTargets(pr, file);
    return editor.document.uri.toString() === (side === 'base' ? t.base : t.head).toString();
  }

  private decorate(editor: vscode.TextEditor): void {
    const { session } = this.deps;
    const tour = session.tour;
    const cur: Record<MarkKind, vscode.DecorationOptions[]> = { issue: [], context: [], question: [] };
    const other: Record<MarkKind, vscode.DecorationOptions[]> = { issue: [], context: [], question: [] };
    const notes: vscode.DecorationOptions[] = [];
    if (tour && !tour.stale) {
      const total = tour.steps.length;
      tour.steps.forEach((step, i) => {
        const kind = step.kind as MarkKind;
        const range = stepRange(step);
        if (!KINDS.includes(kind) || !range || step.verdict === 'withdrawn') return;
        if (!this.matches(editor, step.anchor!.file, stepSide(step))) return;
        if (step.id === session.currentStepId) {
          cur[kind].push(...split(range, label(`  ◀ ${i + 1}/${total} · ${this.name(step)}`, `scriptedreview.${kind}Accent`, true)));
        } else {
          other[kind].push(...split(range, label(`  ● ${i + 1}/${total}`, 'descriptionForeground', false)));
        }
      });
      for (const n of session.notes) {
        if (!this.matches(editor, n.anchor.file, n.anchor.side ?? 'head')) continue;
        const start = Math.max(0, n.anchor.line - 1);
        notes.push({ range: new vscode.Range(start, 0, Math.max(start, (n.anchor.endLine ?? n.anchor.line) - 1), Number.MAX_SAFE_INTEGER) });
      }
    }
    for (const k of KINDS) {
      const t = this.types.get(k)!;
      editor.setDecorations(t.current, cur[k]);
      editor.setDecorations(t.other, other[k]);
    }
    const marks: vscode.DecorationOptions[] = [];
    const labels: vscode.DecorationOptions[] = [];
    for (const f of session.findings) {
      if (f.gone || !this.matches(editor, f.anchor.file, 'head')) continue;
      const start = Math.max(0, f.anchor.line - 1);
      const end = Math.max(start, (f.anchor.endLine ?? f.anchor.line) - 1);
      marks.push({ range: new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER) });
      if (f.level === 'error') {
        labels.push({
          range: new vscode.Range(start, 0, start, Number.MAX_SAFE_INTEGER),
          renderOptions: label(`  ◆ ${(f.ruleId ?? f.tool).slice(0, 40)}`, 'descriptionForeground', false),
        });
      }
    }
    editor.setDecorations(this.findingType, marks);
    editor.setDecorations(this.findingLabelType, labels);
    editor.setDecorations(this.noteType, notes);
    editor.setDecorations(this.threadType, (this.threadSource?.(editor.document.uri) ?? []).map((range) => ({ range })));
  }

  private name(step: Step): string {
    if (step.kind === 'issue') return `${cap(step.severity ?? 'minor')} issue`;
    return cap(step.kind);
  }
}
