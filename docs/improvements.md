# ScriptedReview — Improvements (low-hanging fruit)

2026-11-28 · against v1.4.0 (`feature/v1.4-static-analysis`)

## 1. Candidates

1. **Lean tool descriptions, real caps** · change · 847 fewer model-facing chars per request (7,292 → 6,445). The playbook states the configured caps · 5 files, ~60 lines.
2. **Doc drift sweep, path guard** · change and add · the docs match the code (bundle cap, moved files, DD-33, versions). A test keeps cited paths real · 5 files, ~50 lines.
3. **reply adapter fix and tests** · change and add · Ask Copilot on a finding works without a walk (FR-126). FR-14 and QR-19 are tested · 4 files, ~100 lines.
4. **Blind-spot marks** · add · the overview and the Files group show which changed files Copilot never read, so a clean walk is not taken for a clean PR · 6 files, ~120 lines.
5. **One Next for everything** · change · one status-bar count and one Next across walk steps, analyzer findings, new GitHub replies and drafts, also without a walk · 5 files, ~110 lines.

## 2. Order

Do 3 first, because it fixes a broken v1.4 flow, then 1, because it pays on every request. Then the two product features, 5 before 4 because 5 stores nothing new, and 2 last.

## 3. Specifications

### 3.1 Lean tool descriptions, real caps

#### Evidence

- The model gets `modelDescription` + `inputSchema` per tool: 7,292 chars over six tools, about 1,800 tokens, on every agent request.
- `scriptedreview_awaitHuman` (910 chars) lists what to do for each event kind. `nextAction` ([format.ts:243-261](../src/core/format.ts)) already says the same in each result's `next:` line, when the event arrives.
- `scriptedreview_reply` (503) repeats its own schema's `stepId` and `assessment` descriptions.
- loadPR's "Then call getDiff… then startTour" repeats its `next:` line ([format.ts:123](../src/core/format.ts)). startTour's closing loop rule repeats [startTour.ts:19](../src/tools/startTour.ts) and awaitHuman.
- The caps are settings (`scriptedreview.limits.*`, read by `getLimits`, [common.ts:27](../src/tools/common.ts)), but [playbook.ts:10](../src/core/playbook.ts) and [:27](../src/core/playbook.ts) hard-code "20 steps, 10 issues, 3 questions". With `maxIssues: 5` the model is told 10, then rejected ([tourValidate.ts:224](../src/core/tourValidate.ts)).

#### Change

1. **package.json**: replace four `modelDescription` strings. Leave getDiff and editTour as they are.
   - loadPR: "Load a pull request (GitHub), merge request (GitLab) or any two git refs from the current workspace repository WITHOUT touching the working tree. Returns PR title/body, commits and a compact changed-file list (status, +/-, binary). Call this first."
   - startTour: "Start the guided walk the human follows in the editor. 'setting' (domain, existingDesign, designChange; short) becomes the overview step. Then sections (acts) of steps (scenes), ordered by data flow and concern, not file order. Kinds: 'context' (explains code, <=60 words), 'issue' (severity, confidence, category, why; add evidence file:line and a 'verify' hint), 'question' (only the human knows; question.text + up to 4 options), 'skim' (one step listing mechanical or generated 'files'). Anchor to exact lines from scriptedreview_getDiff (side 'head' default, 'base' for deleted code). Default caps (ERRORS name the configured ones): <=20 steps, <=10 issues, <=3 questions, body <=100 words, title <=12 words. Low-confidence minor/nit issues are rejected: drop them or ask. Skip what linters catch. On ERRORS fix all and call again."
   - reply: "Post a short markdown reply (<=120 words; cite file:line) in an editor thread, to answer a 'question', 'note' or 'check' event from scriptedreview_awaitHuman. A reply to a 'gh:' thread is only a DRAFT that the reviewer edits and posts; you cannot post to GitHub."
   - awaitHuman: "Wait for the human's next event in the tour. Returns it with the verdict changes since the last call (accepted, modified, rejected+reason, skipped). Adapt the remaining tour with scriptedreview_editTour: e.g. two 'nit' rejections => withdraw the remaining nits; 'already-handled' => re-check similar steps; never re-argue a rejected item. Every result ends with a 'next:' line that says what to do for its events (question, answer, note, check, thread, sectionDone, tourDone, cancelled, timeout): always follow it. waitSeconds=0 returns the current state at once."
