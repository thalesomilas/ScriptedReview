# Changelog

All notable changes to ScriptedReview (formerly PRWalker) are documented here. The format follows Keep a Changelog, and the project uses semantic versioning.

## 1.6.4 — 2026-12-04

### Fixed

- A local review could not be started while connected to GitHub, or once any review was saved: the only visible button was in the welcome text, which shows only while **Reviews** is empty. **Review a Branch or PR…** is now also the first row of the view.
- A branch, range or PR whose review at the same commit was finished could not be reviewed again: picking it always reopened the finished review. **Find…** now asks whether to open it or to start a new one. The finished review is kept.

## 1.6.3 — 2026-11-29

### Changed

- Version bump. Reinstalls the 1.6.2 change: the left bar keeps the git pull request icon, and the eyes are the extension logo only.

## 1.6.2 — 2026-11-29

### Changed

- The activity bar keeps the git pull request icon, as before. The eyes are the extension logo only, shown in the Extensions view and on the Marketplace.

## 1.6.1 — 2026-11-29

### Changed

- Version bump so an installed copy picks up the eyes activity bar icon. No behaviour change.

## 1.6.0 — 2026-11-29

### Changed

- Renamed from PRWalker to ScriptedReview. The extension id is now `thalesomilas.scriptedreview`, and commands, settings, Copilot tool names (`scriptedreview_*`), the `scriptedreview-git:` URI scheme and the side bar are all under the new name. Earlier entries below keep the old names because they describe past releases.
- Publisher is `thalesomilas`.

### Added

- Logo: a pair of eyes made from the ThalesoMilas mark, mirrored, in white on a transparent background (`media/icon.png`). The eyes are the extension logo only.

## 1.4.0 — 2026-11-22

Static analysis: run the linters you already have on the PR's changed lines, and read CI results. Requirements FR-120 to FR-129 and QR-20 to QR-22; design DD-45 to DD-54.

### Added

- **Run Static Analysis…** (FR-120, DD-45, DD-47): built-in presets for Python (ruff), JavaScript and TypeScript (ESLint, Biome, tsc), C and C++ (clang-tidy, cppcheck), Rust (clippy), Java (PMD, Checkstyle), Dart and any language (Semgrep). Custom analyzers in `prwalker.analysis.custom`. Nothing is bundled: the tools are the reviewer's own.
- **Only the PR's code** (FR-121, DD-46): changed lines by default (`prwalker.analysis.filter`). A file that differs from the PR head is not analyzed in a working tree, and the run says which branch to check out.
- **CI results** (FR-122, DD-46): check-run annotations and code-scanning alerts of a connected GitHub PR. An unavailable source is shown as such.
- **Import SARIF…** (FR-123, DD-46): findings from SARIF 2.1.0 files. A file for another commit is skipped with the reason.
- **Separate comments** (FR-124, DD-50): one thread per finding, authored by the tool, with the rule, level, message, fix and rule link. A line can have a Copilot step and a finding.
- **Verdicts** (FR-125, DD-49): Accept, Reject, Modify and Skip, with Accept All and Reject All… per tool. Findings never block Finish.
- **Copilot sees the findings** (FR-126, DD-51): the PR summary counts them, `prwalker_getDiff` lists them per file, and Ask Copilot on a finding sends it to the agent.
- **Submit and report** (FR-127, DD-52): accepted and modified findings are posted with the review, with a suggestion block when the fix covers the commented lines. `review.md` has a Static analysis section.
- **Noise caps** (FR-128, QR-22, DD-49): at most 50 findings and 5 per tool and rule, at or above `prwalker.analysis.minLevel`, errors first. Run Again keeps the verdicts of findings reported again.
- **Safe runs** (FR-129, QR-20, DD-48): only the reviewer starts a run, and no Copilot tool can. Tools start without a shell; `.cmd`, `.bat` and `.ps1` are refused. Tool paths and custom analyzers are machine-scoped. The first run in a workspace asks for consent for tools that run repository code.
- **Provable lines** (QR-21, DD-46): a finding is placed only on a line whose analyzed content equals the pinned head.
- Settings `prwalker.analysis.*`, the colour `prwalker.analysisAccent`, and the commands Import SARIF…, Accept All, Reject All…, Clear Static Analysis and Reset Analyzer Consent.

