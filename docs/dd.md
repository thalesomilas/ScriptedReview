# ScriptedReview — Design Decisions

Format: context → decision → rationale → consequences. Status: accepted (2026-11-21; v1.3 entries DD-34 … DD-44 and v1.4 entries DD-45 … DD-54 on 2026-11-22) unless noted.

## DD-00 Inputs to the design discussion

The design came from a three-way discussion:

- **Research (Haiku):** a literature and market scan.
- **Dev A (Sonnet):** focused on VS Code API feasibility.
- **Dev B (Sonnet):** focused on reviewer and LLM UX.

Key evidence from the research:

| Finding | Source | Design impact |
|---|---|---|
| High-AI teams: +98% PRs/dev, +154% PR size, +91% review time (correlational) | faros.ai/blog/ai-productivity-paradox-report-2025 | Review is the bottleneck; optimise human time per finding |
| AI review comments: 36% accepted, 56% rejected. Of the rejected ones, 43% were false positives and 42% were misaligned with team practice | CodeRabbit empirical study (preprint, alphaxiv 2607.03316) | Precision over recall: caps, confidence, rejection reasons fed back |
| Files shown earlier get more review comments. Only 10% of developers think alphabetical order is optimal; 66% want dependency-aware order | arXiv 2208.04259, 2609.04207 | The LLM orders the walk by data flow and concern |
| Reviewers prefer proactive review plus on-demand Q&A. Context switching is the top pain point | arXiv 2505.16339 (WirelessCar, ESEM 2025) | Ask and answer in the same comment thread |
| No tool combines an LLM-ordered walk, inline anchoring, human verdicts, and a feedback loop | gap analysis (CodeRabbit, Copilot review, Graphite, BugBot, CodeTour) | This is the niche ScriptedReview fills |

Claims the research could not verify (DORA PR-size specifics, vendor precision numbers) are not used as design drivers.

---

## DD-01 Integration surface: VS Code Language Model Tools

- **Context:** The user already reviews with Copilot. The tools must be callable by the LLM in agent mode.
- **Decision:** Use `vscode.lm.registerTool` with `contributes.languageModelTools`. No chat participant. No MCP in v1.
- **Rationale:**
  - It works with whatever model the user picked, Claude included.
  - It needs no extra process.
  - A chat participant would fight agent mode, and it adds surface area.
- **Consequences:** Claude Code CLI and other agents cannot drive v1. To keep MCP cheap later (FR-63), all logic lives in `src/core/*` as plain async functions, and `src/tools/*` are thin adapters.

## DD-02 Six tools, coarse-grained

- **Decision:** `loadPR`, `getDiff`, `startTour`, `editTour`, `reply`, `awaitHuman`.
- **Rationale:**
  - Fewer tools mean less prompt overhead and less confusion for the model.
  - `getState` is folded into `awaitHuman{waitSeconds:0}`.
  - Export is a user command, not a tool, because the summary must reflect human verdicts deterministically.
- **Rejected:** a separate `readFile` tool. Agent mode already reads files from the workspace, and `getDiff` covers the PR content.

## DD-03 Human-in-the-loop: long-poll plus fallback, not a blocking-only or async-only design

- **Context:**
  - Dev A recommended async: the tour returns immediately and the LLM polls later.
  - Dev B argued that verdicts are only useful if they flow back mid-tour.
  - Tool calls are request/response, so the extension cannot push into chat.
- **Decision:** `scriptedreview_awaitHuman{waitSeconds}` resolves on the first *significant* event: `question` (human asked), `answer` (human answered an LLM question), `sectionDone`, `tourDone`, or `cancelled`, or when the timeout expires (default 300 s, max 1800 s).
  - Verdicts accumulate and are returned as a delta with each resolution.
  - The playbook tells the agent to loop: `startTour → awaitHuman → (reply | editTour) → awaitHuman …` until `tourDone`.
  - **Fallback:** if the agent turn has ended (timeout, user stopped it), the side view shows **Send to Copilot**. It opens chat in agent mode with a prefilled "call scriptedreview_awaitHuman" prompt (DD-11).
- **Rationale:**
  - This gives the smooth "walk with me" feel, because the LLM answers questions within seconds and in the same thread.
  - It does not depend on the agent loop staying alive.
  - Tool-call round trips within a single agent turn are cheap.
- **Risk (verify):** Copilot may impose a tool-execution timeout. We could not confirm whether one exists, so the loop is built to be safe either way:
  - **No lost events:** a wait that is cancelled (Stop button, client timeout) or superseded by a newer call never consumes queued events. Events stay queued for the next `awaitHuman` call. A timeout still reports the verdict changes made so far.
  - **"next:" line:** every result ends with an explicit `next:` instruction. On a timeout it says "call again".
  - **Idle cap:** results carry `idleSeconds` since the last human action. After `scriptedreview.maxIdleMinutes` (default 15) of inactivity, a timeout tells the agent to stop polling and end its turn. This avoids burning the agent's request budget while the human is away. **Send to Copilot** resumes.
  - **Schema portability:** tool schemas must work with every agent-mode model. No `$ref`/`definitions`/`oneOf`, every array declares `items`, and descriptions stay ≤ 1024 chars (the OpenAI function limit). `test/unit/toolSchemas.test.ts` enforces this.

## DD-04 Diff rendering: read-only virtual documents pinned to SHAs

- **Decision:** Both sides of the diff are `scriptedreview-git:` URIs, for example `scriptedreview-git:/src/a.ts?sha=<sha>&repo=<idx>`, served by a `TextDocumentContentProvider` that runs `git show <sha>:<path>`. The diff is opened with the `vscode.diff` command. The real file extension is kept in the path, so syntax highlighting works.
- **Rationale:**
  - The working tree is never touched (FR-05).
  - Line numbers are stable for the whole tour.
  - Head and base behave the same.
  - The GitHub PR extension uses the same pattern (`review:` scheme).
- **Consequences:**
  - There is no IntelliSense or diagnostics on the head side. "Open working-tree file" (FR-39) addresses that.
  - Changed lines are highlighted with decorations on these documents (DD-22).
  - Added files use an empty left document. Deleted files use an empty right document.

## DD-05 Findings rendered with the native Comments API

- **Decision:** One `CommentController` (`scriptedreview`). Each anchored step becomes a `CommentThread` on the step's side URI and range.
  - The current step's thread is `Expanded`; all others are `Collapsed`.
  - Thread `contextValue` encodes `kind` and `verdict`. Verdict buttons are contributed to `comments/commentThread/title` with `when: commentController == scriptedreview && commentThread =~ /issue/`.
  - The reply box (`commentThread/context`) is used for **Ask** and for free-text answers to questions.
  - Comment bodies are `MarkdownString` with `isTrusted` limited to our `scriptedreview.openLocation` command, for evidence links.
- **Rationale:** This is native look and theming, and it is the GitHub PR UX that reviewers already know. There is no webview and no CSP or state-sync burden.
- **Also:** A `TextEditorDecorationType` highlights the anchor range (whole lines, subtle background, overview-ruler mark).

## DD-06 Side view: TreeView, not webview

- **Decision:**
  - A TreeView `scriptedreview.tour` in its own activity-bar container.
  - Sections are parents and steps are children. Each step gets a `ThemeIcon` per verdict (`check`, `close`, `question`, `circle-outline`, `comment-discussion`, `eye-closed` for withdrawn) and a description of `file:line`.
  - The `TreeView.message` shows progress and waiting state.
  - A status bar item shows `$(checklist) 3/12`.
- **Rationale:** It is light and keyboard-navigable, and it themes for free.

## DD-07 Tour authored by the LLM, enforced by a strict validator

- **Decision:** `startTour` and `editTour` validate against a schema plus semantic rules (caps, anchors, kind-specific fields). On any error, nothing is rendered, and the tool returns all errors in an instructive form, for example: `steps[4].body: 143 words, max 100 — move detail into 'evidence' or split`.
- **Rationale:**
  - Noise is the main failure of AI review (DD-00).
  - Errors that say how to fix the problem make the model correct itself in one retry.
  - Silent truncation hides problems.
- **Caps:** configurable via settings (`scriptedreview.limits.*`). The defaults are in requirements FR-22.

## DD-08 Step model

- **Kinds:** `overview | context | issue | question | skim`. There is no "praise" kind, because research and Dev B both flag it as noise.
- **Issue fields:**
  - `severity` (blocker/major/minor/nit), `confidence` (high/medium/low), `category` (exactly one), `why` (one sentence of consequence).
  - Optional `evidence[]` (file:line + note), `verify`, and `suggestion` (replacement code for the anchor range).
  - The rule `(minor|nit) && low` is rejected.
- **Question:** `question.text` plus 0–4 `options`. Free text is always allowed.
- **Anchor:** `{file, line, endLine?, side: 'head'|'base'}`. The default side is `head`, and `base` is used for deleted code. `overview` has no anchor. `skim` lists `files[]`.

## DD-09 Verdicts (revised in v1.1, see DD-17)

- **Decision:** `accepted | modified | rejected | skipped | pending` (the default), plus `withdrawn`, set by the LLM. Reject has an optional reason: `false-positive | already-handled | out-of-scope | nit | disagree`. These are chosen from a QuickPick, are one click, and can be skipped with Esc.
- **Rationale:** The reasons match the research rejection taxonomy and give the LLM an actionable signal ("2× nit → drop nits").
- **Keys** (active while `scriptedreview.active`): `Alt+]` next, `Alt+[` previous, `Alt+A` accept, `Alt+R` reject, `Alt+M` modify, `Alt+S` skip, `Alt+Q` ask, `Alt+N` add a comment. Since v1.2 these are accelerators only; each action also has a visible button (DD-24).

## DD-10 PR acquisition: git-first, host-aware refspecs

- **Decision:** Use the git CLI via `execFile`. The core input is `{base?, head}` refs. A PR number or URL is sugar that maps to:
  - GitHub: `+refs/pull/N/head:refs/scriptedreview/pr/N`
  - GitLab: `+refs/merge-requests/N/head:refs/scriptedreview/mr/N`

  The host is detected from the URL or the remote URL (`github.com` / `gitlab`), with a setting override `scriptedreview.host`. The base comes from the remote HEAD (`refs/remotes/<remote>/HEAD`), else main/master. The diff base is `merge-base(base, head)`.
- **Metadata (FR-06, should):**
  - GitHub REST `GET /repos/{o}/{r}/pulls/{n}`, using `vscode.authentication.getSession('github', ['repo'], {silent:true})`, falling back to an anonymous request.
  - GitLab REST `GET /projects/:id/merge_requests/:iid` with a token from SecretStorage, if one is set.
  - Uses plain `fetch`, no SDKs. Any failure falls back to commit subjects.
- **Rejected:** the built-in `vscode.git` API, because it is thin and less predictable than the CLI. Checking out or using a worktree, because it mutates user state.

## DD-11 Entry point and playbook

- **Decision:**
  - The command `ScriptedReview: Review a PR…` opens chat with `workbench.action.chat.open` and `{query, mode:'agent'}`, using a prompt built from a template (`src/core/playbook.ts`).
  - The same rules are summarised in each tool's `modelDescription`, so an agent that calls the tools directly still gets them.
- **Playbook rules:**
  - State intent first.
  - Read callers before claiming a bug.
  - Order by data flow and group by concern.
  - Stay within the caps, and rank and drop the weakest findings.
  - Give every issue a consequence, a confidence, and how to verify it.
  - Don't flag things a linter would catch.
  - Turn uncertainty into a question.
  - Collapse mechanical changes into a skim step.
  - Loop with awaitHuman and adapt to rejections.
  - Don't re-argue rejected items.

## DD-12 State and persistence

