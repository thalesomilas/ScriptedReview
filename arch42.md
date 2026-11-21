# PRWalker — Architecture (arc42)

Version 1.2 · 2026-11-21 · Companion docs: `requirements.md`, `dd.md`

## 1. Introduction and goals

PRWalker is a VS Code extension that lets an LLM in Copilot agent mode **direct a review of a pull request like a short film** inside the editor. The LLM sets the scene (domain, existing design, design change), then walks the reviewer through the changed code step by step. Each finding is a verdict target: the reviewer accepts, modifies, rejects or skips it, and can add comments of their own. The LLM sees those answers and adapts. Every review is recorded so that it can be replayed, and the reviewer can submit it to the PR.

Top quality goals:

| # | Goal | Scenario |
|---|---|---|
| 1 | Reviewer speed | A reviewer judges a finding in under 10 s: the diff is already centred, the reasoning is at most 100 words, and each verdict is one key. |
| 2 | Signal over noise | The validator rejects tours over the caps, and low-confidence nits never reach the human. |
| 3 | Safety | Nothing in the user's working tree changes. LLM input never reaches a shell. Nothing reaches the PR without the reviewer's confirmation. |
| 4 | Lightweight | No runtime dependencies, the bundle is under 200 KB, and the extension activates lazily. |
| 5 | Reproducible review | A review is recorded as it happens. Replaying the record gives the same steps and answers, with no LLM call. |
| 6 | Visible change | Changed lines are highlighted in the code, and a view shows which files are covered. |
| 7 | Discoverable and calm (v1.2) | Every action has a visible, labelled button; finishing a complete review shows no dialog. |
| 8 | Reviews you can come back to (v1.2) | Reviews live in `.pr/<key>/`, are listed in the side bar, and reopen at the last position without an LLM call. |

## 2. Constraints

- Uses only stable VS Code APIs, and requires engine ≥ 1.100.
- Copilot tools follow a request/response model, so the extension cannot push messages into the chat (see DD-03).
- Review records and reports are stored in the repository's `.pr` folder (DD-27). PRWalker never commits, pushes or edits `.gitignore`. The window state stays in `workspaceState` (DD-12).
- Submitting a review uses the GitHub REST API only. GitLab submission is deferred (FR-63).
- Toolchain: TypeScript, esbuild, vitest, and @vscode/test-electron, run on a portable Node 24.
- PR hosts: plain git (any refs), GitHub, and GitLab (read only).

## 3. Context and scope

```
            ┌──────────────┐  chat / agent mode  ┌──────────────────────────┐
  Reviewer ─┤  VS Code UI  ├────────────────────►│ Copilot (LLM, e.g. Claude)│
     ▲      │ diff, threads│◄──── LM tool calls ─┤                          │
     │      │ tree, status │                     └──────────────────────────┘
     │      └──────┬───────┘
     │             │ extension API
     │      ┌──────▼───────┐   execFile   ┌─────────┐   fetch refs   ┌──────────────┐
     ├──────┤   PRWalker   ├─────────────►│ git CLI ├───────────────►│ remote (GH/GL)│
     │      │  extension   ├──── https (metadata; GitHub review on confirm) ─►│ REST API  │
     │      └──────┬───────┘                                        └──────────────┘
     │             │ JSON + markdown files
     │      ┌──────▼───────┐
     └──────┤ review store │  <repo>/.pr/<key>/review.json + review.md (records, reports, resumable)
            └──────────────┘
```

| Partner | Interface | Data |
|---|---|---|
| Copilot agent | LM Tools (`vscode.lm.registerTool`) | Tool inputs as JSON, and compact text results |
| Reviewer | Diff editor, Comments API, TreeViews, status bar, commands and keybindings | Verdicts, modified text, questions, answers, notes, checks |
| git CLI | `execFile('git', args)` | fetch, merge-base, diff, show, log |
| GitHub/GitLab REST | `fetch` (optional) | PR/MR title and body (both hosts); review submission (GitHub, on confirmation) |
| Review store | Node `fs` in `<repo>/.pr/<key>/` (v1.2; v1.1 records in `storageUri` are still read) | ReviewRecord JSON and the markdown report, one folder per review |

## 4. Solution strategy

