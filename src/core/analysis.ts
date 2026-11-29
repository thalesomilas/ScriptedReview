// v1.4 static analysis (DD-46 … DD-49): presets, selection, arguments, paths, line filter, caps, fingerprints, merge.
// Pure: no 'vscode', no child_process, no fs. Owner: Dev A. Contract by the lead — change signatures only by agreement.
import type {
  AnalysisFilter, AnalysisLimits, AnalysisRun, AnalysisState, AnalyzerPlan, AnalyzerSpec, Anchor, ChangedFile, FileDiff, Finding,
  FindingEdit, FindingInput, FindingLevel, FindingSource, RawFinding,
} from './types';
import { assertSafePath } from './git';
import { changedRanges } from './diffParse';

export const FINDING_PREFIX = 'sa:';
export const isFindingId = (id: string): boolean => id.startsWith(FINDING_PREFIX);

const CPP = ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx'];

/** The built-in presets of DD-47, in this order: ruff, eslint, biome, tsc, clang-tidy, cppcheck, clippy, pmd, checkstyle, dart, semgrep. */
export const PRESETS: readonly AnalyzerSpec[] = [
  { name: 'ruff', extensions: ['.py', '.pyi'], mode: 'stdin', command: 'ruff', args: ['check', '--output-format=sarif', '--no-cache', '--stdin-filename', '{file}', '-'], format: 'sarif' },
  {
    name: 'eslint', extensions: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'], mode: 'stdin', command: 'eslint', npmPackage: 'eslint',
    args: ['--format', 'json', '--stdin', '--stdin-filename', '{file}'], format: 'eslint-json',
    markers: ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml', '.eslintrc'],
    runsRepoCode: true,
  },
  {
    name: 'biome', extensions: ['.js', '.jsx', '.ts', '.tsx', '.json', '.jsonc', '.css'], mode: 'workspace', scope: 'files', command: 'biome', npmPackage: '@biomejs/biome',
    args: ['lint', '--reporter=sarif', '--colors=off', '{files}'], format: 'sarif', markers: ['biome.json', 'biome.jsonc'],
  },
  {
    name: 'tsc', extensions: ['.ts', '.tsx', '.mts', '.cts'], mode: 'workspace', scope: 'project', command: 'tsc', npmPackage: 'typescript', npmBin: 'tsc',
    args: ['--noEmit', '--pretty', 'false', '-p', '{config}'], format: 'tsc', markers: ['tsconfig.json'],
  },
  { name: 'clang-tidy', extensions: CPP, mode: 'workspace', scope: 'files', command: 'clang-tidy', args: ['--quiet', '{files}'], format: 'gcc', markers: ['.clang-tidy', 'compile_commands.json', 'build/compile_commands.json'] },
  {
    name: 'cppcheck', extensions: CPP, mode: 'workspace', scope: 'files', command: 'cppcheck', format: 'gcc',
    args: ['--quiet', '--enable=warning,style,performance,portability', '--inline-suppr', '--template={file}:{line}:{column}: {severity}: {message} [{id}]', '--file-list={fileList}'],
  },
  { name: 'clippy', extensions: ['.rs'], mode: 'workspace', scope: 'project', command: 'cargo', args: ['clippy', '--message-format=json', '--quiet'], format: 'cargo-json', markers: ['Cargo.toml'], runsRepoCode: true },
  { name: 'pmd', extensions: ['.java'], mode: 'workspace', scope: 'files', command: 'pmd', args: ['check', '--no-progress', '-f', 'sarif', '-R', '{pmdRuleset}', '--file-list', '{fileList}'], format: 'sarif' },
  {
    name: 'checkstyle', extensions: ['.java'], mode: 'workspace', scope: 'files', command: 'java', args: ['-jar', '{jar}', '-f', 'sarif', '-c', '{config}', '{files}'],
    format: 'sarif', markers: ['checkstyle.xml', 'config/checkstyle/checkstyle.xml'], needsPath: true,
  },
  { name: 'dart', extensions: ['.dart'], mode: 'workspace', scope: 'project', command: 'dart', args: ['analyze', '--format=json', '.'], format: 'dart-json', markers: ['pubspec.yaml'] },
  {
    name: 'semgrep', extensions: ['*'], mode: 'workspace', scope: 'files', command: 'semgrep',
    args: ['scan', '--sarif', '--metrics=off', '--quiet', '--config', '{semgrepConfig}', '{files}'], format: 'sarif', markers: ['.semgrep.yml', '.semgrep'],
  },
];

