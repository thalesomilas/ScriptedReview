# PRWalker — Design Decisions

Format: context → decision → rationale → consequences. Status: accepted (2026-11-21) unless noted.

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
| No tool combines an LLM-ordered walk, inline anchoring, human verdicts, and a feedback loop | gap analysis (CodeRabbit, Copilot review, Graphite, BugBot, CodeTour) | This is the niche PRWalker fills |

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
- **Decision:** `prwalker_awaitHuman{waitSeconds}` resolves on the first *significant* event: `question` (human asked), `answer` (human answered an LLM question), `sectionDone`, `tourDone`, or `cancelled`, or when the timeout expires (default 300 s, max 1800 s).
  - Verdicts accumulate and are returned as a delta with each resolution.
  - The playbook tells the agent to loop: `startTour → awaitHuman → (reply | editTour) → awaitHuman …` until `tourDone`.
  - **Fallback:** if the agent turn has ended (timeout, user stopped it), the side view shows **Send to Copilot**. It opens chat in agent mode with a prefilled "call prwalker_awaitHuman" prompt (DD-11).
- **Rationale:**
  - This gives the smooth "walk with me" feel, because the LLM answers questions within seconds and in the same thread.
  - It does not depend on the agent loop staying alive.
  - Tool-call round trips within a single agent turn are cheap.
- **Risk (verify):** Copilot may impose a tool-execution timeout. We could not confirm whether one exists, so the loop is built to be safe either way:
  - **No lost events:** a wait that is cancelled (Stop button, client timeout) or superseded by a newer call never consumes queued events. Events stay queued for the next `awaitHuman` call. A timeout still reports the verdict changes made so far.
  - **"next:" line:** every result ends with an explicit `next:` instruction. On a timeout it says "call again".
  - **Idle cap:** results carry `idleSeconds` since the last human action. After `prwalker.maxIdleMinutes` (default 15) of inactivity, a timeout tells the agent to stop polling and end its turn. This avoids burning the agent's request budget while the human is away. **Send to Copilot** resumes.
  - **Schema portability:** tool schemas must work with every agent-mode model. No `$ref`/`definitions`/`oneOf`, every array declares `items`, and descriptions stay ≤ 1024 chars (the OpenAI function limit). `test/unit/toolSchemas.test.ts` enforces this.

## DD-04 Diff rendering: read-only virtual documents pinned to SHAs

- **Decision:** Both sides of the diff are `prwalker-git:` URIs, for example `prwalker-git:/src/a.ts?sha=<sha>&repo=<idx>`, served by a `TextDocumentContentProvider` that runs `git show <sha>:<path>`. The diff is opened with the `vscode.diff` command. The real file extension is kept in the path, so syntax highlighting works.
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

- **Decision:** One `CommentController` (`prwalker`). Each anchored step becomes a `CommentThread` on the step's side URI and range.
  - The current step's thread is `Expanded`; all others are `Collapsed`.
  - Thread `contextValue` encodes `kind` and `verdict`. Verdict buttons are contributed to `comments/commentThread/title` with `when: commentController == prwalker && commentThread =~ /issue/`.
  - The reply box (`commentThread/context`) is used for **Ask** and for free-text answers to questions.
  - Comment bodies are `MarkdownString` with `isTrusted` limited to our `prwalker.openLocation` command, for evidence links.
- **Rationale:** This is native look and theming, and it is the GitHub PR UX that reviewers already know. There is no webview and no CSP or state-sync burden.
- **Also:** A `TextEditorDecorationType` highlights the anchor range (whole lines, subtle background, overview-ruler mark).

## DD-06 Side view: TreeView, not webview

- **Decision:**
  - A TreeView `prwalker.tour` in its own activity-bar container.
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
- **Caps:** configurable via settings (`prwalker.limits.*`). The defaults are in requirements FR-22.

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
- **Keys** (active while `prwalker.active`): `Alt+]` next, `Alt+[` previous, `Alt+A` accept, `Alt+R` reject, `Alt+M` modify, `Alt+S` skip, `Alt+Q` ask, `Alt+N` add a comment. Since v1.2 these are accelerators only; each action also has a visible button (DD-24).