- **The LLM directs a scenario.** The tour opens with the setting (domain, existing design, design change). Context steps explain the code on visible comments. Findings are verdict targets (DD-16).
- **The LLM authors the tour and the extension enforces it.** A strict validator makes every tour meet the caps and anchor rules (DD-07).
- **Event-driven loop.** Human actions become session events. The `awaitHuman` long-poll returns them to the agent (DD-03), including notes and checks (DD-19, DD-20).
- **The record is the review.** Every change is saved as a record. Replay reuses the record without the LLM (DD-18).
- **Human decides.** Notes, checks and the submission are human actions. Submission needs a preview and a confirmation (DD-21).
- **Native UI only.** The tour uses the diff editor, comment threads, tree views and decorations, so there is no webview (DD-05, DD-06, DD-22).
- **Pure core, thin adapters.** `src/core` and `src/host` have no dependency on `vscode`, so they can be unit-tested and reused for MCP later (DD-01).
- **SHA pinning and virtual documents.** Every step and note reads file content at fixed commits, so line numbers stay stable and the extension stays read-only (DD-04).
- **Controls where the eyes are (v1.2).** Labelled links in each thread, Previous/Next in the status bar and the diff title bar; shortcuts are accelerators only (DD-24). Commented lines carry a kind-coloured border and label (DD-25).
- **The review belongs to the repository (v1.2).** Records and reports are files in `.pr/<key>/`, listed in a Reviews view and resumed without the LLM (DD-27, DD-28, DD-29).

## 5. Building block view

### Level 1

```
src/
  extension.ts            activate(): wiring only
  core/                   (no 'vscode' import, unit-tested)
    types.ts              shared contracts: Tour, Setting, Step, Note, Verdict, HumanEvent, CheckItem, ReviewRecord, …
    git.ts                Git runner (execFile), ref validation, fetch/merge-base/show/log
    diffParse.ts          unified diff → FileDiff/Hunk/Line with base/head numbers; numstat parse; changedRanges
    prSource.ts           parse PR input (number/URL/refs), detect host, build refspec, resolve base
    hostMeta.ts           optional GitHub/GitLab metadata via injected fetch + token provider
    tourValidate.ts       schema + caps + setting + anchor validation → errors[]/warnings[]
    session.ts            Session state machine: tour, notes, verdicts, cursor, event queue, waiters, record load/save
    record.ts             ReviewRecord: build from session, check SHAs (stale), replay ids, shape guard
    submit.ts             GitHub review payload from a record (pure), remote slug parsing
    format.ts             compact tool-result formatting, getDiff rendering/paging, export markdown, reportMarkdown (review.md)
    render.ts             step/overview markdown, thread action bar (actionBar, ACTION_COMMANDS)
    playbook.ts           review playbook prompt template (scenario rules), continuePrompt
  host/                   (network, no 'vscode' import, unit-tested with a stubbed fetch)
    github.ts             POST review; GitHub API error mapping
  tools/                  (adapters: vscode.lm ↔ core)
    index.ts              registerTools(ctx, deps)
    loadPR.ts getDiff.ts startTour.ts editTour.ts reply.ts awaitHuman.ts
  ui/                     (vscode only)
    gitContent.ts         TextDocumentContentProvider for 'prwalker-git:' + overview doc 'prwalker-doc:'
    walker.ts             open step: vscode.diff, reveal, focus thread
    marks.ts              step / other-step / note line marks (border, tint, label) per kind (DD-25)
    comments.ts           two CommentControllers: step threads with action bar; reviewer notes and drafts (edit, delete, undo)
    changes.ts            changed-line decorations on prwalker-git documents; "PRWalker Changes" tree
    tree.ts               TreeDataProvider for the scenario (sections, steps) + view message/badge
    reviews.ts            "Reviews" tree: saved reviews in .pr (in progress / completed), file watcher
    statusBar.ts          Previous / position / Next items
    commands.ts           navigation, verdicts, ask, notes, check, finish, reviews (open, start over, delete), submit, chat
    submitUi.ts           preview, confirmation and submission flow
    recordWriter.ts       debounced save of review.json + review.md through reviewStore
  state/
    persist.ts            serialize/restore Session ↔ workspaceState (debounced)
    reviewStore.ts        .pr/<key>/ folders: reviewKey, save (atomic, portable), list, load (v2/v3), delete; legacy storage read (Node fs, no 'vscode')
    recordStore.ts        v1.1 record files in the extension storage (read and delete only)
```

### Level 2: key responsibilities