2. **src/core/playbook.ts**: add `limits?: Limits` to the args, and `const L = args.limits ?? DEFAULT_LIMITS`. Line 9: `at most ${Math.min(10, L.maxSteps)} steps`. Line 10: `up to ${L.maxSteps} steps`. Line 27: the caps from `L` (steps, issues, questions, body words).
3. **src/ui/openPr.ts:312**: pass `limits: getLimits()`, imported from `../tools/common`.
4. **test/unit/toolSchemas.test.ts**: a budget test. The sum of `modelDescription.length + JSON.stringify(inputSchema).length` over all tools is ≤ 6,600. awaitHuman's text contains `next:`, and reply's contains `DRAFT`.
5. **test/unit/playbook.test.ts**: by default the prompt contains "20 steps, 10 issues, 3 questions". With `maxIssues: 5` it contains "5 issues", not "10 issues".

#### Behaviour after

- The same rules in fewer words. Per-event instructions still arrive, unchanged, in `next:` lines.
- With default settings the playbook text is byte-identical to today's. With custom caps it states them.
- No schema, result, tool name or validator change.

#### Tests and checks

- `npm run typecheck`, `npm test`, `npm run build`.
- Existing guards still apply: the 1,024-char cap, schema portability, and the analyzer-wording regex (v14spec.package.test.ts:81). The new strings pass that regex.
- Manual (real model): one walk in agent mode. The model loops on awaitHuman, answers a question and a note, withdraws the nits after two nit rejections, drafts on a `gh:` thread, and stops at tourDone. With `scriptedreview.limits.maxIssues: 3`, the first `startTour` passes.

#### Risks and rollback

- A model that ignores `next:` lines loses the per-event hints (arch42 §11, "the model ignores the loop protocol"). awaitHuman still names every event and says "always follow it", and events are never lost.
- ui now imports from tools. If that layering is unwanted, read `scriptedreview.limits` in openPr.ts directly.
- Rollback: revert the four strings. The playbook change can stay on its own.

#### Token effect

- −847 chars, about −210 input tokens, on every request while the tools are enabled: about 6k tokens over a 30-request review. Prompt caching lowers the price, not the context used.
- With custom caps, no failed first `startTour`. That saves one tour resend (about 2–4 KB of output) and a round trip.

### 3.2 Doc drift sweep, path guard

#### Evidence

- [traceability.md:162](traceability.md) (QR-01) says "bundle < 200 KB" and "fails if the bundle is over 200 KB". [esbuild.mjs:8](../esbuild.mjs) enforces 384 KB and [checkVsix.mjs:4](../scripts/checkVsix.mjs) 750 KB, as [requirements.md:195](requirements.md) says.
- traceability.md:53 (FR-35), :101 (FR-89) and :131 (FR-114) cite `src/ui/tree.ts` and `src/ui/reviews.ts`. Neither exists. The trees are built in [review.ts:84](../src/ui/review.ts) (`scriptedreview.review`, with the Walk group) and [inbox.ts:84](../src/ui/inbox.ts) (`scriptedreview.reviews`, `listReviews` at :173).
- [dd.md:398](dd.md) (DD-33) says `scriptedreview.hasTour` gates Close Review and Finish Review. package.json:1190 and :1377-1382 gate them with `scriptedreview.hasPr`. `hasTour` is set ([commands.ts:49](../src/ui/commands.ts), [openPr.ts:109](../src/ui/openPr.ts)), and nothing reads it.
- [requirements.md:3](requirements.md) says "Status: v1.3 draft". package.json and CHANGELOG.md are at 1.4.0.
- [README.md:336](../README.md) says "v1.3 (unreleased)". It names `requirements.md`, `dd.md` and `arch42.md` as if they were at the root, but they are in `docs/`, and the root requirements.md is deleted in the working tree.
- [README.md:279](../README.md) names a "ScriptedReview Changes" view. package.json contributes only `scriptedreview.review` and `scriptedreview.reviews`, and the changed files are the Files group of the Review view ([review.ts:308](../src/ui/review.ts)).
- A scan of every `src/`, `test/` and `scripts/` path in the docs finds only those two missing files. arch42.md:227 (`src/auth/session.ts`) is a sample inside a code fence.
- Not drift: arch42.md:3 cites `requirements.md` as a sibling file, which resolves.
- QR-19's stale "not covered" is left to 3.3, which rewrites that row.

#### Change

