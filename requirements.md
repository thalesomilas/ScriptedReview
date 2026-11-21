# PRWalker — Requirements

Status: v1.2 draft (reviewer ergonomics, reviews in the repository) · 2026-11-21. Previous baselines: v1.1 (scenario, record, submission), v1.0.

## 1. Problem

LLM-assisted review (Copilot / Claude in chat) produces a long block of text. The reviewer then has to find each referenced location in the code, read the surrounding diff, and decide whether the comment is right. Reading the AI's review plus cross-referencing it often takes as long as reviewing the PR by hand.

Evidence that motivates the design (full report in `dd.md` §0):

- AI adoption increases PR volume and size; review time rises with it. Faros 2025 telemetry: +98% PRs/dev, +154% PR size, +91% review time (correlational).
- Most AI review comments get rejected, mostly as false positives or because they don't fit team practice. A CodeRabbit study (preprint) found 56% rejected, and 43% of the rejections were false positives. Precision matters more than recall.
- The order files are reviewed in changes what reviewers find (Fregnan et al.: files shown earlier get more comments). Two-thirds of developers want dependency-aware ordering instead of alphabetical.
- Context switching between review text and code was the top pain point in industrial interviews (WirelessCar, ESEM 2025).
- No shipping tool combines all four of: an LLM-ordered walk, inline anchoring, per-finding human verdicts, and those verdicts fed back to the LLM.

## 2. Vision

> The LLM **directs a review like a short film**. It sets the scene (domain, existing design, design change), then walks the human through the changed code scene by scene. It opens the diff at the right spot, pins its comments to the exact lines, and asks what it cannot know. The human answers each comment with accept, modify, reject or skip, and can add comments of their own. Everything is recorded, so the same review can be replayed, changed and checked again. When the human is done, the review can be submitted to the PR.

PRWalker is a **lightweight VS Code extension** that exposes Language Model Tools. Copilot agent mode (with any model, e.g. Claude) calls these tools to load a PR, read its diff efficiently, author the scenario, and exchange events with the human. The human-side features (verdicts, notes, replay, submission) work without the LLM, except where the LLM is asked to answer.

Design principles (v1.1, extended in v1.2):
- **Simple for the LLM.** One scenario format (the tour), a few fixed fields, no second file format. Every rule is in the tool descriptions and the playbook.
- **Simple for the human.** One visible button per answer, with a key as an accelerator. Changed and commented lines are visible without reading the tree.
- **Reproducible.** A review is a record. Replaying a record yields the same steps, anchors and answers, without calling the LLM.
- **Human decides.** Only the human can submit a review to the PR, and only after a preview and a confirmation.

## 3. Stakeholders and actors

| Actor | Goal |
|---|---|
| Reviewer (human) | Understand and judge a PR quickly; keep only findings they agree with; add their own comments; reproduce and correct the review later; submit it to the PR. |
| LLM agent (Copilot agent mode) | Read the PR cheaply, author the scenario, explain code on visible comments, react to human answers and checks. |
| PR author (indirect) | Receives a short, high-signal review with the reviewer's own wording. |

## 4. Functional requirements

Priority: **M** = must, **S** = should (if time allows), **C** = could (backlog). Requirements marked *(v1.1)* are new in this version.

### 4.1 PR acquisition
| ID | Pri | Requirement |
|---|---|---|
| FR-01 | M | Load a change set from **two git refs** (base, head) in the current workspace repository, with no network access. |
| FR-02 | M | Load a **GitHub PR** by number or URL by fetching `refs/pull/<n>/head` from the matching remote. |
| FR-03 | M | Load a **GitLab MR** by number or URL by fetching `refs/merge-requests/<n>/head`. |
| FR-04 | M | Resolve the base: an explicit ref, else the remote default branch, else `main`/`master`. Use the merge-base as the diff base. Pin both sides to commit SHAs. |
| FR-05 | M | Never modify the working tree, index, or current branch. Fetched refs go under `refs/prwalker/*`. |
| FR-06 | S | Fetch PR/MR title and description: GitHub via VS Code GitHub authentication (anonymous for public repos), GitLab via an optional token stored in SecretStorage. If unavailable, fall back to commit subjects. |
| FR-07 | M | Detect renames (`-M`), binary files, and very large files. Report them in the summary instead of failing. |

