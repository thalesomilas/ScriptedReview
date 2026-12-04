import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveTool, runTool, type ResolvedTool, type ToolContext } from '../../src/host/toolRunner';

let dir: string;
let script: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prw-tool-'));
  script = path.join(dir, 'fake.js');
  fs.writeFileSync(script, `
const a = process.argv.slice(2);
if (a[0] === 'sleep') { setTimeout(() => {}, 30000); }
else if (a[0] === 'exit') { process.stderr.write('bad\\nsecond'); process.exit(Number(a[1])); }
else if (a[0] === 'big') { process.stdout.write('x'.repeat(5000)); }
else if (a[0] === 'env') { process.stdout.write(process.env.FAKE_VAR || ''); }
else { let s = ''; process.stdin.on('data', (d) => s += d); process.stdin.on('end', () => process.stdout.write('echo:' + s + '|' + a.join(','))); }
`);
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const tool = (): ResolvedTool => ({ exe: process.execPath, prefixArgs: [script], via: 'path' });

describe('runTool', () => {
  it('echoes stdin and passes arguments', async () => {
    const r = await runTool(tool(), ['a', 'b'], { cwd: dir, stdin: 'héllo', timeoutMs: 10000 });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('echo:héllo|a,b');
    expect(r.error).toBeUndefined();
  });
  it('closes stdin when none is given', async () => {
    const r = await runTool(tool(), [], { cwd: dir, timeoutMs: 10000 });
    expect(r.stdout).toBe('echo:|');
  });
  it('returns the exit code with stdout and stderr, never rejecting', async () => {
    const r = await runTool(tool(), ['exit', '3'], { cwd: dir, timeoutMs: 10000 });
    expect(r.code).toBe(3);
    expect(r.stderr).toBe('bad\nsecond');
    expect(r.timedOut).toBe(false);
    expect(r.error).toBeUndefined();
  });
  it('times out', async () => {
    const r = await runTool(tool(), ['sleep'], { cwd: dir, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.cancelled).toBe(false);
  });
  it('cancels on abort', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await runTool(tool(), ['sleep'], { cwd: dir, timeoutMs: 20000, signal: ac.signal });
    expect(r.cancelled).toBe(true);
    expect(r.timedOut).toBe(false);
    const pre = new AbortController(); pre.abort();
    expect((await runTool(tool(), ['sleep'], { cwd: dir, timeoutMs: 20000, signal: pre.signal })).cancelled).toBe(true);
  });
  it('reports spawn failures and an output over maxBuffer as error', async () => {
    const missing = await runTool({ exe: path.join(dir, 'nope.exe'), prefixArgs: [], via: 'path' }, [], { cwd: dir, timeoutMs: 5000 });
    expect(missing.error).toBeTruthy();
    const big = await runTool(tool(), ['big'], { cwd: dir, timeoutMs: 10000, maxBuffer: 100 });
    expect(big.error).toBeTruthy();
  });
  it('adds the tool environment', async () => {
    const r = await runTool({ ...tool(), env: { FAKE_VAR: 'yes' } }, ['env'], { cwd: dir, timeoutMs: 10000 });
    expect(r.stdout).toBe('yes');
  });
  it('refuses a .cmd without spawning', async () => {
    const marker = path.join(dir, 'ran.txt');
    const cmd = path.join(dir, 'evil.cmd');
    fs.writeFileSync(cmd, `@echo off\r\necho x> "${marker}"\r\n`);
    for (const ext of ['.cmd', '.BAT', '.ps1']) {
      const r = await runTool({ exe: path.join(dir, `evil${ext}`), prefixArgs: [], via: 'setting' }, [], { cwd: dir, timeoutMs: 5000 });
      expect(r.error).toMatch(/never run/);
      expect(r.code).toBeNull();
    }
    await runTool({ exe: cmd, prefixArgs: [], via: 'setting' }, [], { cwd: dir, timeoutMs: 5000 });
    expect(fs.existsSync(marker)).toBe(false);
  });
});

function ctx(files: Record<string, string | null>, over: Partial<ToolContext> = {}): ToolContext {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/(repo|p|usr|opt)\b)/, '');
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return {
    repoRoot: '/repo', paths: {}, platform: 'linux', envPath: '/usr/bin:/opt/bin', nodeExe: '/node',
    isFile: (p) => map.has(norm(p)) && map.get(norm(p)) !== null,
    isDir: (p) => map.get(norm(p)) === null,
    readText: (p) => map.get(norm(p)) ?? undefined,
    ...over,
  };
}
const ruff = { name: 'ruff', command: 'ruff' };
const eslint = { name: 'eslint', command: 'eslint', npmPackage: 'eslint' };