### Changed

- The bundle budget is 384 KB (DD-53). The packaging check fails when the `.vsix` is over 750 KB (`npm run package`).
- The record stays `v: 4`. The `analysis` field is optional, so a v1.3 build opens a v1.4 record and drops the analysis when it saves it (DD-49).

## Unreleased

### Changed

- Reviewing local branches without a GitHub connection is easy to find again. Find… lists local branches as **Review branch …** rows, against the default base. Its prompt mentions branches and `base..head`. The welcome text of Reviews says that GitHub is optional.

## 1.3.0 — 2026-11-22

Review manager: the PRs waiting for your review, any PR by number, GitHub threads in the editor, and an archive. Requirements FR-100 to FR-114 and QR-15 to QR-19; design DD-34 to DD-43.

### Added

- **Reviews is an inbox** (FR-100, DD-37): *Needs my review*, *My reviews* and *Archive*. Each PR appears once. The inbox refreshes on activation, when the view is shown, every `prwalker.github.refreshMinutes` while VS Code has focus, and after your GitHub actions. Errors show as one row, not as a pop-up.
- **Review view** for the open PR: About, Walk (optional), Files, My comments, Conversation and Submit to GitHub… (FR-114, DD-36).
- **Find…** opens any PR by number, URL or text, including PRs not assigned to you, and finds saved reviews (FR-101, DD-35).
- **Review without a walk** (FR-102, DD-35). The walk with Copilot is optional.
- **Submit with an outcome:** Approve, Request changes or Comment, with the suggested outcome first. Standalone comments are a Comment review (FR-103, DD-38).
- **Posted comments are shown once**, as their GitHub thread (FR-104, DD-38).
- **New-reply flag:** a count badge, a label and the activity bar badge. No pop-ups. Opening a PR alone does not clear it (FR-106, DD-37).
- **GitHub threads on the diff:** Reply on GitHub… (Post Reply), Resolve and Unresolve (FR-107, DD-39).
- **Draft reply with Copilot** (FR-108, DD-39). The draft is never posted by PRWalker or by Copilot.
- **Changes since your review** (FR-110, DD-42).
- **Archive** of merged and closed reviews, and **Clean Archive…** after one confirmation. Reviews changed in the last 24 hours are kept (FR-111, DD-41).
- **GitHub connection** (FR-113, DD-40): Connect to GitHub… signs in with the VS Code account (recommended) or with a personal access token, which is checked before it is saved to SecretStorage. Disconnect removes it.
- **GitHub Enterprise Server** through `prwalker.github.server` (FR-112, DD-40).
- Settings `prwalker.github.server`, `prwalker.github.refreshMinutes` (default 5, `0` turns the timer off) and `prwalker.github.notifyBadge` (default `true`).
- Record v4: a review may have no walk, and records keep posted comments, submissions, reply drafts and the review a change set is based on. v2 and v3 records open and are upgraded.

### Changed

- The outcome is chosen when you submit, so `prwalker.submitEvent` is removed (DD-38).
- The side bar has two views. Tour and PRWalker Changes fold into the Review view. *Search Reviews…* and *Open a Saved Review…* merge into Find… (DD-36).
- Refresh pauses until the GitHub rate limit resets when fewer than 10% of requests are left (DD-37).

### Security

- GitHub tokens are never written to records, reports, settings or the output channel. The token is sent only to the configured server's API (QR-15, DD-40).
- PRWalker never posts a reply, a resolve or a review on its own. Copilot can only draft (QR-19).

## Unreleased

### v1.2

#### Added