### 4.2 LLM tools (Copilot agent mode)
| ID | Pri | Requirement |
|---|---|---|
| FR-10 | M | `prwalker_loadPR`: returns a compact summary: refs/SHAs, title/body (truncated), commit subjects, and a file list with status, +/- counts and hunk count. **No hunks** in this result. |
| FR-11 | M | `prwalker_getDiff`: returns the unified diff of one file, **annotated with base/head line numbers**. Paged, with a continuation cursor when large. |
| FR-12 | M | `prwalker_startTour`: accepts a structured scenario (title, **setting**, mode, sections, steps). Validates it and renders it. On invalid input, returns **instructive errors** and renders nothing. |
| FR-13 | M | `prwalker_editTour`: add, update or withdraw steps of the running tour, so the LLM can adapt to verdicts and add context later. Withdrawn steps stay visible as "withdrawn: <reason>". |
| FR-14 | M | `prwalker_reply`: appends an LLM reply to a step's comment thread **or to a reviewer note**, e.g. an answer to a question or a check. |
| FR-15 | M | `prwalker_awaitHuman`: long-polls until the next significant human event (question, note, check, section finished, tour finished) or a timeout. Returns events plus a compact verdict delta. `waitSeconds: 0` returns the current state immediately. Honours cancellation. |
| FR-16 | M | Every tool result is compact, structured text designed for low token use. |
| FR-17 | S | Tools can be referenced in prompts (`#prwalker…`) and carry user-facing descriptions and icons. |

