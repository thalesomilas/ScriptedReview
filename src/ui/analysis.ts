// v1.4 (DD-45 … DD-50): Run Static Analysis, Import SARIF, consent and progress. The findings themselves are drawn by
// analysisThreads.ts (comment controller), review.ts (tree) and marks.ts (diff marks).
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { ExtensionDeps } from '../extension';
import {
  DEFAULT_ANALYSIS_LIMITS,
  type AnalysisFilter, type AnalysisLimits, type AnalysisRun, type AnalysisRunStatus, type AnalyzerPlanItem, type AnalyzerSpec,
  type FindingInput, type FindingLevel, type IGit, type PrInfo, type RawFinding,
} from '../core/types';
import {
  buildArgs, capFindings, lineRanges, normalizeFindings, selectPresets, toRepoPath,
} from '../core/analysis';
import { AnalyzerParseError, parseAnalyzerOutput, parseSarif } from '../core/analysisParse';
import { blobsAt, fetchRef, revParse, sameBlobs, workingBlobs } from '../core/git';
import { getFileDiff } from '../core/loader';
import { fetchCiFindings } from '../host/githubChecks';
import { resolveTool, runTool, type ResolvedTool, type ToolContext } from '../host/toolRunner';

export const CONSENT_KEY = 'scriptedreview.analysis.consent';

interface Consent { accepted: string[]; declined: string[] }

export interface AnalysisSettings {
  enabled: string[];
  custom: AnalyzerSpec[];
  paths: Record<string, string>;
  limits: AnalysisLimits;
  timeoutMs: number;
  github: boolean;
  pmdRuleset: string;
}

const FORMATS = ['sarif', 'gcc', 'tsc', 'eslint-json', 'cargo-json', 'dart-json'];
const LEVELS: FindingLevel[] = ['error', 'warning', 'note'];
const FILTERS: AnalysisFilter[] = ['added', 'diffContext', 'file'];

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** scriptedreview.analysis.custom entries → AnalyzerSpec (command[0] → command, the rest → args). Malformed entries are dropped. */
export function customSpecs(raw: unknown): AnalyzerSpec[] {
  const out: AnalyzerSpec[] = [];
  if (!Array.isArray(raw)) return out;
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const c = e as Record<string, unknown>;
    if (!isStr(c.name) || !Array.isArray(c.command) || !c.command.length || !c.command.every(isStr)) continue;
    if (c.mode !== 'stdin' && c.mode !== 'workspace') continue;
    if (typeof c.format !== 'string' || !FORMATS.includes(c.format)) continue;
    if (!Array.isArray(c.extensions) || !c.extensions.every(isStr)) continue;
    const command = c.command as string[];
    out.push({
      name: c.name, extensions: (c.extensions as string[]).map((x) => x.toLowerCase()), mode: c.mode,
      ...(c.mode === 'workspace' ? { scope: c.scope === 'project' ? 'project' as const : 'files' as const } : {}),
      command: command[0], args: command.slice(1), format: c.format as AnalyzerSpec['format'],
      ...(isStr(c.marker) ? { markers: [c.marker] } : {}),
      ...(c.mode === 'workspace' ? { runsRepoCode: true } : {}),
    });
  }
  return out;
}