/** Level order for minLevel and sorting: error > warning > note. */
export const LEVEL_RANK: Record<FindingLevel, number> = { error: 3, warning: 2, note: 1 };

const NEEDS_PATH_HINT: Record<string, string> = {
  checkstyle: 'checkstyle: set scriptedreview.analysis.paths.checkstyle to the Checkstyle jar',
};

function matchesExt(path: string, exts: readonly string[]): boolean {
  if (exts.includes('*')) return true;
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return exts.some((e) => base.endsWith(e.toLowerCase()));
}

/**
 * Which analyzers apply (DD-47): enabled (by name; custom specs are always enabled), with at least one PR file
 * (not deleted, not binary) whose extension matches, and whose marker exists (first existing marker fills `config`).
 * `needsPath` specs apply only when `paths[name]` is set; when their marker exists but the path is not, they are listed in `skipped`.
 * Specs without a matching file or marker are left out silently.
 */
export function selectPresets(
  files: readonly ChangedFile[],
  opts: { enabled: readonly string[]; custom: readonly AnalyzerSpec[]; exists: (repoPath: string) => boolean; paths: Readonly<Record<string, string>> },
): AnalyzerPlan {
  const eligible = files.filter((f) => f.status !== 'deleted' && !f.binary);
  const run: AnalyzerPlan['run'] = [];
  const skipped: AnalyzerPlan['skipped'] = [];
  const specs = [...PRESETS.filter((p) => opts.enabled.includes(p.name)), ...opts.custom];
  for (const spec of specs) {
    const matched = eligible.filter((f) => matchesExt(f.path, spec.extensions)).map((f) => f.path);
    if (!matched.length) continue;
    let config: string | undefined;
    if (spec.markers?.length) {
      config = spec.markers.find((m) => opts.exists(m));
      if (config === undefined) continue;
    }
    if (spec.needsPath && !opts.paths[spec.name]) {
      skipped.push({ name: spec.name, reason: NEEDS_PATH_HINT[spec.name] ?? `${spec.name}: set scriptedreview.analysis.paths.${spec.name}` });
      continue;
    }
    run.push({ spec, files: matched, config });
  }
  return { run, skipped };
}

/**
 * Fills the placeholders of spec.args. {file} → ctx.file; {files} → one argument per file, each "./<path>";
 * {fileList}, {config}, {jar}, {pmdRuleset}, {semgrepConfig} → ctx values. Every PR path passes assertSafePath first
 * (throws on an unsafe path). An argument whose placeholder has no value is an error (throws), except that an
 * argument consisting only of {files} with an empty list expands to nothing.
 *
 * Substitution rule: {file} and {files} are replaced only when they are the WHOLE argument, so cppcheck's own
 * "--template={file}:{line}:..." survives untouched. The other placeholders are replaced as substrings
 * ("--file-list={fileList}").
 */
export function buildArgs(
  spec: AnalyzerSpec,
  ctx: { file?: string; files?: readonly string[]; fileList?: string; config?: string; jar?: string; pmdRuleset?: string; semgrepConfig?: string },
): string[] {
  const out: string[] = [];
  const need = (v: string | undefined, name: string): string => {
    if (v === undefined || v === '') throw new Error(`analyzer ${spec.name}: no value for {${name}}`);
    return v;
  };
  for (const a of spec.args) {
    if (a === '{files}') {
      for (const f of ctx.files ?? []) { assertSafePath(f); out.push('./' + f); }
      continue;
    }
    if (a === '{file}') {
      const f = need(ctx.file, 'file');
      assertSafePath(f);
      out.push(f);
      continue;
    }
    out.push(
      a
        .replace(/\{fileList\}/g, () => need(ctx.fileList, 'fileList'))
        .replace(/\{config\}/g, () => need(ctx.config, 'config'))
        .replace(/\{jar\}/g, () => need(ctx.jar, 'jar'))
        .replace(/\{pmdRuleset\}/g, () => need(ctx.pmdRuleset, 'pmdRuleset'))
        .replace(/\{semgrepConfig\}/g, () => need(ctx.semgrepConfig, 'semgrepConfig')),
    );
  }
  return out;
}