- **Decision:** A single in-memory `Session` (one active tour per window) with an event emitter.
  - It is persisted to `context.workspaceState` (JSON, small) on each change, debounced. This is what survives a window reload.
  - It is also written as a **review record** (DD-18) to the extension's storage folder, so the review survives and can be replayed.
  - It is restored on activation. If the SHAs are missing, the tour is marked stale.
  - No files are written into the repo. Export goes to an untitled document.
- **Rationale:** No repo pollution (Dev A), and the tour survives reloads.
- **Revised in v1.2 (DD-27):** at the reviewer's request, review records and reports are written to the repository's `.pr` folder instead of the extension storage. The window state stays in `workspaceState`.

## DD-13 Line numbers in getDiff

- **Decision:** Diff lines are rendered as `<base#>|<head#>|<op> <text>`, for example `  12|  14|+ foo()`, with blanks for the missing side. Hunks are paged at about 400 lines with `nextCursor`.
- **Rationale:** The LLM anchors steps to exact head lines without counting, which removes the main source of off-by-N anchors.

## DD-14 Build and test

- **Build and runtime:** TypeScript with strict mode, built by esbuild into a single CJS bundle, `dist/extension.js`. `vscode` is external. There are no runtime dependencies.
- **Unit tests:** vitest runs over `src/core/**`, which never imports `vscode`.
- **Git tests:** git-layer tests create temporary repos with the real git CLI.
- **Integration smoke test:** `@vscode/test-electron` against the cached VS Code 1.147. It checks activation, tool registration, and that a tour opens the diff and creates threads.
- **Toolchain:** a portable Node in `.tools/`. Scripts are run via `scripts/env.ps1`.

## DD-16 Feasibility and necessity of the v1.1 requests

Each request was checked for three things: is it necessary for the review to work, is it feasible with stable VS Code APIs, and does it complicate the LLM's job.

| Request | Necessary? | Feasible? | LLM complexity | Decision |
|---|---|---|---|---|
| Scenario opens with domain, existing design, design change | Yes: the reviewer needs context before judging | Yes (a structured field) | Low: three fixed fields | Keep as `setting` in the tour (DD-16a) |
| LLM explains code again on visible comments | Yes | Yes (`context` steps already exist) | None | Make them anchored and first-class (FR-26) |
| Accept, reject, modify, skip per comment | Yes | Yes (Comments API buttons, in-place editor) | Low: same tour, new verdict names | DD-17 |
| Record and replay the review, change answers, save | Yes | Yes (JSON in storage, pinned SHAs) | None | DD-18 |
| Submit as a review for the PR | Yes | Yes for GitHub (REST with `repo` scope); GitLab position API cannot be verified here | None (human action) | DD-21, GitHub only |
| Ask Copilot to check verdicts and modifications | Yes | Yes (one event) | Low: one more event type | DD-20 |
| Reviewer's own comments on the PR | Yes | Command: yes. Gutter "+" routing: unverified | None | DD-19; gutter as a manual check |
| Changes easy to recognise | Yes | Yes (decorations, a tree) | None | DD-22 |

**DD-16a.** The setting is the tour's overview step, not a new step kind. A new kind would mean a second contract and a second order rule for the LLM. Three named fields keep the shape simple, and the validator can check them.

**Dropped:** a separate scenario file, an LLM-generated replay, and a webview. See requirements §9.

## DD-17 Verdicts: accept, modify, reject, skip

- **Decision:** `accepted | modified | rejected | skipped | pending | withdrawn`.
  - **Accept:** the finding stands as written.
  - **Modify:** the reviewer edits the finding text in place (multi-line editor in the thread, Save and Cancel). Saving sets verdict `modified` and stores `editedBody`. An unchanged save is a no-op. Modified findings count as accepted for the review, with the reviewer's text.
  - **Reject:** with an optional reason (DD-09).
  - **Skip:** "not decided now". It replaces `unsure`. Skipped items stay in the export under "skipped", they are never posted to the PR, and they do not block section completion when they are answered with a skip.
- **Rationale:** The reviewer's three answers are exactly the options requested. Skip is what the reviewer uses when unsure, so it keeps the old meaning. A modified verdict is explicit, so the LLM and the export both see that the wording is the reviewer's.
- **Consequences:**
  - `accepted` and `modified` are the two positive verdicts (export, submission, `check`).
  - `FR-38` (edit then accept) is replaced by Modify. The `editedBody` field is kept.
  - Migration: no release has shipped, so `unsure` is simply renamed.

## DD-18 Review record and replay

- **Decision:** A `ReviewRecord` (`types.ts`) holds the PR snapshot (pinned SHAs and file list), the tour as authored with step ids and order, every verdict, reason, edited text, answer and thread message, the reviewer's notes, and the submission (if any).
  - **Auto-record:** each session change schedules a debounced write to `<storage>/reviews/<recordId>.json` (VS Code `storageUri`, not the repo).
  - **Replay:** "Replay Review…" loads a record with `loadRecord(rec, 'replay')`. This gives a new `recordId` with `parentId` pointing back. Steps, ids and order are the same. Verdicts are pre-filled, and the reviewer can change them. Recorded LLM replies are kept as thread messages and are not regenerated.
  - **Export record:** a copy of the JSON to a path the reviewer picks.
  - *Revised in v1.2:* records live in `.pr/<key>/` (DD-27); Replay from Start reopens the same record, with no new id and no `parentId` (DD-32); Export Review Record is replaced by Reveal in File Explorer.
- **Rationale:**
  - The scenario is already the structure the LLM authored, so the record needs no new format.
  - Replay without the LLM is deterministic (QR-09) and costs nothing.
  - Pinned SHAs make the replay exact. If they are gone, the record is shown as stale (FR-73).
- **Consequences:**
  - Records grow with the review size (a few KB for typical tours). A cap per record is not needed.
  - A replay does not re-run the agent's analysis. If the reviewer wants fresh analysis, they start a new review.

## DD-19 Reviewer notes are not steps

- **Decision:** A reviewer's own comment is a `Note` in `session.notes` with an `Anchor` and a `thread`. It is not a `Step`. Notes do not take part in section completion, verdict counts or the tour walk, and they have no verdict.
  - They are shown as native threads labelled "You" on the anchor lines.
  - The command "Add Comment" (`Alt+N`) uses the line or selection of the active PR diff editor.
  - The LLM replies with `scriptedreview_reply` using the note id. The reply is delivered to it as a `note` event.
- **Rationale:** Making notes steps would mix the reviewer's freeform comments into the scenario, which the LLM authored and which the validator caps. Keeping them apart keeps both clean. The reply path reuses the existing thread code.
- **Feasibility:** The command path always works. The gutter "+" needs a `commentingRangeProvider` and a create-thread path, and whether VS Code routes it to the extension is verified by hand (FR-43, S).

## DD-20 Check with Copilot

- **Decision:** The command "Check with Copilot" calls `session.requestCheck()`, which emits one `check` event. Its items are every judged step (accepted, modified, rejected, skipped), with the reason and the reviewer's text (`CheckItem`, text capped at 400 characters). The agent gets the event through `awaitHuman` and answers in each thread with `reply`. It may use `editTour` to change the scenario.
- **Rationale:** The reviewer wants a second opinion on their decisions without re-reading the whole review. One event carries the full state, so the LLM needs no extra tool call to see it.
- **Consequences:** A check while nothing waits follows the normal path: queued, then Send to Copilot.

## DD-21 Submitting a review to the PR (GitHub)

- **Decision:**
  - The command "Submit Review…" builds a payload with a pure function (`core/submit.ts`). It takes the record and a diff-line resolver, so it can be unit-tested.
    - Accepted and modified findings become review comments with `path`, `line`, `side` (`RIGHT` for head, `LEFT` for base) and the body. The body uses the reviewer's text for modified findings, with the severity, the category and the `why`.
    - Reviewer notes become review comments the same way.
    - Rejected, skipped and question items are not posted.
    - A line that is not in the diff cannot be anchored by GitHub, so the item goes into the review body with `file:line`.
  - The payload is sent with `POST /repos/{owner}/{repo}/pulls/{n}/reviews` (`host/github.ts`), using the GitHub session from `vscode.authentication.getSession('github', ['repo'], {createIfNone: true})`. Plain `fetch`, no SDK.
  - Before sending, a markdown preview lists exactly what is posted, and a modal confirmation asks for it. The reviewer picks the event: `COMMENT` (default), `REQUEST_CHANGES` or `APPROVE`.
  - The URL of the created review is stored in `record.submitted`. A second submit of the same record asks for confirmation.
  - The LLM has no tool to submit, and the playbook says so.
- **Rationale:** The reviewer wants to push a review, and this is the step that changes state outside the editor, so it is human-only, previewed and confirmed (QR-11). GitHub is the host whose REST API we can test with recorded responses. GitLab positions need base, start and head SHAs and cannot be verified without a server, so it is deferred (FR-63).
- **Consequences:**
  - A GitHub submission needs the `repo` scope for private repos. The token comes from VS Code, not from our settings.
  - The payload is covered by unit tests. The network call is covered by a stubbed `fetch` test, and by a manual check against a real PR.

## DD-22 Visible changes: decorations and a changed-files view

- **Decision:**
  - **Decorations:** on each `scriptedreview-git` diff document, added head lines get a green background and deleted base lines a red one. Ranges come from the parsed `FileDiff` (pure function `changedRanges`). Unchanged lines are not decorated.
  - **Changed files view:** a second TreeView, "ScriptedReview Changes", lists the PR's files with a status icon, +/- counts and a reviewed badge when every step in the file has a verdict. Clicking a file opens its diff at the first changed line.
- **Rationale:** The diff editor already shows changes, but a PR with 40 files does not show which of them matter, or which the reviewer has covered. The decorations make the change visible in the code, and the view answers "what is left" without a click.
- **Cost:** Two decoration types and one tree. The ranges are computed once per file.

## DD-23 Scope and what is verified by hand

- **Verified by unit and integration tests:** the record round trip (QR-09), the verdict model, the setting validation, check and note events, the replay path (same ids, same order, pre-filled verdicts), the GitHub payload and the submit transport with a stubbed fetch, the record store on a temporary folder, and decorations and the changed-files view.
- **Verified only by hand** (`docs/manual-test.md`): the gutter "+" for own comments, the Modify editor and buttons on a real VS Code, a real Copilot model following the scenario and the check, and a real GitHub review submission.
- **Not in v1.1:** GitLab submission (FR-63), MCP (FR-64), applying suggestions (FR-40), learning (FR-65), and a webview.

## DD-24 Visible controls; shortcuts are accelerators

- **Context:** In the first hands-on review, the only guidance for walking was a line of shortcuts (`Alt+]` next, `Alt+[` previous, …). The view-title buttons in the side bar appear only on hover, and the thread title buttons are unlabelled icons. The reviewer could not find a forward or back button.
- **Decision:** Every action has a visible, labelled control in the place where the reviewer is looking. Shortcuts stay, but they are shown only in tooltips.
  - **Thread action bar** (pure `render.actionBar(step, tour)`): a row of markdown command links with theme icons, appended to the first comment of each step thread. For an issue it shows `$(check) Accept · $(close) Reject · $(edit) Modify · $(debug-step-over) Skip`; for a question `$(reply) Answer`; and for every step `$(arrow-left) Previous · $(arrow-right) Next · $(comment-discussion) Ask Copilot · $(comment) Add my comment`. Links pass the step id as the argument, so they act on that step even when another one is current. The trusted command list (`ACTION_COMMANDS`) is exported with the function.
  - **Status bar:** three items while a review is open: `$(arrow-left)` (Previous), `$(checklist) 3/6 · 1 open` (focuses the tour view), and `Next $(arrow-right)`.
  - **Diff editor title bar** (`editor/title`, `navigation` group, `resourceScheme == scriptedreview-git`): Previous, Next, Add Comment, Finish Review. Editor title actions are always visible, unlike view-title actions.
  - **Side-bar buttons:** the view-title actions are reordered so Previous, Next and Finish come first. The first time a review opens, ScriptedReview asks once whether to set `workbench.view.alwaysShowHeaderActions` to `true` (user settings). The answer is stored in `globalState` and never asked again.
  - The overview text replaces the `Keys` line with a short "How to walk" paragraph that names the buttons.
