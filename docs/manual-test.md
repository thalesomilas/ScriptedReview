# Manual test: ScriptedReview with a real Copilot model

The automated suites cover the tools, the agent loop, the record round trip, the GitHub payload and the UI wiring, but they cannot check three things: how a real model follows the scenario rules, how VS Code renders the comment widgets, and what GitHub does with a real review. This checklist covers them. It takes about 20 minutes.

## Setup

1. Open this repo and press **F5** ("Run ScriptedReview").
2. In the new window, open a git repo that has a PR or branch with a real change (about 5 to 20 files). For the submit part, use a GitHub repo where you can comment on a PR (a test repo is fine).
3. In Copilot Chat, switch to **agent mode**. Open the tools picker and check that the six ScriptedReview tools are enabled.

## 1. Start: the scenario

- [ ] Run **ScriptedReview: Review a PR…**, enter `main..<branch>` (or a PR number), and pick **Quick pass**. Copilot Chat opens with the prompt filled in.
- [ ] Copilot calls `scriptedreview_loadPR`, then `scriptedreview_getDiff` for a few files only, not every file.
- [ ] The first `scriptedreview_startTour` opens with the **setting**: the overview shows Domain, Existing design and Design change, in that order. If Copilot's first call is missing one of them, it gets an error that names the field and fixes it without asking you.
- [ ] The **ScriptedReview Changes** view lists the changed files with `+a −d` counts. Changed lines are green on the head side and red on the base side. Unchanged lines are not coloured.

## 2. Walk: verdicts, modify, notes

- [ ] Click **Next** in the status bar (Alt+] also works) to open each step side by side, centred and highlighted. The thread is expanded on the current step and collapsed elsewhere.
- [ ] The links under the first comment of a finding: **Accept**, **Modify**, **Reject**, **Skip**. On a question: **Answer**. On a context step: no verdict links, only **Previous**, **Next**, **Ask Copilot** and **Add my comment**.
- [ ] **Modify:** the thread switches to a multi-line editor with **Save** and **Cancel**. Save a two-line edit. The thread shows the new text with a "modified" label. Cancel leaves the verdict unchanged. Saving the same text again does nothing.
- [ ] **Skip** marks a finding "skipped". It is not counted as accepted.
- [ ] Click **Add Comment** in the diff title bar on a changed line (or **Add my comment** under a step; Alt+N also works): a draft opens, and after **Save Comment** the comment appears as a thread labelled "You". Copilot answers it on the same thread within seconds (`note` event).
- [ ] Check the gutter "+" on a changed line. If VS Code shows it and it opens a draft, note that. If it does not, use **Add Comment** in the diff title bar (record this in the results).
- [ ] **Reply box:** each thread shows an input. Type a question and press Ctrl+Enter. Copilot answers in the same thread.
- [ ] Reject two `nit` findings with reason "Nit". At the next section boundary, Copilot withdraws any remaining nits, which then show as withdrawn.

## 3. Check with Copilot

- [ ] Click **Check with Copilot** (in the ScriptedReview view). Copilot Chat opens at once when no agent is waiting. Copilot replies in each judged thread: it agrees, or explains why it does not, and it can change the scenario with `scriptedreview_editTour`.

## 4. Record and reopen

- [ ] Close the window, reopen it, and check that the review is saved in `.pr/<key>/review.json` (the tour and verdicts are there).
- [ ] Open the review from the **Reviews** view. It opens at the step you left, the verdicts and comments are there, and no Copilot Chat window opens.
- [ ] **Replay from Start** (Reviews view, context menu) opens the same review at the overview step with the answers in place, and no model call is made (Copilot stays idle). Change one answer. Save happens in the same folder: no new folder appears under `.pr/`.
- [ ] Stale record: check out a branch where the pinned SHA is gone (or delete `refs/scriptedreview/*` in a scratch copy) and open the review. The error names the missing SHA, and the review does not open.

## 5. Pause and resume

- [ ] Click the Stop button in chat while Copilot is waiting. The status bar stops showing "waiting".
- [ ] Click **Ask Copilot** on a step (Alt+Q also works) while no Copilot agent is waiting. Copilot Chat opens at once with the continue prompt. Copilot picks up the question and answers it.
- [ ] While Copilot is busy, a "Send to Copilot" view button appears when updates are pending. Click it: Copilot picks up the pending updates.
- [ ] Optional: set `scriptedreview.maxIdleMinutes` to `1` and leave the tour idle. Within about 6 minutes, Copilot ends its turn with one line instead of polling forever.