const isAbs = (p: string): boolean => /^(\/|\\|[A-Za-z]:[\\/])/.test(p);

/** Absolute path → [drive or '', ...segments] with '.'/'..' resolved; undefined when '..' climbs above the root. */
function resolveSegs(p: string): string[] | undefined {
  const parts = p.replace(/\\/g, '/').split('/');
  const head = /^[A-Za-z]:$/.test(parts[0]) ? parts[0] : '';
  const out: string[] = [];
  for (const s of parts.slice(head ? 1 : 0)) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (!out.length) return undefined;
      out.pop();
    } else out.push(s);
  }
  return [head, ...out];
}

/**
 * Normalises a path printed by a tool to a repository-relative posix path, or undefined when it is outside the repository.
 * Accepts absolute paths (any case of the drive letter on Windows), paths relative to `cwd` (default repoRoot), "./x",
 * backslashes, file:// URIs (percent-decoded), and "-"/"<stdin>"/"stdin" (→ stdinFile).
 */
export function toRepoPath(raw: string, ctx: { repoRoot: string; cwd?: string; stdinFile?: string }): string | undefined {
  let p = raw.trim();
  if (p === '-' || p === '<stdin>' || p === 'stdin') return ctx.stdinFile;
  if (/^file:\/\//i.test(p)) {
    p = p.slice(7);
    const q = p.search(/[?#]/);
    if (q >= 0) p = p.slice(0, q);
    try { p = decodeURIComponent(p); } catch { /* keep as is */ }
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  }
  if (!p) return undefined;
  const root = resolveSegs(ctx.repoRoot);
  const full = resolveSegs(isAbs(p) ? p : `${ctx.cwd ?? ctx.repoRoot}/${p}`);
  if (!root || !full) return undefined;
  const ci = root[0] !== '' || full[0] !== '';
  const eq = (a: string, b: string): boolean => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (full.length <= root.length || !root.every((s, i) => eq(s, full[i]))) return undefined;
  return full.slice(root.length).join('/');
}

/** Head-side line ranges a finding's first line must fall in (DD-46): 'added' = changed head lines, 'diffContext' = head hunks, 'file' = 'all'. */
export function lineRanges(fd: FileDiff, filter: AnalysisFilter): Array<[number, number]> | 'all' {
  if (filter === 'file') return 'all';
  if (filter === 'added') return changedRanges(fd, 'head');
  return fd.hunks.filter((h) => h.headCount > 0).map((h): [number, number] => [h.headStart, h.headStart + h.headCount - 1]);
}

/** tool|rule|file|line|message with whitespace collapsed in the message. */
export function fingerprintOf(f: { tool: string; ruleId?: string; anchor: { file: string; line: number }; message: string }): string {
  return [f.tool, f.ruleId ?? '', f.anchor.file, f.anchor.line, f.message.replace(/\s+/g, ' ').trim()].join('|');
}

/**
 * Applies `edits` to `content` and returns the replacement for the whole lines they touch
 * (line..endLine, 1-based inclusive), or undefined when the edits overlap or fall outside the content.
 */
export function lineSuggestion(content: string, edits: readonly FindingEdit[]): { line: number; endLine: number; text: string } | undefined {
  if (!edits.length) return undefined;
  const starts = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') starts.push(i + 1);
  const lineEnd = (line: number): number => (line < starts.length ? starts[line] - 1 : content.length);
  const off = (line: number, col: number): number | undefined => {
    if (!Number.isInteger(line) || !Number.isInteger(col) || line < 1 || line > starts.length || col < 1) return undefined;
    const o = starts[line - 1] + col - 1;
    return o <= lineEnd(line) ? o : undefined;
  };
  const abs: Array<{ s: number; e: number; text: string }> = [];
  let first = Infinity;
  let last = 0;
  for (const ed of edits) {
    const s = off(ed.startLine, ed.startColumn);
    const e = off(ed.endLine, ed.endColumn);
    if (s === undefined || e === undefined || e < s) return undefined;
    abs.push({ s, e, text: ed.text });
    first = Math.min(first, ed.startLine);
    last = Math.max(last, ed.endLine);
  }
  abs.sort((a, b) => a.s - b.s || a.e - b.e);
  for (let i = 1; i < abs.length; i++) if (abs[i].s < abs[i - 1].e) return undefined;
  const from = starts[first - 1];
  const to = lineEnd(last);
  let text = '';
  let pos = from;
  for (const a of abs) {
    text += content.slice(pos, a.s) + a.text;
    pos = a.e;
  }
  text += content.slice(pos, to);
  return { line: first, endLine: last, text: text.endsWith('\r') ? text.slice(0, -1) : text };
}

/**
 * Raw findings of one tool → FindingInputs for PR files: path normalisation (toRepoPath), only PR head files that are
 * not deleted, only `keepFile(path)` (the blob check, DD-46; default all), the line filter via `ranges(path)`
 * (undefined → drop), helpUri only when http(s), message trimmed and capped at 500 chars, duplicates by fingerprint
 * removed, suggestion from lineSuggestion(headContent(path), edits) when it starts on the finding's line (the anchor then
 * covers the suggestion's lines). `reported` counts findings in PR files (after keepFile) before the line filter.
 * minLevel and the caps are NOT applied here (see capFindings).
 */
export function normalizeFindings(
  raw: readonly RawFinding[],
  source: FindingSource,
  ctx: {
    repoRoot: string;
    cwd?: string;
    stdinFile?: string;
    prFiles: readonly ChangedFile[];
    ranges: (file: string) => Array<[number, number]> | 'all' | undefined;
    keepFile?: (file: string) => boolean;
    headContent?: (file: string) => string | undefined;
  },
): { inputs: FindingInput[]; reported: number } {
  const head = new Set(ctx.prFiles.filter((f) => f.status !== 'deleted').map((f) => f.path));
  const inputs: FindingInput[] = [];
  const seen = new Set<string>();
  let reported = 0;
  for (const r of raw) {
    const file = toRepoPath(r.file, ctx);
    if (file === undefined || !head.has(file)) continue;
    if (ctx.keepFile && !ctx.keepFile(file)) continue;
    reported++;
    const ranges = ctx.ranges(file);
    if (!ranges) continue;
    if (ranges !== 'all' && !ranges.some(([a, b]) => r.line >= a && r.line <= b)) continue;
    let message = r.message.trim();
    if (message.length > 500) message = message.slice(0, 499) + '…';
    const anchor: Anchor = { file, line: r.line, side: 'head' };
    if (r.endLine !== undefined && r.endLine > r.line) anchor.endLine = r.endLine;
    let suggestion: string | undefined;
    const content = r.edits?.length ? ctx.headContent?.(file) : undefined;
    if (content !== undefined && r.edits) {
      const sug = lineSuggestion(content, r.edits);
      if (sug && sug.line === r.line) {
        suggestion = sug.text;
        if (sug.endLine > sug.line) anchor.endLine = sug.endLine;
        else delete anchor.endLine;
      }
    }
    const input: FindingInput = {
      fingerprint: fingerprintOf({ tool: r.tool, ruleId: r.ruleId, anchor, message }),
      tool: r.tool, source, level: r.level, message, anchor,
    };
    if (r.ruleId) input.ruleId = r.ruleId;
    if (r.helpUri && /^https?:\/\//i.test(r.helpUri)) input.helpUri = r.helpUri;
    if (suggestion !== undefined) input.suggestion = suggestion;
    if (seen.has(input.fingerprint)) continue;
    seen.add(input.fingerprint);
    inputs.push(input);
  }
  return { inputs, reported };
}

/**
 * Global caps over all tools of a run (DD-49): drop below limits.minLevel; dedupe by fingerprint (first wins);
 * sort errors first, then by the order of prFiles, then by line; keep at most maxPerRule per tool+rule and at most
 * maxFindings in total. `dropped` counts what the caps removed per tool (minLevel included).
 */
export function capFindings(
  inputs: readonly FindingInput[],
  prFiles: readonly ChangedFile[],
  limits: AnalysisLimits,
): { kept: FindingInput[]; dropped: Record<string, number> } {
  const order = new Map(prFiles.map((f, i) => [f.path, i]));
  const dropped: Record<string, number> = {};
  const drop = (tool: string): void => { dropped[tool] = (dropped[tool] ?? 0) + 1; };
  const seen = new Set<string>();
  const cand: FindingInput[] = [];
  for (const i of inputs) {
    if (LEVEL_RANK[i.level] < LEVEL_RANK[limits.minLevel]) { drop(i.tool); continue; }
    if (seen.has(i.fingerprint)) continue;
    seen.add(i.fingerprint);
    cand.push(i);
  }
  const rank = (i: FindingInput): number => (i.level === 'error' ? 0 : 1);
  const fileIdx = (i: FindingInput): number => order.get(i.anchor.file) ?? Number.MAX_SAFE_INTEGER;
  cand.sort((a, b) => rank(a) - rank(b) || fileIdx(a) - fileIdx(b) || a.anchor.line - b.anchor.line);
  const perRule = new Map<string, number>();
  const kept: FindingInput[] = [];
  for (const i of cand) {
    const key = `${i.tool}|${i.ruleId ?? ''}`;
    const n = perRule.get(key) ?? 0;
    if (n >= limits.maxPerRule || kept.length >= limits.maxFindings) { drop(i.tool); continue; }
    perRule.set(key, n + 1);
    kept.push(i);
  }
  return { kept, dropped };
}

/**
 * The session's merge (DD-49), pure. 'replace': fingerprints found again keep id, verdict, thread, posted, editedBody and
 * rejectReason (gone cleared, other fields refreshed from the input); pending ones not found are removed; judged ones
 * not found stay with gone=true; runs replace. 'add': unknown fingerprints are appended, runs appended.
 * New findings get ids sa:<seq+1>… and verdict 'pending', thread []. A different headSha than prev.headSha starts empty.
 */
export function mergeFindings(
  prev: AnalysisState | undefined,
  runs: readonly AnalysisRun[],
  found: readonly FindingInput[],
  mode: 'replace' | 'add',
  headSha: string,
): AnalysisState {
  const base = prev && prev.headSha === headSha ? prev : undefined;
  let seq = base?.seq ?? 0;
  const byFp = new Map<string, FindingInput>();
  for (const f of found) if (!byFp.has(f.fingerprint)) byFp.set(f.fingerprint, f);
  const out: Finding[] = [];
  const have = new Set<string>();
  for (const old of base?.findings ?? []) {
    have.add(old.fingerprint);
    if (mode === 'add') { out.push(old); continue; }
    const again = byFp.get(old.fingerprint);
    if (again) {
      const next: Finding = { ...old, ...again, id: old.id, verdict: old.verdict, thread: old.thread };
      delete next.gone;
      if (again.suggestion === undefined) delete next.suggestion;
      if (again.helpUri === undefined) delete next.helpUri;
      if (again.ruleId === undefined) delete next.ruleId;
      out.push(next);
    } else if (old.verdict !== 'pending') out.push({ ...old, gone: true });
  }
  for (const [fp, f] of byFp) {
    if (have.has(fp)) continue;
    out.push({ ...f, id: `${FINDING_PREFIX}${++seq}`, verdict: 'pending', thread: [] });
  }
  return { headSha, seq, runs: mode === 'add' ? [...(base?.runs ?? []), ...runs] : [...runs], findings: out };
}

/** Pending findings first, then the rest; used by the getDiff trailer and the report. */
export function pendingCount(findings: readonly Finding[]): number {
  return findings.filter((f) => f.verdict === 'pending' && !f.gone).length;
}
