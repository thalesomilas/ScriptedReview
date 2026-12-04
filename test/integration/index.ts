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

const EXT_ID = 'thalesomilas.scriptedreview';
const TOOLS = [
  'scriptedreview_loadPR',
  'scriptedreview_getDiff',
  'scriptedreview_startTour',
  'scriptedreview_editTour',
  'scriptedreview_reply',
  'scriptedreview_awaitHuman',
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

interface TreeNode { type: string; group?: string; item?: { label: string } }
interface Api {
  session: {
    pr?: { id: string };
    tour?: { steps: Array<{ id: string; verdict: string; editedBody?: string; thread: Array<{ author: string; body: string }> }> };
    notes: Array<{ id: string; body: string; anchor: { file: string; line: number; side?: string } }>;
    ask(stepId: string, text: string): void;
    answer(stepId: string, text: string): void;
    setPosted(itemId: string, posted: { commentId: number; url: string }): void;
    agentWaiting: boolean;
    complete: boolean;
    findings: Array<{ id: string; verdict: string }>;
    setAnalysis(runs: unknown[], found: unknown[], mode: 'replace' | 'add'): void;
    clearAnalysis(): void;
  };
  ui?: {
    comments: {
      threadFor(stepId: string): vscode.CommentThread | undefined;
      startEdit(stepId: string): boolean;
      noteThreadFor(noteId: string): vscode.CommentThread | undefined;
      setPostedHidden(ids: ReadonlySet<string>): void;
    };
    writer: { saveNow(): Promise<boolean>; lastDir: string | undefined };
    review: { getChildren(n?: TreeNode): TreeNode[] };
    findings: { threadFor(id: string): vscode.CommentThread | undefined; count(): number };
    inbox: { run(reason: string): Promise<unknown>; getChildren(n?: TreeNode): TreeNode[]; getTreeItem(n: TreeNode): vscode.TreeItem; reviews(): unknown[] };
    connection: { client(): Promise<unknown>; state: { connected: boolean } };
  };
}
const api = () => extension!.exports as unknown as Api;
/** True when a top-level row of Reviews starts a review (the welcome text shows only while the tree is empty). */
const offersStart = () => {
  const inbox = api().ui!.inbox;
  return inbox.getChildren().some((n) => inbox.getTreeItem(n).command?.command === 'scriptedreview.find');
};
/** Opens the fixture range as Find… does, answering the "already reviewed" pick with the row matching `answer`. */
async function openRange(answer: RegExp | undefined): Promise<{ opened: unknown; asked: string[] }> {
  const win = vscode.window as unknown as Record<string, unknown>;
  const orig = win.showQuickPick;
  const asked: string[] = [];
  win.showQuickPick = async (items: vscode.QuickPickItem[]) => {
    asked.push(...items.map((i) => i.label));
    return answer ? items.find((i) => answer.test(i.label)) : undefined;
  };
  try {
    return { opened: await vscode.commands.executeCommand('scriptedreview.openPullRequest', 'main..feature'), asked };
  } finally { win.showQuickPick = orig; }
}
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
    name: 'all six scriptedreview_* language model tools are registered',
    fn: async () => {
      const names = new Set(vscode.lm.tools.map((t) => t.name));
      for (const t of TOOLS) assert.ok(names.has(t), `tool ${t} not registered`);
    },
  },
  {
    name: 'no pull request is open: the Review view is hidden and the Reviews view shows only local data',
    fn: async () => {
      assert.strictEqual(api().session.pr, undefined);
      assert.deepStrictEqual(api().ui!.review.getChildren(), [], 'the Review tree must be empty without a PR');
    },
  },
  {
    name: 'scriptedreview_loadPR lists the changed files of the fixture',
    fn: async () => {
      const text = await invoke('scriptedreview_loadPR', { head: 'feature', base: 'main' });
      assert.match(text, /src\/a\.ts/);
      assert.match(text, /src\/added\.ts/);
      assert.doesNotMatch(text, /^ERROR/m);
    },
  },
  {
    name: 'a PR without a walk: the Review view appears with About, Walk with Copilot and Files',
    fn: async () => {
      await waitFor(() => !!api().session.pr);
      assert.strictEqual(api().session.tour, undefined);
      const rows = api().ui!.review.getChildren().map((n) => n.type);
      assert.deepStrictEqual(rows.slice(0, 3), ['about', 'walkWith', 'files']);
      assert.ok(!rows.includes('submit'), 'a git range is not a GitHub PR: no Submit row');
      const files = api().ui!.review.getChildren({ type: 'files' });
      assert.ok(files.length >= 2, 'the Files group lists the changed files');
    },
  },
  {
    name: 'v1.3 commands are registered and the old ones are gone',
    fn: async () => {
      const all = new Set(await vscode.commands.getCommands(true));
      for (const c of [
        'scriptedreview.finish', 'scriptedreview.closeReview', 'scriptedreview.replayReview', 'scriptedreview.deleteReview', 'scriptedreview.addNote',
        'scriptedreview.find', 'scriptedreview.openPullRequest', 'scriptedreview.walkWithCopilot', 'scriptedreview.changesSince', 'scriptedreview.reviewPR',
        'scriptedreview.connectGitHub', 'scriptedreview.disconnectGitHub', 'scriptedreview.refreshReviews', 'scriptedreview.submitReview',
        'scriptedreview.postReply', 'scriptedreview.resolveThread', 'scriptedreview.unresolveThread', 'scriptedreview.draftReply', 'scriptedreview.markAllRead',
        'scriptedreview.cleanArchive', 'scriptedreview.openAbout', 'scriptedreview.openThread', 'scriptedreview.openOnGitHub',
      ]) {
        assert.ok(all.has(c), `command ${c} not registered`);
      }
      for (const c of ['scriptedreview.endTour', 'scriptedreview.exportReview', 'scriptedreview.exportRecord', 'scriptedreview.submitReply', 'scriptedreview.openReview', 'scriptedreview.searchReviews']) {
        assert.ok(!all.has(c), `command ${c} should be gone`);
      }
    },
  },
  {
    name: 'scriptedreview_startTour accepts a valid tour, and scriptedreview.next opens a scriptedreview-git editor',
    fn: async () => {
      const text = await invoke('scriptedreview_startTour', VALID_TOUR);
      assert.doesNotMatch(text, /ERROR/);
      assert.match(text, /\bok\b/i);
      const api = extension!.exports as { session: { tour?: { steps: unknown[] } } };
      assert.ok(api.session.tour, 'no tour in session');
      assert.strictEqual(api.session.tour!.steps.length, 2);

      await vscode.commands.executeCommand('scriptedreview.next');
      await waitFor(() =>
        vscode.window.visibleTextEditors.some((e) => e.document.uri.scheme === 'scriptedreview-git'),
      );
    },
  },
  {
    name: 'scriptedreview_startTour rejects an invalid tour with ERROR',
    fn: async () => {
      const text = await invoke('scriptedreview_startTour', INVALID_TOUR);
      assert.match(text, /ERROR/);
    },
  },
  {
    name: 'scriptedreview.accept then scriptedreview_awaitHuman{waitSeconds:0} reports the verdict',
    fn: async () => {
      await vscode.commands.executeCommand('scriptedreview.accept');
      const text = await invoke('scriptedreview_awaitHuman', { waitSeconds: 0 });
      assert.match(text, /accepted/);
    },
  },
  {
    name: 'agent loop: a long awaitHuman resolves when the human asks, and the reply lands in the thread',
    fn: async () => {
      assert.doesNotMatch(await invoke('scriptedreview_startTour', LOOP_TOUR), /ERROR/);
      await waitFor(() => !!api().ui?.comments.threadFor('greet'));
      const waiting = invoke('scriptedreview_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      api().session.ask('greet', 'Who depends on this text?');
      const text = await waiting;
      assert.match(text, /event: events/);
      assert.match(text, /- question on greet.*Who depends on this text\?/);
      assert.match(text, /next: answer each question with scriptedreview_reply/);

      assert.doesNotMatch(await invoke('scriptedreview_reply', { stepId: 'greet', body: 'Only `src/main.ts:4` prints it.' }), /ERROR/);
      const thread = api().ui!.comments.threadFor('greet')!;
      await waitFor(() => thread.comments.length === 3); // finding + question + reply
      assert.strictEqual(thread.comments[2].author.name, 'Copilot');
      assert.ok(thread.canReply, 'thread must accept replies');
    },
  },
  {
    name: 'agent loop: verdicts and an answer complete a section; withdrawing the rest finishes the tour',
    fn: async () => {
      const waiting = invoke('scriptedreview_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      await vscode.commands.executeCommand('scriptedreview.accept', 'greet');
      api().session.answer('ask', 'no');
      const text = await waiting;
      assert.match(text, /sectionDone/);
      assert.match(text, /greet accepted/);

      assert.doesNotMatch(await invoke('scriptedreview_editTour', { ops: [{ op: 'withdraw', id: 'flag', reason: 'covered by the answer' }] }), /ERROR/);
      const done = await invoke('scriptedreview_awaitHuman', { waitSeconds: 5 });
      assert.match(done, /tourDone/);
      assert.match(done, /next: tour finished/);
      assert.strictEqual(stepOf('flag').verdict, 'withdrawn');
    },
  },
  {
    name: 'cancelling a chat request ends the wait; later questions wait for the next call',
    fn: async () => {
      const cts = new vscode.CancellationTokenSource();
      const pending = vscode.lm.invokeTool('scriptedreview_awaitHuman', { input: { waitSeconds: 25 }, toolInvocationToken: undefined }, cts.token);
      await waitFor(() => api().session.agentWaiting);
      cts.cancel();
      const outcome = await pending.then((r) => textOf(r), (e: unknown) => `rejected: ${String(e)}`);
      assert.match(outcome, /event: cancelled|rejected: .*Cancel/i);
      await waitFor(() => !api().session.agentWaiting);
      api().session.ask('greet', 'One more thing?');
      assert.match(await invoke('scriptedreview_awaitHuman', { waitSeconds: 0 }), /question on greet.*One more thing\?/);
    },
  },
  {
    name: 'edit finding: in-place multi-line edit is saved',
    fn: async () => {
      const c = api().ui!.comments;
      await vscode.commands.executeCommand('scriptedreview.modify', 'greet');
      const thread = c.threadFor('greet')!;
      await waitFor(() => thread.comments[0].mode === vscode.CommentMode.Editing);
      assert.strictEqual(thread.comments[0].contextValue, 'editing');
      const comment = thread.comments[0];
      comment.body = 'First line of my wording.\nSecond line.'; // what VS Code does with the edited text
      await vscode.commands.executeCommand('scriptedreview.saveEdit', comment);
      assert.strictEqual(stepOf('greet').editedBody, 'First line of my wording.\nSecond line.');
      await waitFor(() => thread.comments[0].mode === vscode.CommentMode.Preview);
    },
  },
  {
    name: 'scriptedreview.addNote creates a note thread and the agent loop sees a note event',
    fn: async () => {
      assert.doesNotMatch(await invoke('scriptedreview_startTour', LOOP_TOUR), /ERROR/);
      const waiting = invoke('scriptedreview_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      await vscode.commands.executeCommand('scriptedreview.addNote', { file: 'src/a.ts', line: 2, side: 'head', body: 'Why not keep the old text?' });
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
    name: 'a posted note is drawn once: hidden when its GitHub thread is shown, labelled Posted when it is not',
    fn: async () => {
      const note = api().session.notes[0];
      const comments = api().ui!.comments;
      assert.ok(api().ui!.review.getChildren().some((n) => n.type === 'notes'), 'an unposted note is listed under My comments');
      api().session.setPosted(note.id, { commentId: 4242, url: 'https://github.com/o/r/pull/1#discussion_r4242' });
      await waitFor(() => comments.noteThreadFor(note.id)?.label === 'Your comment · Posted');
      await waitFor(() => !api().ui!.review.getChildren().some((n) => n.type === 'notes'));
      comments.setPostedHidden(new Set([note.id])); // what the GitHub controller does when it matched the thread
      assert.strictEqual(comments.noteThreadFor(note.id), undefined, 'the local thread must not be rendered next to the GitHub one');
      comments.setPostedHidden(new Set());
      await waitFor(() => !!comments.noteThreadFor(note.id));
    },
  },
  {
    name: 'scriptedreview.modify with a text argument gives verdict modified',
    fn: async () => {
      await vscode.commands.executeCommand('scriptedreview.modify', 'greet', 'My own wording of the finding.');
      assert.strictEqual(stepOf('greet').verdict, 'modified');
      assert.strictEqual(stepOf('greet').editedBody, 'My own wording of the finding.');
    },
  },
  {
    name: 'scriptedreview.check queues a check event that includes the modified step',
    fn: async () => {
      const waiting = invoke('scriptedreview_awaitHuman', { waitSeconds: 25 });
      await waitFor(() => api().session.agentWaiting);
      await vscode.commands.executeCommand('scriptedreview.check');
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
    name: 'not connected to GitHub: Reviews lists the saved review and offers Connect to GitHub…',
    fn: async () => {
      const inbox = api().ui!.inbox;
      await inbox.run('manual'); // no network: not connected, so only local reviews are merged
      assert.ok(inbox.reviews().length > 0, 'the saved review is listed');
      const rows = inbox.getChildren();
      assert.strictEqual(rows[0].type, 'start');
      const groups = rows.slice(1);
      assert.deepStrictEqual(groups.map((g) => g.group), ['needsReview', 'mine']);
      const needs = inbox.getChildren(groups[0]);
      assert.ok(needs.some((n) => n.type === 'connect'), 'Needs my review has the Connect to GitHub… row');
      assert.ok(inbox.getChildren(groups[1]).some((n) => n.type === 'item'), 'My reviews lists the saved review');
    },
  },
  {
    name: 'v1.4 static analysis: commands exist, a finding gets a thread and a Review group, clearing removes them',
    fn: async () => {
      const all = new Set(await vscode.commands.getCommands(true));
      for (const c of ['runAnalysis', 'importSarif', 'clearAnalysis', 'acceptAllFindings', 'rejectAllFindings', 'openFinding', 'openRuleDocs', 'resetAnalysisConsent']) {
        assert.ok(all.has('scriptedreview.' + c), 'missing command scriptedreview.' + c);
      }
      assert.ok(api().ui!.findings, 'the analysis controller is exported');
      const rowsBefore = api().ui!.review.getChildren().map((n) => n.type);
      assert.ok(rowsBefore.includes('analysis'), 'the Static analysis row is shown before a run');
      const pr = api().session.pr as unknown as { headSha: string };
      const input = {
        fingerprint: 'fake|R1|src/a.ts|2|boom', tool: 'fake', source: 'sarif', ruleId: 'R1', level: 'error', message: 'boom',
        anchor: { file: 'src/a.ts', line: 2, side: 'head' },
      };
      const run = { tool: 'fake', source: 'sarif', status: 'ok', reported: 1, kept: 1, at: new Date().toISOString() };
      assert.ok(pr.headSha);
      api().session.setAnalysis([run], [input], 'replace');
      await waitFor(() => api().session.findings.length === 1);
      const id = api().session.findings[0].id;
      await waitFor(() => !!api().ui!.findings.threadFor(id));
      const group = api().ui!.review.getChildren({ type: 'analysis' });
      assert.ok(group.some((n) => n.type === 'tool'), 'the group lists the tool');
      await vscode.commands.executeCommand('scriptedreview.accept', id);
      assert.strictEqual(api().session.findings[0].verdict, 'accepted');
      api().session.clearAnalysis();
      await waitFor(() => api().ui!.findings.count() === 0);
    },
  },
  {
    name: 'finishing a complete tour asks nothing (no modal) and closes the walkthrough',
    fn: async () => {
      assert.doesNotMatch(await invoke('scriptedreview_startTour', VALID_TOUR), /ERROR/);
      await vscode.commands.executeCommand('scriptedreview.openStep', 'overview');
      await vscode.commands.executeCommand('scriptedreview.accept', 's1');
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
        await vscode.commands.executeCommand('scriptedreview.finish');
        await waitFor(() => !api().session.tour);
      } finally {
        if (stubbed) { win.showInformationMessage = origInfo; win.showWarningMessage = origWarn; }
      }
      assert.deepStrictEqual(modals, [], 'finishing a complete review must not show a dialog');
    },
  },
  {
    name: 'after a finished local review, Reviews still offers Review a Branch or PR…',
    fn: async () => {
      await api().ui!.inbox.run('manual');
      assert.ok(api().ui!.inbox.reviews().length > 0, 'a saved review exists');
      assert.ok(offersStart(), 'no row in Reviews starts a new review');
    },
  },
  {
    name: 'a range with a finished review: cancel opens nothing, Open shows it, New starts an empty review beside it',
    fn: async () => {
      const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
      const folders = () => fs.readdirSync(path.join(root, '.pr')).sort();
      const before = folders();

      const cancelled = await openRange(undefined);
      assert.ok(cancelled.asked.length === 2, `expected a choice of two, got ${JSON.stringify(cancelled.asked)}; walk open: ${!!api().session.tour}`);
      assert.strictEqual(api().session.pr, undefined);

      await openRange(/finished/i);
      assert.ok(api().session.tour, 'the finished review opens with its walk');
      await vscode.commands.executeCommand('scriptedreview.closeReview');
      await waitFor(() => !api().session.pr);

      await openRange(/new review/i);
      assert.ok(api().session.pr, 'the range is open');
      assert.strictEqual(api().session.tour, undefined, 'the new review has no walk yet');
      assert.doesNotMatch(await invoke('scriptedreview_startTour', VALID_TOUR), /ERROR/);
      assert.strictEqual(stepOf('s1').verdict, 'pending');
      assert.strictEqual(await api().ui!.writer.saveNow(), true);
      assert.strictEqual(folders().length, before.length + 1, 'the new review has its own folder');
      for (const d of before) assert.ok(folders().includes(d), `${d} is kept`);

      // the new review is in progress, so picking the range again resumes it without asking
      await vscode.commands.executeCommand('scriptedreview.closeReview');
      await waitFor(() => !api().session.pr);
      const again = await openRange(undefined);
      assert.deepStrictEqual(again.asked, []);
      assert.ok(api().session.tour, 'the review in progress is resumed');
      await vscode.commands.executeCommand('scriptedreview.closeReview');
      await waitFor(() => !api().session.pr);
    },
  },
  {
    name: 'connected to GitHub: Reviews offers Review a Branch or PR… and a local range opens',
    fn: async () => {
      const server = 'https://127.0.0.1:9'; // nothing listens there: no request leaves this machine
      const cfg = () => vscode.workspace.getConfiguration('scriptedreview');
      const secrets = (extension!.exports as unknown as { context: vscode.ExtensionContext }).context.secrets;
      const key = `scriptedreview.github.token:${server}`;
      try {
        await cfg().update('github.server', server, vscode.ConfigurationTarget.Global);
        await secrets.store(key, 'dummy-token');
        await api().ui!.connection.client();
        assert.strictEqual(api().ui!.connection.state.connected, true);
        await api().ui!.inbox.run('manual').catch(() => undefined); // the inbox request fails: unreachable
        assert.ok(offersStart(), 'no row in Reviews starts a review while connected');
        await openRange(/new review/i);
        assert.ok(api().session.pr, 'a local range opens while connected');
        await vscode.commands.executeCommand('scriptedreview.closeReview');
      } finally {
        await secrets.delete(key);
        await cfg().update('github.server', undefined, vscode.ConfigurationTarget.Global);
      }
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