## 6. Finish and submit

- [ ] After the last verdict, Copilot gives a 3 to 5 line summary and stops calling tools.
- [ ] **Open Report** opens `.pr/<key>/review.md`. It shows the setting, the accepted and modified findings (with the modified text), skipped items, answered questions, your notes, and rejected items counted by reason.
- [ ] **Submit Review…** on a GitHub PR: the preview lists exactly the accepted and modified findings and your notes. Rejected, skipped and question items are not in it. Lines GitHub cannot anchor are listed in the review body.
- [ ] Cancel the first confirmation: nothing is posted. Then submit with `COMMENT`. The review appears on the PR with the comments on the right lines. The record shows the submitted URL.
- [ ] Submitting the same record again asks a second time.
- [ ] Reload the window (**Developer: Reload Window**). Open the review from the **Reviews** view. The tour, verdicts and notes come back.

## 7. Copilot must not submit

- [ ] Confirm that Copilot never calls a submit tool and never posts to the PR. The tools list has six ScriptedReview tools and none of them submits.

## v1.2: buttons, marks, comments, reviews

Use the `feature/improvements` branch of the sample project (or any branch with about 6 findings). Do not use a keyboard shortcut in this section unless a step says so.

### Acceptance steps 8 to 12 (requirements.md §8)