- **Rationale:** The comment thread is where the eyes are when judging a finding. Markdown command links are the only labelled, always-visible buttons that the stable Comments API allows (thread title actions are icon-only). The status bar and editor title are visible without hover. The workbench setting is the only stable way to make view-title actions permanent, and it affects every view, so it needs consent.
- **Rejected:** a webview toolbar (second UI surface, DD-05); changing `alwaysShowHeaderActions` silently.
- **Consequences:** `isTrusted.enabledCommands` grows from one command to the action commands. All verdict and navigation commands accept a step id argument (they already do via `resolveStep`).

## DD-25 Marking commented lines apart from the diff

- **Context:** The current step was marked with a light blue background and a thin left border. On top of the green diff background, the reviewer could not tell which lines the LLM was talking about.
- **Decision:** The marks use shape and text, not only colour.
  - **Current step:** a 4 px left border in the kind's accent colour, a light tint of the same colour, an overview-ruler mark, and an `after` label on the first line: `◀ 2/6 · Context` (for issues the severity: `◀ 3/6 · Minor issue`). The label is italic and in the accent colour.
  - **Other steps in the visible editor:** a 2 px left border in their accent colour and a short label `● 4/6` in the description colour.
  - **Reviewer comments:** a 2 px left border in the note colour.
  - Accent colours are contributed theme colours: `scriptedreview.issueAccent` (orange), `scriptedreview.contextAccent` (blue), `scriptedreview.questionAccent` (purple), `scriptedreview.noteAccent` (yellow). Each has dark, light and high-contrast defaults.
  - One decoration type per kind and role is created once and reused. Decorations are applied to every visible `scriptedreview-git` editor on editor and session changes.
- **Rationale:** A border and a text label are visible on any background, including green and red diff lines, and in high contrast themes. Marking the other steps tells the reviewer where Copilot looked without opening the tree.
- **Consequences:** The old `scriptedreview.stepHighlight` colour stays as the tint of the current step.

## DD-26 Reviewer comments: drafts, edit, delete