describe('resolveTool', () => {
  it('finds a PATH executable, .exe only on win32', () => {
    expect(resolveTool(ruff, ctx({ '/opt/bin/ruff': '' })).tool).toMatchObject({ exe: path.join('/opt/bin', 'ruff'), via: 'path' });
    const win = ctx({ 'C:/t/ruff.exe': '', 'C:/t/ruff.cmd': '' }, { platform: 'win32', envPath: 'C:\\t' });
    expect(resolveTool(ruff, win).tool?.exe).toMatch(/ruff\.exe$/);
    const onlyCmd = resolveTool(ruff, ctx({ 'C:/t/ruff.cmd': '' }, { platform: 'win32', envPath: 'C:\\t' }));
    expect(onlyCmd.tool).toBeUndefined();
    expect(onlyCmd.reason).toMatch(/never run/);
  });
  it('reports not found', () => {
    expect(resolveTool(ruff, ctx({})).reason).toBe('ruff: not found — install it or set scriptedreview.analysis.paths');
  });
  it('prefers the setting: jar, js, pmd folder, plain file', () => {
    const files = { '/p/c.jar': '', '/usr/bin/java': '', '/p/x.js': '', '/p/pmd/lib': null, '/p/pmd': null, '/p/ruff': '' };
    const c = (name: string, p: string) => resolveTool({ name, command: name }, ctx(files, { paths: { [name]: p } }));
    expect(c('checkstyle', '/p/c.jar').tool).toMatchObject({ exe: path.join('/usr/bin', 'java'), prefixArgs: ['-jar', '/p/c.jar'] });
    expect(c('x', '/p/x.js').tool).toMatchObject({ exe: '/node', prefixArgs: ['/p/x.js'], env: { ELECTRON_RUN_AS_NODE: '1' } });
    const pmd = c('pmd', '/p/pmd').tool!;
    expect(pmd.prefixArgs).toEqual(['-cp', path.join('/p/pmd', 'lib', '*'), 'net.sourceforge.pmd.cli.PmdCli']);
    expect(c('ruff', '/p/ruff').tool).toMatchObject({ exe: '/p/ruff', via: 'setting' });
    expect(c('ruff', '/p/missing').reason).toMatch(/does not exist/);
    expect(resolveTool({ name: 'checkstyle', command: 'java' }, ctx({ '/p/c.jar': '' }, { paths: { checkstyle: '/p/c.jar' } })).reason).toMatch(/java was not found/);
  });
  it('refuses .cmd/.bat/.ps1 in the setting', () => {
    for (const e of ['.cmd', '.bat', '.ps1']) {
      const r = resolveTool(ruff, ctx({ [`/p/ruff${e}`]: '' }, { paths: { ruff: `/p/ruff${e}` } }));
      expect(r.tool).toBeUndefined();
      expect(r.reason).toMatch(/never run/);
    }
  });
  it('runs an npm bin entry through node', () => {
    const pkg = JSON.stringify({ bin: { eslint: 'bin/eslint.js' } });
    const files = { '/repo/node_modules/eslint/package.json': pkg, '/repo/node_modules/eslint/bin/eslint.js': '' };
    expect(resolveTool(eslint, ctx(files)).tool).toMatchObject({ exe: '/node', env: { ELECTRON_RUN_AS_NODE: '1' }, via: 'workspace' });
    const str = { '/repo/node_modules/eslint/package.json': JSON.stringify({ bin: 'cli.js' }), '/repo/node_modules/eslint/cli.js': '' };
    expect(resolveTool(eslint, ctx(str)).tool?.prefixArgs[0]).toMatch(/cli\.js$/);
    const cmd = { '/repo/node_modules/eslint/package.json': JSON.stringify({ bin: 'cli.cmd' }), '/repo/node_modules/eslint/cli.cmd': '' };
    expect(resolveTool(eslint, ctx(cmd)).reason).toMatch(/never run/);
    const escape = { '/repo/node_modules/eslint/package.json': JSON.stringify({ bin: '../../../evil.js' }), '/repo/evil.js': '' };
    expect(resolveTool(eslint, ctx(escape)).tool).toBeUndefined();
  });
  it('uses the venv for ruff', () => {
    expect(resolveTool(ruff, ctx({ '/repo/.venv/bin/ruff': '' })).tool).toMatchObject({ via: 'workspace' });
    const win = ctx({ 'C:/r/venv/Scripts/ruff.exe': '' }, { platform: 'win32', repoRoot: 'C:\\r', envPath: '' });
    expect(resolveTool(ruff, win).tool?.exe).toMatch(/Scripts[\\/]ruff\.exe$/);
  });
});