1. **docs/traceability.md**
   - :162 → `| QR-01 | Lightweight: no runtime deps, bundle < 384 KB (DD-53), .vsix < 750 KB, lazy activation | esbuild.mjs (size gate), scripts/checkVsix.mjs, package.json (activationEvents) | npm run build fails over 384 KB; npm run package fails over 750 KB; activation timing: manual | partial |` (keep the backticks).
   - :53 `src/ui/tree.ts` → `src/ui/review.ts` (Walk group).
   - :101 `src/ui/reviews.ts` → `src/ui/inbox.ts`.
   - :131 → `src/ui/review.ts`, `src/ui/inbox.ts`, `package.json` (views, `when` clauses).
2. **docs/dd.md:398**: replace the `hasTour` sentence with "`scriptedreview.hasPr` (a PR is open, with or without a tour, stale or not) gates Close Review and Finish Review, so a stale tour can always be closed."
3. **docs/requirements.md:3**: "Status: v1.4 draft (static analysis: the team's analyzers and CI results on the changed lines) · 2026-11-22. Previous baselines: v1.3 (review manager: inbox, GitHub conversation, archive), v1.2 (…), v1.1 (…), v1.0."
4. **README.md:336**: "v1.4.0. See `CHANGELOG.md`." Change the three names to `docs/requirements.md`, `docs/dd.md` and `docs/arch42.md`. **README.md:279**: "Views: **Review** (the walk, the changed files under **Files** with reviewed files marked, static analysis and the GitHub conversation) and **Reviews** (saved reviews)."
5. **New test/unit/docsPaths.test.ts** (~20 lines):

```ts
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
```

The list is explicit, so this file (which cites removed paths on purpose) is not scanned.

#### Behaviour after

- No runtime change.
- A doc that cites a moved or deleted file fails `npm test`, and the failure names the file and line.

#### Tests and checks

- Add the test first and run `npm test`. It should fail with exactly the four tree.ts and reviews.ts hits. Apply the edits, and it passes.
- `rg -n "200 KB|v1\.3 draft|hasTour" docs README.md`: no stale hits remain. The history parts of requirements.md §9 keep theirs.

#### Risks and rollback

- An example path outside a fence would fail the test. The fix is to fence it.
- Rollback: delete the test file. The doc edits are plain text.
- Follow-up (out of scope): delete the two dead `setContext('scriptedreview.hasTour', …)` lines.

#### Token effect

- None on the model.
- Agents that read traceability.md (as in this review) stop chasing missing files.

### 3.3 reply adapter fix and tests

#### Evidence

- FR-126 ([requirements.md:186](requirements.md)): "Ask Copilot on a finding sends it to the agent, which answers in the finding's thread." A PR can be reviewed without a walk.
- `Session.ask` queues a question for a finding with no tour ([session.ts:368-376](../src/core/session.ts)). [sessionAnalysis.test.ts:18-23](../test/unit/sessionAnalysis.test.ts) sets up only a PR and findings, and `ask` then `reply('sa:1')` succeed at :65-71.
- The `next:` line says "answer each question with scriptedreview_reply{stepId, body}" ([format.ts:250](../src/core/format.ts)).
- [reply.ts:20](../src/tools/reply.ts) returns `NO_TOUR` when there is no tour and no notes, before `session.reply`, which handles `sa:` ids ([session.ts:517](../src/core/session.ts)). Without a walk, the model gets "ERROR: no tour is running. FIX: call scriptedreview_startTour first." The answer is lost, and the model is pushed to start a tour nobody asked for.
- [reply.ts:25](../src/tools/reply.ts): the unknown-id hint lists steps and notes, never findings.
- No test imports `src/tools/*`. traceability.md:29 (FR-14) says "partial: the tool adapter is not tested", and :177 (QR-19) says "not covered".

#### Change

1. **src/tools/reply.ts**
   - :20 → `if (!tour && deps.session.notes.length === 0 && deps.session.findings.length === 0) return NO_TOUR;`
   - :25 → add `...deps.session.findings.filter((f) => !f.gone).slice(0, 5).map((f) => f.id)` to `ids`, and say "unknown step, note or finding".
