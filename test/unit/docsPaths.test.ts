import { it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
const DOCS = ['README.md', 'docs/requirements.md', 'docs/dd.md', 'docs/arch42.md', 'docs/traceability.md', 'docs/manual-test.md'];
const PATH = /(?<![\w/.])((?:src|test|scripts)\/[\w./-]+\.(?:ts|mjs|js|json|jsonl|sarif|txt))/g;
it('every repository path cited in the docs exists', () => {
  const missing: string[] = [];
  for (const f of DOCS) {
    let fenced = false;
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (line.startsWith('```')) fenced = !fenced;
      else if (!fenced) for (const m of line.matchAll(PATH)) if (!existsSync(m[1])) missing.push(`${f}:${i + 1} ${m[1]}`);
    });
  }
  expect(missing).toEqual([]);
});