export function readAnalysisSettings(): AnalysisSettings {
  const cfg = vscode.workspace.getConfiguration('scriptedreview.analysis');
  const num = (key: string, def: number, min: number, max: number): number => {
    const v = cfg.get<number>(key, def);
    return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : def;
  };
  const filter = cfg.get<string>('filter', 'added');
  const minLevel = cfg.get<string>('minLevel', 'warning');
  const tools = cfg.get<unknown>('tools');
  const paths = cfg.get<unknown>('paths');
  const cleanPaths: Record<string, string> = {};
  if (paths && typeof paths === 'object') for (const [k, v] of Object.entries(paths)) if (isStr(v)) cleanPaths[k] = v;
  return {
    enabled: Array.isArray(tools) ? tools.filter(isStr) : [],
    custom: customSpecs(cfg.get<unknown>('custom')),
    paths: cleanPaths,
    limits: {
      filter: FILTERS.includes(filter as AnalysisFilter) ? (filter as AnalysisFilter) : DEFAULT_ANALYSIS_LIMITS.filter,
      minLevel: LEVELS.includes(minLevel as FindingLevel) ? (minLevel as FindingLevel) : DEFAULT_ANALYSIS_LIMITS.minLevel,
      maxFindings: num('maxFindings', DEFAULT_ANALYSIS_LIMITS.maxFindings, 1, 500),
      maxPerRule: num('maxPerRule', DEFAULT_ANALYSIS_LIMITS.maxPerRule, 1, 100),
    },
    timeoutMs: num('timeoutSeconds', 120, 5, 1800) * 1000,
    github: cfg.get<boolean>('github', true) !== false,
    pmdRuleset: cfg.get<string>('pmdRuleset', 'rulesets/java/quickstart.xml') || 'rulesets/java/quickstart.xml',
  };
}

/** Names of the analyzers that would apply to the open PR (cheap: markers and extensions only, nothing is resolved). */
export function cheapPlanNames(pr: PrInfo): string[] {
  try {
    const s = readAnalysisSettings();
    const plan = selectPresets(pr.files, {
      enabled: s.enabled, custom: s.custom, paths: s.paths,
      exists: (p) => fs.existsSync(path.join(pr.repoRoot, p)),
    });
    return plan.run.map((i) => i.spec.name);
  } catch { return []; }
}

const firstLine = (text: string): string => (text.split(/\r?\n/).find((l) => l.trim()) ?? '').trim().slice(0, 200);

