// Manifest guards (v1.2 hardening, extended for v1.3): the when-clauses in package.json decide which menu items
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
    views: Record<string, { id: string; when?: string }[]>;
    viewsWelcome: { view: string; when?: string }[];
    configuration: { properties: Record<string, { default?: unknown; minimum?: number }> };
    colors: { id: string }[];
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
  'scriptedreview.openStep',
  'scriptedreview.openLocation',
  'scriptedreview.openChangedFile',
  'scriptedreview.saveEdit',
  'scriptedreview.cancelEdit',
  'scriptedreview.saveNote',
  'scriptedreview.cancelDraft',
  'scriptedreview.askReply',
  'scriptedreview.answerReply',
  'scriptedreview.editNote',
  'scriptedreview.deleteNote',
  'scriptedreview.saveNoteEdit',
  'scriptedreview.cancelNoteEdit',
  'scriptedreview.replayReview',
  'scriptedreview.deleteReview',
  'scriptedreview.refreshReviews',
  // v1.3: reached from tree rows, thread buttons and links
  'scriptedreview.openPullRequest',
  'scriptedreview.openAbout',
  'scriptedreview.openThread',
  'scriptedreview.postReply',
  'scriptedreview.resolveThread',
  'scriptedreview.unresolveThread',
  'scriptedreview.draftReply',
  'scriptedreview.postDraft',
  'scriptedreview.editDraft',
  'scriptedreview.saveDraftEdit',
  'scriptedreview.cancelDraftEdit',
  'scriptedreview.discardDraft',
  'scriptedreview.markAllRead',
  'scriptedreview.cleanArchive',
  // v1.4: reached from Review-view rows and finding threads
  'scriptedreview.acceptAllFindings',
  'scriptedreview.rejectAllFindings',
  'scriptedreview.openFinding',
  'scriptedreview.openRuleDocs',
];

// Commands a reviewer may run from the Command Palette or a keybinding.
const PUBLIC = [
  'scriptedreview.reviewPR',
  'scriptedreview.next',
  'scriptedreview.prev',
  'scriptedreview.accept',
  'scriptedreview.reject',
  'scriptedreview.skip',
  'scriptedreview.modify',
  'scriptedreview.addNote',
  'scriptedreview.check',
  'scriptedreview.submitReview',
  'scriptedreview.ask',
  'scriptedreview.answer',
  'scriptedreview.sendToCopilot',
  'scriptedreview.openWorkingFile',
  'scriptedreview.setGitLabToken',
  'scriptedreview.finish',
  'scriptedreview.closeReview',
  'scriptedreview.openReport',
  'scriptedreview.revealReview',
  // v1.3
  'scriptedreview.find',
  'scriptedreview.walkWithCopilot',
  'scriptedreview.changesSince',
  'scriptedreview.connectGitHub',
  'scriptedreview.disconnectGitHub',
  'scriptedreview.openOnGitHub',
  // v1.4
  'scriptedreview.runAnalysis',
  'scriptedreview.importSarif',
  'scriptedreview.clearAnalysis',
  'scriptedreview.resetAnalysisConsent',
];

/** Evaluates every viewItem clause of a when-clause (all must hold) against one contextValue. Null when there is none. */
function viewItemMatches(when: string, value: string): boolean | null {
  const clauses = when
    .split('&&')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('viewItem'));
  if (!clauses.length) return null;
  return clauses.every((clause) => {
    const re = clause.match(/^viewItem\s*=~\s*\/(.+)\/([a-z]*)$/);
    if (re) return new RegExp(re[1], re[2]).test(value);
    const eq = clause.match(/^viewItem\s*==\s*(\S+)$/);
    if (eq) return eq[1] === value;
    throw new Error(`unsupported viewItem clause: ${clause}`);
  });
}

describe('package.json: Reviews tree menus', () => {
  const itemEntries = (menus['view/item/context'] ?? []).filter((e) =>
    (e.when ?? '').includes('view == scriptedreview.reviews'),
  );

  it('has view/item/context entries for scriptedreview.reviews', () => {
    expect(itemEntries.length).toBeGreaterThan(0);
  });

  it('never matches group, connect, error or empty rows, except Clean Archive on the archive group', () => {
    for (const e of itemEntries) {
      const when = e.when ?? '';
      if (e.command === 'scriptedreview.cleanArchive') {
        expect(viewItemMatches(when, 'archiveGroup'), e.command).toBe(true);
        expect(viewItemMatches(when, 'inboxGroup'), e.command).toBe(false);
        continue;
      }
      for (const row of ['inboxGroup', 'archiveGroup', 'connect', 'error', 'empty']) {
        expect(viewItemMatches(when, row), `${e.command} on ${row}`).toBe(false);
      }
    }
  });

  it('matches an item row in every other entry', () => {
    for (const e of itemEntries.filter((x) => x.command !== 'scriptedreview.cleanArchive')) {
      const when = e.when ?? '';
      expect(viewItemMatches(when, 'item pr local new'), `${e.command}: ${when}`).toBe(true);
    }
  });

  it('shows review-only actions on items with a local review, GitHub actions on PRs', () => {
    const on = (command: string, value: string) =>
      itemEntries.filter((e) => e.command === command).every((e) => viewItemMatches(e.when ?? '', value) === true);
    for (const cmd of ['scriptedreview.openReport', 'scriptedreview.revealReview', 'scriptedreview.deleteReview', 'scriptedreview.replayReview']) {
      expect(on(cmd, 'item pr local'), cmd).toBe(true);
      expect(on(cmd, 'item pr'), cmd).toBe(false);
    }
    expect(on('scriptedreview.openOnGitHub', 'item pr'), 'openOnGitHub').toBe(true);
    expect(on('scriptedreview.openOnGitHub', 'item branch local'), 'openOnGitHub on a branch').toBe(false);
    expect(on('scriptedreview.markAllRead', 'item pr new'), 'markAllRead').toBe(true);
    expect(on('scriptedreview.markAllRead', 'item pr'), 'markAllRead without news').toBe(false);
  });
});