## DD-10 PR acquisition: git-first, host-aware refspecs

- **Decision:** Use the git CLI via `execFile`. The core input is `{base?, head}` refs. A PR number or URL is sugar that maps to:
  - GitHub: `+refs/pull/N/head:refs/prwalker/pr/N`
  - GitLab: `+refs/merge-requests/N/head:refs/prwalker/mr/N`

  The host is detected from the URL or the remote URL (`github.com` / `gitlab`), with a setting override `prwalker.host`. The base comes from the remote HEAD (`refs/remotes/<remote>/HEAD`), else main/master. The diff base is `merge-base(base, head)`.
- **Metadata (FR-06, should):**
  - GitHub REST `GET /repos/{o}/{r}/pulls/{n}`, using `vscode.authentication.getSession('github', ['repo'], {silent:true})`, falling back to an anonymous request.
  - GitLab REST `GET /projects/:id/merge_requests/:iid` with a token from SecretStorage, if one is set.
  - Uses plain `fetch`, no SDKs. Any failure falls back to commit subjects.
- **Rejected:** the built-in `vscode.git` API, because it is thin and less predictable than the CLI. Checking out or using a worktree, because it mutates user state.

## DD-11 Entry point and playbook

- **Decision:**
  - The command `PRWalker: Review a PR…` opens chat with `workbench.action.chat.open` and `{query, mode:'agent'}`, using a prompt built from a template (`src/core/playbook.ts`).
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
  - The LLM replies with `prwalker_reply` using the note id. The reply is delivered to it as a `note` event.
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
  - **Decorations:** on each `prwalker-git` diff document, added head lines get a green background and deleted base lines a red one. Ranges come from the parsed `FileDiff` (pure function `changedRanges`). Unchanged lines are not decorated.
  - **Changed files view:** a second TreeView, "PRWalker Changes", lists the PR's files with a status icon, +/- counts and a reviewed badge when every step in the file has a verdict. Clicking a file opens its diff at the first changed line.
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
  - **Diff editor title bar** (`editor/title`, `navigation` group, `resourceScheme == prwalker-git`): Previous, Next, Add Comment, Finish Review. Editor title actions are always visible, unlike view-title actions.
  - **Side-bar buttons:** the view-title actions are reordered so Previous, Next and Finish come first. The first time a review opens, PRWalker asks once whether to set `workbench.view.alwaysShowHeaderActions` to `true` (user settings). The answer is stored in `globalState` and never asked again.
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
  - Accent colours are contributed theme colours: `prwalker.issueAccent` (orange), `prwalker.contextAccent` (blue), `prwalker.questionAccent` (purple), `prwalker.noteAccent` (yellow). Each has dark, light and high-contrast defaults.
  - One decoration type per kind and role is created once and reused. Decorations are applied to every visible `prwalker-git` editor on editor and session changes.
- **Rationale:** A border and a text label are visible on any background, including green and red diff lines, and in high contrast themes. Marking the other steps tells the reviewer where Copilot looked without opening the tree.
- **Consequences:** The old `prwalker.stepHighlight` colour stays as the tint of the current step.

## DD-26 Reviewer comments: drafts, edit, delete

