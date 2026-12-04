# ScriptedReview — Requirements

Status: v1.4 draft (static analysis: the team's analyzers and CI results on the changed lines) · 2026-11-22. Previous baselines: v1.3 (review manager: inbox, GitHub conversation, archive), v1.2 (reviewer ergonomics, reviews in the repository), v1.1 (scenario, record, submission), v1.0.

## 1. Problem

LLM-assisted review (Copilot / Claude in chat) produces a long block of text. The reviewer then has to find each referenced location in the code, read the surrounding diff, and decide whether the comment is right. Reading the AI's review plus cross-referencing it often takes as long as reviewing the PR by hand.

Evidence that motivates the design (full report in `dd.md` §0):

- AI adoption increases PR volume and size; review time rises with it. Faros 2025 telemetry: +98% PRs/dev, +154% PR size, +91% review time (correlational).
- Most AI review comments get rejected, mostly as false positives or because they don't fit team practice. A CodeRabbit study (preprint) found 56% rejected, and 43% of the rejections were false positives. Precision matters more than recall.
- The order files are reviewed in changes what reviewers find (Fregnan et al.: files shown earlier get more comments). Two-thirds of developers want dependency-aware ordering instead of alphabetical.
- Context switching between review text and code was the top pain point in industrial interviews (WirelessCar, ESEM 2025).
- No shipping tool combines all four of: an LLM-ordered walk, inline anchoring, per-finding human verdicts, and those verdicts fed back to the LLM.

## 2. Vision

> The LLM **directs a review like a short film**. It sets the scene (domain, existing design, design change), then walks the human through the changed code scene by scene. It opens the diff at the right spot, pins its comments to the exact lines, and asks what it cannot know. The human answers each comment with accept, modify, reject or skip, and can add comments of their own. Everything is recorded, so the same review can be replayed, changed and checked again. When the human is done, the review can be submitted to the PR. In v1.3 it becomes a review manager: the reviewer sees the PRs waiting for them in the side bar, opens any PR, reviews it with or without the walk, and follows and answers the GitHub replies from the editor.

ScriptedReview is a **lightweight VS Code extension** that exposes Language Model Tools. Copilot agent mode (with any model, e.g. Claude) calls these tools to load a PR, read its diff efficiently, author the scenario, and exchange events with the human. The human-side features (verdicts, notes, replay, submission) work without the LLM, except where the LLM is asked to answer.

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
| FR-05 | M | Never modify the working tree, index, or current branch. Fetched refs go under `refs/scriptedreview/*`. |
| FR-06 | S | Fetch PR/MR title and description: GitHub via VS Code GitHub authentication (anonymous for public repos), GitLab via an optional token stored in SecretStorage. If unavailable, fall back to commit subjects. |
| FR-07 | M | Detect renames (`-M`), binary files, and very large files. Report them in the summary instead of failing. |

### 4.2 LLM tools (Copilot agent mode)
| ID | Pri | Requirement |
|---|---|---|
| FR-10 | M | `scriptedreview_loadPR`: returns a compact summary: refs/SHAs, title/body (truncated), commit subjects, and a file list with status, +/- counts and hunk count. **No hunks** in this result. |
| FR-11 | M | `scriptedreview_getDiff`: returns the unified diff of one file, **annotated with base/head line numbers**. Paged, with a continuation cursor when large. |
| FR-12 | M | `scriptedreview_startTour`: accepts a structured scenario (title, **setting**, mode, sections, steps). Validates it and renders it. On invalid input, returns **instructive errors** and renders nothing. |
| FR-13 | M | `scriptedreview_editTour`: add, update or withdraw steps of the running tour, so the LLM can adapt to verdicts and add context later. Withdrawn steps stay visible as "withdrawn: <reason>". |
| FR-14 | M | `scriptedreview_reply`: appends an LLM reply to a step's comment thread **or to a reviewer note**, e.g. an answer to a question or a check. |
| FR-15 | M | `scriptedreview_awaitHuman`: long-polls until the next significant human event (question, note, check, section finished, tour finished) or a timeout. Returns events plus a compact verdict delta. `waitSeconds: 0` returns the current state immediately. Honours cancellation. |
| FR-16 | M | Every tool result is compact, structured text designed for low token use. |
| FR-17 | S | Tools can be referenced in prompts (`#scriptedreview…`) and carry user-facing descriptions and icons. |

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
| FR-35 | M | A **ScriptedReview side view** (tree) lists sections and steps with verdict icons and `file:line`. Clicking a step opens it. The view title shows progress. |
| FR-36 | M | Status bar item "ScriptedReview 3/12" plus Next/Previous commands and keybindings, active only while a tour is running. *Extended by FR-82 (v1.2): Previous and Next are their own status bar buttons.* |
| FR-37 | M | The overview step opens a read-only markdown preview with the setting (domain, existing design, design change) and the map of sections. |
| FR-38 | — | *Superseded by FR-33 (Modify).* |
| FR-39 | S | Command "Open working-tree file" from a step, to use full language features. |
| FR-40 | C | Apply a suggestion to the working tree via WorkspaceEdit (with confirmation). |
| FR-41 *(v1.1)* | M | **Visible changes.** Changed lines are highlighted in the diff: added lines green on the head side, deleted lines red on the base side. Unchanged lines are not highlighted. |
| FR-42 *(v1.1)* | M | **Changed files view.** A second tree, "ScriptedReview Changes", lists the changed files with status, +/- counts and a badge for reviewed files. Clicking a file opens its diff at the first changed line. |
| FR-43 *(v1.1)* | M | **Own comments.** The command "Add Comment" (keybinding `Alt+N`) adds a reviewer comment on the current line or the selection of the PR diff. It is pinned to the PR's SHAs, shown as a thread labelled "You", and listed in the record. A gutter "+" on changed lines is a should (S), because whether VS Code routes the gutter action to the extension is verified only by hand. |

### 4.5 Human ↔ LLM loop
| ID | Pri | Requirement |
|---|---|---|
| FR-50 | M | Human events (verdicts, questions, notes, checks, section/tour completion) are queued in the session and delivered via `scriptedreview_awaitHuman`. |
| FR-51 | M | If no agent is waiting, the view offers **"Send to Copilot"**, which opens Copilot Chat (agent mode) with a prefilled prompt telling the agent to call `scriptedreview_awaitHuman`. |
| FR-52 | M | Command **"ScriptedReview: Review a PR…"** asks for a PR number/URL or two refs and a mode, then opens Copilot Chat with the built-in review playbook prompt filled in. |
| FR-53 *(v1.1)* | M | **Check with Copilot.** The command "Check with Copilot" (button in the side view) sends every judged step to the agent as a `check` event: the verdict, the reason, and the reviewer's modified text. The agent answers in each thread (agree, or explain why not) and may update the scenario with `editTour`. The reviewer may check at any time, also while replaying a record. |
| FR-54 *(v1.1)* | M | The LLM answers a note the reviewer left (`note` event) with `scriptedreview_reply` on the note's thread, the same way it answers questions. |

### 4.6 Output
| ID | Pri | Requirement |
|---|---|---|
| FR-60 | M | **Export review** produces a markdown summary in an untitled editor: PR info, the setting, **accepted and modified findings** (file:line, severity, the text as modified), skipped items, answered questions, the reviewer's own notes, and rejected items as counts per reason. |
| FR-61 | M | Tour and verdict state persist per workspace and are restored after a window reload. A tour is marked stale if the pinned SHAs no longer exist. |
| FR-62 | M | **Submit review to the PR** (GitHub, *v1.1*): "Submit Review…" builds one GitHub review from the accepted and modified findings (as the reviewer's text) and the reviewer's notes. Rejected, skipped and question items are not posted. Lines that GitHub cannot anchor go into the review body with `file:line`. Before submitting, a preview shows exactly what is posted, and an explicit confirmation is required. The event is `COMMENT` by default; the reviewer may pick `REQUEST_CHANGES` or `APPROVE`. The LLM has no tool to submit. The submitted review's URL is recorded. Submitting the same record twice asks for confirmation. |
| FR-63 | C | GitLab: submit the same content as merge-request discussions. Not in v1.1, because the position API needs base, start and head SHAs and cannot be verified here without a GitLab server. |
| FR-64 | C | MCP server exposing the same core so other agents (e.g. Claude Code CLI) can drive ScriptedReview. |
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
| FR-83 | S | **Side-bar buttons without hover.** The first time a review opens, ScriptedReview offers once to show the side bar's view buttons all the time (the VS Code setting `workbench.view.alwaysShowHeaderActions`). It changes the setting only if the reviewer agrees, and does not ask again. |
| FR-84 | M | **Commented lines stand out.** The lines of the current step are marked differently from the diff colours: a thick left border in the step kind's colour (issue, context, question), a tinted background, and a label after the first line (`◀ 2/6 · Context`). Lines of other steps in the visible file get a thin border in their kind's colour. Lines with a reviewer comment get a thin border in the note colour. The overview ruler shows the same colours. |
| FR-85 | M | **Own comment on any line.** The reviewer can add a comment on any line of a PR diff, also on lines with an LLM thread and on lines without any finding. Entry points: "Add my comment" in each step's action bar (uses the step's lines), the Add Comment button in the diff title bar, the editor context menu, the gutter "+", and `Alt+N`. Each opens a native draft thread with a multi-line box and the buttons **Save Comment** and **Cancel**. |
| FR-86 | M | **Edit and delete own comments.** A reviewer comment shows Edit and Delete buttons. Edit changes the text in place. Delete removes the comment at once and offers Undo. Copilot receives an edited comment again as a `note` event. A deleted comment that Copilot has not received yet is never sent. |
| FR-87 | M | **Reviews in the repository.** Each review is saved under `<repo root>/.pr/<key>/` as `review.json` (the record) and `review.md` (the report). The key names the PR and the head commit: `pr-42@1a2b3c4` (GitHub), `mr-42@1a2b3c4` (GitLab), or the head branch for git ranges, for example `feature-improvements@280dd01`. A second review of the same PR and commit gets a suffix (`-2`). The folder is set by `scriptedreview.reviewFolder` (default `.pr`). Both files are rewritten on every change, debounced. ScriptedReview does not edit `.gitignore`; the reviewer decides whether to commit the folder. |
| FR-88 | M | **Portable record.** A record in `.pr` holds no absolute paths: `pr.repoRoot` is stored as `.` and filled in from the workspace when the record is opened. The record also stores its status (`open` or `completed`), the completion time and the reviewer's position (`cursor`). Lazily filled diff statistics (`files[].hunks`) and the overview text that the setting already holds are not stored. Records of v1.1 (`v: 2`) still open. |
| FR-89 | M | **Reviews view.** A "Reviews" view in the ScriptedReview side bar lists the saved reviews in two groups, **In progress** and **Completed**, newest first. Each entry shows the tour title, the PR or branch with the short commit, judged/total, and whether it was submitted. Records written by v1.1 to the extension storage are listed too and move to `.pr` when opened. The view refreshes when files in `.pr` change. |
| FR-90 | M | **Reopen with the last state.** Clicking a review opens it where the reviewer left it: same verdicts, modified texts, answers, threads, comments and current step. Opening a review calls no LLM and opens no chat. The view says that Copilot joins when the reviewer asks something. "Replay from Start" opens the same review at the overview step (FR-72 as revised). Opening a review while another is open closes the other one first, saved. |
| FR-91 | M | **Remove reviews.** "Delete Review" removes the selected reviews' folders (record and report) after one confirmation that lists them. Several reviews can be selected. An open review is closed first. |
| FR-92 | M | **Ask is the only LLM trigger offline.** When no Copilot agent is waiting, Ask Copilot, Answer and Check with Copilot queue the event and open Copilot Chat with a continue prompt at once, without an extra notification. Verdicts and own comments never open the chat. The continue prompt and the `awaitHuman` result carry enough context (step title, anchor, finding text, at most 60 words) for an agent that joins a saved review cold. |
| FR-93 | M | **Finish without alarm.** "End Tour" becomes **Finish Review**. When every finding is judged, finishing asks nothing: the review is saved as completed, the walkthrough closes, and the reviewer sees where the report is, with Open Report. When findings are still open, an information dialog (not a warning) says how many and offers **Finish Anyway** (completed, the open findings are listed in the report), **Close for Now** (stays in progress) or **Show Open Finding**. Copilot is told the review was cancelled only when it ends with open findings. |
| FR-94 | M | **Completion notice.** When the last open item is judged, the review is marked completed and the reviewer sees one information message with Open Report, Submit Review… (GitHub PRs only) and Finish Review. |
| FR-95 | S | **Report file.** `review.md` contains the PR and commit, the status, a count of verdicts, the setting, accepted and modified findings with the reviewer's wording, skipped items, answered questions, the reviewer's comments with Copilot's replies, rejected items per reason, and the context steps read. "Open Report" opens this file. |
| FR-96 | M | **Clean close (DD-32).** Leaving the walkthrough (Finish Review, Close Review, or opening another review) always saves the review and then removes the tour, the threads, the marks and the window state. The Tour view then shows its welcome. A review is never left half-ended. "Close Review" keeps the review in progress and asks nothing. |
| FR-97 | M | **Search reviews.** "Search Reviews…" (Reviews view title and command palette) lists every saved review and filters by title, PR or branch, commit, status and step titles. Picking one opens it. |

### 4.9 Review manager (v1.3)

These requirements come from the reviewer's request for a review manager (§9, v1.3). They use the GitHub connection of DD-40 and the inbox of DD-37. Without a GitHub connection, everything in §4.1 to §4.8 works as before, and the inbox shows local reviews only.

| ID | Pri | Requirement |
|---|---|---|
| FR-100 | M | **Inbox.** The Reviews view lists the PRs waiting for my review (review requested from me or from a team of mine) in the workspace repositories, in three groups: Needs my review, My reviews and Archive. Each PR appears once. The inbox refreshes on activation, when the view is shown, every `scriptedreview.github.refreshMinutes` while the window has focus, and after my GitHub actions (DD-36, DD-37). |
| FR-101 | M | **Find and open any PR.** Find… takes a PR number, a URL or text, and lists matching PRs of the workspace repositories, including PRs that are not assigned to me, and my saved reviews. Picking a PR opens it with its SHAs pinned, with or without a walk. A PR of another repository shows Open on GitHub only (DD-35, DD-36). |
| FR-102 | M | **Review without a walk.** A review is created on my first comment, walk or submit. A review may have no Copilot walk, and Finish then completes it at once. Walk with Copilot stays optional (DD-35). |
| FR-103 | M | **Submit with an outcome.** Submit to GitHub… asks for the outcome: Approve, Request changes or Comment. The suggested outcome comes first: Request changes when an accepted or modified blocker or major finding is posted, Approve when nothing is posted and no finding is open, otherwise Comment. An optional summary, a preview and one confirmation come before the post. "Reject" is Request changes. Standalone comments are a Comment review. A single immediate comment is not offered (DD-34, DD-38). |
| FR-104 | M | **Posted items from GitHub.** After a submission ScriptedReview reads the posted comments back and matches them to the items. A matched item is shown only as its GitHub thread, so each comment appears once. An item that cannot be matched keeps its local thread, labelled "Posted" with a link (DD-38). |
| FR-105 | M | **State of reviewed PRs.** The My reviews group shows each PR I reviewed, with my state (in progress n/m, approved, changes requested, commented, completed) and the number of new commits since my review. The PR's page lists my earlier reviews, so I can get back to them (DD-36, DD-37). |
| FR-106 | M | **New-reply flag.** A PR with a new reply shows a count badge and a coloured label in the inbox, and counts in the activity bar badge. No pop-up is shown, and opening the PR alone does not clear the flag. A thread is new when it is unresolved, I took part in it, its newest comment is by someone else, and that comment is newer than the time I last saw the thread (DD-37, DD-36). |
| FR-107 | M | **Reply and resolve in the editor.** GitHub threads are shown on the diff with **Reply on GitHub…** (Post Reply), **Resolve** and **Unresolve**. Each post is an explicit click; ScriptedReview never posts on its own (DD-39). |
| FR-108 | S | **Copilot drafts a reply.** **Draft reply with Copilot** asks the agent for a reply to a GitHub thread. The draft appears in the thread, labelled "Draft by Copilot — not posted", with an optional one-line assessment and the buttons Post, Edit and Discard. The agent never posts (DD-39, QR-19). |
| FR-109 | M | **Accept, reject and close a reply.** These map to GitHub's own actions and add no state. Accept and close are **Resolve**. Reject is a written reason posted with **Post Reply**, which leaves the thread open (DD-39). |
| FR-110 | M | **Changes since my review.** When the PR's head differs from the head of my newest review, the PR's page and Walk with Copilot offer "Changes since your review" for the range from that review to the new head, as its own review. After a force push the offer says that the history was rewritten and shows the full PR. The agent gets my unresolved threads to check (DD-42). |
| FR-111 | S | **Archive and Clean Archive.** A review of a merged or closed PR moves to Archive, with no user action. **Clean Archive…** deletes the archived reviews after one modal. Reviews I changed in the last 24 hours are kept. Their seen state and the `refs/scriptedreview/*` refs they created are removed too. Nothing is cleaned automatically (DD-41). |
| FR-112 | S | **GitHub Enterprise Server.** `scriptedreview.github.server` (default `https://github.com`) sets the server. A PR is opened or listed only when its remote host matches that server (DD-40). |
| FR-113 | M | **Connection.** **Connect to GitHub…** signs in with the VS Code GitHub account (recommended) or with a personal access token that is checked before it is saved to SecretStorage. **Disconnect** removes the token. User name and password sign-in is not offered, because GitHub's API does not accept passwords (DD-40). |
| FR-114 | M | **Two views.** The ScriptedReview side bar has the **Review** view (the open PR: About, Walk, Files, My comments, Conversation and Submit) and the **Reviews** view (the inbox). The Review view is shown only while a PR is open. Each action has one visible home (DD-36). |

*QR-06 is extended in v1.3 (DD-40): ScriptedReview also calls the GitHub API of the configured server for the inbox, the conversation and the reviewer's own writes. It sends nothing else. FR-06 and FR-63 are unchanged.*

### 4.10 Static analysis (v1.4)

These requirements come from the reviewer's request for static analyzers and linters (§9, v1.4). They need no GitHub connection except FR-122. Without analyzers installed and without CI results, everything in §4.1 to §4.9 works as before.

| ID | Pri | Requirement |
|---|---|---|
| FR-120 | M | **Run Static Analysis.** A row in the Review view runs the analyzers that apply to the open PR: built-in presets for Python (ruff), JavaScript and TypeScript (ESLint, Biome, tsc), C and C++ (clang-tidy, cppcheck), Rust (clippy), Java (PMD, Checkstyle), Dart (dart analyze) and any language (Semgrep), plus custom analyzers. ScriptedReview bundles no analyzer; it uses the reviewer's installed tools and the project's own configuration (DD-45, DD-47). |
| FR-121 | M | **Only the PR's code.** Findings are shown only for the PR's changed files, and by default only on added or changed lines (`scriptedreview.analysis.filter`). A finding is placed only when the analyzed content is provably the PR head: piped from the pinned head, or a working-tree or merge-commit file whose blob equals the head's. Files that differ are reported with the branch to check out (DD-46). |
| FR-122 | S | **CI results.** For a connected GitHub PR, the run also reads the check-run annotations of the head commit and the open code-scanning alerts of the PR. An unavailable source is shown as such, without a message (DD-46). |
| FR-123 | S | **Import SARIF.** Import SARIF… adds findings from SARIF 2.1.0 files. A run for another commit is skipped with the reason (DD-46). |
| FR-124 | M | **Separate comments.** Each finding is its own comment thread, authored by the tool, with the rule, the level, the message, a fix when the tool gives one, and a link to the rule's documentation. A line can carry a Copilot step and a finding at the same time (DD-50). |
| FR-125 | M | **Accept, reject, modify, skip.** Findings take the same verdicts as Copilot's findings, with the same reject reasons and in-place Modify. Accept All and Reject All… act on the pending findings of one tool. Findings never block Finish (DD-49, DD-50). |
| FR-126 | M | **Copilot sees the findings.** The loadPR summary counts them, getDiff lists them per file, and Ask Copilot on a finding sends it to the agent, which answers in the finding's thread. The agent is told not to restate them (DD-51). |
| FR-127 | M | **Submit and report.** Accepted and modified findings are posted with the review, with a suggestion block when the fix covers the commented lines. The report lists the runs and the findings by verdict (DD-52). |
| FR-128 | M | **Noise caps.** At most `scriptedreview.analysis.maxFindings` (50) findings per review and `scriptedreview.analysis.maxPerRule` (5) per tool and rule are kept, at or above `scriptedreview.analysis.minLevel` (warning), errors first. Threads start collapsed. Run Again keeps the verdicts of findings that are reported again (DD-49, DD-50). |
| FR-129 | M | **Safe runs.** Only the reviewer starts a run. No Copilot tool can run an analyzer. Tools are started without a shell; `.cmd`, `.bat` and `.ps1` launchers are refused. Executable paths and custom analyzers are user settings only. The first run in a workspace names the tools that execute repository code and asks for consent (DD-48). |

## 5. Quality requirements

| ID | Quality | Requirement |
|---|---|---|
| QR-01 | Lightweight | No runtime npm dependencies and no bundled analyzers. Bundled `dist/extension.js` < 384 KB (200 KB until v1.2, 256 KB in v1.3 (DD-44), 384 KB in v1.4 (DD-53)); `.vsix` < 750 KB. Activation < 50 ms (lazy: on command/tool/view). |
| QR-02 | Safety | Read-only with respect to the user's working tree. Git is invoked via `execFile` with argument arrays, never a shell. LLM-supplied refs and paths are validated, and `--` is used before paths. |
| QR-03 | Speed for the human | Target < 10 s per step to judge: one click (or key) per verdict, the anchor is centred, and reasoning is ≤ 100 words. |
| QR-04 | Token economy | `loadPR` result < 3 KB for a 50-file PR. `getDiff` pages ≤ ~400 lines. Other tools return < 1 KB. |
| QR-05 | Robustness | Windows paths, non-ASCII paths (`core.quotepath=off`), renames, binary files, and deleted/added files are handled. Large PRs degrade gracefully. |
| QR-06 | Privacy | The extension makes no network calls of its own except git fetch, the optional PR/MR metadata request, and the GitHub review submission, which only the reviewer triggers. No telemetry. Review records stay on the machine, in the repository's `.pr` folder (v1.2); they contain no tokens and no absolute paths, and ScriptedReview never commits or pushes them. |
| QR-07 | Testability | All git/diff/tour/record/submission logic is pure TypeScript with no `vscode` import, and covered by unit tests (vitest). The UI is covered by an integration test. |
| QR-08 | Compatibility | VS Code ≥ 1.100. Works with any Copilot chat model that supports agent mode tools. Tool schemas stay provider-portable (see DD-03). |
| QR-09 *(v1.1)* | Reproducibility | A saved record replays to the same steps, ids, anchors, order and verdicts. A record survives a JSON round trip unchanged (unit test). |
| QR-10 *(v1.1)* | Visibility | A reviewer can tell at a glance which lines changed, which files are reviewed, and which findings are open, without opening the tree. |
| QR-11 *(v1.1)* | Human control | Nothing is posted to the PR without a preview and an explicit confirmation by the reviewer. The LLM cannot submit. |
| QR-12 *(v1.2)* | Discoverability | A first-time reviewer can walk, judge, comment and finish a review using only visible buttons and links, without knowing any shortcut. Messages never present a normal action as an error or warning. |
| QR-13 *(v1.2)* | Resumability | Closing VS Code, reopening a review from the Reviews view, and continuing gives the same verdicts, threads, comments and position, with no LLM call. |
| QR-14 *(v1.2)* | Integrity | A review is never lost silently: a failed save is reported and blocks closing unless the reviewer chooses Close Anyway; deleting waits for pending saves. A damaged review file is skipped, never hides other reviews and never overwrites another folder. Text written by the agent, the PR or the reviewer cannot trigger ScriptedReview commands. Files in `.pr` contain no absolute paths (DD-33). |
| QR-15 *(v1.3)* | Credential safety | The token is sent only to the configured API origin, and never appears in a record, a report, a setting, a log line or an error. A link in a PR body or comment is never fetched. Unit tests of `githubApi` (DD-40). |
| QR-16 *(v1.3)* | API economy | One GraphQL request per inbox refresh, and one per opened PR's conversation or write. The timer and focus refresh pause while the window is unfocused and while the rate limit is under 10%. |
| QR-17 *(v1.3)* | One home per PR | A PR appears once in the inbox, also when it is requested again after my review and has a local review (DD-37). |
| QR-18 *(v1.3)* | One thread per comment | A posted comment is shown once, as its GitHub thread, not also as a local thread (DD-38). |
| QR-19 *(v1.3)* | The LLM cannot post | No tool posts a review, a reply or a resolve. A Copilot reply to a GitHub thread is a local draft that the reviewer posts (DD-39). |
| QR-20 *(v1.4)* | Human-run analyzers | No analyzer runs without the reviewer's action, and no language-model tool reaches the runner. A PR file name never becomes an option (`./` prefix, file list, stdin name). `scriptedreview.analysis.paths` and `scriptedreview.analysis.custom` are machine-scoped (DD-48). |
| QR-21 *(v1.4)* | Provable lines | A finding is placed only on a line whose analyzed content equals the pinned head; differing files are dropped and counted (DD-46). |
| QR-22 *(v1.4)* | Signal over noise | With 400 reported findings, at most 50 are kept, at most 5 per tool and rule, errors first; the rest are counted in the run's row (DD-49). |

## 6. Constraints

- TypeScript, esbuild bundle, no runtime deps; dev tooling from a portable Node 24 (`.tools/`).
- Uses only stable VS Code APIs (no proposed APIs).
- Copilot agent mode is the only driver. LM tool invocations are request/response, so the extension cannot push into the chat.
- Verdict names are fixed: `accepted`, `modified`, `rejected`, `skipped`, `pending`, `withdrawn`.

## 7. Out of scope (v1.3)

Chat participant, webview UI, auto-approve, auto-submit, GitLab submission (FR-63), scoring dashboards, applying suggestions (FR-40), MCP (FR-64), committing or pushing `.pr` files, merging reviews from several reviewers. A list of past reviews is now in scope (FR-89).

Added in v1.3 (DD-15, DD-34): desktop notifications and pop-ups, a single immediate comment, the top-level PR conversation, editing or deleting posted comments, an inbox across repositories that are not in the workspace, a GitLab inbox and threads (FR-63 family), checkout, merge, CI checks, labels, creating PRs, user name and password sign-in, and automatic archive cleaning.

Added in v1.4 (DD-15, DD-45): bundled analyzers, analysis of a temporary worktree or file copy, VS Code diagnostics as a source, running analyzers automatically or from a Copilot tool, applying analyzer fixes to files, GitLab CI results, and installing tools for the reviewer.

## 8. Acceptance scenario (v1.1)

1. The user runs "ScriptedReview: Review a PR…", enters `#42`, and picks **quick**. Copilot Chat opens with the playbook prompt.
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
11. The user clicks **Finish Review**. No dialog appears. The next day they open the ScriptedReview side bar, see the review under **Completed**, open it, and land on the step they left, with no chat opened. They click **Ask Copilot** on one step; only then does Copilot Chat open.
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
| The side-bar buttons should stay visible | **Should.** Only the VS Code setting can do this, so ScriptedReview offers it once and changes it only on consent. | FR-83, DD-24 |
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

### v1.3 (requests from the reviewer)

| Request | Decision | Where |
|---|---|---|
| See the PRs waiting for my review in the ScriptedReview view, open one and review it | **Must.** An inbox in the Reviews view. Clicking a PR opens it; a review needs no walk. | FR-100, FR-102, DD-35, DD-37 |
| Finish with approve, reject or ask for changes, or only leave standalone comments | **Must.** The outcome is chosen at submit, with a suggestion. "Reject" is Request changes. Standalone comments are a Comment review. | FR-103, DD-34, DD-38 |
| See the state of PRs I reviewed before, and get back to the review | **Must.** The My reviews group, linked to the local review. Earlier reviews are listed on the PR's page. | FR-105, DD-36, DD-37 |
| See replies to my comments without opening the PR | **Must.** A count badge, a label and the activity bar badge. No pop-up. | FR-106, DD-37 |
| Process replies with the LLM or by hand, and accept, reject or close them | **Must** for replies by hand. Accept and close are Resolve; reject is a posted reason. **Should** for Copilot drafts; the reviewer always posts. | FR-107, FR-108, FR-109, DD-39 |
| Archive merged reviewed PRs and clean the archive | **Should.** The archive is computed. Clean Archive is explicit, and nothing is cleaned automatically. | FR-111, DD-41 |
| Search any PR by number and review it, even when it is not assigned to me | **Must.** Find… by number, URL or text for the workspace repositories. Other repositories show Open on GitHub only. | FR-101, DD-35, DD-36 |
| The GitHub token and the server address are configured and stored securely | **Must.** The VS Code account is first; a personal access token is kept in SecretStorage; the server setting covers GitHub Enterprise Server (**Should**). User name and password are rejected: GitHub's API does not accept them. | FR-112, FR-113, DD-40 |

Rejected or deferred (v1.3):
- Desktop notifications and toasts for replies. The badge is enough, and the pop-ups are noise.
- A single immediate comment. It notifies once per comment and cannot be previewed; a Comment review posts standalone comments in one batch.
- User name and password sign-in. GitHub's API does not accept passwords.
- Reviewable-style dispositions for replies. GitHub cannot store them, so the author would never see them.
- GitLab inbox and threads. There is no server to verify against.
- Checkout, merge, CI checks, labels and creating PRs. The GitHub Pull Requests extension does these.

### v1.4 (request from the reviewer)

| Request | Decision | Where |
|---|---|---|
| Use ready static analyzers and linters for C, C++, Rust, Java, Python, TypeScript, JavaScript and Dart | **Must**, as "bring your own": presets for the common tools of each language and custom analyzers. Bundling was rejected: the tools weigh tens to hundreds of MB and need the project's own config and build. | FR-120, DD-45, DD-47 |
| Analyze only the PR's code, or show only results for it | **Must.** Changed lines by default, changed hunks or files on request, and only content provably at the PR head. | FR-121, DD-46 |
| Show findings as separate comments; an analyzer and Copilot may comment on the same line | **Must.** A fourth comment controller, one thread per finding. | FR-124, DD-50 |
| Accept, reject or modify these comments | **Must.** The issue verdicts, plus bulk actions per tool. | FR-125, DD-49 |
| Send the analyzer output to Copilot as well | **Must.** In loadPR and getDiff, and through Ask Copilot on a finding. | FR-126, DD-51 |
| No heavy package, no harm to the user experience | **Must.** About 40 KB of code, no binaries, VSIX under 750 KB; human-triggered runs, caps, collapsed threads. | QR-01, QR-20 … QR-22, DD-53 |
| Reuse what CI already found | **Should.** Check-run annotations, code-scanning alerts and SARIF import. | FR-122, FR-123 |