| Block | Responsibility | Owner |
|---|---|---|
| `core/types.ts` | The single source of truth for the data contracts. Every other block imports from it. | Lead |
| `core/git.ts` | Run git safely: argument arrays, `-c core.quotepath=off`, large `maxBuffer`, refs validated against `^[A-Za-z0-9._/@^~-]+$` with `--` before paths. | Dev 1 |
| `core/diffParse.ts` | Parse `git diff -M --numstat` and `git diff -U<n> -M`. Map line numbers for base and head. `changedRanges` for decorations. | Dev 1 |
| `core/prSource.ts` | Convert `"#42"`, `"!42"`, `".../pull/42"`, `".../-/merge_requests/42"`, or `"base..head"` into a `PrSpec`. | Dev 1 |
| `core/tourValidate.ts` | Validate a tour or edit operation against `Limits`, the setting, and the anchor resolver, an injected `(side,file) => lineCount \| undefined`. | Dev 1 |
| `core/session.ts` | Own the tour, notes and verdict state, emit `onDidChange`, queue `HumanEvent`s, resolve `awaitHuman` waiters, and load or save a record. | Dev 1 |
| `core/record.ts` | Build a `ReviewRecord` from the session, check the pinned SHAs for staleness, create the replay id, and guard the shape of a loaded record. | Dev 1 |
| `core/format.ts` | Produce compact text for tool results and the export markdown. | Dev 1 |
| `tools/*` | Adapt between JSON input, core functions and `LanguageModelToolResult`. `prepareInvocation` sets the progress messages. | Dev 1 |
| `core/submit.ts` | Turn a record into a GitHub review payload, with a line resolver for the diff. Pure. Parse the remote URL into owner and repo. | Dev 3 |
| `host/github.ts` | POST the review with an injected `fetch`, and map GitHub errors to readable messages. | Dev 3 |
| `state/recordStore.ts` | Save, list and load records as JSON files, with atomic writes. | Dev 3 |
| `ui/*` | Everything visual and every command. Subscribes to `session.onDidChange`. | Dev 2 |
| `ui/changes.ts` | Decorations and the changed-files view, computed from the parsed diffs. | Dev 2 |
| `state/persist.ts` | Save and restore the session in `workspaceState`. | Dev 2 |
| tests and docs | Unit and integration tests, traceability. | Tester |
| `state/reviewStore.ts` *(v1.2)* | `.pr/<key>/` folders: key naming, portable save of record and report, list, load with v2 upgrade, delete, legacy listing. | Dev A |
| `core/session.ts`, `core/format.ts`, `core/playbook.ts` *(v1.2)* | Record v3 fields, resume with cursor, note edit/delete/restore, `finish()`, `completed` change, `reportMarkdown`, richer question lines, `continuePrompt`. | Dev A |
| `core/render.ts` *(v1.2)* | `actionBar`, `ACTION_COMMANDS`, overview "How to walk". | Dev C |
| `ui/*`, `package.json` *(v1.2)* | Status bar buttons, title-bar buttons, marks, two comment controllers and drafts, Reviews view, finish and completion flow, Ask opens chat. | Dev B |

## 6. Runtime view

### 6.1 Start a review

```
User ─ "PRWalker: Review a PR…" (#42, quick)
  └─► commands.reviewPR → workbench.action.chat.open({query: playbook(#42, quick), mode:'agent'})
Agent ─► prwalker_loadPR {pr:"#42"}
           prSource.parse → git fetch +refs/pull/42/head:refs/prwalker/pr/42 → merge-base
           → numstat + log → hostMeta (optional) → session.setPr(pr) → format.prSummary
Agent ─► prwalker_getDiff {file:"src/auth/session.ts"}  (×k)  → format.fileDiff (annotated, paged)
Agent ─► prwalker_startTour {title, setting:{domain, existingDesign, designChange}, mode, sections}
           tourValidate → errors? → return errors (nothing rendered)
                        → ok → session.startTour(tour) → ui reacts: tree, status, overview opened
                             → recordStore.save (debounced, record created)
Agent ─► prwalker_awaitHuman {waitSeconds:300}   (pending…)
```

### 6.2 Walk, verdicts and adaptation