### 4.3 Scenario model and guardrails
| ID | Pri | Requirement |
|---|---|---|
| FR-20 | M | Step kinds: `overview` (the scenario's **setting**, first step), `context` (explanation anchored to code, **no verdict**, visible as a comment thread), `issue` (finding needing a verdict), `question` (the LLM asks the human), `skim` (mechanical/generated changes collapsed into one step with a reason). |
| FR-21 | M | An issue carries: title, body, severity (`blocker`/`major`/`minor`/`nit`), confidence (`high`/`medium`/`low`), category (one of bug, security, performance, design, maintainability, test, readability), `why` (consequence, one sentence), optional evidence links (file:line), optional `verify` hint, and an optional suggested replacement. |
| FR-22 | M | Caps, enforced by the validator and configurable: max steps (default 20), max issues (default 10), max questions (default 3), max body words (default 100; context 60), max title words (12), max suggestion lines (20). Steps that are both `minor`/`nit` and `low` confidence are rejected with advice to drop them or turn them into a question. |
| FR-23 | M | Anchors are validated against the pinned SHA: the file exists on that side and the lines are within range. A warning (not an error) is issued if an issue is not near a changed hunk. |
| FR-24 | M | A tour has a mode, `quick` (issues and questions, ≤10 steps recommended) or `full` (also context steps), chosen by the LLM based on the user's request. |
| FR-25 *(v1.1)* | M | **Setting (act I).** `startTour` requires `setting: {domain, existingDesign, designChange}`, each a short text (domain ≤ 40 words, the other two ≤ 80 words). The overview step shows them in this order, so the reviewer learns the domain, the existing design and the design change before the first finding. |
| FR-26 *(v1.1)* | M | **Scenes on code.** The LLM may add `context` steps at any time, through `startTour` or `editTour` add, anchored to lines. They appear as visible comment threads and need no verdict. A reviewer can reply to them with Ask. |

### 4.4 Walkthrough UI
| ID | Pri | Requirement |
|---|---|---|
| FR-30 | M | Opening a step shows a **side-by-side diff** (base ↔ head at the pinned SHAs) of the step's file, scrolled to the anchor (centred), with the anchor range highlighted. |
| FR-31 | M | The step's content is shown as a **native comment thread** on the anchor lines, rendered as markdown: severity/confidence/category badges, why, verify, evidence links, and the suggestion as a code block. |
| FR-32 | M | Other steps in the same file appear as collapsed threads. The current step's thread is expanded. |
| FR-33 | M | Verdict actions on the thread and via commands/keys: **Accept**, **Modify** (edits the finding text in place and saves it as the reviewer's version), **Reject** (with an optional one-click reason: false positive, already handled, out of scope, nit, disagree), **Skip** (not decided now), **Ask** (free-text question to the LLM). Context steps only offer **Next** and **Ask**. |
| FR-34 | M | Question steps let the human pick one of the LLM's options or type a free answer. |
| FR-35 | M | A **PRWalker side view** (tree) lists sections and steps with verdict icons and `file:line`. Clicking a step opens it. The view title shows progress. |
| FR-36 | M | Status bar item "PRWalker 3/12" plus Next/Previous commands and keybindings, active only while a tour is running. *Extended by FR-82 (v1.2): Previous and Next are their own status bar buttons.* |
| FR-37 | M | The overview step opens a read-only markdown preview with the setting (domain, existing design, design change) and the map of sections. |
| FR-38 | — | *Superseded by FR-33 (Modify).* |
| FR-39 | S | Command "Open working-tree file" from a step, to use full language features. |
| FR-40 | C | Apply a suggestion to the working tree via WorkspaceEdit (with confirmation). |
| FR-41 *(v1.1)* | M | **Visible changes.** Changed lines are highlighted in the diff: added lines green on the head side, deleted lines red on the base side. Unchanged lines are not highlighted. |
| FR-42 *(v1.1)* | M | **Changed files view.** A second tree, "PRWalker Changes", lists the changed files with status, +/- counts and a badge for reviewed files. Clicking a file opens its diff at the first changed line. |
| FR-43 *(v1.1)* | M | **Own comments.** The command "Add Comment" (keybinding `Alt+N`) adds a reviewer comment on the current line or the selection of the PR diff. It is pinned to the PR's SHAs, shown as a thread labelled "You", and listed in the record. A gutter "+" on changed lines is a should (S), because whether VS Code routes the gutter action to the extension is verified only by hand. |

### 4.5 Human ↔ LLM loop
| ID | Pri | Requirement |
|---|---|---|
| FR-50 | M | Human events (verdicts, questions, notes, checks, section/tour completion) are queued in the session and delivered via `prwalker_awaitHuman`. |
| FR-51 | M | If no agent is waiting, the view offers **"Send to Copilot"**, which opens Copilot Chat (agent mode) with a prefilled prompt telling the agent to call `prwalker_awaitHuman`. |
| FR-52 | M | Command **"PRWalker: Review a PR…"** asks for a PR number/URL or two refs and a mode, then opens Copilot Chat with the built-in review playbook prompt filled in. |
| FR-53 *(v1.1)* | M | **Check with Copilot.** The command "Check with Copilot" (button in the side view) sends every judged step to the agent as a `check` event: the verdict, the reason, and the reviewer's modified text. The agent answers in each thread (agree, or explain why not) and may update the scenario with `editTour`. The reviewer may check at any time, also while replaying a record. |
| FR-54 *(v1.1)* | M | The LLM answers a note the reviewer left (`note` event) with `prwalker_reply` on the note's thread, the same way it answers questions. |

### 4.6 Output
| ID | Pri | Requirement |
|---|---|---|
| FR-60 | M | **Export review** produces a markdown summary in an untitled editor: PR info, the setting, **accepted and modified findings** (file:line, severity, the text as modified), skipped items, answered questions, the reviewer's own notes, and rejected items as counts per reason. |
| FR-61 | M | Tour and verdict state persist per workspace and are restored after a window reload. A tour is marked stale if the pinned SHAs no longer exist. |
| FR-62 | M | **Submit review to the PR** (GitHub, *v1.1*): "Submit Review…" builds one GitHub review from the accepted and modified findings (as the reviewer's text) and the reviewer's notes. Rejected, skipped and question items are not posted. Lines that GitHub cannot anchor go into the review body with `file:line`. Before submitting, a preview shows exactly what is posted, and an explicit confirmation is required. The event is `COMMENT` by default; the reviewer may pick `REQUEST_CHANGES` or `APPROVE`. The LLM has no tool to submit. The submitted review's URL is recorded. Submitting the same record twice asks for confirmation. |
| FR-63 | C | GitLab: submit the same content as merge-request discussions. Not in v1.1, because the position API needs base, start and head SHAs and cannot be verified here without a GitLab server. |
| FR-64 | C | MCP server exposing the same core so other agents (e.g. Claude Code CLI) can drive PRWalker. |
| FR-65 | C | Per-repo learning: acceptance rate per category, fed into the playbook. |

### 4.7 Scenario record and replay (v1.1)
| ID | Pri | Requirement |
|---|---|---|
| FR-70 | M | **Auto-record.** Every change of a review (scenario, verdicts, modified text, answers, thread messages, notes, submission) is saved to a review record, debounced, in the extension's storage (not in the repository). One record per review; the record holds the PR snapshot with pinned SHAs. |
| FR-71 | M | **Record file.** "Export Review Record…" saves the record as JSON to a path the reviewer chooses, so it can be kept or moved. |
| FR-72 | M | **Replay.** "Replay Review…" lists the saved records (PR, date, judged/total). The chosen record opens as a new session from the beginning, with the recorded verdicts, answers and notes already in place. The reviewer can change any of them, and Save writes a new record with `parentId` set to the replayed one. Replay calls no LLM: the recorded steps, anchors and LLM replies are shown as they were. |
| FR-73 | M | **Stale check.** A record whose pinned SHAs are no longer in the repository is shown as stale and cannot be replayed, with a message saying which SHA is missing. |
| FR-74 | — | *Dropped in v1.2 (DD-32): replay no longer makes a copy, so there is no parent to compare with.* |

*FR-70 and FR-71 revised in v1.2 (FR-87, DD-27):* records are saved to the repository's `.pr/<key>/` folder instead of the extension storage, and "Export Review Record…" is replaced by "Reveal in File Explorer". *FR-60 revised in v1.2 (FR-95):* "Export Review" becomes "Open Report", which opens `review.md`.

*FR-72 revised in v1.2 (DD-32):* "Replay from Start" opens the **same** record at the overview step with every answer in place. Changes are saved into that review. No new record and no `parentId` are created; `parentId` is only read from v1.1 records.

### 4.8 Reviewer ergonomics and review history (v1.2)

These requirements come from the first hands-on review of the sample project (§9, v1.2). They change how the reviewer sees and controls the walk. The LLM contract does not change, except where noted.

| ID | Pri | Requirement |
|---|---|---|
| FR-80 | M | **Visible controls.** Every walk action (Previous, Next, Accept, Reject, Modify, Skip, Answer, Ask Copilot, Add my comment, Finish) is reachable through a visible, labelled control. Keyboard shortcuts are accelerators and appear only in tooltips. No message tells the reviewer to press a key combination. |
| FR-81 | M | **Action bar in each thread.** The first comment of every step thread ends with a row of labelled links with icons: the verdicts for an issue (Accept, Reject, Modify, Skip), Answer for a question, and for every step Previous, Next, Ask Copilot and Add my comment. Withdrawn steps show only Previous and Next. |
| FR-82 | M | **Always-visible navigation.** While a review is open, the status bar shows `← Previous`, the step position with the number of open findings, and `Next →`. The PR diff editor's title bar shows Previous, Next, Add Comment and Finish Review. |
| FR-83 | S | **Side-bar buttons without hover.** The first time a review opens, PRWalker offers once to show the side bar's view buttons all the time (the VS Code setting `workbench.view.alwaysShowHeaderActions`). It changes the setting only if the reviewer agrees, and does not ask again. |
| FR-84 | M | **Commented lines stand out.** The lines of the current step are marked differently from the diff colours: a thick left border in the step kind's colour (issue, context, question), a tinted background, and a label after the first line (`◀ 2/6 · Context`). Lines of other steps in the visible file get a thin border in their kind's colour. Lines with a reviewer comment get a thin border in the note colour. The overview ruler shows the same colours. |
| FR-85 | M | **Own comment on any line.** The reviewer can add a comment on any line of a PR diff, also on lines with an LLM thread and on lines without any finding. Entry points: "Add my comment" in each step's action bar (uses the step's lines), the Add Comment button in the diff title bar, the editor context menu, the gutter "+", and `Alt+N`. Each opens a native draft thread with a multi-line box and the buttons **Save Comment** and **Cancel**. |
| FR-86 | M | **Edit and delete own comments.** A reviewer comment shows Edit and Delete buttons. Edit changes the text in place. Delete removes the comment at once and offers Undo. Copilot receives an edited comment again as a `note` event. A deleted comment that Copilot has not received yet is never sent. |
| FR-87 | M | **Reviews in the repository.** Each review is saved under `<repo root>/.pr/<key>/` as `review.json` (the record) and `review.md` (the report). The key names the PR and the head commit: `pr-42@1a2b3c4` (GitHub), `mr-42@1a2b3c4` (GitLab), or the head branch for git ranges, for example `feature-improvements@280dd01`. A second review of the same PR and commit gets a suffix (`-2`). The folder is set by `prwalker.reviewFolder` (default `.pr`). Both files are rewritten on every change, debounced. PRWalker does not edit `.gitignore`; the reviewer decides whether to commit the folder. |
| FR-88 | M | **Portable record.** A record in `.pr` holds no absolute paths: `pr.repoRoot` is stored as `.` and filled in from the workspace when the record is opened. The record also stores its status (`open` or `completed`), the completion time and the reviewer's position (`cursor`). Lazily filled diff statistics (`files[].hunks`) and the overview text that the setting already holds are not stored. Records of v1.1 (`v: 2`) still open. |
| FR-89 | M | **Reviews view.** A "Reviews" view in the PRWalker side bar lists the saved reviews in two groups, **In progress** and **Completed**, newest first. Each entry shows the tour title, the PR or branch with the short commit, judged/total, and whether it was submitted. Records written by v1.1 to the extension storage are listed too and move to `.pr` when opened. The view refreshes when files in `.pr` change. |
| FR-90 | M | **Reopen with the last state.** Clicking a review opens it where the reviewer left it: same verdicts, modified texts, answers, threads, comments and current step. Opening a review calls no LLM and opens no chat. The view says that Copilot joins when the reviewer asks something. "Replay from Start" opens the same review at the overview step (FR-72 as revised). Opening a review while another is open closes the other one first, saved. |
| FR-91 | M | **Remove reviews.** "Delete Review" removes the selected reviews' folders (record and report) after one confirmation that lists them. Several reviews can be selected. An open review is closed first. |
| FR-92 | M | **Ask is the only LLM trigger offline.** When no Copilot agent is waiting, Ask Copilot, Answer and Check with Copilot queue the event and open Copilot Chat with a continue prompt at once, without an extra notification. Verdicts and own comments never open the chat. The continue prompt and the `awaitHuman` result carry enough context (step title, anchor, finding text, at most 60 words) for an agent that joins a saved review cold. |
| FR-93 | M | **Finish without alarm.** "End Tour" becomes **Finish Review**. When every finding is judged, finishing asks nothing: the review is saved as completed, the walkthrough closes, and the reviewer sees where the report is, with Open Report. When findings are still open, an information dialog (not a warning) says how many and offers **Finish Anyway** (completed, the open findings are listed in the report), **Close for Now** (stays in progress) or **Show Open Finding**. Copilot is told the review was cancelled only when it ends with open findings. |
| FR-94 | M | **Completion notice.** When the last open item is judged, the review is marked completed and the reviewer sees one information message with Open Report, Submit Review… (GitHub PRs only) and Finish Review. |
| FR-95 | S | **Report file.** `review.md` contains the PR and commit, the status, a count of verdicts, the setting, accepted and modified findings with the reviewer's wording, skipped items, answered questions, the reviewer's comments with Copilot's replies, rejected items per reason, and the context steps read. "Open Report" opens this file. |
| FR-96 | M | **Clean close (DD-32).** Leaving the walkthrough (Finish Review, Close Review, or opening another review) always saves the review and then removes the tour, the threads, the marks and the window state. The Tour view then shows its welcome. A review is never left half-ended. "Close Review" keeps the review in progress and asks nothing. |
| FR-97 | M | **Search reviews.** "Search Reviews…" (Reviews view title and command palette) lists every saved review and filters by title, PR or branch, commit, status and step titles. Picking one opens it. |

## 5. Quality requirements

| ID | Quality | Requirement |
|---|---|---|
| QR-01 | Lightweight | No runtime npm dependencies. Bundled `dist/extension.js` < 200 KB. Activation < 50 ms (lazy: on command/tool/view). |
| QR-02 | Safety | Read-only with respect to the user's working tree. Git is invoked via `execFile` with argument arrays, never a shell. LLM-supplied refs and paths are validated, and `--` is used before paths. |
| QR-03 | Speed for the human | Target < 10 s per step to judge: one click (or key) per verdict, the anchor is centred, and reasoning is ≤ 100 words. |
| QR-04 | Token economy | `loadPR` result < 3 KB for a 50-file PR. `getDiff` pages ≤ ~400 lines. Other tools return < 1 KB. |
| QR-05 | Robustness | Windows paths, non-ASCII paths (`core.quotepath=off`), renames, binary files, and deleted/added files are handled. Large PRs degrade gracefully. |
| QR-06 | Privacy | The extension makes no network calls of its own except git fetch, the optional PR/MR metadata request, and the GitHub review submission, which only the reviewer triggers. No telemetry. Review records stay on the machine, in the repository's `.pr` folder (v1.2); they contain no tokens and no absolute paths, and PRWalker never commits or pushes them. |
| QR-07 | Testability | All git/diff/tour/record/submission logic is pure TypeScript with no `vscode` import, and covered by unit tests (vitest). The UI is covered by an integration test. |
| QR-08 | Compatibility | VS Code ≥ 1.100. Works with any Copilot chat model that supports agent mode tools. Tool schemas stay provider-portable (see DD-03). |
| QR-09 *(v1.1)* | Reproducibility | A saved record replays to the same steps, ids, anchors, order and verdicts. A record survives a JSON round trip unchanged (unit test). |
| QR-10 *(v1.1)* | Visibility | A reviewer can tell at a glance which lines changed, which files are reviewed, and which findings are open, without opening the tree. |
| QR-11 *(v1.1)* | Human control | Nothing is posted to the PR without a preview and an explicit confirmation by the reviewer. The LLM cannot submit. |
| QR-12 *(v1.2)* | Discoverability | A first-time reviewer can walk, judge, comment and finish a review using only visible buttons and links, without knowing any shortcut. Messages never present a normal action as an error or warning. |
| QR-13 *(v1.2)* | Resumability | Closing VS Code, reopening a review from the Reviews view, and continuing gives the same verdicts, threads, comments and position, with no LLM call. |
| QR-14 *(v1.2)* | Integrity | A review is never lost silently: a failed save is reported and blocks closing unless the reviewer chooses Close Anyway; deleting waits for pending saves. A damaged review file is skipped, never hides other reviews and never overwrites another folder. Text written by the agent, the PR or the reviewer cannot trigger PRWalker commands. Files in `.pr` contain no absolute paths (DD-33). |

## 6. Constraints

- TypeScript, esbuild bundle, no runtime deps; dev tooling from a portable Node 24 (`.tools/`).
- Uses only stable VS Code APIs (no proposed APIs).
- Copilot agent mode is the only driver. LM tool invocations are request/response, so the extension cannot push into the chat.
- Verdict names are fixed: `accepted`, `modified`, `rejected`, `skipped`, `pending`, `withdrawn`.

## 7. Out of scope (v1.2)

Chat participant, webview UI, auto-approve, auto-submit, GitLab submission (FR-63), scoring dashboards, applying suggestions (FR-40), MCP (FR-64), committing or pushing `.pr` files, merging reviews from several reviewers. A list of past reviews is now in scope (FR-89).

## 8. Acceptance scenario (v1.1)

1. The user runs "PRWalker: Review a PR…", enters `#42`, and picks **quick**. Copilot Chat opens with the playbook prompt.
2. The agent calls `loadPR` and `getDiff` for the relevant files, then `startTour` with a **setting** (domain, existing design, design change). The first call returns an error for a missing `designChange`, and the agent fixes it.
3. The overview opens with the setting. The user presses Next. The diff of `auth/session.ts` opens centred on line 88, with the changed lines in green and red and a `major · bug · high` thread.
4. The user presses **Alt+A** (accept) on the finding, **Modify** on a second one and changes its wording in place, and **Reject** a `nit` as "Nit". The user presses **Alt+N** on line 120 and writes "Is the retry bounded?". At the end of the section, the agent receives the events through `awaitHuman` and answers the note in its thread with `reply`.
5. The user clicks **Check with Copilot**. The agent replies in each thread: it agrees with the modified text and explains why it still thinks the rejected finding matters.
6. The tour finishes. The record has been saved all along. Later, the user runs **Replay Review…**, changes one answer, and saves. The new record points back to the old one.
7. The user runs **Submit Review…**. The preview lists the accepted and modified findings with the reviewer's wording, plus the note. The user confirms, and the review appears on the PR. The submitted URL is stored in the record.

Additions in v1.2 (on the sample project, branch `feature/improvements`):

8. Without using any shortcut, the user walks the review with **Next →** in the status bar and the links under each finding. The current step's lines carry an orange border and the label `◀ 3/6 · Issue`, so they stand out from the green diff.
9. On a line of `cli.py` where Copilot has no finding, the user clicks **Add Comment** in the diff title bar, types a comment and clicks **Save Comment**. They edit it, then delete it and click **Undo**.
10. The last finding is judged. One message says the review is complete, with **Open Report**. `.pr/feature-improvements@280dd01/review.json` and `review.md` exist, and the JSON has no absolute path.
11. The user clicks **Finish Review**. No dialog appears. The next day they open the PRWalker side bar, see the review under **Completed**, open it, and land on the step they left, with no chat opened. They click **Ask Copilot** on one step; only then does Copilot Chat open.
12. They delete an older review from the Reviews view after one confirmation.

## 9. Change record

Requests for v1.1 and how each was judged. Feasibility is for VS Code 1.100+ with stable APIs. Full reasoning is in `dd.md` DD-16 … DD-23.

| Request | Decision | Where |
|---|---|---|
| The review starts with context: domain, existing design, design change | **Must.** One structured `setting` in the tour, no second format. | FR-25 |
| LLM explains code again on visible comments | **Must.** Already possible as `context` steps; make them first-class and anchored. | FR-26 |
| Each review comment: accept, reject, modify; the reviewer can skip | **Must.** Verdicts become accepted, modified, rejected, skipped. | FR-33, DD-17 |
| The review is recorded and can be replayed from the start, with answers changed and saved | **Must.** Record = scenario + verdicts + PR snapshot. Replay needs no LLM. | FR-70..73, DD-18 |
| Submit the review as a review for this PR | **Must, GitHub only.** Preview and confirmation required. GitLab deferred (unverifiable here). | FR-62, DD-21 |
| The reviewer asks Copilot to check the accepts, rejects and modifications | **Must.** A `check` event that carries every judged step. | FR-53, DD-20 |
| The reviewer adds own comments on the PR's changes | **Must** through a command. A gutter "+" is should, because its routing is unverified. | FR-43, DD-19 |
| Changes must be visible and easy to recognise | **Must.** Diff highlighting and a changed-files view, both cheap. | FR-41, FR-42, DD-22 |

### v1.2 (feedback from the first review of the sample project)

| Feedback | Decision | Where |
|---|---|---|
| Navigation is described as `Alt+]` and similar; there is no visible forward/back button | **Must.** Labelled action bar in each thread, Previous/Next in the status bar and the diff title bar; shortcuts only in tooltips. | FR-80..82, DD-24 |
| The side-bar buttons should stay visible | **Should.** Only the VS Code setting can do this, so PRWalker offers it once and changes it only on consent. | FR-83, DD-24 |
| The commented lines cannot be told apart from the normal diff | **Must.** Kind-coloured border, tint and an inline label; other steps and own comments marked too. | FR-84, DD-25 |
| No way to add an own comment on a line, also on a line Copilot commented on; no way to delete it | **Must.** Draft threads from visible buttons, Edit and Delete with Undo. | FR-85, FR-86, DD-26 |
| Store the review and its report in `.pr` in the project root, named after the PR or branch and commit | **Must.** `.pr/<key>/review.json` and `review.md`, portable record. | FR-87, FR-88, FR-95, DD-27 |
| See completed reviews, remove them, reopen one with its last state without calling the LLM | **Must.** Reviews view, Delete Review, resume with cursor, Ask as the only LLM trigger. | FR-89..92, DD-28, DD-29 |
| Ending the review showed a warning that looked like an error | **Must.** Finish Review: no dialog when complete, information dialog when findings are open; Copilot is not told "cancelled" after a complete review. | FR-93, FR-94, DD-30 |
| After ending, the review stayed in the side bar with no comments; only Replay brought them back. Rethink ending, storage, list, search, delete, replay and reopen | **Must.** One review = one record = one folder, in one of three states (open, in progress, completed). Leaving always closes it completely; Open and Replay from Start act on the same record; search and multi-delete in the Reviews view. | FR-72 (revised), FR-90, FR-91, FR-96, FR-97, DD-32 |

Rejected or deferred (v1.2):
- Forcing the side-bar buttons visible without asking. It changes a workbench-wide setting that affects every extension.
- A webview toolbar. It would add a second UI surface and state sync (DD-05) for what native links and the status bar already do.
- Adding `.pr/` to `.gitignore` automatically. Whether reviews belong in the repository is the team's decision.

Rejected or deferred (v1.1):
- A separate scenario file format for the LLM. It adds a second contract for the model to get right; the tour already is the scenario.
- LLM-generated replay. It would be slow, costly and different each time, which breaks reproducibility.
- A webview for the scenario. The native comments API and the diff editor already show it, and a webview adds state sync (DD-05).
- GitLab submission in this version. See FR-63.