2. **package.json**: change reply's `stepId` description to "A step id, a note id such as 'n1', a finding id such as 'sa:3', or a GitHub thread id such as 'gh:PRRT_abc'." That adds 28 chars, still inside the 3.1 budget.
3. **New test/unit/replyTool.test.ts** (~70 lines). It starts with `vi.mock('vscode', () => ({ workspace: { getConfiguration: () => ({ get: () => undefined }) } }))`, because `common.ts` imports `vscode`. It calls `handler({ session: s } as unknown as Deps, input, {} as Token)` on a real `Session`, using `fakePr`, `tourInput`, `section` and `issue` from `helpers/fixtures`. Cases:
   - `gh:T1` with no PR → equals `NO_PR`.
   - `gh:T1` with a PR and an empty body → matches `/^ERROR: .* FIX: /`, and `s.drafts` is empty.
   - `gh:T1` with a PR and no tour, with an assessment that has extra spaces → "OK: draft created". `s.drafts[0]` holds the trimmed body and assessment. The text never says "posted" (QR-19).
   - A step id with no tour, no notes and no findings → `NO_TOUR`.
   - **Regression:** `sa:1` with a PR and findings but no tour → "OK: reply posted on sa:1", and the finding's thread ends with an `llm` message.
   - A tour and `x9` → an ERROR that lists the tour's step ids.
   - A tour and `tour.steps[1].id` → OK, and the step thread gains an `llm` message.
   - `null` input → an ERROR string, not a throw.
4. **docs/traceability.md** (FR-14, FR-126 and QR-19 rows): cite replyTool.test.ts and sessionV13.test.ts:99 ("reply on gh: creates a draft…"). Status: covered.

#### Behaviour after

- Ask Copilot on a finding, in a review without a walk, gets its answer in the finding's thread.
- The unknown-id error lists finding ids.
- All other branches behave as before, and the tests now pin them.

#### Tests and checks

- `npm run typecheck`, `npm test`. The regression case fails before step 1 and passes after it.
- Manual: open a PR without a walk, run an analyzer, use Ask Copilot on a finding, and Send to Copilot. The reply shows up in that thread.

#### Risks and rollback

