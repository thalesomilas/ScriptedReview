// v1.4 (DD-47, DD-48): resolve and run one analyzer. Node only (child_process), no 'vscode'.
// Owner: Dev B. Contract by the lead — change signatures only by agreement.
import { execFile } from 'child_process';
import * as path from 'path';
import type { AnalyzerSpec } from '../core/types';

/** Launchers that Node can only run through a shell: never executed (PR file names are untrusted). */
export const REFUSED_EXTENSIONS: readonly string[] = ['.cmd', '.bat', '.ps1'];

export interface ToolContext {
  repoRoot: string;
  /** scriptedreview.analysis.paths (machine scope): preset or custom name → executable, .jar, .js/.mjs/.cjs, or a PMD folder. */
  paths: Readonly<Record<string, string>>;
  platform: NodeJS.Platform;
  /** PATH (and PATHEXT is ignored: on Windows only "<name>.exe" is looked up). */
  envPath: string;
  /** The extension host's executable (process.execPath); runs JS entries with ELECTRON_RUN_AS_NODE=1. */
  nodeExe: string;
  isFile(absPath: string): boolean;
  isDir(absPath: string): boolean;
  readText(absPath: string): string | undefined;
}

export interface ResolvedTool {
  exe: string;                       // absolute path of the program to execFile
  prefixArgs: string[];              // e.g. ['-jar', '<jar>'] or ['<node_modules/eslint/bin/eslint.js>']
  env?: Record<string, string>;      // e.g. { ELECTRON_RUN_AS_NODE: '1' }
  via: 'setting' | 'workspace' | 'path';
}

/**
 * Resolution order (DD-47): 1. ctx.paths[spec.name] (.jar → `java -jar`, java from PATH; .js/.mjs/.cjs → nodeExe;
 * pmd folder with lib/ → `java -cp <folder>/lib/* net.sourceforge.pmd.cli.PmdCli`; else the file itself);
 * 2. workspace: spec.npmPackage → node_modules/<pkg>/package.json "bin" (string, or object entry npmBin ?? spec.command),
 * run with nodeExe; spec.command 'ruff' → .venv|venv /Scripts/ruff.exe (win32) or /bin/ruff;
 * 3. PATH: "<command>.exe" on win32, "<command>" elsewhere.
 * A candidate with a refused extension gives { reason } and is never returned as a tool.
 * Returns { reason } (e.g. "eslint: not found — install it or set scriptedreview.analysis.paths") when nothing resolves.
 */
export function resolveTool(spec: Pick<AnalyzerSpec, 'name' | 'command' | 'npmPackage' | 'npmBin'>, ctx: ToolContext): { tool?: ResolvedTool; reason?: string } {
  const win = ctx.platform === 'win32';
  const join = (...p: string[]) => path.join(...p);
  const refused = (p: string) => REFUSED_EXTENSIONS.includes(path.extname(p).toLowerCase());
  const refusal = (p: string) => `${spec.name}: ${path.basename(p)} is a shell launcher (${path.extname(p).toLowerCase()}) and is never run — point scriptedreview.analysis.paths at the real executable`;
  const notFound = `${spec.name}: not found — install it or set scriptedreview.analysis.paths`;
  const which = (name: string): string | undefined => {
    const exe = win ? `${name}.exe` : name;
    for (const dir of ctx.envPath.split(win ? ';' : ':')) {
      const d = dir.trim().replace(/^"|"$/g, '');
      if (!d) continue;
      const p = join(d, exe);
      if (ctx.isFile(p)) return p;
    }
    return undefined;
  };
  const javaTool = (prefix: string[]): { tool?: ResolvedTool; reason?: string } => {
    const java = which('java');
    if (!java) return { reason: `${spec.name}: java was not found on PATH` };
    return { tool: { exe: java, prefixArgs: prefix, via: 'setting' } };
  };

  // 1. scriptedreview.analysis.paths
  const configured = ctx.paths[spec.name]?.trim();
  if (configured) {
    if (refused(configured)) return { reason: refusal(configured) };
    const ext = path.extname(configured).toLowerCase();
    if (ext === '.jar') {
      if (!ctx.isFile(configured)) return { reason: `${spec.name}: ${configured} does not exist` };
      return javaTool(['-jar', configured]);
    }
    if (ctx.isDir(configured)) {
      const lib = join(configured, 'lib');
      if (!ctx.isDir(lib)) return { reason: `${spec.name}: ${configured} has no lib folder` };
      return javaTool(['-cp', join(lib, '*'), 'net.sourceforge.pmd.cli.PmdCli']);
    }
    if (!ctx.isFile(configured)) return { reason: `${spec.name}: ${configured} does not exist` };
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return { tool: { exe: ctx.nodeExe, prefixArgs: [configured], env: { ELECTRON_RUN_AS_NODE: '1' }, via: 'setting' } };
    }
    return { tool: { exe: configured, prefixArgs: [], via: 'setting' } };
  }

  // 2. the workspace
  if (spec.npmPackage) {
    const pkgDir = join(ctx.repoRoot, 'node_modules', ...spec.npmPackage.split('/'));
    const text = ctx.readText(join(pkgDir, 'package.json'));
    if (text) {
      let bin: unknown;
      try { bin = (JSON.parse(text) as { bin?: unknown }).bin; } catch { bin = undefined; }
      let rel: string | undefined;
      if (typeof bin === 'string') rel = bin;
      else if (bin && typeof bin === 'object') {
        const v = (bin as Record<string, unknown>)[spec.npmBin ?? spec.command];
        if (typeof v === 'string') rel = v;
      }
      if (rel) {
        const abs = path.resolve(pkgDir, rel);
        const inside = path.relative(pkgDir, abs);
        if (!inside.startsWith('..') && !path.isAbsolute(inside)) {
          if (refused(abs)) return { reason: refusal(abs) };
          if (ctx.isFile(abs)) {
            return { tool: { exe: ctx.nodeExe, prefixArgs: [abs], env: { ELECTRON_RUN_AS_NODE: '1' }, via: 'workspace' } };
          }
        }
      }
    }
  }
  if (spec.command === 'ruff') {
    for (const venv of ['.venv', 'venv']) {
      const p = win ? join(ctx.repoRoot, venv, 'Scripts', 'ruff.exe') : join(ctx.repoRoot, venv, 'bin', 'ruff');
      if (ctx.isFile(p)) return { tool: { exe: p, prefixArgs: [], via: 'workspace' } };
    }
  }

  // 3. PATH
  const hit = which(spec.command);
  if (hit) return { tool: { exe: hit, prefixArgs: [], via: 'path' } };
  if (win) {
    for (const ext of REFUSED_EXTENSIONS) {
      for (const dir of ctx.envPath.split(';')) {
        const d = dir.trim().replace(/^"|"$/g, '');
        if (d && ctx.isFile(join(d, `${spec.command}${ext}`))) return { reason: refusal(`${spec.command}${ext}`) };
      }
    }
  }
  return { reason: notFound };
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  /** Spawn failure (ENOENT, EACCES, …) or output over maxBuffer. */
  error?: string;
}