- Visible, labelled buttons for every walk action (FR-80). The links under each finding are Accept, Reject, Modify, Skip (or Answer for a question), and Previous, Next, Ask Copilot and Add my comment on every step. Shortcuts are shown in tooltips only (DD-24).
- Status bar Previous, position with open count, and Next while a review is open. The diff title bar has Previous, Next, Add Comment and Finish Review (FR-82).
- A one-time offer to show the side bar's view buttons all the time. It changes `workbench.view.alwaysShowHeaderActions` only if the reviewer agrees (FR-83).
- Commented lines stand out: a coloured left border, a tint and a label such as `◀ 2/6 · Context` on the current step, a thin border on other steps, and a note colour for the reviewer's comments (FR-84, DD-25).
- Own comments on any line, through Add Comment, the gutter "+", the editor context menu, `Alt+N` and "Add my comment". Each opens a draft with Save Comment and Cancel (FR-85, DD-26).
- Edit and Delete for the reviewer's own comments. Delete offers Undo (FR-86).
- Reviews are saved in `<repo>/.pr/<key>/` as `review.json` and `review.md`. The key names the PR or branch and the head commit, for example `feature-improvements@280dd01`. A second review of the same commit gets a suffix. The folder is set by `prwalker.reviewFolder` (FR-87).
- Reviews view with In progress and Completed groups. Actions: Open, Open Report, Replay from Start, Reveal in File Explorer and Delete Review (FR-89, FR-91, DD-28).
- **Close Review** closes the walkthrough without a dialog and keeps the review in progress. Leaving the walkthrough always saves the review and clears the Tour view (FR-96, DD-32).
- **Search Reviews…** in the Reviews view title bar finds a review by title, PR or branch, commit, status or step titles (FR-97).
- Delete Review works on several selected reviews, with one confirmation that lists the folders (FR-91).
- Opening a review continues at the last step, with the same verdicts, comments and cursor. No chat is opened (FR-90).
- Completion notice with Open Report, Submit Review… (GitHub) and Finish Review (FR-94).
- `review.md`, a readable report with the verdicts, the setting, accepted and modified findings, skipped items, answers, comments and context steps read (FR-95).
- Setting `prwalker.reviewFolder`.

#### Changed

- Copilot is called only when the reviewer asks. Ask Copilot, Answer and Check with Copilot open Copilot Chat at once. Opening, resuming and judging never open chat (FR-92, DD-29).
- "End Tour" is now **Finish Review**. A complete review closes without a dialog. With open findings, an information dialog offers Finish Anyway (completed, open findings listed in the report), Close for Now (stays in progress) and Show Open Finding (FR-93, DD-30, DD-32).
- Each review is in one of three states: open in the walkthrough, in progress or completed. One review has one record and one folder (DD-32).
- Record v3: `status` (`open` or `completed`), `completedAt` and `cursor`. Records v2 still open (FR-88).
- The overview has a "How to walk" section that names the buttons, in place of the shortcut list (DD-24).
- The v1.1 Export Review Record command is replaced by Reveal in File Explorer. Replay Review is replaced by Replay from Start in the Reviews view, which opens the same review instead of a copy (FR-72 revised, DD-32). Export Review becomes Open Report.
- Records from v1.1 in the extension storage are listed as older storage. They move to `.pr` when opened (FR-89).

#### Fixed

- Finishing a complete review no longer tells Copilot that the review was cancelled (DD-30).
- The saved record no longer contains the absolute repository path (`pr.repoRoot` is stored as `.`) (DD-31, FR-88).
- The report counts context steps as read instead of showing them as `pending` (DD-31).
- The saved file name comes from the PR or branch and the commit, not from the tour title (DD-31).

#### Fixed (review hardening)

- A review that cannot be saved (for example a read-only `.pr` folder) shows one error. Closing it asks first: **Close Anyway** is the only way to drop unsaved changes.
- Deleting the open review waits for its pending save, so the folder is not written again after the delete.
- A damaged review in `.pr` is skipped in the Reviews view. The other reviews still list.
- A review file that cannot be parsed is never overwritten by a new review of the same commit.
- Comment ids stay unique after comments are deleted and restored.
- Copilot is told about your questions and comments as soon as they are queued, and the Send to Copilot button shows when there is something to send.
- **Close Review** and **Finish Review** work for a tour that is out of date with the PR.
- The right-click menu on a Reviews group (such as "In progress") no longer offers Delete Review or the other review actions.
- Text from Copilot cannot run a command: a markdown link whose target is a `command:` URI shows as plain text.
- Your draft comment stays open when Copilot edits the tour, and when you click the open review again.
- Undo works after you delete a comment and add another one.
- A damaged review file shows an error and the open review stays open.
- Saving survives a short file lock on Windows (the write is retried).
- The Reviews view refreshes when a review folder is deleted, and does not flicker after PRWalker's own save.
- `prwalker.reviewFolder` values with `:`, `.` or empty segments are rejected and the default `.pr` is used.
- Saved files contain no absolute path to the repository or to your home folder.
- Delete Review removes only PRWalker's files and keeps any other file in the folder.
- Loading a PR with the agent tool saves the open review first.
- **Open Report** is offered only when the report exists. It is written first if needed.
- The Replay from Start message says: "Opened at the first step. Your answers are kept."
- Ask, Answer and Check show "Sent to Copilot" in the status bar. "Nothing judged yet." now reads "Nothing to check yet — accept, reject or skip a finding first."
- A finish or submit button on a notification for a review that is already closed says "That review is already closed."
- Clicking the open review in the Reviews view re-opens its current step without closing it.
- A file path with brackets, such as `pages/[id].tsx`, opens correctly from a finding.