- I could not run vitest here (no Node on this shell's PATH). If Vitest 4 will not apply a factory mock to the uninstalled `vscode` module, add `resolve.alias: { vscode: 'test/unit/stubs/vscode.ts' }` to vitest.config.mjs, with a 3-line stub. That is one more file.
- Rollback: revert the two reply.ts lines. The tests for the other branches stay valid.

#### Token effect

- In walk-less reviews this saves a wasted error round trip, and possibly an unrequested loadPR, getDiff and startTour chain (several KB).
- The `stepId` wording costs 28 chars per request.

### 3.4 Blind-spot marks

#### Evidence

- Walks leave files out by design. The agent calls getDiff "only for the files that matter" ([playbook.ts:18](../src/core/playbook.ts)), and quick mode has no context steps (:9).
- Nothing records what the agent read ([getDiff.ts:6-22](../src/tools/getDiff.ts)).
- For a file with no issue or question step, `reviewed()` is `undefined` ([review.ts:133-137](../src/ui/review.ts)). The tooltip then says "no findings" (:327), whether Copilot read the file or never opened it.
- The overview lists only the files that have steps ([render.ts:216-235](../src/core/render.ts)).
- The walk is saved whole ([session.ts:829](../src/core/session.ts), `toJSON` :886), and the record check reads only sections and steps ([record.ts:26-28](../src/core/record.ts)). So an optional `Tour` field needs no new record version.

#### Change

1. **src/core/types.ts**: add `readFiles?: string[]` (the paths the agent read with getDiff; absent in older walks) to `Tour` (:176-186).
2. **src/core/session.ts**
   - Add a `readSet`, cleared in `resetRecord()` (:139).
   - `noteRead(file)` adds the file to `readSet`. If the walk has `readFiles` and the file is not in it, it appends the file and emits `{ kind: 'step', stepId: 'overview' }`.
   - `startTour` (:173) copies `readSet` into `readFiles`. `loadRecord` and `restore` rebuild `readSet` from it.
3. **src/tools/getDiff.ts**: call `deps.session.noteRead(file)` after `getFileDiff` succeeds (:17).
4. **src/core/render.ts**: add a pure `coverageOf`. In `overviewMarkdown`, after Skim (:235), add a "## Not in this walk" section, shown when any file is `unread` or `unknown`.

```ts
export type Coverage = 'walk' | 'read' | 'unread' | 'unknown';
export function coverageOf(files: readonly ChangedFile[], tour: Tour): Map<string, Coverage> {
  const walk = new Set(tour.steps.filter((s) => s.verdict !== 'withdrawn')
    .flatMap((s) => [...(s.anchor ? [s.anchor.file] : []), ...(s.files ?? [])]));
  const read = tour.readFiles && new Set(tour.readFiles);
  const has = (set: Set<string>, f: ChangedFile) => set.has(f.path) || (!!f.oldPath && set.has(f.oldPath));
  return new Map(files.map((f): [string, Coverage] =>
    [f.path, has(walk, f) ? 'walk' : !read ? 'unknown' : has(read, f) ? 'read' : 'unread']));
}
```

   The section text: "Copilot did not read the diff of 3 of 12 changed files (140 of 610 changed lines). They are marked ○ under **Files**. Copilot read 4 more and raised nothing." Then come up to 20 lines of `` - `path` +a −d ``, then "and N more". In older walks the text starts "No step covers…".
5. **src/ui/review.ts** (only while a walk is open):
   - Files group (:313): `2 reviewed · 3 not read by Copilot` (older walks: `not in the walk`).
   - File tooltip (:327): "no findings" becomes "in the walk, no findings", "Copilot read it, no step", "Copilot did not read its diff" or "not in the walk".
   - `updateDecorations` (:163-170): a `○` badge in `scriptedreview.attentionForeground` for `unread` and `unknown` files.
6. **New test/unit/coverage.test.ts** (~55 lines), and one README bullet under "How commented lines are marked".

#### Behaviour after

- A quick walk of a 12-file PR opens with "Not in this walk", listing, say, a migration and a config file. One click on a ○ row under Files opens its diff.
- If Copilot later reads a file to answer a question, its ○ goes away.
- Files in a skim step, or anchored by any step (context steps included), count as walked. Withdrawn steps do not count.
- The marks survive reopening. Reviews without a walk are unchanged.
- No view, setting, command, notification or prompt is added.

#### Usability, visibility, simplicity

- **Usability:** "what did it skip?" is answered without asking Copilot, one click from the diff.
- **Visibility:** blind spots show where the reviewer already looks: the overview and Files.
- **Simplicity:** built from data ScriptedReview already has, with nothing to tick or configure.
- **Not elsewhere:** AI review tools show what the AI found, not what it never read, so a clean walk passes for a clean PR. The "Viewed" checkbox in GitHub Pull Requests tracks the human, by hand. This tracks the AI, automatically.

#### Tests and checks

- coverage.test.ts:
  - `coverageOf`: anchored, skim and renamed (`oldPath`) files are `walk`, and a withdrawn step's file is not. The rest are `read` or `unread`, or `unknown` without `readFiles`.
  - `overviewMarkdown`: lists the unread files with counts, has no section when every file is walked or read, and adds "and N more" past 20.
  - Session: a read before `startTour` lands in `readFiles`. A later read is appended once, with one change event. `setPr` to another head clears the reads, and a restored walk without `readFiles` stays `unknown`.
- The existing overview tests pass, because `fakePr` has no files. Run `npm run typecheck`, `npm test` and `npm run build`.
- Manual: on a quick walk of a PR with five or more files, ask about an unread file. Its ○ goes away after Copilot's getDiff.

#### Risks and rollback

- One page of getDiff counts as read. Follow-up: record the cursor.
- An agent that reads the diff another way, such as a terminal `git diff`, shows as not read. getDiff is ScriptedReview's only route to the pinned SHAs.
- Rollback: revert render.ts and review.ts. Older versions keep the stored field and ignore it.

#### Token effect

- None: no tool text, schema or result changes. Fewer "did you look at X?" turns.

### 3.5 One Next for everything

#### Evidence

- Open work sits in four places: walk steps ([review.ts:274](../src/ui/review.ts)), pending analyzer findings (:350), new GitHub replies (:413) and Copilot drafts in threads.
- The status bar knows only the walk. It hides without one ([statusBar.ts:31](../src/ui/statusBar.ts)), so a review without a walk has no Next. Its count, `openCount`, covers walk steps only ([session.ts:451-454](../src/core/session.ts)), so it says "all judged" while findings wait.
- `scriptedreview.next` returns at once without a walk ([commands.ts:211](../src/ui/commands.ts)). After the last step it offers Finish Review (:164-174), even with findings pending and replies unread.
- The data is in memory: `session.findings`, `session.drafts` (bare thread ids, [session.ts:582](../src/core/session.ts)) and `conversation.groups()` with `isNew` ([conversation.ts:131-142](../src/ui/conversation.ts)). Its `onDidChange` fires when replies load or are seen (:253). `scriptedreview.openFinding` (commands.ts:559) and `scriptedreview.openThread` (conversation.ts:500) each open one item.

#### Change

1. **New src/core/queue.ts** (pure, ~20 lines): `needsYou(tour, currentStepId, findings, threadIds): Need[]`, with `Need = { kind: 'step' | 'finding' | 'thread'; id: string }`. The order is:
   1. open walk steps (the `openCount` rule) after the current step, then the earlier ones;
   2. pending findings that are not `gone`, by file and line;
   3. the thread ids, without duplicates.

2. **src/ui/statusBar.ts**: take the `GitHubThreads` and subscribe to its `onDidChange`. `needs()` passes the draft thread ids, then the `isNew` ids of `groups().open` and `.outdated`.
   - With a live walk, the position reads `3/6 · 4 open`, or `all done`.
   - With no walk, or a stale one, while something waits: no Previous, only `$(checklist) 4 open` and `Next →`. Otherwise all hide, as today.
   - Tooltip: "1 walk step · 2 analyzer findings · 1 GitHub thread. Next opens them in this order."
3. **src/ui/index.ts**: build the status bar after `GitHubThreads` (move :44 to after :51). Add `status` to `UiParts` and `parts` (:24-28, :79).
4. **src/ui/commands.ts**: add `status` to `Parts` (:23-27).
   - `openNext(q)` opens the item after the one Next opened last, or the first if that one is done. Steps open with `walker.openStep`, findings with `scriptedreview.openFinding` and threads with `scriptedreview.openThread`.
   - `scriptedreview.next` (:211): with no walk, or a stale one, call `openNext(status.needs())` instead of returning.
   - `atEnd` (:164): when no walk step is open but findings or threads wait, call `openNext` on them instead of showing the message.
5. **New test/unit/queue.test.ts** (~45 lines). At **README.md:42** the example becomes `3/6 · 4 open`, with one sentence on what the count includes.

Alt+] stays walk-only.

