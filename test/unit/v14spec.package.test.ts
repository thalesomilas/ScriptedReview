// v1.4 spec check (DD-48, DD-50, DD-45, QR-20): the manifest entries of static analysis.
// Black-box: reads package.json only.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Manifest {
  version: string;
  contributes: {
    commands: { command: string; title: string }[];
    configuration: { properties: Record<string, { scope?: string; default?: unknown; type?: string }> };
    colors: { id: string }[];
    languageModelTools: { name: string; description?: string; modelDescription?: string }[];
  };
}

const manifest: Manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
const props = manifest.contributes.configuration.properties;
const commands = manifest.contributes.commands.map((c) => c.command);

const PRESET_ORDER = ['ruff', 'eslint', 'biome', 'tsc', 'clang-tidy', 'cppcheck', 'clippy', 'pmd', 'checkstyle', 'dart', 'semgrep'];

describe('v1.4 commands (DD-50)', () => {
  it('contains the eight new commands', () => {
    for (const c of [
      'scriptedreview.runAnalysis',
      'scriptedreview.importSarif',
      'scriptedreview.clearAnalysis',
      'scriptedreview.acceptAllFindings',
      'scriptedreview.rejectAllFindings',
      'scriptedreview.openFinding',
      'scriptedreview.openRuleDocs',
      'scriptedreview.resetAnalysisConsent',
    ]) {
      expect(commands, c).toContain(c);
    }
  });
});

describe('v1.4 settings (DD-47, DD-48)', () => {
  it('scriptedreview.analysis.paths and scriptedreview.analysis.custom are machine-scoped', () => {
    expect(props['scriptedreview.analysis.paths']?.scope).toBe('machine');
    expect(props['scriptedreview.analysis.custom']?.scope).toBe('machine');
  });

  it('scriptedreview.analysis.tools defaults to the eleven presets in order', () => {
    expect(props['scriptedreview.analysis.tools']?.default).toEqual(PRESET_ORDER);
  });

  it('the other analysis settings exist with the design defaults', () => {
    expect(props['scriptedreview.analysis.filter']?.default).toBe('added');
    expect(props['scriptedreview.analysis.minLevel']?.default).toBe('warning');
    expect(props['scriptedreview.analysis.maxFindings']?.default).toBe(50);
    expect(props['scriptedreview.analysis.maxPerRule']?.default).toBe(5);
    expect(props['scriptedreview.analysis.timeoutSeconds']?.default).toBe(120);
    expect(props['scriptedreview.analysis.github']?.default).toBe(true);
  });
});

describe('v1.4 colour (DD-50)', () => {
  it('scriptedreview.analysisAccent is a theme colour', () => {
    expect(manifest.contributes.colors.map((c) => c.id)).toContain('scriptedreview.analysisAccent');
  });
});

describe('language-model tools (QR-20, FR-129)', () => {
  it('the tool names stay the six v1.3 tools', () => {
    expect(manifest.contributes.languageModelTools.map((t) => t.name).sort()).toEqual([
      'scriptedreview_awaitHuman',
      'scriptedreview_editTour',
      'scriptedreview_getDiff',
      'scriptedreview_loadPR',
      'scriptedreview_reply',
      'scriptedreview_startTour',
    ].sort());
  });

  it('no language-model tool describes running an analyzer', () => {
    for (const t of manifest.contributes.languageModelTools) {
      const text = `${t.description ?? ''} ${t.modelDescription ?? ''}`;
      expect(text, t.name).not.toMatch(/\b(run|start|execute|invoke)\w*\b[^.]{0,60}\banaly[sz]/i);
    }
  });
});

describe('version (DD-54)', () => {
  it('is 1.4.0', () => {
    expect(manifest.version).toBe('1.4.0');
  });
});