- **Context:** The reviewer's own comments existed (DD-19), but the only visible entry was the gutter "+", which shows on hover. On a line with an LLM thread, the reply box asked Copilot instead of adding a comment. Comments could not be removed.
- **Decision:**
  - **Two comment controllers.** `prwalker` holds the step threads; its reply box is "Ask Copilot about this step…". `prwalker-notes` holds the reviewer's comments and drafts; its reply box is "Write your comment…", and it alone provides commenting ranges (gutter "+"). This gives each kind of thread its own wording and buttons.
  - **Draft threads.** "Add my comment" (thread action bar, uses the step's anchor), Add Comment (diff title bar, editor context menu, `Alt+N`, uses the selection) and the gutter "+" create an empty, expanded thread on `prwalker-notes` with `contextValue = 'draft'`. Its buttons are **Save Comment** (`prwalker.saveNote`) and **Cancel** (`prwalker.cancelDraft`). Saving creates a `Note` (DD-19) and replaces the draft with the note thread.
  - **Edit and delete.** The note's first comment has `contextValue = 'note'` and two title buttons, Edit (`$(edit)`) and Delete (`$(trash)`). Edit switches the comment to editing mode with Save and Cancel. Delete removes it at once and shows "Comment deleted" with **Undo**.
  - **Session:** `editNote(id, body)` changes the text and queues a new `note` event (replacing an undelivered one). `deleteNote(id)` removes the note and any undelivered `note` event for it, and returns the note for Undo. `restoreNote(note)` puts it back with the same id and queues its `note` event again.
  - Replying in a note thread asks Copilot about that comment (`ask` on the note id), as in v1.1.
- **Rationale:** Native draft threads are the GitHub-style flow reviewers know, and they allow multi-line text. Undo is gentler than a confirmation for a comment the reviewer typed seconds ago.
- **Consequences:** Notes are deleted from the record. Copilot replies to a deleted note go with it.

## DD-27 Reviews in the repository's `.pr` folder

- **Context:** The reviewer wants the review and its report in the project, under a name that identifies the PR or branch and commit. v1.1 kept records in the extension storage (DD-12, DD-18) and exported JSON under the tour title.
- **Decision:**
  - `state/reviewStore.ts` (Node `fs`, no `vscode`) saves each review to `<repo root>/<prwalker.reviewFolder>/<key>/`, default folder `.pr`:
    - `review.json`: the record (v3, below).
    - `review.md`: the report from `format.reportMarkdown(record)`.
  - **Key** (`reviewKey(pr)`): `pr-<n>@<head7>` for GitHub, `mr-<n>@<head7>` for GitLab, else the head ref without `refs/heads/` or `refs/prwalker/`, with every character outside `[A-Za-z0-9._-]` turned into `-`, at most 60 characters, then `@<head7>`. Example: `feature-improvements@280dd01`. No head ref gives `head@<head7>`.
  - **Collisions:** a folder whose `review.json` has a different `recordId` is not overwritten; the new review gets `<key>-2`, `<key>-3`, … The store remembers which folder holds which record id.
  - Writes are atomic (temp file, rename) and chained per file (as in v1.1). Both files are written on every debounced session change.
  - **Record v3** (`ReviewRecord`): `v: 3`, plus `status: 'open' | 'completed'`, `completedAt?`, `cursor?`. On disk, `pr.repoRoot` is `"."`, `files[].hunks` is omitted, and the overview step's body is empty (it is rebuilt from the setting on load). `loadReview(file, repoRoot)` restores these and accepts v2 records (status `open`).
  - **Legacy:** records under the extension storage are listed (marked "older storage"). Opening one saves it into `.pr` and then deletes the old file.
- **Rationale:** The review then lives with the code it is about, can be shared or committed by choice, and survives a reinstall of the extension. The key is readable in a file explorer and stable for a PR at a commit. Storing no absolute path keeps the file portable and free of user names in paths.
- **Consequences:** DD-12's "no files in the repo" no longer holds for reviews; the window state still lives in `workspaceState`. PRWalker never edits `.gitignore`, commits or pushes. "Export Review Record" is replaced by Reveal in File Explorer; "Export Review" becomes Open Report.

## DD-28 Reviews view and resume

- **Decision:**
  - A third TreeView, `prwalker.reviews` ("Reviews"), always visible in the PRWalker container. Two groups, **In progress** and **Completed**, newest first. An item shows the tour title; its description is `<branch or PR> @<head7> · judged/total`, plus `submitted` when it was posted. Icons: `pass-filled` (completed), `circle-large-outline` (in progress), with the open review marked as current.
  - **Open** (click): `loadReview` → SHA check (FR-73) → `session.loadRecord(rec, 'resume')`. Resume keeps the record id, restores verdicts, threads, notes and the cursor, and opens the step at the cursor. No events are queued and no chat is opened.
  - Context menu: Open, Replay from Start (the same record at the overview; DD-32), Open Report, Reveal in File Explorer, Delete Review. Inline: Open Report, Delete Review. Title: Search Reviews…, Refresh.
  - **Delete:** a modal confirmation that names the folders, then `deleteReview` removes them. An open review is closed first (DD-32), and its writer is cancelled.
  - A `FileSystemWatcher` on `<folder>/**/review.json` refreshes the view.
- **Rationale:** The reviewer asked to see completed reviews, remove them and come back to one where they left it. A tree in the existing container needs no new UI surface.

## DD-29 Copilot is called only when the reviewer asks

- **Decision:**
  - Opening, resuming or starting over a review never opens chat and never queues events.
  - When no agent is waiting, **Ask Copilot**, **Answer** and **Check with Copilot** queue their event and open Copilot Chat right away with `continuePrompt()` (in `core/playbook.ts`). There is no "Send to Copilot" toast in between. Verdicts and reviewer comments only queue; they never open chat.
  - The continue prompt tells a new agent that it joins a saved PRWalker review, that it should call `prwalker_awaitHuman` with `waitSeconds: 0`, and that it should read the code at the anchor before answering.
  - The `question` line in the `awaitHuman` result includes the step title, kind, anchor and the first 60 words of the finding (the reviewer's text if modified), so a cold agent can answer without another tool call.
  - The playbook asks the agent to reply to a reviewer comment only when it asks something or when the agent knows something the reviewer needs.
- **Rationale:** The reviewer wants to judge offline and call Copilot deliberately. Asking is already an explicit request, so a second confirmation adds a click and nothing else.
- **Consequences:** The tool contract gains richer `question` lines only; no new tool or event type.

## DD-30 Finishing a review

- **Context:** After judging every finding, the reviewer clicked End Tour. A modal warning said "Copilot will be told the review was cancelled", which looked like an error. It also queued a `cancelled` event although the tour was complete.
- **Decision:**
  - "End Tour" becomes **Finish Review** (`prwalker.finish`, icon `$(pass)`).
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
  - **Delete waits for saves.** Deleting the open review cancels the writer, waits for the in-flight save and the store's write chain (`reviewStore.settled()`), then removes only `review.json`, `review.md` and PRWalker's temp files. The folder is removed only when empty, so the reviewer's own files in it survive.
  - **Damaged files are skipped, not fatal.** The record guard checks the shape deeply. `listReviews` skips a record it cannot read. `loadRecord` validates before it changes the session, and the UI loads and checks a review before it closes the current one. A folder with an unreadable `review.json` is never reused for another review.
  - **Untrusted text cannot run commands.** `render.sanitizeMarkdown()` removes links whose target is not `http:`, `https:` or `mailto:` from every agent-, PR- or reviewer-authored text, after decoding entities and percent-encoding. Only the generated action bar and location links carry `command:` URIs.
  - **No absolute paths on disk.** Before writing, every string in the record and the report has the repository root replaced by `.` and the home folder by `~`.
  - **State keys follow the data.** Session changes are emitted after the event is queued, so `prwalker.hasPendingEvents` is never one step behind. `prwalker.hasTour` (a tour is loaded, stale or not) gates Close Review and Finish Review, so a stale tour can always be closed. Loading another PR while a tour is open flushes its save and emits `cleared`.
  - **Smaller fixes:** drafts and in-place edits survive an `editTour` rebuild; note ids are never reused, so Undo after delete always restores; Windows renames are retried; the Reviews list caches summaries by modification time; Reviews group headers get no review actions; clicking the open review does not reload it.
- **Rationale:** These keep the v1.2 model (DD-27, DD-32) but make each path safe when the disk, the file or the text is not what was expected. None of them adds a UI surface or an LLM contract.

## DD-15 Out of scope (v1.2)

This entry was first written for v1.1; it sits after DD-32 because it lists what is still left out.

- GitLab submission (FR-63).
- MCP (FR-64).
- Applying suggestions (FR-40).
- Learning across PRs (FR-65).
- Webview UI and praise steps.
- Committing, pushing or ignoring `.pr` files automatically.