- **Context:** The reviewer's own comments existed (DD-19), but the only visible entry was the gutter "+", which shows on hover. On a line with an LLM thread, the reply box asked Copilot instead of adding a comment. Comments could not be removed.
- **Decision:**
  - **Two comment controllers.** `scriptedreview` holds the step threads; its reply box is "Ask Copilot about this step…". `scriptedreview-notes` holds the reviewer's comments and drafts; its reply box is "Write your comment…", and it alone provides commenting ranges (gutter "+"). This gives each kind of thread its own wording and buttons.
  - **Draft threads.** "Add my comment" (thread action bar, uses the step's anchor), Add Comment (diff title bar, editor context menu, `Alt+N`, uses the selection) and the gutter "+" create an empty, expanded thread on `scriptedreview-notes` with `contextValue = 'draft'`. Its buttons are **Save Comment** (`scriptedreview.saveNote`) and **Cancel** (`scriptedreview.cancelDraft`). Saving creates a `Note` (DD-19) and replaces the draft with the note thread.
  - **Edit and delete.** The note's first comment has `contextValue = 'note'` and two title buttons, Edit (`$(edit)`) and Delete (`$(trash)`). Edit switches the comment to editing mode with Save and Cancel. Delete removes it at once and shows "Comment deleted" with **Undo**.
  - **Session:** `editNote(id, body)` changes the text and queues a new `note` event (replacing an undelivered one). `deleteNote(id)` removes the note and any undelivered `note` event for it, and returns the note for Undo. `restoreNote(note)` puts it back with the same id and queues its `note` event again.
  - Replying in a note thread asks Copilot about that comment (`ask` on the note id), as in v1.1.
- **Rationale:** Native draft threads are the GitHub-style flow reviewers know, and they allow multi-line text. Undo is gentler than a confirmation for a comment the reviewer typed seconds ago.
- **Consequences:** Notes are deleted from the record. Copilot replies to a deleted note go with it.

## DD-27 Reviews in the repository's `.pr` folder

- **Context:** The reviewer wants the review and its report in the project, under a name that identifies the PR or branch and commit. v1.1 kept records in the extension storage (DD-12, DD-18) and exported JSON under the tour title.
- **Decision:**
  - `state/reviewStore.ts` (Node `fs`, no `vscode`) saves each review to `<repo root>/<scriptedreview.reviewFolder>/<key>/`, default folder `.pr`:
    - `review.json`: the record (v3, below).
    - `review.md`: the report from `format.reportMarkdown(record)`.
  - **Key** (`reviewKey(pr)`): `pr-<n>@<head7>` for GitHub, `mr-<n>@<head7>` for GitLab, else the head ref without `refs/heads/` or `refs/scriptedreview/`, with every character outside `[A-Za-z0-9._-]` turned into `-`, at most 60 characters, then `@<head7>`. Example: `feature-improvements@280dd01`. No head ref gives `head@<head7>`.
  - **Collisions:** a folder whose `review.json` has a different `recordId` is not overwritten; the new review gets `<key>-2`, `<key>-3`, … The store remembers which folder holds which record id.
  - Writes are atomic (temp file, rename) and chained per file (as in v1.1). Both files are written on every debounced session change.
  - **Record v3** (`ReviewRecord`): `v: 3`, plus `status: 'open' | 'completed'`, `completedAt?`, `cursor?`. On disk, `pr.repoRoot` is `"."`, `files[].hunks` is omitted, and the overview step's body is empty (it is rebuilt from the setting on load). `loadReview(file, repoRoot)` restores these and accepts v2 records (status `open`).
  - **Legacy:** records under the extension storage are listed (marked "older storage"). Opening one saves it into `.pr` and then deletes the old file.
- **Rationale:** The review then lives with the code it is about, can be shared or committed by choice, and survives a reinstall of the extension. The key is readable in a file explorer and stable for a PR at a commit. Storing no absolute path keeps the file portable and free of user names in paths.
- **Consequences:** DD-12's "no files in the repo" no longer holds for reviews; the window state still lives in `workspaceState`. ScriptedReview never edits `.gitignore`, commits or pushes. "Export Review Record" is replaced by Reveal in File Explorer; "Export Review" becomes Open Report.

## DD-28 Reviews view and resume

- **Decision:**
  - A third TreeView, `scriptedreview.reviews` ("Reviews"), always visible in the ScriptedReview container. Two groups, **In progress** and **Completed**, newest first. An item shows the tour title; its description is `<branch or PR> @<head7> · judged/total`, plus `submitted` when it was posted. Icons: `pass-filled` (completed), `circle-large-outline` (in progress), with the open review marked as current.
  - **Open** (click): `loadReview` → SHA check (FR-73) → `session.loadRecord(rec, 'resume')`. Resume keeps the record id, restores verdicts, threads, notes and the cursor, and opens the step at the cursor. No events are queued and no chat is opened.
  - Context menu: Open, Replay from Start (the same record at the overview; DD-32), Open Report, Reveal in File Explorer, Delete Review. Inline: Open Report, Delete Review. Title: Search Reviews…, Refresh.
  - **Delete:** a modal confirmation that names the folders, then `deleteReview` removes them. An open review is closed first (DD-32), and its writer is cancelled.
  - A `FileSystemWatcher` on `<folder>/**/review.json` refreshes the view.
- **Rationale:** The reviewer asked to see completed reviews, remove them and come back to one where they left it. A tree in the existing container needs no new UI surface.

## DD-29 Copilot is called only when the reviewer asks

- **Decision:**
  - Opening, resuming or starting over a review never opens chat and never queues events.
  - When no agent is waiting, **Ask Copilot**, **Answer** and **Check with Copilot** queue their event and open Copilot Chat right away with `continuePrompt()` (in `core/playbook.ts`). There is no "Send to Copilot" toast in between. Verdicts and reviewer comments only queue; they never open chat.
  - The continue prompt tells a new agent that it joins a saved ScriptedReview review, that it should call `scriptedreview_awaitHuman` with `waitSeconds: 0`, and that it should read the code at the anchor before answering.
  - The `question` line in the `awaitHuman` result includes the step title, kind, anchor and the first 60 words of the finding (the reviewer's text if modified), so a cold agent can answer without another tool call.
  - The playbook asks the agent to reply to a reviewer comment only when it asks something or when the agent knows something the reviewer needs.
- **Rationale:** The reviewer wants to judge offline and call Copilot deliberately. Asking is already an explicit request, so a second confirmation adds a click and nothing else.
- **Consequences:** The tool contract gains richer `question` lines only; no new tool or event type.

## DD-30 Finishing a review

- **Context:** After judging every finding, the reviewer clicked End Tour. A modal warning said "Copilot will be told the review was cancelled", which looked like an error. It also queued a `cancelled` event although the tour was complete.
- **Decision:**
  - "End Tour" becomes **Finish Review** (`scriptedreview.finish`, icon `$(pass)`).
  - `session.finish()` returns `'completed'` or `'open'`. It queues `cancelled` only when the tour is not complete. A complete tour already queued `tourDone`.
  - **Complete:** no dialog. The record is saved with `status: 'completed'`, the session is closed (`clear()`, after the save), the threads and marks are removed, and an information message says "Review finished. Saved to .pr/<key>/" with **Open Report**. Submitting is offered earlier, in the completion message, because it needs the open session; a finished review can be reopened from Reviews and submitted from there.
  - **Open findings:** an information modal (not a warning): "2 findings are still open." Detail: "They stay open in the saved review. You can reopen it from Reviews." Buttons: **Finish Anyway** (completed, `openAtFinish` recorded), **Close for Now** (stays in progress, DD-32) and **Show Open Finding**.
  - **Completion:** the moment the tour becomes complete, the session emits `{kind: 'completed'}`, the record gets `status: 'completed'` and `completedAt`, and the UI shows "Review complete · N accepted, M rejected" with **Open Report**, **Submit Review…** (GitHub PRs only) and **Finish Review**. This replaces the v1.1 "Tour complete — Export review?" toast.
- **Rationale:** Finishing a complete review is the normal end, so it must not look like a mistake. Only an incomplete finish carries a real choice, and even then it is information, not a warning.

## DD-31 Findings from the first saved review

The record `Stock-validation-and-reporting-review.json` from the first sample review showed these problems. Each is addressed in v1.2.

| Problem in the record | Fix |
|---|---|
| The file name came from the tour title and did not say which PR or commit it was about | `.pr/<key>/` naming (DD-27) |
| `pr.repoRoot` held the absolute local path, which breaks on another machine and can contain a user name | stored as `.` (DD-27) |
| No status, completion time or position, so a reopened review could not continue where it stopped | `status`, `completedAt`, `cursor` (DD-27, DD-28) |
| `files[].hunks` appeared only for the files the agent had read, so the file list looked inconsistent | omitted from the record |
| The overview body repeated the setting word for word | overview body rebuilt from the setting |
| Context steps showed `verdict: "pending"` after they were read, so the record looked unfinished | the report counts them as read (`visited`); verdicts stay for issues and questions |
| There was no human-readable report next to the record | `review.md` (FR-95) |
| Ending the complete tour queued a `cancelled` event | `finish()` (DD-30) |

## DD-32 Review lifecycle: one review, one record, three states

- **Context:** In v1.1, End Tour removed the comment threads but left the tour loaded. The side bar still showed the review with a verdict icon, with no comments and no way to close it fully. Only "Replay Review" brought the comments back, and it did so as a new copy. Replay, export, end and the stored list were separate ideas that did not add up to one model.
- **Decision:** A review has one record and one folder. It is always in exactly one of three states:

  | State | Where it shows | How it gets there |
  |---|---|---|
  | **Open in the walkthrough** (at most one per window) | Tour view, threads, marks, status bar, and "● open" in Reviews | A new tour from Copilot, Open, or Replay from Start |
  | **In progress** (saved, closed) | Reviews → In progress | Close Review, Finish → Close for Now, or opening another review |
  | **Completed** (saved, closed) | Reviews → Completed | Finish Review (always when every item is judged; with Finish Anyway otherwise) |

  - **Leaving the walkthrough always closes it completely:** save the record, `session.clear()`, then remove threads, marks and context keys. The Tour view shows its welcome, and the window state is empty. No half-ended tour remains.
  - **Finish Review** marks the review completed (`finish('complete')`). With open findings it asks first (DD-30) and records `openAtFinish`. **Close Review** (`finish('close')`) keeps it in progress, with no dialog.
  - **Open** resumes the same record at the saved step, with every thread, verdict and comment back. **Replay from Start** opens the same record at the overview. There are no copies: a change made while replaying is saved into the same review. Opening a completed review and changing an answer keeps it completed and updates the report.
  - **Opening another review** while one is open closes the current one quietly first (saved, in progress or completed as it was).
  - **New versions** of a PR get their own folder through the key (new head commit → new key). A second Copilot review of the same PR and commit gets the `-2` suffix.
  - **Search:** "Search Reviews…" is a QuickPick over all saved reviews. It matches the title, the PR or branch, the commit, the status and the step titles. The Reviews tree keeps VS Code's type-to-filter.
  - **Delete:** the Reviews tree allows multi-select. One confirmation lists the folders, then they are removed. An open review is closed first, and its writer is cancelled so it cannot recreate the folder.
- **Rationale:** The reviewer thinks in terms of "my review of this PR": open it, leave it, finish it, find it, delete it. One record per review makes every action act on the same thing, and the report always matches the record. Copies (v1.1 replay with `parentId`) doubled the list without a clear use. The pinned commit already versions a review, because a new commit gives a new folder.
- **Consequences:** FR-72 changes. Replay is the same record from the start, and `parentId` is kept only to read v1.1 records. FR-74 (compare with parent) is dropped. `ReviewRecord` gains `openAtFinish`, and `ISession` gains `status` and `finish(mode)`.

## DD-33 Integrity hardening (v1.2 code review)

- **Context:** A code review of v1.2 found that some failures were silent or could lose work: a failed save still closed the review, deleting the open review could race with a save, one damaged `review.json` hid every review, and agent- or PR-authored text was rendered in a markdown body that trusts the action commands.
- **Decision:**
  - **Saves never fail silently.** `RecordWriter.saveNow()` reports failure. The first failed background save shows one error. Leaving the walkthrough (Finish, Close, opening another review) clears the session only after a successful save; otherwise a modal error offers **Close Anyway**.
  - **Delete waits for saves.** Deleting the open review cancels the writer, waits for the in-flight save and the store's write chain (`reviewStore.settled()`), then removes only `review.json`, `review.md` and ScriptedReview's temp files. The folder is removed only when empty, so the reviewer's own files in it survive.
  - **Damaged files are skipped, not fatal.** The record guard checks the shape deeply. `listReviews` skips a record it cannot read. `loadRecord` validates before it changes the session, and the UI loads and checks a review before it closes the current one. A folder with an unreadable `review.json` is never reused for another review.
  - **Untrusted text cannot run commands.** `render.sanitizeMarkdown()` removes links whose target is not `http:`, `https:` or `mailto:` from every agent-, PR- or reviewer-authored text, after decoding entities and percent-encoding. Only the generated action bar and location links carry `command:` URIs.
  - **No absolute paths on disk.** Before writing, every string in the record and the report has the repository root replaced by `.` and the home folder by `~`.
  - **State keys follow the data.** Session changes are emitted after the event is queued, so `scriptedreview.hasPendingEvents` is never one step behind. `scriptedreview.hasPr` (a PR is open, with or without a tour, stale or not) gates Close Review and Finish Review, so a stale tour can always be closed. Loading another PR while a tour is open flushes its save and emits `cleared`.
  - **Smaller fixes:** drafts and in-place edits survive an `editTour` rebuild; note ids are never reused, so Undo after delete always restores; Windows renames are retried; the Reviews list caches summaries by modification time; Reviews group headers get no review actions; clicking the open review does not reload it.
- **Rationale:** These keep the v1.2 model (DD-27, DD-32) but make each path safe when the disk, the file or the text is not what was expected. None of them adds a UI surface or an LLM contract.

## DD-34 v1.3 scope: a lean review manager, judged against the market

- **Context:** The reviewer wants ScriptedReview to manage their review work on GitHub, not only support one review. The request covers several functions:
  - see PRs waiting for their review, open one and review it;
  - finish with approve, request changes or comment, or only add comments;
  - see the state of PRs they reviewed and get back to the review;
  - see replies to their comments without opening the PR, and answer them manually or with the LLM, accepting, rejecting or closing;
  - archive merged PRs and clean the archive;
  - open any PR by number;
  - configure the server and credentials securely.
- **Market (checked 2026-11-22):**

  | Tool | What it already does | Gap for this reviewer |
  |---|---|---|
  | GitHub Pull Requests extension (Microsoft, free) | PR tree with "Waiting For My Review", "Assigned To Me", "Created By Me" and custom search queries; review comments, replies, resolve, approve and request changes in the editor | No LLM-directed walk, no verdicts, no local review record, no link between a past review and its follow-up |
  | GitLens Launchpad (Pro, paid) | PRs grouped by status ("Needs your review", "Blocked", …) for GitHub.com and GitLab.com | Paid, no review content, no record |
  | Reviewable | Per-thread dispositions (Discussing, Satisfied, Blocking, Working) that drive resolution | Separate web app; dispositions do not exist on GitHub itself |
  | GitHub web, mobile notifications | Review requests, replies, resolve | Context switch out of the editor; no LLM record |
  | CodeRabbit, Copilot code review, Graphite | Server-side AI comments, stacked PRs, inbox (Graphite) | The AI posts by itself; the human does not walk and judge |

- **Conclusion:** The inbox and thread replies are commodity. What no tool has is the line from *requested* through *walked and judged with Copilot* and *submitted* to *replied to and re-reviewed*, with the reviewer's own record at every step. ScriptedReview therefore builds a thin manager around its record and leaves general PR work to GitHub and the GitHub Pull Requests extension.
- **Decision per function** (effort in developer-days, including tests):

  | Function | Effort | Value here | Decision |
  |---|---|---|---|
  | Inbox: PRs waiting for my review (workspace repos) | 2 | High: the entry point to a walk | **Build lean** (DD-37) |
  | Open any PR by number, URL or search text | 0.5 | High | **Build**, one Find… box (DD-36) |
  | Review without Copilot (own comments only) | 1.5 | High | **Build**: a review's walk becomes optional (DD-35) |
  | Submit with outcome Approve, Request changes or Comment | 1 | High | **Build**, extending DD-21 with a suggested outcome (DD-38) |
  | "Reject" a PR | 0 | — | **Map** to Request changes. GitHub has no reject review, and closing a PR is the author's or maintainer's action |
  | Post a single comment immediately | 0.5 | Low: one notification per comment, no preview | **Reject**. A Comment review posts standalone comments in one batch |
  | State of PRs I reviewed, linked to my local review | 1 | High, unique | **Build** (DD-37) |
  | New-reply flag without opening the PR | 1.5 | High | **Build**: badge and mark, no pop-ups (DD-37) |
  | Reply and resolve in the editor | 2 | High: no context switch | **Build** (DD-39) |
  | Copilot drafts a reply | 1 | Medium to high, and the record gives it context | **Build**; the LLM drafts and the human posts (DD-39) |
  | Accept, reject or close a reply | 0 | — | **Map** to Resolve and Reply; no extra state (DD-39) |
  | Changes since my review, re-walk | 1 | High for second rounds | **Build** (DD-42) |
  | Archive of merged and closed reviews, Clean Archive | 1 | Medium | **Build** (DD-41) |
  | GitHub Enterprise Server | 0.5 | Medium (companies) | **Build**, one server setting (DD-40) |
  | Personal access token in SecretStorage | 0.5 | Needed without a VS Code account | **Build** as a fallback (DD-40) |
  | User name and password | — | — | **Reject**: GitHub's API does not accept passwords |
  | GitLab inbox and threads | 3–4 | Medium | **Defer**: no server to verify against (FR-63 family) |
  | Desktop notifications or toasts for replies | 0.5 | Low and noisy | **Reject**: badge only (goal 10) |
  | Top-level PR conversation; editing or deleting posted comments | 2 | Low | **Defer**; Open on GitHub |
  | Inbox across repositories that are not in the workspace | 0.5 | Low: they cannot be opened without a clone | **Defer** |
  | Checkout, merge, CI checks, labels, creating PRs | — | Outside the mission | **Reject**; GitHub Pull Requests extension |

  The built set is about 14 developer-days.
- **Rationale:** Every built function either feeds the walk and record or closes the loop after it. Every rejected one either duplicates a free, mature tool without adding the record, or adds noise.
- **Consequences:** ScriptedReview needs a GitHub connection for the manager features. Without one, everything from v1.2 works as before, and the inbox shows local reviews only.

## DD-35 One open PR; a review may have no walk

- **Context:** In v1.2 a review always started from Copilot (`Review a PR…` → `loadPR` → tour). The reviewer now opens PRs from a list, may review without Copilot, and may only want to answer threads.
- **Decision:**
  - **Opening a PR** is a UI action (`openPullRequest(spec)`). It closes the open one quietly (DD-32) and runs the existing `loadPR` core (fetch, merge-base, pin SHAs). It then sets `session.pr`. If a local review exists at this head, it resumes it. If that review is completed and the reviewer named the target (Find…, typed text), they choose between opening it and starting a new one, which is saved beside it. Otherwise the session holds the PR with no review yet.
  - **A review is created lazily:** on the first own comment, the first walk (`startTour`) or Submit. Opening and reading a PR leaves no file in `.pr`.
  - **The walk is optional.** `ReviewRecord.tour` and `Session.tour` may be absent. A review without a walk has no steps and no open findings, so Finish completes at once.
  - **Walk with Copilot** opens chat with the playbook for the open PR. When the agent calls `scriptedreview_loadPR` for the PR that is already open at the same head, the tool keeps the session (notes, conversation, record) and returns the summary. A different PR closes the open one as before.
  - **`Review a PR…`** stays in the palette for chat-first users. It is Find… followed by Walk with Copilot, so it adds no second flow.
  - Only PRs of repositories open in the workspace can be opened, because their refs are fetched locally. A PR of another repository found by search shows "Open on GitHub" only.
- **Rationale:** A list-first entry, a comment-only review and conversation follow-up all need a PR without a tour. Making the tour optional is a smaller change than a second session type. `setPr` without a tour already exists in the LLM flow.
- **Consequences:** `startTour` attaches to the open PR's session. Record v4 makes `tour` optional. Tree, status bar and context keys distinguish `scriptedreview.hasPr` from `scriptedreview.hasWalk`.

## DD-36 UI design (v1.3): two views, one home per action

- **Context:** The reviewer asked for a simple, sleek, usable UI without duplication. v1.2 had three views (Tour, ScriptedReview Changes, Reviews), and adding an inbox, a conversation and an archive as more views would scatter one PR over five places.
- **Decision: two views in the ScriptedReview container.**
  - **Review**: the open PR. It is shown only while one is open (`scriptedreview.hasPr`), and it comes first.
  - **Reviews**: the inbox. It is always shown.

  Tour and ScriptedReview Changes fold into Review as groups, and the v1.2 In progress and Completed groups become item states. With nothing open, Reviews fills the side bar.

  ```
  SCRIPTEDREVIEW
  ▾ REVIEW   #42 · Fix token refresh                         [✓ Finish] [✕ Close] [⋯]
      ⓘ About this PR              alice → main · 3 commits · +120 −14
      ✦ Walk with Copilot…          (only while there is no walk)
    ▾ Walk                          3/6 judged · 1 open        (only when there is a walk)
        ◎ Setting
      ▾ Session handling
          ✓ Token reused after refresh       session.ts:88
          ○ Retry without backoff            sync.ts:40
    ▸ Files (12)                    8 reviewed
    ▸ My comments (2)               not posted
    ▾ Conversation (5)              2 new                      [✓✓ Mark all read]
        ● session.ts:88             bob: Fixed in 3c4d…
          sync.ts:40                you: Why three retries?
      ▸ Resolved (3)
      ⇪ Submit to GitHub…           4 comments ready           (GitHub PRs only)
  ▾ REVIEWS                         @login                     [🔍 Find…] [↻] [⋯]
      + Review a Branch or PR…
    ▾ Needs my review (2)
        ⑂ #57 Add retry to sync          carol · 3h
        ⑂ #61 Bump dependencies          dependabot · 1d · in progress 1/3
    ▾ My reviews (3)
        ⑂ #42 Fix token refresh     ②    changes requested · 2 new commits
        ⑂ #50 Cache headers              approved
        ⎇ feature/improvements           completed
    ▸ Archive (7)                                              [🗑 Clean Archive…]
  ```

- **Item rules (Reviews):**

  | Group | Label | Description (at most three parts, in this order) | Icon |
  |---|---|---|---|
  | Needs my review | `#<n> <title>` | author · age · my state if any (`in progress 1/3`, `re-requested (you reviewed @1a2b3c4)`) | `git-pull-request`, `git-pull-request-draft` for drafts |
  | My reviews | `#<n> <title>` or the branch | my state (`in progress 3/6`, `completed`, `approved`, `changes requested`, `commented`) · `N new commits` | `git-pull-request`; `git-branch` for branch reviews |
  | Archive | as above | `merged 4d` or `closed 2w` · my state | `git-merge`, `git-pull-request-closed` |

  - **Each PR appears exactly once.** It goes in Needs my review while a review is requested from me, else in My reviews while it is open and I have a local review or a GitHub review or thread, else in Archive when it is merged or closed and has a local review (DD-37).
  - **New replies** are a `FileDecoration` on the item: a count badge (`②`, `9+` above nine) and the label in the theme colour `scriptedreview.attentionForeground`. They are never added to the text.
  - Click opens the PR (DD-35). There are no children. Earlier reviews of the same PR are listed in the Review view's About page.
  - The tooltip (markdown) has the author, updated time, base ← head, my reviews with their commits, and thread counts.
- **Review view rules:**
  - **About this PR** opens the PR page (`scriptedreview-doc:/pr.md`, markdown preview). It shows the title, author, state, base ← head, description (sanitized), my earlier reviews (`@1a2b3c4 · completed · changes requested`) and Open on GitHub. It merges with the walk's overview: when there is a walk, the setting follows the description. The page has no command links; actions live in the tree.
  - **Walk** is the v1.2 scenario tree under one group, with its progress in the description. The status bar (Previous, position, Next) is shown only while a walk is open, as in v1.2.
  - **Files** is the v1.2 changed-files list. The reviewed badge is a `FileDecoration`.
  - **My comments** lists unposted notes. Posted ones leave this group (DD-38).
  - **Conversation** lists the PR's GitHub threads. Unresolved threads come first, new ones are marked `●`, and Resolved and Outdated are collapsed subgroups. Clicking a thread opens its diff with the thread expanded.
  - **Submit to GitHub…** is the last row, shown for GitHub PRs while `scriptedreview.canSubmit`. Its description counts what is ready.
- **Action homes.** Each action has one visible home. The "also" places exist only where the eyes already are.

  | Action | Home | Also | Never in |
  |---|---|---|---|
  | Open a PR | Reviews item | Find… | — |
  | Find (number, URL, text, saved reviews) | Reviews first row `Review a Branch or PR…` (the welcome button while the view is empty) | Reviews title `$(search)`, palette | Review view |
  | Connect to GitHub | Needs my review row (when not connected) | Reviews `⋯`, palette | pop-ups |
  | Walk with Copilot | Review row (when there is no walk) | palette `Review a PR…` | title bars |
  | Previous, Next, verdicts, Ask, Add my comment | thread action bar (DD-24) | status bar (Previous, Next), diff title bar, keys | — |
  | Submit to GitHub… | Review row | completion and finish messages | diff title bar |
  | Finish Review | diff title bar | Review title | — |
  | Close (leave the PR, saved) | Review title `$(close)` | palette | — |
  | Post Reply | the GitHub thread's reply box | — | — |
  | Resolve, Unresolve | GitHub thread title button | thread action bar link, Conversation item menu | — |
  | Draft reply with Copilot | GitHub thread action bar | Conversation item menu | — |
  | Mark all read | Conversation group inline | Reviews item menu | — |
  | Clean Archive… | Archive group inline | — | — |
  | Delete Review | Reviews item menu | — | — |
  | Open on GitHub | About page, thread action bar | Reviews item menu | — |

  `Search Reviews…` and `Open a Saved Review…` (v1.2) merge into Find…. The ScriptedReview Changes view and its title buttons are removed.
- **Threads on the diff: three controllers, one look per kind.**

  | Controller | Author label | Line mark (DD-25) | Reply box |
  |---|---|---|---|
  | `scriptedreview` (walk steps) | Copilot | kind accent | "Ask Copilot about this step…" |
  | `scriptedreview-notes` (my comments, not posted) | You | note accent | "Write your comment…" |
  | `scriptedreview-github` (GitHub threads) | login | `scriptedreview.threadAccent` (teal); new threads also get the label `● new reply` | "Reply on GitHub…" with **Post Reply** |

  A posted comment is shown only by `scriptedreview-github` (DD-38).
- **Messages:**
  - Refresh never shows a message; its errors are one row in the inbox.
  - Post Reply, Resolve and Mark read show nothing, because the result is visible in place.
  - Submit shows one information message, "Review posted to #42 · Request changes", with Open on GitHub.
  - Modal dialogs are kept for real choices: posting a review, Clean Archive, Delete, and Finish with open findings.
- **Empty states:**
  - Reviews when not connected and with no records: "Connect to GitHub to see review requests." [Connect to GitHub…] [Find a Pull Request…], plus "Reviews you make are saved in .pr."
  - An empty Needs my review shows one muted row, "Nothing waiting for you".
  - Archive is hidden while empty.
- **Wording:** see the UI rules in arch42 §8. "Tour" is no longer used in the UI; the tool names (`startTour`, `editTour`) stay.
- **Rationale:**
  - Two views follow VS Code's own list and detail pattern (as in Source Control).
  - One PR is in one place.
  - Groups in Review keep the walk, files, own comments and conversation side by side without switching views.
  - A badge and decoration show attention without moving the eye from the list, and without the noise of notifications.
  - Tree rows as actions ("Walk with Copilot…", "Submit to GitHub…") stay visible, unlike view-title buttons that show on hover (DD-24).
- **Rejected:**
  - A separate Pull Requests view next to Reviews, because it would list the same PR twice.
  - PR children in the inbox (reviews, threads), which would duplicate the Review view's groups.
  - A webview dashboard (DD-05).
  - Avatars, which cost network calls and are not needed to tell people apart.

## DD-37 Inbox data, the new-reply rule and refresh

- **Decision:**
  - **One GraphQL request per refresh** (`host/githubQueries.ts`, `INBOX`). It has three aliased parts:
    - `requested: search(type: ISSUE, first: 50, query: "is:open is:pr archived:false review-requested:@me repo:o/r …")`
    - `reviewed: search(… "reviewed-by:@me" …)`
    - `states:` `repository(owner, name) { p<n>: pullRequest(number: n) { state mergedAt closedAt headRefOid } }` for local records of GitHub PRs that appear in neither list (at most 50 per refresh, oldest checked last).
  - Each PR node returns: number, title, url, author login, isDraft, state, headRefOid, updatedAt, additions, deletions, the viewer's latest review (`latestReviews(first: 20)` filtered by the viewer login, which is cached from `viewer { login }`), and `reviewThreads(first: 100) { id isResolved isOutdated path line comments(first: 1) { viewerDidAuthor } recent: comments(last: 5) { author { login } createdAt viewerDidAuthor } }`.
  - **Grouping** (`core/inbox.ts`, pure): see DD-36. A local record links to a PR by `pr.host`, `owner/repo` and number. Several local records of a PR (different heads) give one item; the newest drives the state. "N new commits" compares the newest local review's head with `headRefOid` (count from `git rev-list --count`, or from GitHub when the commit is not fetched).
  - **New reply:** a thread is *new* when it is unresolved, the viewer took part (they wrote the first comment or one of the five newest), its newest comment is by someone else, and that comment is newer than the seen time stored for the thread.
    - A thread is marked seen when the reviewer opens it from Conversation, when it is shown expanded in a visible editor, when they post, resolve or draft in it, or through Mark all read.
    - Opening the PR alone does not mark threads seen.
  - **Attention count** (activity-bar badge, `TreeView.badge`): review requests without a local review, plus PRs with at least one new reply. Its tooltip says which. `scriptedreview.github.notifyBadge: false` hides it.
  - **Refresh triggers:**
    - activation, silently;
    - the Reviews view becoming visible;
    - every `scriptedreview.github.refreshMinutes` (default 5, minimum 1, 0 turns the timer off) while the window has focus;
    - focus regained after the interval has passed;
    - the Refresh button;
    - 2 seconds after the reviewer's own GitHub action.
    - Triggers within 10 seconds are coalesced. When `x-ratelimit-remaining` falls under 10%, the timer pauses until the reset, and the view description says "paused until 14:05".
  - **Errors** never show a dialog. They show one row at the top of Needs my review, "GitHub: <reason> · Retry", and the last good data stays.
  - **Branch reviews** (not PRs) are archived when `git merge-base --is-ancestor <head> <remote base>` holds after the last fetch. No network call is made for them.
- **Rationale:** One request keeps the cost predictable (QR-16). The new-reply rule counts only conversations the reviewer is part of, and only actionable ones. Seen state per machine avoids writing personal reading state into a shared `.pr` folder.
- **Consequences:** Team review requests are included (`review-requested` matches teams). Threads beyond 100 per PR are counted as "100+" and loaded fully when the PR is opened.

## DD-38 Local is mine, GitHub is shared: submission and posted items

- **Decision:**
  - **Submit flow** (one path, reached from the Review row, the completion message or the Finish message):
    1. A QuickPick of the outcome. The suggestion (`core/outcome.ts`) is first and marked "(suggested)":
       - **Request changes** if an accepted or modified blocker or major finding is posted;
       - **Approve** if nothing is posted and no finding is open;
       - otherwise **Comment**.
       - Each item's detail says what it means on GitHub.
    2. An optional summary ("Summary for the author"), which becomes the review body before the moved items.
    3. The preview (DD-21) and one modal, "Post review to #42: Request changes, 4 comments?" [Post Review].
  - After posting, ScriptedReview reads back the review's comments (`GET …/reviews/{id}/comments`) and matches them to the posted items by path, line and body. Each match stores `posted: {commentId, url}` on the step or note. The record gets a `submissions[]` entry `{event, reviewId, url, at}` and status `completed`. The PR stays open in the view, so the conversation is right there.
  - **One thread per comment.** When a GitHub thread's first comment matches a posted item (`core/conversation.ts`), the local step or note thread is not rendered; the GitHub thread is. In the Walk group, the step shows the icon `cloud-upload` (posted), and clicking it opens the GitHub thread. If no match is found (comment deleted, not connected, read-back failed), the local thread stays, labelled "Posted" with a link.
  - **Finish and Submit:** Finish Review ends the local walkthrough only (DD-32). The PR on GitHub is not changed: ScriptedReview never merges, closes or reopens a pull request. Its message offers **Submit to GitHub…**, which reopens the saved review and runs the submit flow. Submitting from the Review row keeps the PR open.
  - The POST goes through `GitHubClient.rest`, so it is origin-locked like every other call.
  - **Standalone comments** are a review with the outcome Comment. Approve with no comments is allowed.
  - A second submission of the same review (for example, Approve after the author fixed things) is allowed after a confirmation that names the previous one. It posts only items that are not posted yet.
  - The report (`review.md`) gains the submissions and, per item, "posted" with the link. It does not copy GitHub conversations: they are live and belong to GitHub.
- **Rationale:** Two sources of truth for one comment would drift and show two threads on one line. The record keeps what only the reviewer has (verdicts, reasons, the walk), and GitHub keeps the conversation.
- **Consequences:** The `scriptedreview.submitEvent` setting is removed (the outcome is chosen at submit). Record v4: `posted`, `submissions`. v3 `submitted` is read as one submission without posted links.

## DD-39 Conversation: replies, resolve and Copilot drafts

- **Decision:**
  - **Load:** opening a PR, refreshing the inbox while a PR is open, and every own action load `PR_THREADS` (all threads up to 100, comments up to 50 each, with `databaseId`, author, body, createdAt, path, line, originalLine, diffSide, isResolved, isOutdated).
  - **Placement** at the pinned head:
    - `line` when GitHub's head equals the pinned head;
    - `originalLine` when the thread's original commit is the pinned head;
    - otherwise the thread is *outdated*. It is listed under Conversation → Outdated and opens in a read-only page with the code excerpt GitHub returns (`diffHunk`) and Open on GitHub.
  - **Rendering:** controller `scriptedreview-github`. `CommentThread.state` is Resolved or Unresolved. Comment bodies are sanitized and untrusted. A labelled action bar under the first comment shows `$(check) Resolve · $(sparkle) Draft reply with Copilot · $(link-external) Open on GitHub` (`Unresolve` when resolved).
  - **Reply:** the reply box "Reply on GitHub…" with the button **Post Reply** (`POST /repos/{o}/{r}/pulls/{n}/comments/{id}/replies`, where `id` is the first comment's `databaseId`). Clicking Post Reply is the confirmation, because the text is visible and typed by the reviewer. There is no extra modal.
  - **Resolve and Unresolve:** GraphQL `resolveReviewThread` and `unresolveReviewThread` with the thread id.
  - **Accept, reject or close a reply** map to GitHub's own model, with no extra state:

    | The reviewer wants to… | Action | On GitHub |
    |---|---|---|
    | accept the reply | Resolve | thread resolved |
    | reject the reply | write why, Post Reply | thread stays open, author notified |
    | close the comment | Resolve | thread resolved |

    Reviewable-style dispositions were considered and rejected: GitHub cannot store them, so the author would never see them, and they add a fourth word to learn.
  - **Copilot drafts:** "Draft reply with Copilot" queues a `thread` event (`HumanEvent` kind `thread`). It carries the thread id `gh:<id>`, path, line, and the newest six comments (each capped at 400 characters, author labelled as `you` or a login). If no agent is waiting, chat opens with `continuePrompt()` (DD-29).
    - The agent answers with `scriptedreview_reply {stepId: 'gh:<id>', body, assessment?}`.
    - For `gh:` ids the reply is never posted. It becomes a local draft comment in the thread, labelled "Draft by Copilot — not posted", with the optional `assessment` (at most 30 words, for example "The fix looks right; a test is missing") shown above it and never posted.
    - Buttons: **Post**, **Edit**, **Discard**.
    - Drafts live in memory and in the record (`drafts[]`) until they are posted or discarded.
  - **LLM contract change:** one new event kind (`thread`) and one optional field (`assessment`) on `scriptedreview_reply`. No new tool. The playbook and the `modelDescription` of `scriptedreview_reply` say that replies to `gh:` threads are drafts the reviewer posts. Schemas keep the portability rules (DD-03).
- **Rationale:** Answering where the code is shown removes the context switch, which was the top pain point (DD-00). The human posts, as in DD-21.
- **Consequences:** QR-11 is extended. Posting a single reply needs a visible, explicit Post click. Posting a review needs a preview and a modal.

## DD-40 GitHub connection and credentials

- **Decision:**
  - **Server:** `scriptedreview.github.server`, default `https://github.com`. Any other https URL is treated as GitHub Enterprise Server: the REST base is `<server>/api/v3` and GraphQL is `<server>/api/graphql`. A PR's remote must match the server's host to be opened or listed.
  - **Token source**, in this order:
    1. A **personal access token** saved by the reviewer for this server, in `context.secrets` under `scriptedreview.github.token:<origin>`.
    2. A **VS Code account**: `vscode.authentication.getSession('github', ['repo'])` for github.com, or `'github-enterprise'` when the `github-enterprise.uri` setting equals the server origin. If they differ, Connect says which setting to set.
    - **Recommended:** a VS Code account. A classic PAT needs the `repo` scope. A fine-grained PAT needs Pull requests read and write, and Metadata read.
  - **Connect to GitHub…** is a QuickPick: "Sign in with VS Code (recommended)" (which removes a PAT saved for this server, because the saved PAT would otherwise win), "Use a personal access token…" (password InputBox, checked with `GET /user` before it is saved), and "Disconnect" (removes the saved PAT and stops using the account session; VS Code's Accounts menu still owns the session). The Reviews view description shows `@login`; the host is added when it is not github.com.
  - **Silence:** background work calls `getSession` with `silent: true` and never prompts. Only Connect and an explicit GitHub action (Submit, Post Reply, Resolve) may ask with `createIfNone`.
  - **Origin lock:** `githubApi` builds every URL from the configured base and refuses any other origin before attaching `Authorization`. Links in PR or comment text are rendered, never fetched.
  - **Redaction:** the token and `Authorization` headers are removed from errors and from the output channel. Records, reports, settings and globalState never hold a token.
  - **User name and password: rejected.** GitHub's REST and GraphQL APIs do not accept account passwords, and storing a password would be a worse secret than a scoped token.
  - The existing metadata fetch (`loadPR`, DD-10) and submission (DD-21) use the same connection, so there is one sign-in.
- **Rationale:** VS Code accounts keep the token out of ScriptedReview entirely, are revocable from the Accounts menu, and handle refresh. A PAT is the documented path where no account provider fits (GHES without the setting, a locked-down machine).
- **Consequences:** QR-15. GitLab keeps its v1.1 token (`scriptedreview.gitlabToken` in SecretStorage) for walks only.

## DD-41 Archive and clean

- **Decision:**
  - A local review moves to **Archive** when its PR is merged or closed (from `INBOX.states` or the lists), or, for a branch review, when its head is merged into its base (DD-37). It needs no user action and changes no file.
  - Archived reviews open like any other (resume, report, delete). Their refs stay under `refs/scriptedreview/*`, so the diff still opens. If the SHAs are gone, FR-73 applies.
  - **Clean Archive…** (Archive group inline) shows one modal: "Delete 7 archived reviews from .pr? Their PRs are merged or closed. Reviews you changed in the last 24 hours are kept." [Delete]. It uses `deleteReview` with the DD-33 rules, then prunes seen state for those PRs. The fetched `refs/scriptedreview/*` refs of cleaned PRs are deleted too (`git update-ref -d`), since ScriptedReview created them.
  - No automatic cleaning. A `keepDays` setting is deferred.
- **Rationale:** The archive is computed, so it can never be out of step with GitHub. Cleaning is explicit because records may be shared through the repository.

## DD-42 The next round: changes since my review

- **Decision:**
  - When the open PR's head differs from the head of the reviewer's newest review of it, the About page and the Walk with Copilot row offer **Changes since your review @1a2b3c4 (N commits)**. It opens the range `1a2b3c4..<head>` as a review with `basedOn: {key: 'pr-42@1a2b3c4'}` (its own folder, by DD-27).
  - If the earlier head is not an ancestor of the new head (a force push), the offer says "History was rewritten; showing the full PR", and the base is the merge-base as usual.
  - In such a review, the `scriptedreview_loadPR` summary gains a `threads:` section listing the reviewer's unresolved threads (at most 10, each `gh:<id> path:line — first 30 words`). The playbook asks the agent to check whether each was addressed and to suggest Resolve or a reply draft (DD-39).
  - Submitting such a review posts to the same PR.
- **Rationale:** The second round is where reviewers lose time re-reading unchanged code. The range is one ref change for the existing `loadPR`, and the thread list lets Copilot close the loop.

## DD-43 Delivery plan for v1.3

- **Team:** lead (contracts, integration, review), Dev A (Sonnet: core, host, state, tools), Dev B (Sonnet: UI views, conversation controller, submit flow, commands and `package.json`), Dev H (Haiku: `ui/connection.ts`, `ui/refresh.ts`, spec tests on recorded GitHub responses, docs).
- **Order:**
  1. The lead writes the contracts first: `core/types.ts` (record v4, `RemotePr`, `RemoteThread`, `InboxModel`, `thread` event), the `githubApi` interface, and the `package.json` view, command and setting skeleton.
  2. Dev A, Dev B and Dev H work in parallel against those contracts.
  3. The lead integrates, runs `tsc`, unit and integration tests, and the bundle-size check.
- **Tests:**
  - Unit tests for `inbox.build`, `conversation` placement, matching and the new-reply rule, `outcome`, `githubApi` (origin lock, redaction, rate limit), query parsers, record v4 upgrade, and tour-optional sessions.
  - Integration test: the views, commands and controllers exist, and no thread is duplicated.
  - Manual checks against a real GitHub repository go in `docs/manual-test.md`.
- **Not in v1.3:** see DD-15.

## DD-44 Bundle budget raised to 256 KB (v1.3 integration)

- **Context:** QR-01 capped `dist/extension.js` at 200 KB. With v1.3 the minified bundle is 207 KB. The GitHub client, the inbox and conversation logic and the two views add about 70 KB. The size is spread over many modules (the largest is `core/session.ts` at 16 KB), and there are no dependencies to remove.
- **Decision:** The cap is 256 KB. There are still no runtime dependencies and the extension still activates on `onStartupFinished`, as in v1.2.
- **Rejected:** a second, lazily loaded bundle for the GitHub code. esbuild has no code splitting for CommonJS, so it would need a hand-written loader and a second build output to save about 8 KB.
- **Rationale:** Parsing an extra 56 KB costs about a millisecond. The goal behind QR-01 is a light extension (no dependencies, fast activation), and that still holds. A budget with room to grow avoids trimming useful code for a number.

## DD-45 v1.4 feasibility: static analysis next to the walk

- **Context:** The reviewer asked for static analyzers and linters for C, C++, Rust, Java, Python, TypeScript, JavaScript and Dart in ScriptedReview. Analyzers already find much of what an LLM finds. They also bring rule ids, documentation and fixes. Their findings should cover only the PR's code, show as separate comments (an analyzer and Copilot may comment on the same line), be accepted, rejected or modified like any finding, and be visible to Copilot. The feature must not make the package heavy or the UI noisy.
- **Research (Haiku, 2026-11-22):**

  | Finding | Source | Design impact |
  |---|---|---|
  | ruff (`--output-format sarif`, `--stdin-filename`), Biome (`--reporter=sarif`), Checkstyle (`-f sarif`), bandit, Semgrep (`--sarif`) and SpotBugs emit SARIF 2.1.0; ESLint emits JSON (`-f json`) and lints stdin (`--stdin --stdin-filename`) | docs.astral.sh/ruff, biomejs.dev/reference/cli, checkstyle.org/cmdline.html, docs.semgrep.dev/cli-reference, eslint.org | One SARIF parser covers most tools; a few small native parsers cover the rest |
  | clang-tidy needs `compile_commands.json` (`-p`); clippy and Error Prone run inside the build; Dart needs `pub get`; SpotBugs needs bytecode | clang.llvm.org/extra/clang-tidy, pmd.github.io, error-prone README | The project's own environment is needed; analysis of a bare file copy is not reliable |
  | ESLint flat config is JavaScript; cargo runs `build.rs` and proc macros; Checkstyle custom modules are Java classes | eslint, cargo, checkstyle docs | Some tools execute code of the analyzed repository: consent and human-only runs (DD-48) |
  | Exit codes differ: ruff 1 = findings, 2 = error; ESLint 1 = findings, 2 = error; PMD 4 = violations; Checkstyle exit = error count | tool docs | A run is judged by its parsed output, not by its exit code alone (DD-47) |
  | Check-run annotations: `GET /repos/{o}/{r}/commits/{sha}/check-runs`, then `GET …/check-runs/{id}/annotations` (path, start_line, end_line, annotation_level, title, message). Problem matchers in Actions create them | docs.github.com/rest/checks/runs, actions/toolkit problem-matchers.md | Linters that already run in CI can be read with no local install |
  | Code scanning: `GET /repos/{o}/{r}/code-scanning/alerts?pr=N` (rule.id, rule.severity, rule.help_uri, tool.name, most_recent_instance.location); 403 when Advanced Security is off; classic scope `security_events` | docs.github.com/rest/code-scanning | Optional source; a 403 or 404 just marks it unavailable |
  | reviewdog filter modes: `added` (default), `diff_context`, `file`, `nofilter`. SonarQube PR analysis judges new code only | github.com/reviewdog/reviewdog, docs.sonarsource.com | Filter to the changed lines by default |
  | Diff-time static analysis reached about a 70% fix rate at Facebook, against near 0% for batch bug lists; Google's Tricorder keeps the "effective false positive" rate low | CACM 2019 "Scaling static analyses at Facebook", CACM 2018 "Lessons from building static analysis tools at Google" (figures partly unverified) | Show findings at review time, on the changed lines, with caps |

  Not verified and therefore not design drivers: package sizes of WASM builds, GraphQL `CheckRun.annotations`, whether `languages.getDiagnostics` covers unopened files, and code scanning on GHES (handled as "unavailable" when it fails).

- **Options:**

  | Option | Size | Coverage | UX | Decision |
  |---|---|---|---|---|
  | Bundle analyzers (WASM or JS) | Tens to hundreds of MB for clang-tidy, the Dart SDK or PMD; per-platform binaries | Without the project's config, plugins and build, results differ from the team's CI | Slow download | **Reject** |
  | Run the reviewer's installed tools ("bring your own") | About 40 KB of parsers and runner | Every language that the project already lints | Uses the team's own rules | **Build** (DD-46, DD-47) |
  | Read CI results from GitHub (annotations, code scanning) | A few KB | Whatever CI runs | No install | **Build** (DD-46) |
  | Import a SARIF file | Reuses the SARIF parser | Any SARIF producer | One command | **Build** (DD-46) |
  | VS Code diagnostics of language extensions | Small | Only files open in the working tree; behaviour not verified | Timing-dependent | **Defer** (DD-15) |
  | Analyze a temporary worktree or copy of the head | Small | Breaks config lookup, compile databases and `node_modules`; DD-10 rejected worktrees | Slow on large repositories | **Reject** |

- **Decision:** Feasible as an optional, human-triggered feature with no bundled analyzer and no runtime dependency. The bundle grows by about 40 KB; the budget is raised (DD-53).
- **Consequences:** A reviewer without analyzers installed and without CI results sees one row, "Run Static Analysis", and an explanation when nothing applies. Nothing else changes for them.

## DD-46 Sources, and how a finding reaches a PR line

- **Decision:** **Run Static Analysis** collects findings from three sources, then filters, merges and caps them (DD-49).
  1. **Local tools** (DD-47), in one of two modes per tool:
     - **stdin**: ScriptedReview reads each changed file at the pinned head (`git show`) and pipes it to the tool with the file's repository path as the display name. The working directory is the repository root, so the working tree's config applies. This works at any head, without a checkout (ruff, ESLint).
     - **workspace**: the tool runs on the working tree. Before the run, ScriptedReview compares each changed file's working-tree blob with its blob at the pinned head (`git hash-object -- <paths>` against `git ls-tree <head> -- <paths>`). Only equal files are analyzed (file tools) or kept (project tools). When none are equal, the run is skipped with "N files differ from the PR head — check out <branch> to analyze them". ScriptedReview never checks out.
  2. **GitHub CI** (GitHub PRs, connected): check-run annotations of the pinned head SHA (`commits/{sha}/check-runs`, runs with `output.annotations_count > 0`, at most 10 runs, one page of 100 annotations each) and code-scanning alerts (`code-scanning/alerts?pr=N&state=open`, one page of 100). A 403 or 404 marks the source "unavailable" with no message. CI on pull requests usually analyzes the merge commit, so ScriptedReview fetches `refs/pull/N/merge` into `refs/scriptedreview/pr/N-merge` and keeps a file's findings only when its blob at the merge commit equals its blob at the head. If the merge ref cannot be fetched, the findings are kept and the run says "lines not checked".
  3. **SARIF import**: **Import SARIF…** reads one or more `.sarif` files the reviewer picks (for example a CI artifact). When a run's `versionControlProvenance[].revisionId` names a commit other than the head or the merge commit, that run is skipped with the reason. Imported findings are added to the existing ones.
- **Line filter** (`scriptedreview.analysis.filter`), as in reviewdog:
  - `added` (default): the finding's first line is an added or changed head line (`changedRanges`, DD-22).
  - `diffContext`: the first line is inside a head hunk, including context lines.
  - `file`: anywhere in a changed file.
  - Findings in files that are not in the PR, in deleted files, or outside the repository are dropped. Paths from tools are normalised to repository-relative POSIX paths (absolute, `./`-prefixed, `file://` URIs, backslashes, the stdin display name).
- **Rationale:** stdin gives exact head content with the team's config, and the blob check makes workspace results honest: a finding is never shown on a line whose content ScriptedReview cannot prove. CI results cost no install and use the team's real pipeline.
- **Consequences:** Tools that need the project build (clang-tidy with a compile database, clippy, tsc, dart) give results only when the PR's files are checked out. The Review view says so instead of failing silently.

## DD-47 Presets, tool resolution and custom analyzers

- **Decision:** Presets are fixed data in `core/analysis.ts`. A preset applies when the PR changes a file with one of its extensions, its marker file exists in the working tree (if it has one), and its executable resolves. A preset whose marker exists but whose executable is missing shows one row, "eslint: not found — install it or set scriptedreview.analysis.paths"; a preset without a marker that is not installed is silent.

  | Preset | Files | Mode | Command (arguments only; never a shell) | Output | Marker | Runs repo code |
  |---|---|---|---|---|---|---|
  | `ruff` | `.py .pyi` | stdin | `ruff check --output-format=sarif --no-cache --stdin-filename {file} -` | sarif | — | no |
  | `eslint` | `.js .jsx .mjs .cjs .ts .tsx .mts .cts` | stdin | `eslint --format json --stdin --stdin-filename {file}` | eslint-json | `eslint.config.*` or `.eslintrc*` | **yes** (JS config, plugins) |
  | `biome` | `.js .jsx .ts .tsx .json .jsonc .css` | workspace, files | `biome lint --reporter=sarif --colors=off {files}` | sarif | `biome.json`, `biome.jsonc` | no |
  | `tsc` | `.ts .tsx .mts .cts` | workspace, project | `tsc --noEmit --pretty false -p tsconfig.json` | tsc | `tsconfig.json` | no |
  | `clang-tidy` | `.c .cc .cpp .cxx .h .hh .hpp .hxx` | workspace, files | `clang-tidy --quiet {files}` | gcc | `.clang-tidy` or `compile_commands.json` (root or `build/`) | no |
  | `cppcheck` | as clang-tidy | workspace, files | `cppcheck --quiet --enable=warning,style,performance,portability --inline-suppr --template={file}:{line}:{column}: {severity}: {message} [{id}] --file-list={fileList}` | gcc | — | no |
  | `clippy` | `.rs` | workspace, project | `cargo clippy --message-format=json --quiet` | cargo-json | `Cargo.toml` | **yes** (build scripts, proc macros) |
  | `pmd` | `.java` | workspace, files | `pmd check --no-progress -f sarif -R {pmdRuleset} --file-list {fileList}` | sarif | — (needs a path setting on Windows) | no |
  | `checkstyle` | `.java` | workspace, files | `java -jar {jar} -f sarif -c {config} {files}` | sarif | `checkstyle.xml` or `config/checkstyle/checkstyle.xml`, plus the jar path setting | no |
  | `dart` | `.dart` | workspace, project | `dart analyze --format=json .` | dart-json | `pubspec.yaml` | no |
  | `semgrep` | any | workspace, files | `semgrep scan --sarif --metrics=off --quiet --config {semgrepConfig} {files}` | sarif | `.semgrep.yml` or `.semgrep/` | no |

  Placeholders: `{file}` is the repository path of one file (stdin mode). `{files}` expands to one argument per analyzed file, each written as `./<path>`, so that no PR file name can be read as an option. `{fileList}` is a temporary file in the extension's storage with one path per line, removed after the run. `{pmdRuleset}` is `scriptedreview.analysis.pmdRuleset` (default `rulesets/java/quickstart.xml`).
- **Executable resolution**, in this order:
  1. `scriptedreview.analysis.paths.<preset>` (machine scope; see DD-48). A `.jar` runs with `java -jar`, a `.js`, `.mjs` or `.cjs` file with the extension host's Node (`process.execPath` with `ELECTRON_RUN_AS_NODE=1`). For `pmd`, a folder with `lib/` runs `java -cp <folder>/lib/* net.sourceforge.pmd.cli.PmdCli`. Anything else runs directly.
  2. The workspace: for npm tools (`eslint`, `typescript`, `@biomejs/biome`), the `bin` entry in `node_modules/<package>/package.json`, run with Node as above. For `ruff`, `.venv` or `venv` (`Scripts/ruff.exe` on Windows, `bin/ruff` elsewhere).
  3. `PATH`. On Windows only `<name>.exe` is accepted.
  - **`.cmd`, `.bat` and `.ps1` files are never executed.** Node runs them only through a shell, and PR file names are untrusted.
- **Running:** `execFile` with an argument array, the repository root as the working directory, a timeout of `scriptedreview.analysis.timeoutSeconds` (default 120) per tool, a 32 MB output limit, and cancellation from the progress notification. stdin tools run up to four files at a time; tools run one after the other.
- **Exit codes:** the output is parsed whatever the exit code. A run fails only when the output cannot be parsed or is empty while the exit code is not zero; the first line of stderr becomes the reason. A failed tool never stops the others.
- **Custom analyzers:** `scriptedreview.analysis.custom` (machine scope) is a list of `{ name, command: string[], mode: 'stdin' | 'workspace', scope?: 'files' | 'project', format: 'sarif' | 'gcc' | 'eslint-json' | 'cargo-json' | 'dart-json' | 'tsc', extensions: string[], marker?: string }`. The first element of `command` is resolved like a preset name. The same placeholders apply.
- **Enabled set:** `scriptedreview.analysis.tools` (default: every preset). Removing a name turns that preset off.
- **Rationale:** Presets give every requested language a working default in one click, with the team's own configuration. SARIF plus five small parsers (gcc-style lines, tsc, ESLint JSON, cargo JSON, Dart JSON) cover all presets. Custom analyzers cover the rest without code changes.

## DD-48 Safety of running analyzers

- **Decision:**
  - **Only the reviewer starts a run** (the Run row, Run Again, the palette, Import SARIF). Nothing runs on activation, on opening a PR or on a timer. **No language-model tool can run an analyzer** or name a command; Copilot only reads the results (QR-20).
  - **First run per workspace:** a modal lists the tools that will run and marks those that execute code from the repository: "eslint loads eslint.config.js, and clippy builds the project and runs its build scripts. Run them on this repository?" [Run] [Run Without Them]. The answer is kept in `workspaceState` and can be reset with **Reset Analyzer Consent**.
  - **No shell:** `execFile` with argument arrays only. `.cmd`, `.bat` and `.ps1` launchers are refused. PR file names reach a tool only as `./`-prefixed arguments, as a file list, or as the stdin display name, and they pass `assertSafePath` first.
  - **Commands come from code or from user settings only:** `scriptedreview.analysis.paths` and `scriptedreview.analysis.custom` are `machine`-scoped, so a repository's `.vscode/settings.json` cannot set them. Workspace settings can only turn presets off or change the filter and caps. The extension already requires a trusted workspace.
  - **Tool output is untrusted text:** messages are rendered as plain text (code-escaped), help links are kept only when they are `http` or `https`, and everything passes `sanitizeMarkdown` (DD-33). Suggestions are shown in fenced code blocks.
  - **Network:** only the GitHub source makes requests, through the origin-locked `GitHubClient` (DD-40), and only during a run the reviewer started.
- **Rationale:** Running a tool on a working tree is what the reviewer would do in a terminal, but a PR can change the config that a tool executes. Human-only runs and a named consent make that explicit. Keeping commands out of workspace settings stops a cloned repository from choosing what ScriptedReview runs.

## DD-49 Finding model, verdicts and the record

- **Decision:**
  - A **finding** (`Finding`, `core/types.ts`) has an id `sa:<n>` (numbers never reused, like notes), a fingerprint, the tool, the source (`local`, `github`, `sarif`), an optional rule id, a level (`error`, `warning`, `note`), a message, a head-side anchor, an optional help link, an optional whole-line suggestion, and the same verdict fields as an issue step: `verdict` (`pending`, `accepted`, `modified`, `rejected`, `skipped`), `rejectReason`, `editedBody`, `thread` and `posted`.
  - **Levels:** SARIF `error`, `warning` and `note` map directly (`none` → note). gcc-style `error`/`fatal error` → error, `warning` → warning, others → note. cppcheck `error` → error, `warning` and `portability` → warning, `style` and `performance` → note. ESLint severity 2 → error, 1 → warning. Annotations `failure` → error, `warning` → warning, `notice` → note.
  - **Noise caps**, applied after the line filter: level at least `scriptedreview.analysis.minLevel` (default `warning`); at most `scriptedreview.analysis.maxPerRule` (default 5) findings per tool and rule; at most `scriptedreview.analysis.maxFindings` (default 50) in total, errors first, then in the PR's file order and by line. Findings beyond the caps are counted in the run's row, not stored.
  - **Merging:** the fingerprint is `tool | rule | file | line | message` (message whitespace-collapsed). The same fingerprint from two sources (for example ruff in CI and locally) is one finding. **Run Again** replaces the findings: a finding whose fingerprint is reported again keeps its id, verdict and thread; a pending finding that is no longer reported is removed; a judged one stays, marked `gone` ("no longer reported"). **Import SARIF** adds and never removes.
  - **Verdicts** reuse the session's verdict and ask paths by id: `setVerdict('sa:3', …)`, `modify`, `ask` and `reply` accept finding ids, so the thread action bar and the existing commands work unchanged. Bulk **Accept All** and **Reject All…** act on the pending findings of one tool.
  - **Findings are not walk steps.** They do not count in `openCount`, section completion, `complete`, the `awaitHuman` verdict deltas or its progress. Finish never asks about pending findings. The Review view shows how many are pending.
  - **Record:** `ReviewRecord.analysis?: { headSha, seq, runs: AnalysisRun[], findings: Finding[] }`. The record stays `v: 4`; the field is optional and additive. The guard checks that `runs` and `findings` are arrays and that each finding has a string id and an anchor. A run with at least one finding creates the review (`ensureReview`, DD-35).
- **Rationale:** The reviewer asked to accept, reject or modify analyzer comments exactly like Copilot's, so the verdict model is shared and only the id prefix differs. Keeping findings outside completion stops 50 lint warnings from blocking Finish. Fingerprints keep the reviewer's decisions when they run the tools again.
- **Consequences:** A v1.3 build opens v1.4 records but drops `analysis` when it saves them. That is acceptable for a downgrade.

## DD-50 UI: a fourth controller, one group, calm marks

- **Decision:**
  - **Comment controller `scriptedreview-analysis`** ("Static analysis"). One thread per finding on its head-side anchor. A line with a Copilot step and a finding shows two threads. The first comment's author is the tool name. Its body is `**<rule>** · <level> — <message>`, the suggestion in a fenced block when there is one, then `[Rule documentation](<help link>)`. The action bar (DD-24) is `$(check) Accept · $(close) Reject · $(edit) Modify · $(debug-step-over) Skip · $(comment-discussion) Ask Copilot`. The reply box is "Ask Copilot about this finding…". Threads start collapsed; clicking a finding in the tree expands its thread. `contextValue` is `finding:<verdict>`, so the thread title shows the same verdict buttons as issue threads.
  - **Review view group "Static analysis"**, after Files and before My comments. Its description is `12 findings · 4 pending`, and its inline actions are `$(play)` Run Again and `$(file-code)` Import SARIF…. Children are one node per tool (`ruff (8)`, with inline Accept All and Reject All…), then finding nodes (`F401 'os' imported but unused`, description `app.py:3`, verdict icon as for steps). Runs that failed, were skipped or are unavailable are muted rows under the group with their reason (for example "clippy: 7 files differ from the PR head"). Before the first run, the group is one row, **Run Static Analysis…**, with the description "ruff, eslint found" or "no analyzer applies".
  - **Marks** (DD-25): a 2 px left border and an overview-ruler mark in the theme colour `scriptedreview.analysisAccent` (pink), plus a short muted label `◆ F401` on the first line of error-level findings only.
  - **Progress:** a cancellable notification "Running static analysis: ruff (2/4)…". When the run ends, the group updates and there is no message, unless nothing ran at all. Then one information message says why ("No analyzer applies to the changed files" or "All tools failed — see the ScriptedReview output").
  - **Action homes:** Run (group row and inline, palette), Import SARIF (group inline, palette), verdicts and Ask (thread action bar, thread title, keys as for steps), bulk actions (tool node inline). None in the diff title bar.
- **Rationale:** A separate controller gives findings their own author, wording and reply box, as DD-26 did for notes. Collapsed threads and calm marks keep 50 findings from burying the walk. Tool nodes with bulk actions make a noisy tool cheap to dismiss.

## DD-51 Copilot sees the findings

- **Decision:**
  - `scriptedreview_loadPR`: when the open review has findings, its summary gains one line: `analysis: 12 findings on changed lines (ruff 8, clang-tidy 4); scriptedreview_getDiff lists them per file. The reviewer judges them separately: do not repeat them as issues.`
  - `scriptedreview_getDiff`: the first page of a file's diff ends with `analysis:` and one line per finding of that file (at most 30): `sa:3 L42 warning ruff F401 — 'os' imported but unused [accepted]`. Messages are cut to 120 characters.
  - **Ask Copilot** on a finding queues the existing `question` event with `stepId: 'sa:3'`. Its line in the `awaitHuman` result names the tool, rule, level, anchor and message, so a cold agent can answer. The agent answers with `scriptedreview_reply {stepId: 'sa:3', body}`, which adds a Copilot message to the finding's thread.
  - **Playbook:** "Static-analysis findings (ids sa:…) are shown to the reviewer separately. Do not restate them as issues. Add an issue only when a finding points to a deeper problem, and cite it in `evidence`. Explain a finding when the reviewer asks."
  - **No new tool and no new event kind.** QR-04 still holds: the loadPR line is under 200 characters, and the getDiff trailer is capped.
- **Rationale:** The reviewer wanted the analyzer output to reach Copilot as well. Putting it in the diff the agent already reads costs no extra call, and the rule against restating keeps both voices from saying the same thing twice.

## DD-52 Submitting and reporting findings

- **Decision:**
  - `buildReviewPayload` adds accepted and modified findings that are not posted yet, placed like steps (DD-21). The body is `**<tool> · <rule>** (<level>) — <message or the reviewer's text>`, the rule link, and a ```` ```suggestion ```` block when the finding has a whole-line suggestion for exactly its anchor lines. Rejected, skipped, pending and `gone` findings are not posted. The counts gain `findings` and `skippedFindings`.
  - **Outcome** (DD-38): an accepted or modified error-level finding suggests Request changes, like a blocker or major issue.
  - **Read-back** (DD-38) matches posted findings by path, line and body like steps and notes, and stores `posted`.
  - **Report** (`review.md`): a "Static analysis" section with one line per run (tool, source, status, kept/reported) and the findings grouped as Accepted, Modified, Rejected, Skipped and Pending.
- **Rationale:** Accepted analyzer findings are review comments like any other. A GitHub suggestion block lets the author apply the fix with one click.

## DD-53 Size budget for v1.4

- **Context:** The reviewer allows a VSIX up to 750 KB. The v1.3 bundle is 209 KB against a 256 KB cap (DD-44), and v1.4 adds about 40 KB.
- **Decision:** The bundle cap (QR-01) becomes 384 KB. The packaging check fails above 750 KB for the `.vsix`. There are still no runtime dependencies and no bundled analyzers.
- **Rationale:** The cap protects activation time, and an extra 40 KB of JavaScript costs about a millisecond to parse. The room is spent on code, not on binaries.

## DD-54 Delivery plan for v1.4

- **Team:** lead (contracts, `package.json`, docs, integration), Dev A (Sonnet: `core/analysis.ts`, `core/analysisParse.ts`, session and record, submit, outcome, format, playbook, tools), Dev B (Sonnet: `host/toolRunner.ts`, `host/githubChecks.ts`, `ui/analysis.ts`, the Review view group, marks, commands, wiring), Dev H (Haiku: spec tests on recorded tool outputs, traceability, manual tests, README, CHANGELOG).
- **Order:** the lead writes the contracts (types, `ISession` additions, module signatures, `package.json` commands, settings, colours and menus). Dev A, Dev B and Dev H work in parallel against them. The lead integrates, then runs `tsc`, the unit and integration tests, and the bundle and VSIX size checks.
- **Tests:** parsers on recorded outputs of every preset format, path normalisation, line filter modes, caps and merging, the blob check, record round trip with findings, payload and outcome with findings, the getDiff trailer and loadPR line sizes, the tool runner with a fake Node tool (stdin, timeout, cancel, `.cmd` refusal), and an integration test that the controller, group and commands exist. Real tools and real CI results are checked by hand (`docs/manual-test.md`).

## DD-15 Out of scope (v1.4)

This entry was first written for v1.1; it sits at the end because it lists what is still left out.

- GitLab submission (FR-63), and GitLab inbox and threads (DD-34).
- MCP (FR-64).
- Applying suggestions (FR-40).
- Learning across PRs (FR-65).
- Webview UI and praise steps.
- Committing, pushing or ignoring `.pr` files automatically.
- *(v1.3)* Desktop notifications, single immediate comments, top-level PR conversation, editing or deleting posted comments, cross-repository inbox, checkout, merge, CI, labels, PR creation, user name and password sign-in, automatic archive cleaning.
- *(v1.4, DD-45)* Bundled analyzers, analysis of a temporary worktree or file copy, VS Code diagnostics as a source, running analyzers automatically or from a Copilot tool, applying analyzer fixes to files, GitLab CI results, installing tools for the reviewer.