```
User Alt+] → walker.open(step 2): vscode.diff(base,head) → reveal → decorate → expand thread
User Alt+R → QuickPick reason "nit" → session.setVerdict(s2, rejected, nit)   (queued, no wake)
User Alt+M → edit in place → Save → session.modify(s3, text) → verdict 'modified'
User Alt+S → session.setVerdict(s4, skipped)
User … last step of section 1 judged → session emits sectionDone → waiter resolves
Agent ◄─ {events:[sectionDone(sec1)], verdicts:[s2 rejected nit, s3 modified, s4 skipped], progress}
Agent ─► prwalker_editTour {ops:[{op:'withdraw', id:'s7', reason:'user rejects nits'}]}
Agent ─► prwalker_awaitHuman …
```

### 6.3 Ask

```
User clicks Ask on s5 (or Alt+Q) → reply box "Is this called concurrently?"
  → session.ask(s5, text) → comment added to thread (author: You) → event 'question' wakes waiter
Agent ◄─ {events:[question s5 "Is this…"]} → reads code → prwalker_reply {stepId:'s5', body:'…'}
  → thread shows reply (author: Copilot) → Agent ─► awaitHuman
```

If no waiter is pending, the event stays queued. The tree shows **Send to Copilot**, which opens chat with "Call prwalker_awaitHuman with waitSeconds 0 and continue the PRWalker tour." *Since v1.2 (DD-29), Ask, Answer and Check open the chat themselves with `continuePrompt()`; Send to Copilot remains for queued verdicts and comments.*

### 6.4 Finish

The last step is judged, so the session emits `tourDone`, and the agent may give a closing message. The user runs **Export review**, and `format.exportMarkdown(session)` opens the result in an untitled markdown editor. *Since v1.2 the report is the file `.pr/<key>/review.md`, and the walk ends with Finish Review (6.6a).*

### 6.5 Notes and check

```
User Alt+N on line 120 (PR diff)  → InputBox "Is the retry bounded?" → session.addNote(anchor, text) → 'note' event
Agent ◄─ {events:[note n1 "Is the retry bounded?"]} → reads code → prwalker_reply {stepId:'n1', body:'…'}
User "Check with Copilot"          → session.requestCheck() → 'check' event with every judged step
Agent ◄─ {events:[check: 6 items (accepted 3, modified 1, rejected 1, skipped 1)]}
Agent ─► prwalker_reply {stepId:'s2', body:'Agree with your wording…'} ×n
```

### 6.6 Record and replay

```
Every session change → debounced toRecord() → recordStore.save(<storage>/reviews/<recordId>.json)  (atomic)
User "Replay Review…" → recordStore.list() → QuickPick → recordStore.load(id)
  → record.checkShas(): SHAs present? no → "stale: <sha> is gone" (stop)
  → session.loadRecord(rec, 'replay') → new recordId, parentId = old id
  → overview opens; verdicts pre-filled; LLM replies shown from the record; no LLM call
User changes an answer → saved as the new record
```

*Superseded in v1.2 by 6.6a (DD-27, DD-32):* records live in `.pr/<key>/`, and Replay from Start reopens the same record at the overview, with no new id and no `parentId`.

### 6.6a Save, reopen and finish (v1.2)

```
Every session change → debounced toRecord() → reportMarkdown(rec)
  → reviewStore.saveReview(<repo>/.pr, rec, report) → .pr/<key>/review.json + review.md  (atomic, repoRoot ".")
Last open item judged → session emits 'completed' → record status 'completed' → message [Open Report] [Finish Review]
User "Finish Review" → complete? → finish('complete') → save → clear() → Tour view welcome → "Saved to .pr/<key>/" [Open Report]
                     open?     → info modal "2 findings are still open"
                                   [Finish Anyway] → finish('complete'), openAtFinish = 2 → save → clear()
                                   [Close for Now] → finish('close') (stays in progress) → save → clear()
                                   [Show Open Finding]
User "Close Review" → finish('close') → save → clear()   (no dialog; DD-32)
User "Search Reviews…" → QuickPick over listReviews (title, PR/branch, commit, status, step titles) → Open
User selects reviews → Delete Review → one confirmation → close the open one first → deleteReview × n
User opens PRWalker side bar → Reviews view: reviewStore.listReviews() → In progress / Completed
User clicks a review → loadReview(file, repoRoot) → SHA check → session.loadRecord(rec, 'resume')
  → same record id, verdicts, threads, notes, cursor → open step at cursor → no chat, no events
User clicks "Ask Copilot" on a step → session.ask() → no agent waiting → open chat with continuePrompt()
Agent ─► prwalker_awaitHuman {waitSeconds:0} ◄─ question line with step title, anchor and finding text
```

### 6.6b Own comment on any line (v1.2)