## 0.1.0 (unreleased)

First version.

### Added

- Load a pull request from two git refs (`base`, `head`), a GitHub PR (`#42`, URL) or a GitLab MR (`!42`, URL), without touching the working tree. The diff base is the merge-base, and both sides are pinned to SHAs.
- Language Model Tools for Copilot agent mode: `prwalker_loadPR`, `prwalker_getDiff`, `prwalker_startTour`, `prwalker_editTour`, `prwalker_reply` and `prwalker_awaitHuman`.
- Strict tour validation with instructive errors: caps on steps, issues, questions and words; anchor checks against the pinned SHA; warnings for issues far from the changed hunks.
- Guided walkthrough: side-by-side diff opened and centred on each step, findings as native comment threads, and a PRWalker tree view with progress in the status bar.
- One-key verdicts (accept, reject with reason, unsure) and Ask, with human events delivered back to the agent.
- Review playbook command ("PRWalker: Review a PR…") that opens Copilot Chat in agent mode with a prefilled prompt.
- Export Review: a markdown summary with accepted findings, unsure items and answered questions. Rejected items are counted per reason.
- Tour and verdict state persisted per workspace and restored after a window reload. A tour is marked stale when its SHAs are gone.
- Settings under `prwalker.*` for host detection, default remote, metadata, limits and the await timeout.

- Scenario opening: `prwalker_startTour` requires a `setting` (domain, existing design, design change), shown as the first step.
- Verdicts accept, modify (in-place edit saved as the reviewer's text), reject (with reason) and skip. `unsure` is renamed to `skipped`.
- Reviewer's own comments on any PR line (**Add Comment**, `Alt+N`), delivered to the agent as `note` events that it answers in the thread.
- **Check with Copilot** sends every judged step (verdict, reason, modified text) to the agent as a `check` event.
- Review records: every review is saved automatically to the extension storage. **Replay Review…** reopens a record from the beginning with its answers pre-filled, without a model call. **Export Review Record…** saves a JSON copy.
- **Submit Review…** (GitHub) posts the accepted and modified findings and your comments as one review, after a preview and a modal confirmation. Lines GitHub cannot anchor go into the review body. The LLM has no tool to submit.
- **PRWalker Changes** view lists the changed files with `+a −d` counts and marks reviewed files. Changed lines are highlighted in the diff.

### Changed

- **Edit Finding Text** edits the finding in place in its comment thread, multi-line, with Save and Cancel. Steps without a thread fall back to an input box.
- `prwalker_awaitHuman` never loses events: a cancelled or superseded wait leaves queued events for the next call. Timeouts report the verdict changes made so far.
- New setting `prwalker.maxIdleMinutes` (default 15): after that much inactivity, Copilot is told to stop polling instead of looping. **Send to Copilot** resumes.
- The comment reply box shows a prompt ("Ask Copilot about this step…").
- Tool schemas no longer use `$ref`/`definitions`, and the `prwalker_startTour` description fits the 1024-character limit of OpenAI-style models.
- `npm test` runs vitest through `scripts/vitest.mjs`, which fixes "0 tests" when it is started from a lowercase drive letter on Windows.

### Safety

- Git runs through `execFile` with argument arrays. Refs and paths from the LLM are validated, and `--` is used before paths.
- Renames, binary files, non-ASCII paths and added or deleted files are handled.
- No telemetry. The only network calls are git fetch and the optional PR/MR metadata request.
