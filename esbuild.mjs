// Bundles the extension (and, with --tests, the integration tests) using esbuild.
import * as esbuild from 'esbuild';
import { statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const watch = process.argv.includes('--watch');
const tests = process.argv.includes('--tests');
const MAX_BYTES = 384 * 1024; // QR-01 (200 KB until v1.2, 256 KB in v1.3 (DD-44), 384 KB in v1.4 (DD-53))

const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'], sourcemap: true, logLevel: 'info' };

if (tests) {
  const dir = 'test/integration';
  const entryPoints = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f));
  await esbuild.build({ ...common, entryPoints, outdir: 'out/test/integration', external: ['vscode', 'mocha'] });
} else {
  const opts = { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', minify: !watch };
  if (watch) {
    const ctx = await esbuild.context(opts);
    await ctx.watch();
  } else {
    await esbuild.build(opts);
    const size = statSync('dist/extension.js').size;
    console.log(`dist/extension.js: ${(size / 1024).toFixed(1)} KB`);
    if (size > MAX_BYTES) { console.error(`Bundle exceeds ${MAX_BYTES} bytes (QR-01)`); process.exit(1); }
  }
}