/**
 * execFile(tool.exe, [...tool.prefixArgs, ...args], { cwd, env: {...process.env, ...tool.env}, windowsHide, shell: false,
 * maxBuffer (default 32 MB), timeout }) with `stdin` written then closed (stdin closed immediately when absent).
 * Never rejects. Refuses (error, no spawn) an exe with a REFUSED_EXTENSIONS extension. `signal` aborts (cancelled = true).
 */
export function runTool(
  tool: ResolvedTool,
  args: readonly string[],
  opts: { cwd: string; stdin?: string; timeoutMs: number; maxBuffer?: number; signal?: AbortSignal },
): Promise<RunResult> {
  const started = Date.now();
  const done = (r: Partial<RunResult>): RunResult => ({
    code: null, stdout: '', stderr: '', timedOut: false, cancelled: false, durationMs: Date.now() - started, ...r,
  });
  if (REFUSED_EXTENSIONS.includes(path.extname(tool.exe).toLowerCase())) {
    return Promise.resolve(done({ error: `${path.basename(tool.exe)} is a shell launcher and is never run` }));
  }
  if (opts.signal?.aborted) return Promise.resolve(done({ cancelled: true }));
  return new Promise<RunResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    const finish = (r: Partial<RunResult>) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(done({ ...r, timedOut, cancelled }));
    };
    let child: ReturnType<typeof execFile> | undefined;
    const onAbort = () => { cancelled = true; try { child?.kill(); } catch { /* gone */ } };
    try {
      child = execFile(
        tool.exe, [...tool.prefixArgs, ...args],
        {
          cwd: opts.cwd, env: { ...process.env, ...(tool.env ?? {}) }, windowsHide: true, shell: false,
          maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024, timeout: opts.timeoutMs, encoding: 'utf8', killSignal: 'SIGKILL',
        },
        (err, stdout, stderr) => {
          const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string; signal?: string }) | null;
          if (!e) { finish({ code: 0, stdout: String(stdout), stderr: String(stderr) }); return; }
          if (e.killed && !cancelled && e.signal) timedOut = true;
          const exitCode = typeof e.code === 'number' ? e.code : null;
          const message = typeof e.code === 'string' ? `${e.code}: ${e.message}` : e.message;
          finish({
            code: exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''),
            ...(exitCode === null && !timedOut && !cancelled ? { error: message } : {}),
          });
        },
      );
    } catch (e) {
      finish({ error: e instanceof Error ? e.message : String(e) });
      return;
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const stdin = child.stdin;
    if (stdin) {
      stdin.on('error', () => { /* the tool closed its input early */ });
      if (opts.stdin !== undefined) stdin.end(opts.stdin, 'utf8'); else stdin.end();
    }
  });
}