- [ ] Step 8: walk the review with **Next →** in the status bar and the links under each finding. No shortcut is used. The current step's lines show an orange border and the label `◀ 3/6 · Issue`.
- [ ] Step 9: on a line of `cli.py` with no finding, click **Add Comment** in the diff title bar, type a comment and click **Save Comment**. Edit it, then delete it and click **Undo**. The comment is back.
- [ ] Step 10: judge the last finding. One message says the review is complete and offers **Open Report**. `.pr/feature-improvements@280dd01/review.json` and `review.md` exist. `review.json` contains no absolute path (search for `:\` or `/home/` and find nothing).
- [ ] Step 11: click **Finish Review**. No dialog appears. Close the window, reopen it, open the **ScriptedReview** side bar, find the review under **Completed**, open it. It lands on the step you left. No Copilot Chat window opens. Click **Ask Copilot** on one step: Copilot Chat opens at once.
- [ ] Step 12: in the **Reviews** view, delete an older review. One confirmation appears. The folder is gone.

### Side-bar buttons

- [ ] The first time a review opens, a message offers to show the side-bar buttons all the time, with **Show Always** and **Not Now**.
- [ ] Click **Not Now**. Open another review. The message does not appear again.
- [ ] In a fresh profile, click **Show Always**. The setting `workbench.view.alwaysShowHeaderActions` is `true` in user settings, and the Previous, Next and Finish buttons show in the side bar without hover.

### Marks in three themes

- [ ] In a dark theme, the current step's border, tint and label are visible on the green and red diff lines. The other steps have a thin border and a `● 4/6` label.
- [ ] In a light theme, the same marks are visible.
- [ ] In a high-contrast theme, the same marks are visible, and the label text is readable.
- [ ] A line with your own comment has a thin yellow border.

### Own comments

- [ ] Click the gutter **+** on a line with no finding. A draft opens on the reviewer-comment controller (its reply box says "Write your comment…"). Type text and click **Save Comment**. The comment is saved.
- [ ] Open a new draft and click **Cancel**. The draft disappears and nothing is saved.
- [ ] Delete a saved comment. The message "Comment deleted" shows **Undo**. Click **Undo**. The comment comes back with the same text.
- [ ] Edit a saved comment, click **Save**. Copilot answers it in the same thread.

### Walking and Copilot

- [ ] Accept, reject and modify findings. No Copilot Chat window opens for these.

### Finishing

- [ ] With open findings, click **Finish Review**. An information dialog (not a warning) says how many are open, with **Finish Anyway**, **Close for Now** and **Show Open Finding**. **Show Open Finding** goes to the first open finding. Click **Finish Anyway** on another run: the review is saved as completed, and `review.md` lists the open findings. Click **Close for Now** on a third run: the review stays in **In progress**.
- [ ] With all findings judged, **Finish Review** shows no dialog. Copilot is not told that the review was cancelled.

### Deleting a review

- [ ] Click **Delete Review** on a review in the **Reviews** view and confirm. The folder `.pr/<key>/` is removed from disk.
- [ ] Multi-delete: select three reviews (Ctrl+click), click **Delete Review**. One confirmation lists the three folders. Confirm: all three folders are removed from disk.

### Lifecycle (DD-32)

- [ ] Click **Finish Review** on a complete review. The **Tour** view is empty (its welcome shows). No threads or marks remain in the diff.
- [ ] Reopen the finished review from the **Reviews** view. All comment threads come back, with your verdicts and your own comments.
- [ ] With one review open, open another from the **Reviews** view. The first review closes and is saved. It shows under **In progress** and keeps its last step. The second one opens.
- [ ] Click **Close Review**. No dialog appears. The review stays in **In progress**, and the **Tour** view is empty.
- [ ] Run **Search Reviews…** from the **Reviews** title bar and type a step title from one review. That review is listed. Pick it: it opens.

## v1.2 hardening

Use a scratch copy of the sample project, so that the read-only and locked-file steps do not touch your work.

- [ ] Make the `.pr` folder read-only (or lock a `review.json` in an editor on Windows), then judge a finding. One error appears: "ScriptedReview could not save the review". Close the review: a modal dialog offers **Close Anyway**. Only **Close Anyway** clears the review. Make the folder writable and close again: it saves.
- [ ] Open a review, judge a finding, and delete the same review in the **Reviews** view while the save is still running. No error appears, and the folder is gone afterwards (it is not written again).
- [ ] Make the agent load a new PR while a tour is open with an out-of-date head. **Close Review** works and the Tour view is empty.
- [ ] Right-click the **In progress** or **Completed** group in the **Reviews** view. The menu has no **Delete Review**, **Open Report** or **Reveal** entries.
- [ ] Start a tour, add a draft comment on a line with no finding (do not save it). Ask the agent to edit the tour (Copilot calls `scriptedreview_editTour`). The draft is still open with its text.
- [ ] Delete one of your saved comments, add another comment, and press **Undo** on the delete message. Both comments are back.
- [ ] Ask the agent to put `[x](command:scriptedreview.accept)` in a finding's body (or edit a step file so that the body contains it). The text shows as plain `x` and clicking it does nothing: no finding is accepted.
- [ ] Click the open review in the **Reviews** view while a draft comment is open. The draft stays and the current step is shown (no reload).

## v1.3 review manager

Use a test repository on GitHub that you can comment on, with two open PRs: one that requests a review from you, and one that you did not open yourself. Use a second account or a team member for the replies. Keep the output channel (**Output → ScriptedReview**) open.

### Connection

- [ ] Run **ScriptedReview: Connect to GitHub…** and pick **Sign in with VS Code**. Approve the account. A message says "Connected to GitHub as @your-login". The Reviews view title shows `@your-login`.
- [ ] Pick **Disconnect**. A message says "Disconnected from GitHub". The inbox shows the Connect to GitHub… row. VS Code's Accounts menu still lists the session (expected).
- [ ] Connect again with **Use a personal access token…**. Paste a wrong token: an error says GitHub did not accept it, and nothing is saved. Paste a good token: the login is shown.
- [ ] Search your settings and the `.pr` folder for the token text. It is not there (it is in SecretStorage).
- [ ] Set `scriptedreview.github.server` to a GitHub Enterprise Server address, if you have one. Connect with the account: the detail says which setting to set (`github-enterprise.uri`). The token route still works. Set the server back to `https://github.com` afterwards.

### Inbox

- [ ] Reviews: **Needs my review** lists the PR that requests your review, with `author · age` in the description.
- [ ] **My reviews** lists a PR you reviewed, with your state and "N new commits" after a new push.
- [ ] **Archive** is hidden while it has no items.
- [ ] Set `scriptedreview.github.refreshMinutes` to `0`. Refresh still works from the title button.

### Badge and new replies

- [ ] The other account replies to one of your comment threads. Within the refresh time (or click **Refresh**), the PR shows a `②` badge, the label is coloured, and the activity bar badge counts it. No pop-up appears.
- [ ] Open the PR. The flag stays until you open the thread in **Conversation**. Then it is cleared.
- [ ] Set `scriptedreview.github.notifyBadge` to `false`. The activity bar badge disappears; the inbox badges stay.

### Find and open

- [ ] Click **Find…** and enter the number of the PR that does not request your review. It opens in the **Review** view.
- [ ] Enter the URL of a PR in another repository. It shows **Open on GitHub** only.
- [ ] While a PR is open, the **Review** view is shown above the **Reviews** view. Close the PR (Close): the Review view disappears.

### Review without a walk

- [ ] Open a PR and add one comment on a changed line with **Add my comment**. No Copilot chat opens, and the Review view shows **My comments (1)**.
- [ ] Click **Submit to GitHub…** and pick **Comment**. The preview lists the comment. Confirm once. GitHub shows one review with the comment.
- [ ] On a PR with no walk, **Finish Review** completes at once, with no dialog.

### Submit with each outcome

- [ ] Submit with **Approve** on a PR with no comments: GitHub shows the review as approved.
- [ ] Submit with **Request changes** after you accept a finding: the suggested outcome is listed first, marked "(suggested)". GitHub shows changes requested.
- [ ] A second submission of the same review asks for confirmation and names the first one. It posts only the new items.

### Posted comments are shown once

- [ ] After a submission, the comment appears as a GitHub thread in the diff. The local thread for the same line is not shown. The walk step shows the posted icon, and clicking it opens the GitHub thread.
- [ ] Make a comment that cannot be matched (edit it on GitHub before submitting, if needed). Its local thread stays, labelled "Posted", with a link.

### Conversation

- [ ] Click a GitHub thread in **Conversation**. The diff opens with the thread expanded.
- [ ] **Post Reply** with text: the reply appears on GitHub. Nothing is posted before the click.
- [ ] **Resolve** the thread: it moves to **Resolved**. **Unresolve** brings it back.
- [ ] **Draft reply with Copilot**: Copilot (agent mode) writes a draft labelled "Draft by Copilot — not posted", with an optional assessment. Check GitHub: nothing has been posted. Click **Discard** on one draft and **Post** on another: only the second appears on GitHub.

### Changes since my review

- [ ] Push a new commit to the reviewed PR. Refresh. The PR's About page offers "Changes since your review @…" with the number of commits. Open it: the review covers only the new commits.
- [ ] Force-push the PR branch. The offer says the history was rewritten and shows the full PR.

### Archive and Clean Archive

- [ ] Merge a PR that you reviewed. Refresh. It moves to **Archive** with "merged …" in the description.
- [ ] Run **Clean Archive…**. The modal lists the reviews. Reviews you changed in the last 24 hours are kept. Confirm: their folders are removed from `.pr`, and `git for-each-ref refs/scriptedreview` no longer lists their refs.

### GitHub Enterprise Server (if available)

- [ ] With the server set and the same origin in `github-enterprise.uri`, the inbox lists the PRs of the server's repositories. A PR of github.com is not listed.

## v1.4 Static analysis

Use a PR whose branch has a few known problems per language. Install the tool first (`ruff`, `eslint`, `tsc`, `clang-tidy`, `cppcheck`, `cargo clippy`, `dart`, `pmd`, `semgrep`); a missing tool must show "not found", not an error. Use the project's own config files.

### Per language

| Check | Steps | Expected |
|---|---|---|
| Python, ruff (stdin) | Open a Python PR that is **not** checked out. Run Static Analysis… | ruff rows with findings on added lines only; no "files differ" row |
| JavaScript, ESLint (stdin) | Open a JS PR that is not checked out. Run Static Analysis… | First run shows the consent modal and names eslint ("loads eslint.config.js"). Run Without Them skips it. Run allows it; the findings appear |
| TypeScript, tsc (workspace) | Open a TS PR **not** checked out, then run | Row "tsc: N files differ from the PR head — check out <branch> to analyze them". With the PR checked out, errors appear on the changed lines |
| C/C++, clang-tidy (workspace) | Same two runs with a `compile_commands.json` | As tsc |
| C/C++, cppcheck (file list) | Checked out, run | Findings with the cppcheck rule id (for example `unreadVariable`); style findings are notes and hidden by the default minLevel |
| Rust, clippy (workspace) | Checked out, run | Consent names clippy. Results with `clippy::` rule ids and Accept on a MachineApplicable fix gives a suggestion block on submit |
| Dart (workspace) | Checked out, run | `unused_import`-style rules, warning and error levels |
| Java, PMD (path setting) | Set `scriptedreview.analysis.paths` → `pmd` to the PMD folder (machine scope; set it in User settings). Run | PMD findings on changed Java files. Without the setting, PMD is not in the run |
| Java, Checkstyle (path setting) | Set `scriptedreview.analysis.paths` → `checkstyle` to the jar. Run | Checkstyle findings; without the setting the row says "set scriptedreview.analysis.paths" |
| Any language, Semgrep | Add `.semgrep.yml` to the repo, run | Semgrep findings with the rule link |

### CI results and SARIF

| Check | Steps | Expected |
|---|---|---|
| GitHub check-run annotations | Connected GitHub PR whose CI puts annotations on the head commit. Run | Rows "GitHub checks" with findings; the lines show as threads |
| Code scanning | Repository with code scanning. Run | "GitHub code scanning" row with alerts |
| Code scanning unavailable | Repository without Advanced Security. Run | "GitHub code scanning" row is muted with no message (403 → unavailable) |
| Import SARIF, right commit | Import a SARIF file whose `versionControlProvenance` names the head SHA | Findings added; existing ones unchanged; Run Again keeps them |
| Import SARIF, wrong commit | Import a SARIF file for another commit | Run row "skipped" with the reason; no findings added |

### Reviewing

| Check | Steps | Expected |
|---|---|---|
| Same line, two comments | A line with a Copilot step and an analyzer finding | Two threads on the line, each with its own author (the tool name for the finding) |
| Verdicts | Accept, Reject (with reason), Modify and Skip on a finding | Thread title shows the verdict; the review view counts pending findings; Finish is not blocked by pending findings |
| Bulk actions | Accept All on a tool node, then Reject All… | Only that tool's pending findings change |
| Ask Copilot on a finding | Type a question in the finding's thread, run Ask Copilot | The agent answers with `scriptedreview_reply` in that thread; it does not restate the finding as an issue |
| getDiff trailer | Ask Copilot to review the PR | `scriptedreview_loadPR` summary has one `analysis:` line; `scriptedreview_getDiff` on a file with findings ends with `analysis:` lines (`sa:3 L42 warning ruff F401 — …`) |
| Submit with a suggestion | Accept a finding with a one-line fix, then Submit to GitHub… | The posted comment has a `suggestion` block; the review outcome is Request changes only for accepted error-level findings |
| Run Again keeps verdicts | Judge some findings, Run Static Analysis… again | Same findings keep their verdict; a judged finding no longer reported shows "no longer reported" |
| Caps with a noisy tool | Run a tool that reports hundreds of findings (or a large lint baseline) | At most 50 findings shown, at most 5 per rule; the run row says how many were dropped |
| Report | Finish the review, open `review.md` | "Static analysis" section with one line per run and findings grouped as Accepted, Modified, Rejected, Skipped and Pending |

### Safety

| Check | Steps | Expected |
|---|---|---|
| Windows launcher refused | Set `scriptedreview.analysis.paths` → `ruff` to a `.cmd` file (User settings) | Row "ruff: refused …"; nothing runs |
| Workspace settings cannot set paths | Put `scriptedreview.analysis.paths` in the repo's `.vscode/settings.json` | The setting is ignored (machine scope) |
| No Copilot tool runs analyzers | Ask Copilot to run ESLint or Static Analysis | Copilot has no tool for it; it can only read results |
| Remote window | Open the repo in a remote window (WSL, SSH) and run | Tools run in the remote environment; the note explains where the tool was found |

## What to record

Add a line for each failed v1.4 check with the tool name and version, the language, whether the PR was checked out, the ScriptedReview output channel log (**Output → ScriptedReview**), and what the Review view showed.

## What to record (earlier versions)

Add a line for each failed v1.3 box with the GitHub server (github.com or GHES) and the VS Code version.

For each failed box, note the model used (for example GPT-4.1, Claude, or Gemini), what the agent did, and the ScriptedReview output channel log (**Output → ScriptedReview**). For the gutter "+" and the reply box on a note, record what VS Code showed.