```
User "Add my comment" (thread link) / Add Comment (diff title, context menu, Alt+N) / gutter "+"
  → draft thread on 'prwalker-notes' (contextValue 'draft', reply box "Write your comment…")
  → Save Comment → session.addNote(anchor, text) → note thread (Edit, Delete) replaces the draft
User Delete → session.deleteNote(id) (undelivered note event dropped) → "Comment deleted" [Undo] → restoreNote
```

### 6.7 Submit to the PR (GitHub)

```
User "Submit Review…" → submit.buildPayload(record, lineResolver)   (pure)
  → preview (markdown: each comment, each line placed or moved to the body)
  → modal confirmation + event picker (COMMENT | REQUEST_CHANGES | APPROVE)
  → getSession('github', ['repo'], {createIfNone: true}) → github.submitReview(payload)  (POST)
  → record.submitted = {url, at, event} → auto-record
```

## 7. Deployment view

The extension is packaged as a single `.vsix`: `dist/extension.js` plus `package.json`, the README, and media. It runs in the extension host (local or remote such as WSL/SSH, wherever git and the repo live). It needs the git CLI on PATH, or the `git.path` setting.

## 8. Cross-cutting concepts

- **Contracts:** all cross-module data types live in `core/types.ts`. Tool `inputSchema`s in `package.json` mirror them.
- **URI scheme:** `prwalker-git:/<posix path>?sha=<sha>&root=<encoded repo root>` serves git content. `prwalker-doc:/overview.md` holds the overview markdown. URIs are always built with `Uri.from`, never by string concatenation of Windows paths.
- **Error handling:** tools never throw to the LLM. They return `ERROR: <what>. FIX: <how>`. UI errors go through `window.showErrorMessage` with a short message, and details go to the `PRWalker` output channel.
- **Token economy:** tools return handles and counts. Details are fetched on demand. Each result type has a hard size cap.
- **Security:**
  - LLM-supplied refs, paths and URLs are validated.
  - The extension never spawns a shell.
  - Markdown trust is limited to `enabledCommands: ['prwalker.openLocation']`.
  - Tokens are stored in SecretStorage. The GitHub token comes from the VS Code session and is never written to a record or to settings.
  - Records contain no tokens and no diff text.
- **Context keys:** `prwalker.active`, `prwalker.waiting`, `prwalker.hasPendingEvents` and `prwalker.replaying` drive menus and keybindings.
- **Records:** `ReviewRecord` v3 JSON in `<repo>/.pr/<key>/review.json`, next to `review.md`. Written atomically (temp file, then rename). No absolute paths, no tokens, no diff text. v2 records are read and upgraded.
- **Messages (v1.2):** normal outcomes (complete, finished, saved, deleted) use information messages. Warnings are kept for real problems (stale commits, HEAD mismatch). Modal dialogs are used only for real choices: finishing with open findings, deleting a review, submitting.
- **Command links:** markdown in comment threads trusts only `ACTION_COMMANDS` and `prwalker.openLocation`.
- **Settings:** `prwalker.reviewFolder` (default `.pr`, v1.2), `prwalker.limits.{maxSteps,maxIssues,maxQuestions,maxBodyWords,maxContextWords}`, `prwalker.awaitTimeoutSeconds`, `prwalker.maxIdleMinutes`, `prwalker.host` (`auto|github|gitlab|git`), `prwalker.defaultRemote`, `prwalker.diffContextLines`, `prwalker.submitEvent` (`COMMENT|REQUEST_CHANGES|APPROVE`, default `COMMENT`).

## 9. Architecture decisions

See `dd.md` (DD-01 … DD-33; DD-32 is the review lifecycle, DD-33 the integrity hardening). The v1.1 decisions are DD-16 (feasibility) to DD-23 (scope). The v1.2 decisions are DD-24 (visible controls) to DD-33.

## 10. Quality requirements

The quality tree corresponds to QR-01 … QR-11 in `requirements.md`. These are the test scenarios:

