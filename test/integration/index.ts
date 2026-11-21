// Integration smoke test, run inside VS Code by @vscode/test-electron (scripts/run-integration.mjs).
// Cases run in order and share one window, so later cases depend on the tour started earlier.
import * as vscode from 'vscode';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Case {
  name: string;
  fn: () => Promise<void>;
}

const EXT_ID = 'prwalker.prwalker';
const TOOLS = [
  'prwalker_loadPR',
  'prwalker_getDiff',
  'prwalker_startTour',
  'prwalker_editTour',
  'prwalker_reply',
  'prwalker_awaitHuman',
];

function textOf(result: vscode.LanguageModelToolResult): string {
  return result.content
    .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ''))
    .join('\n');
}

async function invoke(name: string, input: object): Promise<string> {
  const result = await vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined });
  return textOf(result);
}

async function waitFor(pred: () => boolean, timeoutMs = 10000): Promise<void> {
  const started = Date.now();
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const VALID_TOUR = {
  title: 'Smoke tour',
  setting: { domain: 'A small greeting library.', existingDesign: 'a.ts exports a greeting string.', designChange: 'The greeting text changes.' },
  mode: 'quick',
  sections: [
    {
      title: 'Changes',
      steps: [
        {
          kind: 'issue',
          title: 'Check the changed greeting',
          body: 'Line two was rewritten.',
          anchor: { file: 'src/a.ts', line: 2 }, // head line 2 is changed in the fixture feature branch
          severity: 'minor',
          confidence: 'high',
          category: 'readability',
          why: 'Callers may depend on the old text.',
        },
      ],
    },
  ],
};

const INVALID_TOUR = {
  ...VALID_TOUR,
  sections: [{ title: 'Changes', steps: [{ ...VALID_TOUR.sections[0].steps[0], why: undefined }] }],
};

// A second tour that a scripted "agent" walks end to end with the human (FR-30..FR-38).
const LOOP_TOUR = {
  title: 'Loop tour',
  setting: { domain: 'A small greeting library.', existingDesign: 'a.ts exports a greeting string.', designChange: 'The greeting changes and a flag module is added.' },
  mode: 'quick',
  sections: [
    {
      title: 'Greeting',
      steps: [
        {
          id: 'greet', kind: 'issue', title: 'Greeting text changed', body: 'The greeting string changed.',
          anchor: { file: 'src/a.ts', line: 2 }, severity: 'major', confidence: 'high', category: 'design',
          why: 'Snapshot tests of callers break.',
        },
        {
          id: 'ask', kind: 'question', title: 'Is the new text final?', body: 'Product wording may still change.',
          anchor: { file: 'src/a.ts', line: 2 }, question: { text: 'Is the new greeting final?', options: ['yes', 'no'] },
        },
      ],
    },
    {
      title: 'New module',
      steps: [
        {
          id: 'flag', kind: 'issue', title: 'Unused export', body: 'Nothing imports added yet.',
          anchor: { file: 'src/added.ts', line: 1 }, severity: 'minor', confidence: 'high', category: 'maintainability',
          why: 'Dead code ships to users.',
        },
      ],
    },
  ],
};

interface Api {
  session: {
    tour?: { steps: Array<{ id: string; verdict: string; editedBody?: string; thread: Array<{ author: string; body: string }> }> };
    notes: Array<{ id: string; body: string; anchor: { file: string; line: number; side?: string } }>;
    ask(stepId: string, text: string): void;
    answer(stepId: string, text: string): void;
    agentWaiting: boolean;
    complete: boolean;
  };
  ui?: {
    comments: {
      threadFor(stepId: string): vscode.CommentThread | undefined;
      startEdit(stepId: string): boolean;
      noteThreadFor(noteId: string): vscode.CommentThread | undefined;
      noteThreadFor(noteId: string): vscode.CommentThread | undefined;
    };
    writer: { saveNow(): Promise<boolean>; lastDir: string | undefined };
  };
}
const api = () => extension!.exports as unknown as Api;
const stepOf = (id: string) => api().session.tour!.steps.find((s) => s.id === id)!;

let extension: vscode.Extension<{ session: unknown }> | undefined;

const cases: Case[] = [
  {
    name: 'extension activates and exports session',
    fn: async () => {
      extension = vscode.extensions.getExtension(EXT_ID);
      assert.ok(extension, `extension ${EXT_ID} not found`);
      const api = await extension.activate();
      assert.ok(api && 'session' in (api as object), 'exports.session missing');
    },
  },
  {
    name: 'all six prwalker_* language model tools are registered',
    fn: async () => {
      const names = new Set(vscode.lm.tools.map((t) => t.name));
      for (const t of TOOLS) assert.ok(names.has(t), `tool ${t} not registered`);
    },
  },
  {
    name: 'prwalker_loadPR lists the changed files of the fixture',
    fn: async () => {
      const text = await invoke('prwalker_loadPR', { head: 'feature', base: 'main' });
      assert.match(text, /src\/a\.ts/);
      assert.match(text, /src\/added\.ts/);
      assert.doesNotMatch(text, /^ERROR/m);
    },
  },
  {
    name: 'v1.2 commands are registered and the old ones are gone',
    fn: async () => {
      const all = new Set(await vscode.commands.getCommands(true));
      for (const c of ['prwalker.finish', 'prwalker.closeReview', 'prwalker.openReview', 'prwalker.replayReview', 'prwalker.searchReviews', 'prwalker.deleteReview', 'prwalker.addNote']) {
        assert.ok(all.has(c), `command ${c} not registered`);
      }
      for (const c of ['prwalker.endTour', 'prwalker.exportReview', 'prwalker.exportRecord', 'prwalker.submitReply']) {
        assert.ok(!all.has(c), `command ${c} should be gone`);
      }
    },
  },
  {
    name: 'prwalker_startTour accepts a valid tour, and prwalker.next opens a prwalker-git editor',
    fn: async () => {
      const text = await invoke('prwalker_startTour', VALID_TOUR);
      assert.doesNotMatch(text, /ERROR/);
      assert.match(text, /\bok\b/i);
      const api = extension!.exports as { session: { tour?: { steps: unknown[] } } };
      assert.ok(api.session.tour, 'no tour in session');
      assert.strictEqual(api.session.tour!.steps.length, 2);

      await vscode.commands.executeCommand('prwalker.next');
      await waitFor(() =>
        vscode.window.visibleTextEditors.some((e) => e.document.uri.scheme === 'prwalker-git'),
      );
    },
  },
  {
    name: 'prwalker_startTour rejects an invalid tour with ERROR',
    fn: async () => {
      const text = await invoke('prwalker_startTour', INVALID_TOUR);
      assert.match(text, /ERROR/);
    },
  },
  {
    name: 'prwalker.accept then prwalker_awaitHuman{waitSeconds:0} reports the verdict',
    fn: async () => {
      await vscode.commands.executeCommand('prwalker.accept');
      const text = await invoke('prwalker_awaitHuman', { waitSeconds: 0 });
      assert.match(text, /accepted/);
    },
  },
  {
    name: 'agent loop: a long awaitHuman resolves when the human asks, and the reply lands in the thread',
    fn: async () => {
      assert.doesNotMatch(await invoke('prwalker_startTour', LOOP_TOUR), /ERROR/);
      await waitFor(() => !!api().ui?.comments.threadFor('greet'));
      const waiting = invoke('prwalker_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      api().session.ask('greet', 'Who depends on this text?');
      const text = await waiting;
      assert.match(text, /event: events/);
      assert.match(text, /- question on greet.*Who depends on this text\?/);
      assert.match(text, /next: answer each question with prwalker_reply/);

      assert.doesNotMatch(await invoke('prwalker_reply', { stepId: 'greet', body: 'Only `src/main.ts:4` prints it.' }), /ERROR/);
      const thread = api().ui!.comments.threadFor('greet')!;
      await waitFor(() => thread.comments.length === 3); // finding + question + reply
      assert.strictEqual(thread.comments[2].author.name, 'Copilot');
      assert.ok(thread.canReply, 'thread must accept replies');
    },
  },
  {
    name: 'agent loop: verdicts and an answer complete a section; withdrawing the rest finishes the tour',
    fn: async () => {
      const waiting = invoke('prwalker_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      await vscode.commands.executeCommand('prwalker.accept', 'greet');
      api().session.answer('ask', 'no');
      const text = await waiting;
      assert.match(text, /sectionDone/);
      assert.match(text, /greet accepted/);

      assert.doesNotMatch(await invoke('prwalker_editTour', { ops: [{ op: 'withdraw', id: 'flag', reason: 'covered by the answer' }] }), /ERROR/);
      const done = await invoke('prwalker_awaitHuman', { waitSeconds: 5 });
      assert.match(done, /tourDone/);
      assert.match(done, /next: tour finished/);
      assert.strictEqual(stepOf('flag').verdict, 'withdrawn');
    },
  },
  {
    name: 'cancelling a chat request ends the wait; later questions wait for the next call',
    fn: async () => {
      const cts = new vscode.CancellationTokenSource();
      const pending = vscode.lm.invokeTool('prwalker_awaitHuman', { input: { waitSeconds: 25 }, toolInvocationToken: undefined }, cts.token);
      await waitFor(() => api().session.agentWaiting);
      cts.cancel();
      const outcome = await pending.then((r) => textOf(r), (e: unknown) => `rejected: ${String(e)}`);
      assert.match(outcome, /event: cancelled|rejected: .*Cancel/i);
      await waitFor(() => !api().session.agentWaiting);
      api().session.ask('greet', 'One more thing?');
      assert.match(await invoke('prwalker_awaitHuman', { waitSeconds: 0 }), /question on greet.*One more thing\?/);
    },
  },
  {
    name: 'edit finding: in-place multi-line edit is saved',
    fn: async () => {
      const c = api().ui!.comments;
      await vscode.commands.executeCommand('prwalker.modify', 'greet');
      const thread = c.threadFor('greet')!;
      await waitFor(() => thread.comments[0].mode === vscode.CommentMode.Editing);
      assert.strictEqual(thread.comments[0].contextValue, 'editing');
      const comment = thread.comments[0];
      comment.body = 'First line of my wording.\nSecond line.'; // what VS Code does with the edited text
      await vscode.commands.executeCommand('prwalker.saveEdit', comment);
      assert.strictEqual(stepOf('greet').editedBody, 'First line of my wording.\nSecond line.');
      await waitFor(() => thread.comments[0].mode === vscode.CommentMode.Preview);
    },
  },
  {
    name: 'prwalker.addNote creates a note thread and the agent loop sees a note event',
    fn: async () => {
      assert.doesNotMatch(await invoke('prwalker_startTour', LOOP_TOUR), /ERROR/);
      const waiting = invoke('prwalker_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      await vscode.commands.executeCommand('prwalker.addNote', { file: 'src/a.ts', line: 2, side: 'head', body: 'Why not keep the old text?' });
      const text = await waiting;
      assert.match(text, /note/);
      assert.match(text, /Why not keep the old text?/);
      const note = api().session.notes[0];
      assert.ok(note, 'no note in session');
      await waitFor(() => !!api().ui?.comments.noteThreadFor(note.id));
      const thread = api().ui!.comments.noteThreadFor(note.id)!;
      assert.strictEqual(thread.comments[0].author.name, 'You');
    },
  },
  {
    name: 'prwalker.modify with a text argument gives verdict modified',
    fn: async () => {
      await vscode.commands.executeCommand('prwalker.modify', 'greet', 'My own wording of the finding.');
      assert.strictEqual(stepOf('greet').verdict, 'modified');
      assert.strictEqual(stepOf('greet').editedBody, 'My own wording of the finding.');
    },
  },
  {
    name: 'prwalker.check queues a check event that includes the modified step',
    fn: async () => {
      const waiting = invoke('prwalker_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      await vscode.commands.executeCommand('prwalker.check');
      const text = await waiting;
      assert.match(text, /check/);
      assert.match(text, /greet/);
      assert.match(text, /modified/);
    },
  },
  {
    name: 'a review file appears under .pr/<key>/review.json',
    fn: async () => {
      const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
      assert.strictEqual(await api().ui!.writer.saveNow(), true);
      const base = path.join(root, '.pr');
      const found = () => fs.existsSync(base) && fs.readdirSync(base).some((d) => fs.existsSync(path.join(base, d, 'review.json')));
      await waitFor(found);
    },
  },
  {
    name: 'finishing a complete tour asks nothing (no modal) and closes the walkthrough',
    fn: async () => {
      assert.doesNotMatch(await invoke('prwalker_startTour', VALID_TOUR), /ERROR/);
      await vscode.commands.executeCommand('prwalker.openStep', 'overview');
      await vscode.commands.executeCommand('prwalker.accept', 's1');
      await waitFor(() => api().session.complete);
      const modals: string[] = [];
      const win = vscode.window as unknown as Record<string, unknown>;
      const origInfo = win.showInformationMessage; const origWarn = win.showWarningMessage;
      const spy = (orig: unknown) => (...args: unknown[]) => {
        if (args.some((a) => a && typeof a === 'object' && (a as { modal?: boolean }).modal)) modals.push(String(args[0]));
        return Promise.resolve(undefined);
      };
      let stubbed = true;
      try { win.showInformationMessage = spy(origInfo); win.showWarningMessage = spy(origWarn); } catch { stubbed = false; }
      try {
        await vscode.commands.executeCommand('prwalker.finish');
        await waitFor(() => !api().session.tour);
      } finally {
        if (stubbed) { win.showInformationMessage = origInfo; win.showWarningMessage = origWarn; }
      }
      assert.deepStrictEqual(modals, [], 'finishing a complete review must not show a dialog');
    },
  },
];

export async function run(): Promise<void> {
  let failed = 0;
  for (const c of cases) {
    try {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out after 30s')), 30_000);
      });
      await Promise.race([c.fn(), timeout]).finally(() => clearTimeout(timer));
      console.log(`PASS ${c.name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${c.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(`${cases.length - failed}/${cases.length} integration checks passed`);
  if (failed > 0) throw new Error(`${failed} integration check(s) failed`);
}
