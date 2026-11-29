// LLM-readiness of the contributed tools: the constraints chat model providers enforce on
// function/tool definitions (OpenAI-style: name pattern, description <= 1024 chars, object
// schemas, arrays with items). A violation here surfaces in Copilot as a failing request.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { playbookPrompt } from '../../src/core/playbook';

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, Schema>;
  items?: Schema;
  required?: string[];
  [k: string]: unknown;
}
interface ToolContribution {
  name: string;
  toolReferenceName?: string;
  displayName?: string;
  modelDescription: string;
  userDescription?: string;
  canBeReferencedInPrompt?: boolean;
  inputSchema: Schema;
}

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
const tools: ToolContribution[] = pkg.contributes.languageModelTools;
const FORBIDDEN = ['$ref', 'definitions', '$defs', 'oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else'];

function walk(schema: Schema, at: string, problems: string[]): void {
  for (const k of FORBIDDEN) if (k in schema) problems.push(`${at}: uses '${k}'`);
  if (schema.type === undefined && schema.enum === undefined) problems.push(`${at}: no type`);
  if (schema.type === 'array') {
    if (!schema.items) problems.push(`${at}: array without items`);
    else walk(schema.items, `${at}[]`, problems);
  }
  if (schema.type === 'object' && schema.properties) {
    for (const r of schema.required ?? []) if (!(r in schema.properties)) problems.push(`${at}: required '${r}' is not a property`);
    for (const [k, v] of Object.entries(schema.properties)) walk(v, `${at}.${k}`, problems);
  }
}

describe('languageModelTools contributions', () => {
  it('contributes exactly the six scriptedreview tools', () => {
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['scriptedreview_awaitHuman', 'scriptedreview_editTour', 'scriptedreview_getDiff', 'scriptedreview_loadPR', 'scriptedreview_reply', 'scriptedreview_startTour'],
    );
  });

  for (const t of tools) {
    describe(t.name, () => {
      it('has a provider-safe name and a description within 1024 chars', () => {
        expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        expect(t.modelDescription.length).toBeGreaterThan(40);
        expect(t.modelDescription.length).toBeLessThanOrEqual(1024);
        expect(t.displayName && t.userDescription).toBeTruthy();
      });

      it('can be referenced from the playbook prompt', () => {
        expect(t.canBeReferencedInPrompt).toBe(true);
        expect(t.toolReferenceName).toMatch(/^[a-zA-Z0-9_]+$/);
      });

      it('has an object input schema that every provider accepts', () => {
        expect(t.inputSchema.type).toBe('object');
        expect(t.inputSchema.properties).toBeTruthy();
        const problems: string[] = [];
        walk(t.inputSchema, 'input', problems);
        expect(problems).toEqual([]);
      });
    });
  }

  it('every #reference in the playbook names a contributed tool', () => {
    const refs = new Set(tools.map((t) => t.toolReferenceName));
    for (const mode of ['quick', 'full'] as const) {
      const used = playbookPrompt({ target: '42', mode }).match(/#[a-zA-Z0-9_]+/g) ?? [];
      expect(used.length).toBeGreaterThan(0);
      for (const r of used) expect(refs.has(r.slice(1)), r).toBe(true);
    }
  });

  it('stays within the per-request token budget and keeps the loop hints', () => {
    const total = tools.reduce((n, t) => n + t.modelDescription.length + JSON.stringify(t.inputSchema).length, 0);
    expect(total).toBeLessThanOrEqual(6600);
    expect(tools.find((t) => t.name === 'scriptedreview_awaitHuman')?.modelDescription).toContain('next:');
    expect(tools.find((t) => t.name === 'scriptedreview_reply')?.modelDescription).toContain('DRAFT');
  });
});