| QR | Scenario | Verification |
|---|---|---|
| QR-01 | A cold window runs `PRWalker: Review a PR…` | Bundle size check in the build script, activation event list |
| QR-02 | The LLM passes `"; rm -rf ."` as a ref | Unit test: the ref is rejected and git is never invoked |
| QR-04 | A 50-file PR | Unit test: `prSummary` is under 3 KB |
| QR-05 | A renamed file, a binary file, and a `ü` path | Git-layer tests on a temporary repo |
| QR-07 | Core coverage | vitest run of `src/core`, `src/host` and `src/state` |
| QR-09 | A record is saved, reloaded and replayed | Unit test: JSON round trip gives the same steps, ids, anchors and verdicts |
| QR-10 | A PR with changed lines and a reviewed file | Unit test: `changedRanges`. Integration test: decorations exist on the head side |
| QR-11 | The reviewer submits | Unit test: the payload has no rejected or skipped items. The UI test checks that confirmation is asked before the POST |
| QR-12 | A first-time reviewer walks a review with the mouse only | Unit test: `actionBar` gives the right links per kind and verdict. Integration test: status bar items and title commands exist. Manual check of the full walk |
| QR-13 | A review is saved, VS Code restarts, and the review is reopened | Unit tests: `reviewStore` round trip (portable, v2 upgrade, collision suffix), resume restores the cursor and queues no events |

## 11. Risks and technical debt

| Risk | Mitigation |
|---|---|
| Copilot tool timeout cuts a long `awaitHuman` | Configurable timeout, "call again" result, and the Send to Copilot fallback |
| The model ignores the loop protocol | Rules in the playbook and in each modelDescription, plus queued events that are never lost |
| Comment threads on custom-scheme URIs inside the diff editor look odd on the base side | Head side is the default; base side is used only for deleted code |
| Huge PRs overflow the context | Paged `getDiff`, a file-list cap of 300 with "N more", and the playbook asks for skim steps |
| The `contributes.languageModelTools` schema changes between VS Code versions | Engine pinned to ≥1.100 and tested on 1.147 |
| A GitHub review line is not in the diff, so GitHub rejects the comment | The payload resolver places each comment. Lines not in the diff go into the review body, and the preview shows where each one went |
| The reviewer submits a review by mistake | Preview and modal confirmation. The event defaults to COMMENT. A second submit of the same record asks again |
| The gutter "+" does not reach the extension on some VS Code versions | The command "Add Comment" (Alt+N) is the reliable path |
| A record grows with a very large PR | Records hold the tour and the verdicts, not the diff text. The diff is re-read at the pinned SHAs |
| `.pr` files are committed by accident | PRWalker never commits. The files hold no tokens and no absolute paths. The README explains how to ignore the folder |
| Two windows write the same review | Writes are atomic per file. The last writer wins; the Reviews view refreshes from the file watcher |
| Command links in comments are not rendered as links on some VS Code version | The same actions exist in the thread title, the status bar, the diff title bar and the palette |
| Agent, PR or record text carries a `command:` link that would run a trusted action (prompt injection, a cloned `.pr` file) | `sanitizeMarkdown` keeps only http, https and mailto links in untrusted text; only generated links carry `command:` (DD-33) |
| A save fails (read-only folder, full disk, a Windows file lock) | Renames are retried; a failure is shown once, and closing a review needs a successful save or an explicit Close Anyway (DD-33) |
| A hand-edited or merge-conflicted `review.json` | The record guard checks the shape; the file is skipped in the list, cannot be opened, and its folder is not reused (DD-33). Editing the file while its review is open is overwritten by the next save |

## 12. Glossary

| Term | Meaning |
|---|---|
| Tour | The scenario the LLM authors for one PR: a setting, then ordered sections and steps |
| Setting | The scenario's opening context: domain, existing design, design change |
| Step | One stop on the tour: overview, context, issue, question, or skim |
| Anchor | A file, line range, and side (base or head) at a pinned SHA |
| Verdict | The human's judgment of a step: accepted, modified (the reviewer's text), rejected (with a reason), skipped, or pending |
| Note | A reviewer's own comment on a PR line. Not a step, and has no verdict |
| Record | The saved review: scenario, verdicts, notes, and the PR snapshot. Replayable without the LLM |
| Replay | Opening a record as a new session from the beginning, with the answers pre-filled |
| Check | The reviewer asks the agent to review the verdicts and modifications |
| Review key | The folder name of a saved review: PR or branch plus short head commit, e.g. `feature-improvements@280dd01` |
| Action bar | The row of labelled links at the end of a step's first comment |
| Draft | An empty comment thread where the reviewer writes a new comment before saving it |
| Finish | Closing the walkthrough; the review stays saved and can be reopened |
| Human event | A queued signal sent back to the LLM: question, answer, note, check, sectionDone, tourDone |
| Playbook | The prompt rules that tell the LLM how to build a good scenario |