describe('package.json: Review tree menus', () => {
  const entries = (menus['view/item/context'] ?? []).filter((e) => (e.when ?? '').includes('view == scriptedreview.review '));

  it('offers Resolve on open threads and Unresolve on resolved ones, never on other rows', () => {
    const resolve = entries.find((e) => e.command === 'scriptedreview.resolveThread')!;
    const unresolve = entries.find((e) => e.command === 'scriptedreview.unresolveThread')!;
    expect(new RegExp('\\bopen\\b').test('thread open')).toBe(true);
    expect(resolve.when).toMatch(/viewItem =~ \/\\bthread\\b\/ && viewItem =~ \/\\bopen\\b\//);
    expect(unresolve.when).toMatch(/\\bresolved\\b/);
    for (const row of ['about', 'file', 'note', 'walk', 'conversation', 'convGroup', 'submit']) {
      expect(viewItemMatches(resolve.when ?? '', row), `resolve on ${row}`).toBe(false);
    }
  });

  it('puts Mark all read inline on a Conversation with new replies only', () => {
    const e = entries.find((x) => x.command === 'scriptedreview.markAllRead')!;
    expect(e.group).toBe('inline@1');
    expect(viewItemMatches(e.when ?? '', 'conversation new')).toBe(true);
    expect(viewItemMatches(e.when ?? '', 'conversation')).toBe(false);
  });
});

describe('package.json: views, settings and colours (v1.3)', () => {
  const contributes = manifest.contributes;

  it('has exactly two views: Review (only with a PR) first, then Reviews', () => {
    const views = contributes.views.scriptedreview;
    expect(views.map((v) => v.id)).toEqual(['scriptedreview.review', 'scriptedreview.reviews']);
    expect(views[0].when).toBe('scriptedreview.hasPr');
    expect(views[1].when).toBeUndefined();
  });

  it('shows the welcome text of Reviews only while not connected', () => {
    const w = contributes.viewsWelcome.filter((x) => x.view === 'scriptedreview.reviews');
    expect(w.length).toBeGreaterThan(0);
    for (const x of w) expect(x.when).toContain('scriptedreview.github.connected');
  });

  it('has the GitHub settings and no submitEvent', () => {
    const p = contributes.configuration.properties;
    expect(p['scriptedreview.github.server']?.default).toBe('https://github.com');
    expect(p['scriptedreview.github.refreshMinutes']?.default).toBe(5);
    expect(p['scriptedreview.github.refreshMinutes']?.minimum).toBe(0);
    expect(p['scriptedreview.github.notifyBadge']?.default).toBe(true);
    expect(p['scriptedreview.submitEvent']).toBeUndefined();
  });

  it('defines the new theme colours', () => {
    const ids = contributes.colors.map((c) => c.id);
    expect(ids).toContain('scriptedreview.attentionForeground');
    expect(ids).toContain('scriptedreview.threadAccent');
  });

  it('gives every view menu entry a view that exists', () => {
    const ids = new Set(contributes.views.scriptedreview.map((v) => v.id));
    for (const list of [menus['view/title'] ?? [], menus['view/item/context'] ?? []]) {
      for (const e of list) {
        const m = /view == (\S+)/.exec(e.when ?? '');
        if (m) expect(ids.has(m[1]), `${e.command}: ${e.when}`).toBe(true);
      }
    }
  });

  it('has no command twice in one view title (one home per action)', () => {
    for (const view of ['scriptedreview.review', 'scriptedreview.reviews']) {
      const cmds = (menus['view/title'] ?? []).filter((e) => (e.when ?? '').startsWith(`view == ${view}`)).map((e) => e.command);
      expect(new Set(cmds).size, view).toBe(cmds.length);
    }
  });

  it('no longer has the v1.2 views or commands', () => {
    const all = JSON.stringify(manifest.contributes);
    expect(all).not.toContain('scriptedreview.tour');
    expect(all).not.toContain('scriptedreview.changes"');
    expect(commands).not.toContain('scriptedreview.openReview');
    expect(commands).not.toContain('scriptedreview.searchReviews');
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

describe('package.json: Close and Finish Review are available while a PR is open', () => {
  const titleEntries = menus['view/title'] ?? [];
  for (const cmd of ['scriptedreview.finish', 'scriptedreview.closeReview']) {
    it(`${cmd} view/title entries are in the Review view and not tied to a walk`, () => {
      const entries = titleEntries.filter((e) => e.command === cmd);
      expect(entries.length, `${cmd} must appear in view/title`).toBeGreaterThan(0);
      for (const e of entries) {
        expect(e.when, cmd).toContain('view == scriptedreview.review');
        expect(e.when, cmd).not.toContain('scriptedreview.active');
      }
    });
    it(`${cmd} is in the palette while a PR is open`, () => {
      const p = (menus.commandPalette ?? []).find((e) => e.command === cmd);
      expect(p?.when).toBe('scriptedreview.hasPr');
    });
  }
});