function branchOf(pr: PrInfo): string {
  const ref = (pr.spec.headRef ?? '').replace(/^refs\/(heads|scriptedreview)\//, '');
  return ref || pr.headSha.slice(0, 7);
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) { const i = next++; await fn(items[i]); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

interface Gathered { run: AnalysisRun; inputs: FindingInput[] }

export class AnalysisController {
  private running = false;

  constructor(private readonly deps: ExtensionDeps) {}

  // ---------------------------------------------------------------- consent (DD-48)

  private readConsent(): Consent | undefined {
    const v = this.deps.context.workspaceState.get<unknown>(CONSENT_KEY);
    if (!v || typeof v !== 'object') return undefined;
    const c = v as Partial<Consent>;
    return {
      accepted: Array.isArray(c.accepted) ? c.accepted.filter(isStr) : [],
      declined: Array.isArray(c.declined) ? c.declined.filter(isStr) : [],
    };
  }

  async resetConsent(): Promise<void> {
    await this.deps.context.workspaceState.update(CONSENT_KEY, undefined);
    void vscode.window.showInformationMessage('ScriptedReview: static-analysis consent was reset. The next run asks again.');
  }

  /** Returns the names of local tools that may not run (declined), or undefined when the reviewer cancelled the run. */
  private async consent(local: ResolvedItem[]): Promise<Set<string> | undefined> {
    const stored = this.readConsent();
    const repoCode = local.filter((i) => i.item.spec.runsRepoCode).map((i) => i.item.spec.name);
    const declined = new Set<string>(stored?.declined ?? []);
    if (stored) {
      const unknown = repoCode.filter((n) => !stored.accepted.includes(n) && !stored.declined.includes(n));
      if (!unknown.length) return new Set(repoCode.filter((n) => declined.has(n)));
      return this.ask(local.filter((i) => unknown.includes(i.item.spec.name)), unknown, stored);
    }
    if (!local.length) return new Set();
    return this.ask(local, repoCode, { accepted: [], declined: [] });
  }

  private async ask(list: ResolvedItem[], repoCode: string[], stored: Consent): Promise<Set<string> | undefined> {
    const names = list.map((i) => i.item.spec.name).join(', ');
    const notes: string[] = [];
    for (const n of repoCode) {
      if (n === 'eslint') notes.push('eslint loads eslint.config.js');
      else if (n === 'clippy') notes.push('clippy builds the project and runs its build scripts');
      else if (n === 'tsc') notes.push('tsc loads tsconfig.json and the project\'s files');
      else notes.push(`${n} runs code or configuration from the repository`);
    }
    const detail = [
      `These analyzers will run on this computer: ${names}.`,
      notes.length ? `${notes.join('; ')}. That is code from the repository under review.` : 'They only read the files.',
      'Nothing is sent anywhere. Only analyzers you accept run.',
    ].join('\n');
    const buttons = repoCode.length ? ['Run', 'Run Without Them'] : ['Run'];
    const pick = await vscode.window.showWarningMessage('Run static analysis on this computer?', { modal: true, detail }, ...buttons);
    if (!pick) return undefined;
    const next: Consent = {
      accepted: pick === 'Run' ? [...new Set([...stored.accepted, ...repoCode])] : stored.accepted.filter((n) => !repoCode.includes(n)),
      declined: pick === 'Run' ? stored.declined.filter((n) => !repoCode.includes(n)) : [...new Set([...stored.declined, ...repoCode])],
    };
    await this.deps.context.workspaceState.update(CONSENT_KEY, next);
    return new Set(next.declined.filter((n) => repoCode.includes(n)));
  }

  // ---------------------------------------------------------------- run

  async run(): Promise<void> {
    const { session, log } = this.deps;
    const pr = session.pr;
    if (!pr) { void vscode.window.showInformationMessage('ScriptedReview: open a pull request first.'); return; }
    if (this.running) { void vscode.window.showInformationMessage('Static analysis is already running.'); return; }
    this.running = true;
    try { await this.runInner(pr); } finally { this.running = false; }
    void log;
  }

  private toolContext(pr: PrInfo, settings: AnalysisSettings): ToolContext {
    const stat = (p: string, dir: boolean): boolean => { try { const s = fs.statSync(p); return dir ? s.isDirectory() : s.isFile(); } catch { return false; } };
    return {
      repoRoot: pr.repoRoot, paths: settings.paths, platform: process.platform, envPath: process.env.PATH ?? process.env.Path ?? '',
      nodeExe: process.execPath, isFile: (p) => stat(p, false), isDir: (p) => stat(p, true),
      readText: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } },
    };
  }

  private async runInner(pr: PrInfo): Promise<void> {
    const { session, log } = this.deps;
    const settings = readAnalysisSettings();
    const plan = selectPresets(pr.files, {
      enabled: settings.enabled, custom: settings.custom, paths: settings.paths,
      exists: (p) => fs.existsSync(path.join(pr.repoRoot, p)),
    });
    const customNames = new Set(settings.custom.map((c) => c.name));
    const tctx = this.toolContext(pr, settings);

    const rows: Gathered[] = [];
    const now = (): string => new Date().toISOString();
    const row = (tool: string, status: AnalysisRunStatus, detail?: string): AnalysisRun =>
      ({ tool, source: 'local', status, ...(detail ? { detail } : {}), reported: 0, kept: 0, at: now() });
    for (const s of plan.skipped) rows.push({ run: row(s.name, 'skipped', s.reason), inputs: [] });

    const runnable: ResolvedItem[] = [];
    for (const item of plan.run) {
      const r = resolveTool(item.spec, tctx);
      if (r.tool) runnable.push({ item, tool: r.tool });
      else if (item.spec.markers?.length || customNames.has(item.spec.name)) rows.push({ run: row(item.spec.name, 'notFound', r.reason), inputs: [] });
    }

    let client: Awaited<ReturnType<NonNullable<ExtensionDeps['githubClient']>>> | undefined;
    if (settings.github && pr.link && this.deps.githubClient) {
      try { client = await this.deps.githubClient({ interactive: false }); } catch (e) { log.debug(`github client unavailable: ${String(e)}`); }
    }
    if (!plan.run.length && !plan.skipped.length && !client) {
      void vscode.window.showInformationMessage('No analyzer applies to the changed files.');
      return;
    }

    let declined = new Set<string>();
    if (runnable.length) {
      const d = await this.consent(runnable);
      if (!d) return; // Esc cancels the whole run
      declined = d;
    }
    const toRun = runnable.filter((r) => !declined.has(r.item.spec.name));
    for (const r of runnable) {
      if (declined.has(r.item.spec.name)) rows.push({ run: row(r.item.spec.name, 'skipped', 'not run: declined (use Reset Static Analysis Consent to be asked again)'), inputs: [] });
    }

    const cancelled = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Running static analysis', cancellable: true },
      async (progress, token) => {
        const ac = new AbortController();
        token.onCancellationRequested(() => ac.abort());
        const git = await this.deps.getGit();
        const ranges = await this.rangesFor(pr, settings.limits.filter, git);
        const total = toRun.length + (client ? 1 : 0);
        let done = 0;
        const step = (name: string): void => progress.report({ message: `${name} (${Math.min(done + 1, total)}/${total})…` });

        let equal: Set<string> | undefined;
        let equalError: string | undefined;
        const workspaceFiles = [...new Set(toRun.filter((r) => r.item.spec.mode === 'workspace').flatMap((r) => r.item.files))];
        if (workspaceFiles.length) {
          try {
            const head = await blobsAt(git, pr.headSha, workspaceFiles);
            const work = await workingBlobs(git, workspaceFiles, (p) => fs.existsSync(p));
            equal = sameBlobs(workspaceFiles, head, work);
          } catch (e) { equalError = e instanceof Error ? e.message : String(e); }
        }

        for (const r of toRun) {
          const name = r.item.spec.name;
          if (ac.signal.aborted) { rows.push({ run: row(name, 'cancelled'), inputs: [] }); continue; }
          step(name);
          try {
            rows.push(await this.runLocal(pr, settings, r, { git, ranges, equal, equalError, signal: ac.signal }));
          } catch (e) {
            log.error(`${name} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
            rows.push({ run: row(name, 'failed', e instanceof Error ? e.message.slice(0, 200) : String(e)), inputs: [] });
          }
          done++;
        }

        if (client && !ac.signal.aborted && pr.link) {
          step('GitHub checks');
          try { rows.push(...await this.runGithub(pr, client, ranges, git, ac.signal)); } catch (e) {
            log.error(`github source failed: ${e instanceof Error ? e.message : String(e)}`);
            rows.push({ run: { tool: 'GitHub checks', source: 'github', status: 'failed', detail: e instanceof Error ? e.message.slice(0, 200) : String(e), reported: 0, kept: 0, at: now() }, inputs: [] });
          }
        }
        return ac.signal.aborted;
      },
    );

    if (cancelled && !rows.some((r) => r.run.status === 'ok')) return; // nothing finished: keep what is there
    this.finish(pr, rows, settings.limits, 'replace');
    const runs = rows.map((r) => r.run);
    if (runs.length && runs.every((r) => r.status === 'failed')) {
      void vscode.window.showInformationMessage('All analyzers failed — see the ScriptedReview output', 'Show Output').then((p) => { if (p) this.deps.log.show(true); });
    }
  }

  private finish(pr: PrInfo, rows: Gathered[], limits: AnalysisLimits, mode: 'replace' | 'add'): void {
    const all = rows.flatMap((r) => r.inputs);
    const { kept } = capFindings(all, pr.files, limits);
    const owner = new Map<string, number>();
    rows.forEach((r, i) => { for (const f of r.inputs) if (!owner.has(f.fingerprint)) owner.set(f.fingerprint, i); });
    const counts = new Array<number>(rows.length).fill(0);
    for (const f of kept) { const i = owner.get(f.fingerprint); if (i !== undefined) counts[i]++; }
    rows.forEach((r, i) => { r.run.kept = counts[i]; });
    this.deps.session.setAnalysis(rows.map((r) => r.run), kept, mode);
    void pr;
  }

  /** Head-side line ranges per PR file for the line filter (one `git diff -U0` per file, a few at a time). */
  private async rangesFor(pr: PrInfo, filter: AnalysisFilter, git: IGit): Promise<Map<string, Array<[number, number]> | 'all'>> {
    const out = new Map<string, Array<[number, number]> | 'all'>();
    const files = pr.files.filter((f) => !f.binary && f.status !== 'deleted');
    if (filter === 'file') { for (const f of files) out.set(f.path, 'all'); return out; }
    await mapLimit(files, 8, async (f) => {
      try { out.set(f.path, lineRanges(await getFileDiff(git, pr, f.path, 0), filter)); } catch (e) {
        this.deps.log.debug(`diff of ${f.path} failed: ${String(e)}`);
      }
    });
    return out;
  }

  private async runLocal(
    pr: PrInfo, settings: AnalysisSettings, r: ResolvedItem,
    env: { git: IGit; ranges: Map<string, Array<[number, number]> | 'all'>; equal?: Set<string>; equalError?: string; signal: AbortSignal },
  ): Promise<Gathered> {
    const { log } = this.deps;
    const spec = r.item.spec;
    const started = Date.now();
    const mk = (status: AnalysisRunStatus, detail?: string, reported = 0): AnalysisRun =>
      ({ tool: spec.name, source: 'local', status, ...(detail ? { detail } : {}), reported, kept: 0, at: new Date().toISOString(), durationMs: Date.now() - started });
    const ranges = (f: string) => env.ranges.get(f);
    /** The preset name wins over a SARIF driver name, so findings group with their run row. */
    const named = (list: RawFinding[]): RawFinding[] => list.map((x) => ({ ...x, tool: spec.name }));
    const raws: Array<{ raw: RawFinding[]; stdinFile?: string; keep?: (f: string) => boolean; content?: (f: string) => string | undefined }> = [];
    let failure: string | undefined;
    let cancelled = false;
    let produced = false;

    const evaluate = (res: Awaited<ReturnType<typeof runTool>>, parse: () => RawFinding[]): RawFinding[] | undefined => {
      if (res.stderr.trim()) log.debug(`${spec.name} stderr: ${res.stderr.slice(0, 4096)}`);
      if (res.cancelled) { cancelled = true; return undefined; }
      if (res.timedOut) { failure ??= `timed out after ${Math.round(settings.timeoutMs / 1000)}s`; return undefined; }
      if (res.error) { failure ??= res.error.slice(0, 200); return undefined; }
      try { return parse(); } catch (e) {
        if (e instanceof AnalyzerParseError) { failure ??= `could not read the output${firstLine(res.stderr) ? `: ${firstLine(res.stderr)}` : ''}`; return undefined; }
        throw e;
      }
      // An empty output with a non-zero exit code is handled by the caller via `res.code`.
    };
    const emptyFail = (res: Awaited<ReturnType<typeof runTool>>, found: RawFinding[]): void => {
      if (!found.length && !res.stdout.trim() && res.code !== 0 && res.code !== null) failure ??= firstLine(res.stderr) || `exit code ${res.code}`;
    };

    if (spec.mode === 'stdin') {
      const files = r.item.files;
      let skippedMissing = 0;
      await mapLimit(files, 4, async (file) => {
        if (env.signal.aborted) { cancelled = true; return; }
        const content = await env.git.show(pr.headSha, file);
        if (content === undefined) { skippedMissing++; return; }
        const args = buildArgs(spec, { file, config: r.item.config, jar: settings.paths[spec.name], pmdRuleset: settings.pmdRuleset });
        const res = await runTool(r.tool, args, { cwd: pr.repoRoot, stdin: content, timeoutMs: settings.timeoutMs, signal: env.signal });
        const found = evaluate(res, () => named(parseAnalyzerOutput(spec.format, res.stdout, spec.name, { content: () => content })));
        if (found) { emptyFail(res, found); produced = true; raws.push({ raw: found, stdinFile: file, content: () => content }); }
      });
      void skippedMissing;
    } else {
      const equal = env.equal ?? new Set<string>();
      const mine = r.item.files.filter((f) => equal.has(f));
      if (env.equalError) return { run: mk('failed', env.equalError), inputs: [] };
      if (!mine.length) {
        return { run: mk('skipped', `${r.item.files.length} file${r.item.files.length === 1 ? '' : 's'} differ from the PR head — check out ${branchOf(pr)} to analyze them`), inputs: [] };
      }
      const cache = new Map<string, string | undefined>();
      const wantsContent = spec.format === 'eslint-json' || spec.format === 'cargo-json' || spec.format === 'sarif';
      if (wantsContent) for (const f of mine.slice(0, 500)) { try { cache.set(f, fs.readFileSync(path.join(pr.repoRoot, f), 'utf8')); } catch { cache.set(f, undefined); } }
      const contentOf = (printed: string): string | undefined => {
        const p = toRepoPath(printed, { repoRoot: pr.repoRoot });
        return p ? cache.get(p) : undefined;
      };
      let tmp: string | undefined;
      const wantsList = spec.args.some((a) => a.includes('{fileList}'));
      try {
        if (wantsList && spec.scope !== 'project') {
          const dir = this.deps.context.globalStorageUri.fsPath;
          fs.mkdirSync(dir, { recursive: true });
          tmp = path.join(dir, `analysis-${Math.random().toString(36).slice(2, 10)}.txt`);
          fs.writeFileSync(tmp, `${mine.join('\n')}\n`, 'utf8');
        }
        const wantsFiles = spec.args.some((a) => a.includes('{files}'));
        const groups: Array<string[] | undefined> = spec.scope === 'project' || !wantsFiles
          ? [undefined]
          : Array.from({ length: Math.ceil(mine.length / 100) }, (_, i) => mine.slice(i * 100, i * 100 + 100));
        for (const g of groups) {
          if (env.signal.aborted) { cancelled = true; break; }
          const args = buildArgs(spec, {
            ...(g ? { files: g } : spec.scope !== 'project' && wantsFiles ? { files: mine } : {}),
            ...(tmp ? { fileList: tmp } : {}),
            config: r.item.config, jar: settings.paths[spec.name], pmdRuleset: settings.pmdRuleset, semgrepConfig: r.item.config,
          });
          const res = await runTool(r.tool, args, { cwd: pr.repoRoot, timeoutMs: settings.timeoutMs, signal: env.signal });
          const found = evaluate(res, () => named(parseAnalyzerOutput(spec.format, res.stdout, spec.name, { content: contentOf })));
          if (found) { emptyFail(res, found); produced = true; raws.push({ raw: found, keep: (f) => equal.has(f), content: (f) => cache.get(f) }); }
        }
      } finally {
        if (tmp) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
      }
    }

    if (cancelled) return { run: mk('cancelled'), inputs: [] };
    if (failure && !raws.some((x) => x.raw.length)) return { run: mk('failed', failure), inputs: [] };
    const inputs: FindingInput[] = [];
    let reported = 0;
    for (const x of raws) {
      const n = normalizeFindings(x.raw, 'local', {
        repoRoot: pr.repoRoot, ...(x.stdinFile ? { stdinFile: x.stdinFile } : {}), prFiles: pr.files, ranges,
        ...(x.keep ? { keepFile: x.keep } : {}), ...(x.content ? { headContent: x.content } : {}),
      });
      inputs.push(...n.inputs);
      reported += n.reported;
    }
    void produced;
    const detail = failure ? `partial: ${failure}` : undefined;
    return { run: mk('ok', detail, reported), inputs };
  }

  private async runGithub(
    pr: PrInfo, client: NonNullable<Awaited<ReturnType<NonNullable<ExtensionDeps['githubClient']>>>>,
    ranges: Map<string, Array<[number, number]> | 'all'>, git: IGit, signal: AbortSignal,
  ): Promise<Gathered[]> {
    const link = pr.link!;
    const results = await fetchCiFindings(client, link, pr.headSha);
    const files = [...new Set(results.flatMap((r) => r.findings.map((f) => f.file)))].filter((f) => pr.files.some((p) => p.path === f));
    let keepFile: ((f: string) => boolean) | undefined;
    let linesNote: string | undefined;
    if (files.length && !signal.aborted) {
      try {
        const remote = pr.spec.remote ?? 'origin';
        const ref = `refs/scriptedreview/pr/${link.number}-merge`;
        await fetchRef(git, remote, `+refs/pull/${link.number}/merge:${ref}`);
        const mergeSha = await revParse(git, ref);
        if (!mergeSha) throw new Error('merge commit not found');
        const head = await blobsAt(git, pr.headSha, files);
        const equalMerge = sameBlobs(files, head, await blobsAt(git, mergeSha, files));
        keepFile = (f) => equalMerge.has(f);
      } catch (e) {
        this.deps.log.debug(`merge ref fetch failed: ${e instanceof Error ? e.message : String(e)}`);
        linesNote = 'lines not checked';
      }
    }
    const at = new Date().toISOString();
    return results.map((r): Gathered => {
      if (r.status !== 'ok') return { run: { tool: r.tool, source: 'github', status: r.status, ...(r.detail ? { detail: r.detail } : {}), reported: 0, kept: 0, at }, inputs: [] };
      const n = normalizeFindings(r.findings, 'github', {
        repoRoot: pr.repoRoot, prFiles: pr.files, ranges: (f) => ranges.get(f), ...(keepFile ? { keepFile } : {}),
      });
      return { run: { tool: r.tool, source: 'github', status: 'ok', ...(linesNote && r.findings.length ? { detail: linesNote } : {}), reported: n.reported, kept: 0, at }, inputs: n.inputs };
    });
  }

  // ---------------------------------------------------------------- import

  async importSarif(): Promise<void> {
    const { session, log } = this.deps;
    const pr = session.pr;
    if (!pr) { void vscode.window.showInformationMessage('ScriptedReview: open a pull request first.'); return; }
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true, canSelectFiles: true, canSelectFolders: false, openLabel: 'Import SARIF',
      filters: { SARIF: ['sarif', 'json'] }, title: 'Import SARIF results',
    });
    if (!picked?.length) return;
    const settings = readAnalysisSettings();
    const git = await this.deps.getGit();
    const ranges = await this.rangesFor(pr, settings.limits.filter, git);
    let mergeSha: string | undefined;
    if (pr.link) mergeSha = await revParse(git, `refs/scriptedreview/pr/${pr.link.number}-merge`).catch(() => undefined);
    const rows: Gathered[] = [];
    const at = new Date().toISOString();
    for (const uri of picked) {
      const name = path.basename(uri.fsPath);
      try {
        const text = fs.readFileSync(uri.fsPath, 'utf8');
        const parsed = parseSarif(text, name);
        if (!parsed.length) { rows.push({ run: { tool: name, source: 'sarif', status: 'ok', reported: 0, kept: 0, at }, inputs: [] }); continue; }
        for (const p of parsed) {
          const label = parsed.length > 1 && p.tool ? `${name} (${p.tool})` : name;
          const rev = p.revisionId;
          const matches = (sha: string | undefined): boolean => !!sha && !!rev && (sha.startsWith(rev) || rev.startsWith(sha));
          if (rev && !matches(pr.headSha) && !matches(mergeSha)) {
            rows.push({ run: { tool: label, source: 'sarif', status: 'skipped', detail: `SARIF is for ${rev.slice(0, 7)}, the PR head is ${pr.headSha.slice(0, 7)}`, reported: 0, kept: 0, at }, inputs: [] });
            continue;
          }
          const n = normalizeFindings(p.findings, 'sarif', { repoRoot: pr.repoRoot, prFiles: pr.files, ranges: (f) => ranges.get(f) });
          rows.push({ run: { tool: label, source: 'sarif', status: 'ok', ...(rev ? {} : { detail: 'lines not checked' }), reported: n.reported, kept: 0, at }, inputs: n.inputs });
        }
      } catch (e) {
        log.error(`SARIF import of ${uri.fsPath} failed: ${e instanceof Error ? e.message : String(e)}`);
        rows.push({ run: { tool: name, source: 'sarif', status: 'failed', detail: e instanceof Error ? e.message.slice(0, 200) : String(e), reported: 0, kept: 0, at }, inputs: [] });
      }
    }
    this.finish(pr, rows, settings.limits, 'add');
  }
}

interface ResolvedItem { item: AnalyzerPlanItem; tool: ResolvedTool }
