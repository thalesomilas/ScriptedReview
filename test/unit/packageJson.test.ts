// Manifest guards (v1.2 hardening): the when-clauses in package.json decide which menu items
// appear and on which tree items. A wrong clause shows a command on the wrong item or hides it
// everywhere, and nothing else in the test suite would notice.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface MenuEntry {
  command: string;
  when?: string;
  group?: string;
}
interface Manifest {
  contributes: {
    commands: { command: string }[];
    menus: Record<string, MenuEntry[]>;
  };
}

const manifest: Manifest = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'),
);
const commands = manifest.contributes.commands.map((c) => c.command);
const menus = manifest.contributes.menus;

// Commands that only make sense with an argument (a thread, a comment, a tree item or a location)
// or that are reached only from a context menu. They must be hidden from the Command Palette.
const INTERNAL = [
  'prwalker.openStep',
  'prwalker.openLocation',
  'prwalker.openChangedFile',
  'prwalker.saveEdit',
  'prwalker.cancelEdit',
  'prwalker.saveNote',
  'prwalker.cancelDraft',
  'prwalker.askReply',
  'prwalker.answerReply',
  'prwalker.editNote',
  'prwalker.deleteNote',
  'prwalker.saveNoteEdit',
  'prwalker.cancelNoteEdit',
  'prwalker.replayReview',
  'prwalker.deleteReview',
  'prwalker.refreshReviews',
];

// Commands a reviewer may run from the Command Palette or a keybinding.
const PUBLIC = [
  'prwalker.reviewPR',
  'prwalker.next',
  'prwalker.prev',
  'prwalker.accept',
  'prwalker.reject',
  'prwalker.skip',
  'prwalker.modify',
  'prwalker.addNote',
  'prwalker.check',
  'prwalker.submitReview',
  'prwalker.ask',
  'prwalker.answer',
  'prwalker.sendToCopilot',
  'prwalker.openWorkingFile',
  'prwalker.setGitLabToken',
  'prwalker.finish',
  'prwalker.closeReview',
  'prwalker.openReview',
  'prwalker.openReport',
  'prwalker.revealReview',
  'prwalker.searchReviews',
];

/** Evaluates the viewItem clause of a when-clause against one contextValue. Null when there is none. */
function viewItemMatches(when: string, value: string): boolean | null {
  const clause = when
    .split('&&')
    .map((s) => s.trim())
    .find((s) => s.startsWith('viewItem'));
  if (clause === undefined) return null;
  const re = clause.match(/^viewItem\s*=~\s*\/(.+)\/([a-z]*)$/);
  if (re) return new RegExp(re[1], re[2]).test(value);
  const eq = clause.match(/^viewItem\s*==\s*(\S+)$/);
  if (eq) return eq[1] === value;
  throw new Error(`unsupported viewItem clause: ${clause}`);
}

describe('package.json: Reviews tree menus', () => {
  const itemEntries = (menus['view/item/context'] ?? []).filter((e) =>
    (e.when ?? '').includes('view == prwalker.reviews'),
  );

  it('has view/item/context entries for prwalker.reviews', () => {
    expect(itemEntries.length).toBeGreaterThan(0);
  });

  it('never matches the reviewGroup contextValue', () => {
    for (const e of itemEntries) {
      expect(viewItemMatches(e.when ?? '', 'reviewGroup'), e.command).toBe(false);
    }
  });

  it('matches review or review-legacy in every entry', () => {
    for (const e of itemEntries) {
      const when = e.when ?? '';
      const hits = viewItemMatches(when, 'review') === true || viewItemMatches(when, 'review-legacy') === true;
      expect(hits, `${e.command}: ${when}`).toBe(true);
    }
  });
});

describe('package.json: command palette and command list', () => {
  it('classifies every command as internal or public (new commands must be added here)', () => {
    const unknown = commands.filter((c) => !INTERNAL.includes(c) && !PUBLIC.includes(c));
    expect(unknown).toEqual([]);
  });

  it('lists only real commands in the classification', () => {
    const stale = [...INTERNAL, ...PUBLIC].filter((c) => !commands.includes(c));
    expect(stale).toEqual([]);
    expect(INTERNAL.filter((c) => PUBLIC.includes(c))).toEqual([]);
  });

  it('hides every internal command from the Command Palette with when "false"', () => {
    const palette = menus.commandPalette ?? [];
    for (const cmd of INTERNAL) {
      const entry = palette.find((e) => e.command === cmd);
      expect(entry, `${cmd} must have a commandPalette entry`).toBeDefined();
      expect(entry?.when, cmd).toBe('false');
    }
  });

  it('gives every public command palette entry a when-clause', () => {
    const palette = menus.commandPalette ?? [];
    for (const e of palette.filter((x) => PUBLIC.includes(x.command))) {
      expect(typeof e.when === 'string' && e.when.length > 0, e.command).toBe(true);
    }
  });
});

describe('package.json: menu references', () => {
  it('every command referenced in menus exists in contributes.commands', () => {
    const missing: string[] = [];
    for (const [menu, entries] of Object.entries(menus)) {
      for (const e of entries) {
        if (!commands.includes(e.command)) missing.push(`${menu}: ${e.command}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('package.json: Close Review and Finish Review use prwalker.hasTour', () => {
  const titleEntries = menus['view/title'] ?? [];
  for (const cmd of ['prwalker.finish', 'prwalker.closeReview']) {
    it(`${cmd} view/title entries mention prwalker.hasTour`, () => {
      const entries = titleEntries.filter((e) => e.command === cmd);
      expect(entries.length, `${cmd} must appear in view/title`).toBeGreaterThan(0);
      for (const e of entries) {
        expect(e.when, cmd).toContain('prwalker.hasTour');
        expect(e.when, cmd).not.toContain('prwalker.active');
      }
    });
  }
});