#### Behaviour after

- A review without a walk, with three pending ruff findings and one new reply, shows `$(checklist) 4 open  Next →`. Next opens each finding at its line, with its thread expanded, then the reply. At 0 the items hide.
- In a walk, Next is unchanged until the last step. Then, if no walk step is open, it moves on to findings and threads. The Finish Review message comes when nothing is left.
- Next without a verdict moves on, and the item stays counted.
- There is no Copilot call, and no new command, view, setting, key or notification.

#### Usability, visibility, simplicity

- **Usability:** one button finishes the review, whoever raised the work: Copilot, the team's analyzers or teammates on GitHub.
- **Visibility:** one always-visible number for what still needs a decision. Unlike today's "all judged", "all done" is true.
- **Simplicity:** one concept, Next, instead of scanning four groups.
- **Not elsewhere:** VS Code's "Go to Next Comment Thread" visits every thread in one file, judged or not. GitHub Pull Requests has no queue of undecided items. Here the human drives, Copilot is one input of three, and the queue works with no LLM at all.

#### Tests and checks

- queue.test.ts, on a real `Session`:
  - Open steps after the current one come first, then the earlier ones, leaving out context, judged, answered and withdrawn steps.
  - Then pending findings by file and line, without judged or `gone` ones.
  - A thread with a draft and a new reply appears once. With no walk, only findings and threads appear. With nothing open, the result is `[]`.
- Run `npm run typecheck`, `npm test` and `npm run build`.
- Manual (the status bar has no unit tests): without a walk, Next cycles the pending findings, the count drops with each verdict, and the items hide at 0. At the last walk step, Next opens the first pending finding. A new GitHub reply adds one, and opening it removes it.

#### Risks and rollback

- In a walk, "4 open" now counts more than steps. The tooltip names the parts, and the Walk group keeps its walk-only count.
- A thread that is not on a line opens as a page and may stay new until seen (DD-37). Next still moves past it.
- The open-step rule repeats `isOpen` ([format.ts:316](../src/core/format.ts)) and `openCount`. Follow-up: one shared helper.
- Rollback: revert commands.ts and statusBar.ts.

#### Token effect

- None: Copilot is not called, and no tool text changes. A review without a walk can be finished without opening Copilot Chat.
