// v1.4 spec check (DD-47, DD-48, QR-20): tool resolution and the runner, with fake tools that are small Node scripts.
// Black-box: written from docs/dd.md DD-47/DD-48 and the doc comments of host/toolRunner.ts.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveTool, runTool, type ResolvedTool, type ToolContext } from '../../src/host/toolRunner';

let dir: string;
const write = (rel: string, text: string): string => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prw-v14-runner-'));
  write('echo.js', 'process.stdin.pipe(process.stdout);\n');
  write('exit1.js', "process.stdout.write('findings here\\n'); process.exit(1);\n");
  write('exit2.js', "process.stderr.write('boom happened\\nsecond line\\n'); process.exit(2);\n");
  write('sleep.js', 'setTimeout(() => {}, 60000);\n');
  write('launcher.cmd', '@echo off\r\necho should not run\r\n');
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const script = (name: string): ResolvedTool => ({ exe: process.execPath, prefixArgs: [path.join(dir, name)], via: 'path' });

describe('runTool (DD-48: no shell, bounded, never rejects)', () => {
  it('pipes stdin to the tool and returns its stdout with exit code 0', async () => {
    const r = await runTool(script('echo.js'), [], { cwd: dir, stdin: 'print me\n', timeoutMs: 10_000 });
    expect(r.stdout).toBe('print me\n');
    expect(r.code).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.cancelled).toBe(false);
  });

  it('returns output and exit code 1 without treating it as a failure', async () => {
    const r = await runTool(script('exit1.js'), [], { cwd: dir, timeoutMs: 10_000 });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('findings here');
    expect(r.error).toBeUndefined();
  });

  it('returns stderr with exit code 2', async () => {
    const r = await runTool(script('exit2.js'), [], { cwd: dir, timeoutMs: 10_000 });
    expect(r.code).toBe(2);
    expect(r.stderr.split('\n')[0]).toBe('boom happened');
  });

  it('marks a run longer than timeoutMs as timedOut', async () => {
    const r = await runTool(script('sleep.js'), [], { cwd: dir, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
  });

  it('marks an aborted run as cancelled', async () => {
    const ac = new AbortController();
    const pending = runTool(script('sleep.js'), [], { cwd: dir, timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 150);
    const r = await pending;
    expect(r.cancelled).toBe(true);
  });

  it('a spawn failure is reported in error and never rejects', async () => {
    const r = await runTool({ exe: path.join(dir, 'no-such-program-xyz'), prefixArgs: [], via: 'path' }, [], { cwd: dir, timeoutMs: 5_000 });
    expect(r.error).toBeTruthy();
  });

  it('refuses a .cmd launcher: error set, nothing spawned', async () => {
    const cmd: ResolvedTool = { exe: path.join(dir, 'launcher.cmd'), prefixArgs: [], via: 'path' };
    const r = await runTool(cmd, [], { cwd: dir, timeoutMs: 5_000 });
    expect(r.error).toBeTruthy();
    expect(r.code).toBeNull();
    expect(r.stdout).toBe('');
  });

  it('refuses .bat and .ps1 too', async () => {
    for (const ext of ['.bat', '.ps1']) {
      const r = await runTool({ exe: path.join(dir, `x${ext}`), prefixArgs: [], via: 'path' }, [], { cwd: dir, timeoutMs: 5_000 });
      expect(r.error, ext).toBeTruthy();
      expect(r.stdout, ext).toBe('');
    }
  });
});

function ctxFor(over: Partial<ToolContext> = {}): ToolContext {
  return {
    repoRoot: dir,
    paths: {},
    platform: 'linux',
    envPath: '',
    nodeExe: process.execPath,
    isFile: (p) => fs.existsSync(p) && fs.statSync(p).isFile(),
    isDir: (p) => fs.existsSync(p) && fs.statSync(p).isDirectory(),
    readText: (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined),
    ...over,
  };
}

describe('resolveTool (DD-47 resolution order)', () => {
  it('a .jar setting runs with java -jar (java found on PATH)', () => {
    const jar = write('tools/checkstyle.jar', 'PK');
    const javaName = process.platform === 'win32' ? 'java.exe' : 'java';
    write(`bin/${javaName}`, '');
    const r = resolveTool({ name: 'checkstyle', command: 'java' }, ctxFor({
      paths: { checkstyle: jar },
      envPath: path.join(dir, 'bin'),
      platform: process.platform,
    }));
    expect(r.tool, r.reason).toBeDefined();
    expect(r.tool?.exe.toLowerCase()).toMatch(/java(\.exe)?$/);
    expect(r.tool?.prefixArgs).toEqual(['-jar', jar]);
    expect(r.tool?.via).toBe('setting');
  });

  it('a .js setting runs with the extension host Node and ELECTRON_RUN_AS_NODE', () => {
    const js = write('tools/eslint-local.js', '');
    const ctx = ctxFor({ paths: { eslint: js } });
    const r = resolveTool({ name: 'eslint', command: 'eslint' }, ctx);
    expect(r.tool?.exe).toBe(ctx.nodeExe);
    expect(r.tool?.env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1' });
    expect(r.tool?.prefixArgs).toEqual([js]);
  });

  it('a .cmd setting gives a reason and no tool', () => {
    const r = resolveTool({ name: 'ruff', command: 'ruff' }, ctxFor({ paths: { ruff: 'C:\\tools\\ruff.cmd' } }));
    expect(r.tool).toBeUndefined();
    expect(r.reason).toBeTruthy();
  });

  it('an npm package with a bin string resolves through node_modules', () => {
    const bin = write('proj/node_modules/eslint/bin/eslint.js', '');
    write('proj/node_modules/eslint/package.json', JSON.stringify({ name: 'eslint', bin: 'bin/eslint.js' }));
    const ctx = ctxFor({ repoRoot: path.join(dir, 'proj') });
    const r = resolveTool({ name: 'eslint', command: 'eslint', npmPackage: 'eslint' }, { ...ctx, repoRoot: path.join(dir, 'proj'), isFile: (p) => fs.existsSync(p) && fs.statSync(p).isFile() });
    expect(r.tool?.exe).toBe(ctx.nodeExe);
    expect(r.tool?.prefixArgs).toEqual([bin]);
    expect(r.tool?.env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1' });
  });

  it('an npm package with a bin object picks npmBin', () => {
    const tsc = write('proj2/node_modules/typescript/bin/tsc', '');
    write('proj2/node_modules/typescript/bin/tsserver', '');
    write('proj2/node_modules/typescript/package.json', JSON.stringify({ name: 'typescript', bin: { tsc: 'bin/tsc', tsserver: 'bin/tsserver' } }));
    const r = resolveTool({ name: 'tsc', command: 'tsc', npmPackage: 'typescript', npmBin: 'tsc' }, ctxFor({ repoRoot: path.join(dir, 'proj2') }));
    expect(r.tool?.prefixArgs).toEqual([tsc]);
  });

  it('on win32 the PATH lookup accepts only <name>.exe', () => {
    const onlyCmd = ctxFor({
      platform: 'win32',
      envPath: 'C:\\Tools',
      isFile: (p) => /ruff\.cmd$/i.test(p),
      isDir: () => false,
    });
    const refused = resolveTool({ name: 'ruff', command: 'ruff' }, onlyCmd);
    expect(refused.tool).toBeUndefined();
    expect(refused.reason).toBeTruthy();

    // Only the PATH directory holds ruff.exe: a .venv candidate must not match first (DD-47 order).
    const withExe = ctxFor({
      platform: 'win32',
      envPath: 'C:\\Tools',
      isFile: (p) => /Tools[\\/]ruff\.exe$/i.test(p),
      isDir: () => false,
    });
    const found = resolveTool({ name: 'ruff', command: 'ruff' }, withExe);
    expect(found.tool?.exe).toMatch(/ruff\.exe$/i);
    expect(found.tool?.via).toBe('path');
  });

  it('not found gives a reason that names scriptedreview.analysis.paths', () => {
    const r = resolveTool({ name: 'nosuchtool', command: 'nosuchtool' }, ctxFor({ isFile: () => false, isDir: () => false, envPath: '' }));
    expect(r.tool).toBeUndefined();
    expect(r.reason).toMatch(/scriptedreview\.analysis\.paths/);
  });
});
