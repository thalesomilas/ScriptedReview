# ScriptedReview — Architecture (arc42)

Version 1.4 (design) · 2026-11-22 · Companion docs: `requirements.md`, `dd.md`

## 1. Introduction and goals

ScriptedReview is a VS Code extension that lets an LLM in Copilot agent mode **direct a review of a pull request like a short film** inside the editor. The LLM sets the scene (domain, existing design, design change), then walks the reviewer through the changed code step by step. Each finding is a verdict target: the reviewer accepts, modifies, rejects or skips it, and can add comments of their own. The LLM sees those answers and adapts. Every review is recorded so that it can be replayed, and the reviewer can submit it to the PR.

Since v1.3, ScriptedReview is also the reviewer's **review manager** for GitHub (DD-34). It does not try to be a full GitHub client. It covers the reviewer's own loop: pull requests that wait for their review, the state of PRs they reviewed, replies to their comments, the next review round, and the archive of finished work. Everything outside that loop (checkout, merge, CI, PR creation, labels) stays with GitHub and the GitHub Pull Requests extension.

Since v1.4, ScriptedReview also brings **static analyzers and linters** into the review (DD-45). It runs the tools the reviewer already has (ruff, ESLint, Biome, tsc, clang-tidy, cppcheck, clippy, PMD, Checkstyle, dart analyze, Semgrep, or custom ones), reads the results CI already produced on GitHub, or imports SARIF. Only findings on the PR's changed lines are shown, as their own comment threads next to Copilot's, and the reviewer accepts, rejects or modifies them like any finding. Copilot sees them too. No analyzer is bundled.

Top quality goals:

| # | Goal | Scenario |
|---|---|---|
| 1 | Reviewer speed | A reviewer judges a finding in under 10 s: the diff is already centred, the reasoning is at most 100 words, and each verdict is one key. |
| 2 | Signal over noise | The validator rejects tours over the caps, and low-confidence nits never reach the human. |
| 3 | Safety | Nothing in the user's working tree changes. LLM input never reaches a shell. Nothing reaches the PR without the reviewer's confirmation. |
| 4 | Lightweight | No runtime dependencies and no bundled analyzers. The bundle is under 384 KB (256 KB in v1.3, DD-44; DD-53) and the `.vsix` under 750 KB. The extension activates lazily. |
| 5 | Reproducible review | A review is recorded as it happens. Replaying the record gives the same steps and answers, with no LLM call. |
| 6 | Visible change | Changed lines are highlighted in the code, and a view shows which files are covered. |
| 7 | Discoverable and calm (v1.2) | Every action has a visible, labelled button; finishing a complete review shows no dialog. |
| 8 | Reviews you can come back to (v1.2) | Reviews live in `.pr/<key>/`, are listed in the side bar, and reopen at the last position without an LLM call. |
| 9 | One place for my review work (v1.3) | One look at the Reviews view shows review requests, the state of each PR the reviewer reviewed, and which PRs have new replies, without opening a PR. A refresh costs one GitHub API request. |
| 10 | Calm awareness (v1.3) | New replies show as a badge and a mark on the PR, never as a pop-up. Background refresh never shows a dialog or asks for sign-in. |
| 11 | Credentials stay safe (v1.3) | Tokens are kept only in VS Code's secret storage or account sessions, are sent only to the configured GitHub API origin, and never appear in settings, logs, records or reports. |
| 12 | Tool findings without noise (v1.4) | Analyzer findings appear only on changed lines, at most 50 per review and 5 per rule, collapsed until clicked, and one click dismisses a whole tool (DD-49, DD-50). |
| 13 | Analyzers run only when asked (v1.4) | No analyzer runs without the reviewer's action, no command comes from repository settings, Copilot cannot start one, and tools that execute repository code need a named consent (DD-48). |

## 2. Constraints

- Uses only stable VS Code APIs, and requires engine ≥ 1.100.
- Copilot tools follow a request/response model, so the extension cannot push messages into the chat (see DD-03).
- Review records and reports are stored in the repository's `.pr` folder (DD-27). ScriptedReview never commits, pushes or edits `.gitignore`. The window state stays in `workspaceState` (DD-12).
- Submitting a review uses the GitHub REST API only. GitLab submission is deferred (FR-63).
- Toolchain: TypeScript, esbuild, vitest, and @vscode/test-electron, run on a portable Node 24.
- PR hosts: plain git (any refs), GitHub, and GitLab (read only).
- *(v1.3)* The review manager supports GitHub.com and GitHub Enterprise Server only. GitLab stays read-only for walks (DD-41).
- *(v1.3)* There are no runtime dependencies, so the GitHub client is plain `fetch` with hand-written GraphQL queries and REST calls. There is no Octokit.
- *(v1.3)* GitHub has removed password authentication from its API, so a user name and password cannot be used. Authentication is a VS Code account session or a personal access token (DD-40).
- *(v1.3)* The inbox lists only repositories that are open in the workspace. Opening a PR needs a local clone to fetch its refs (DD-35).
- *(v1.3)* Review-thread resolution exists only in GitHub's GraphQL API. Replies use REST.
- *(v1.4)* Analyzers are not bundled. ScriptedReview runs the reviewer's installed tools with `execFile`; Windows `.cmd`, `.bat` and `.ps1` launchers cannot be run without a shell and are refused (DD-47).
- *(v1.4)* The working tree is never changed, so tools that need the project build (clang-tidy, clippy, tsc, dart) give results only for files whose working-tree content equals the PR head (DD-46).

## 3. Context and scope

```
            ┌──────────────┐  chat / agent mode  ┌──────────────────────────┐
  Reviewer ─┤  VS Code UI  ├────────────────────►│ Copilot (LLM, e.g. Claude)│
     ▲      │ diff, threads│◄──── LM tool calls ─┤                          │
     │      │ tree, status │                     └──────────────────────────┘
     │      └──────┬───────┘
     │             │ extension API
     │      ┌──────▼───────┐   execFile   ┌─────────┐   fetch refs   ┌──────────────┐
     ├──────┤   ScriptedReview   ├─────────────►│ git CLI ├───────────────►│ remote (GH/GL)│
     │      │  extension   ├──── https (metadata; GitHub review on confirm) ─►│ REST API  │
     │      └──────┬───────┘                                        └──────────────┘
     │             │ JSON + markdown files
     │      ┌──────▼───────┐
     └──────┤ review store │  <repo>/.pr/<key>/review.json + review.md (records, reports, resumable)
            └──────────────┘
```

Added in v1.3 (DD-34, DD-40):

```
  ScriptedReview ── https GraphQL  <api>/graphql : inbox, PR threads, PR states, resolve/unresolve ──► GitHub.com / GHES
           ── https REST     <api>/repos/… : submit review, reply to a comment, read posted ids ──►
           ◄── token: VS Code account session ('github' | 'github-enterprise')  or  PAT in SecretStorage
           ── globalState    : last-seen time per thread (per machine, never written to .pr)
```

Added in v1.4 (DD-45 … DD-48):

```
  ScriptedReview ── execFile (no shell) ─► reviewer's analyzers: ruff, eslint, biome, tsc, clang-tidy, cppcheck, clippy,
           │                         pmd, checkstyle, dart, semgrep, custom   (stdin: head content | workspace: working tree)
           │                    ◄─── SARIF | gcc lines | tsc | ESLint JSON | cargo JSON | Dart JSON
           ── https REST  <api>/repos/… : check-runs + annotations of the head SHA, code-scanning alerts ?pr=N ─► GitHub
           ── git fetch   refs/pull/N/merge → refs/scriptedreview/pr/N-merge (check CI line numbers against the head)
           ◄── .sarif files picked by the reviewer
```

| Partner | Interface | Data |
|---|---|---|
| Copilot agent | LM Tools (`vscode.lm.registerTool`) | Tool inputs as JSON, and compact text results |
| Reviewer | Diff editor, Comments API, TreeViews, status bar, commands and keybindings | Verdicts, modified text, questions, answers, notes, checks, replies, resolve |
| git CLI | `execFile('git', args)` | fetch, merge-base, diff, show, log, `merge-base --is-ancestor` (archive of branch reviews) |
| GitHub/GitLab REST | `fetch` (optional) | PR/MR title and body (both hosts); review submission and thread replies (GitHub, human action only) |
| GitHub GraphQL *(v1.3)* | `fetch` POST `<api>/graphql` | Review requests, PRs I reviewed and their state, review threads, resolve and unresolve |
| VS Code accounts *(v1.3)* | `vscode.authentication.getSession('github' \| 'github-enterprise', ['repo'])` | Access token, account label |
| SecretStorage *(v1.3)* | `context.secrets` | Personal access token per server origin (fallback); GitLab token (v1.1) |
| Review store | Node `fs` in `<repo>/.pr/<key>/` (v1.2; v1.1 records in `storageUri` are still read) | ReviewRecord JSON and the markdown report, one folder per review |
| Analyzers *(v1.4)* | `execFile(exe, args, {cwd: repo root})`, head content on stdin or the working tree | Machine-readable findings (DD-47) |
| GitHub Checks and code scanning REST *(v1.4)* | `fetch` through `GitHubClient.rest` | Annotations and alerts for the PR (DD-46) |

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
- **A lean review manager, not a GitHub client (v1.3).** ScriptedReview builds only the reviewer's loop: requests → open → review (with or without Copilot) → submit with an outcome → follow up on replies → next round → archive. Everything else links to GitHub (DD-34).
- **One PR open, two views (v1.3).** The side bar has **Reviews** (the inbox) and **Review** (the open PR: about, walk, files, my comments, conversation). The Tour and Changes views fold into Review, so nothing is listed twice (DD-35, DD-36).
- **Local is mine, GitHub is shared (v1.3).** The record holds what the reviewer has not posted yet, plus links to what they posted. Once a comment is posted, ScriptedReview shows it from GitHub, so a line never carries two threads for the same comment (DD-38).
- **The LLM drafts and the human posts (v1.3).** Copilot can draft a reply to a GitHub thread. Posting, resolving and submitting are always human actions (DD-39).
- **One request per refresh (v1.3).** One GraphQL query fills the inbox, including the new-reply flags. Refresh runs on a timer only while the window has focus (DD-37).
- **Bring your own analyzers (v1.4).** ScriptedReview runs the tools and rules the team already uses, reads CI results, or imports SARIF. It ships parsers, not binaries (DD-45, DD-47).
- **A finding is shown only where it is provable (v1.4).** Head content on stdin, or a blob check that the working tree or the merge commit equals the head, before a finding is placed on a line. Then the changed-line filter and caps (DD-46, DD-49).
- **One verdict model for every voice (v1.4).** Analyzer findings use the verdicts, threads, Ask Copilot and submission of issue steps, under their own `sa:` ids and their own controller (DD-49, DD-50).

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
    inbox.ts       (v1.3) merge remote PR list + local records → groups (needs review, mine, archive), item state, attention count
    conversation.ts(v1.3) GitHub threads → RemoteThread model, placement at the pinned head, new-reply rule, posted-item matching
    outcome.ts     (v1.3) suggested review outcome (Approve | Request changes | Comment) from the record
    analysis.ts    (v1.4) presets, preset selection, argument building, path normalisation, line filter, caps, fingerprints, merge, line suggestions
    analysisParse.ts (v1.4) parsers: SARIF 2.1.0, gcc-style lines, tsc, ESLint JSON, cargo JSON, Dart JSON → RawFinding[]
  host/                   (network, no 'vscode' import, unit-tested with a stubbed fetch)
    github.ts             POST review; GitHub API error mapping
    githubApi.ts   (v1.3) server → REST/GraphQL base URLs, origin-locked requests, rate-limit handling, token redaction
    githubQueries.ts(v1.3) the GraphQL documents (inbox, PR threads, PR states) and their result parsers
    githubWrite.ts (v1.3) reply to a review comment (REST), resolve/unresolve thread (GraphQL), read back posted comment ids
    githubChecks.ts (v1.4) check-run annotations and code-scanning alerts of a PR → RawFinding[]
    toolRunner.ts  (v1.4) resolve an analyzer executable (setting, workspace, PATH; no .cmd/.bat), execFile with stdin, timeout, cancel
  tools/                  (adapters: vscode.lm ↔ core)
    index.ts              registerTools(ctx, deps)
    loadPR.ts getDiff.ts startTour.ts editTour.ts reply.ts awaitHuman.ts
  ui/                     (vscode only)
    gitContent.ts         TextDocumentContentProvider for 'scriptedreview-git:' + overview doc 'scriptedreview-doc:'
    walker.ts             open step: vscode.diff, reveal, focus thread
    marks.ts              step / other-step / note line marks (border, tint, label) per kind (DD-25)
    comments.ts           two CommentControllers: step threads with action bar; reviewer notes and drafts (edit, delete, undo)
    changes.ts            changed-line decorations on scriptedreview-git documents (v1.3: the file list moves into review.ts)
    tree.ts               (v1.2) scenario tree; v1.3: replaced by review.ts
    reviews.ts            (v1.2) saved-reviews tree; v1.3: replaced by inbox.ts
    review.ts      (v1.3) "Review" view: About, Walk (sections, steps), Files, My comments, Conversation, Submit
    inbox.ts       (v1.3) "Reviews" view: Needs my review, My reviews, Archive; badge; FileDecorationProvider for new-reply marks
    conversation.ts(v1.3) CommentController 'scriptedreview-github': GitHub threads, Post Reply, Resolve, Copilot drafts
    connection.ts  (v1.3) GitHub connection: server, VS Code account or PAT, Connect/Disconnect, silent token lookup
    refresh.ts     (v1.3) refresh scheduler: focus-aware timer, debounce, after-action refresh, error state
    find.ts        (v1.3) Find… QuickPick: PR number/URL, saved reviews, GitHub search
    analysis.ts    (v1.4) Run Static Analysis (consent, plan, blob check, runner, GitHub, SARIF import), 'scriptedreview-analysis' CommentController, finding commands
    statusBar.ts          Previous / position / Next items
    commands.ts           navigation, verdicts, ask, notes, check, finish, reviews (open, start over, delete), submit, chat
    submitUi.ts           preview, confirmation and submission flow
    recordWriter.ts       debounced save of review.json + review.md through reviewStore
  state/
    persist.ts            serialize/restore Session ↔ workspaceState (debounced)
    reviewStore.ts        .pr/<key>/ folders: reviewKey, save (atomic, portable), list, load (v2/v3), delete; legacy storage read (Node fs, no 'vscode')
    recordStore.ts        v1.1 record files in the extension storage (read and delete only)
    seenStore.ts   (v1.3) last-seen time per GitHub thread, in globalState, pruned with the archive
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
| `host/githubApi.ts` *(v1.3)* | Build every request from the configured server, refuse any URL whose origin is not the API origin, attach the token, map errors and rate limits, and redact the token from messages. | Dev A |
| `host/githubQueries.ts`, `host/githubWrite.ts` *(v1.3)* | The three GraphQL queries and their parsers; reply, resolve, unresolve and read-back of posted comment ids. Tested with recorded responses. | Dev A |
| `core/inbox.ts` *(v1.3)* | Pure merge of the remote lists and the local records into three groups. Each PR appears exactly once. Computes descriptions, flags and the attention count. | Dev A |
| `core/conversation.ts` *(v1.3)* | Pure thread model: who started it, whether it is new for the viewer, where it is placed at the pinned head (or outdated), and which local item it was posted from. | Dev A |
| `ui/inbox.ts`, `ui/review.ts`, `ui/find.ts` *(v1.3)* | The two views, Find…, decorations and badges, following the UI rules (DD-36). | Dev B |
| `ui/conversation.ts`, `ui/connection.ts`, `ui/refresh.ts` *(v1.3)* | The GitHub comment controller and its actions, the connection, the refresh scheduler. | Dev C |
| `core/session.ts`, `core/record.ts`, `state/reviewStore.ts` *(v1.3)* | Review without a walk (tour optional), record v4 (posted links, submissions, `basedOn`), loadPR keeping an open PR's session. | Dev A |
| `core/analysis.ts`, `core/analysisParse.ts` *(v1.4)* | Pure: which presets apply, their arguments, parsing every output format, path normalisation, the line filter, caps, fingerprints and merging. | Dev A |
| `core/session.ts`, `core/record.ts`, `core/submit.ts`, `core/outcome.ts`, `core/format.ts`, `core/playbook.ts`, `tools/*` *(v1.4)* | Findings in the session and record (`sa:` ids through the verdict, ask and reply paths), payload, outcome, report, loadPR line, getDiff trailer, playbook rule. | Dev A |
| `host/toolRunner.ts`, `host/githubChecks.ts` *(v1.4)* | Run one analyzer safely (resolution, no shell, stdin, timeout, cancel); read CI annotations and code-scanning alerts. Node only, no `vscode`. | Dev B |
| `ui/analysis.ts`, `ui/review.ts`, `ui/marks.ts` *(v1.4)* | The run flow (consent, progress, blob check, sources), the analysis comment controller, the Static analysis group, marks, commands. | Dev B |

## 6. Runtime view

### 6.1 Start a review

```
User ─ "ScriptedReview: Review a PR…" (#42, quick)
  └─► commands.reviewPR → workbench.action.chat.open({query: playbook(#42, quick), mode:'agent'})
Agent ─► scriptedreview_loadPR {pr:"#42"}
           prSource.parse → git fetch +refs/pull/42/head:refs/scriptedreview/pr/42 → merge-base
           → numstat + log → hostMeta (optional) → session.setPr(pr) → format.prSummary
Agent ─► scriptedreview_getDiff {file:"src/auth/session.ts"}  (×k)  → format.fileDiff (annotated, paged)
Agent ─► scriptedreview_startTour {title, setting:{domain, existingDesign, designChange}, mode, sections}
           tourValidate → errors? → return errors (nothing rendered)
                        → ok → session.startTour(tour) → ui reacts: tree, status, overview opened
                             → recordStore.save (debounced, record created)
Agent ─► scriptedreview_awaitHuman {waitSeconds:300}   (pending…)
```

### 6.2 Walk, verdicts and adaptation

```
User Alt+] → walker.open(step 2): vscode.diff(base,head) → reveal → decorate → expand thread
User Alt+R → QuickPick reason "nit" → session.setVerdict(s2, rejected, nit)   (queued, no wake)
User Alt+M → edit in place → Save → session.modify(s3, text) → verdict 'modified'
User Alt+S → session.setVerdict(s4, skipped)
User … last step of section 1 judged → session emits sectionDone → waiter resolves
Agent ◄─ {events:[sectionDone(sec1)], verdicts:[s2 rejected nit, s3 modified, s4 skipped], progress}
Agent ─► scriptedreview_editTour {ops:[{op:'withdraw', id:'s7', reason:'user rejects nits'}]}
Agent ─► scriptedreview_awaitHuman …
```

### 6.3 Ask

```
User clicks Ask on s5 (or Alt+Q) → reply box "Is this called concurrently?"
  → session.ask(s5, text) → comment added to thread (author: You) → event 'question' wakes waiter
Agent ◄─ {events:[question s5 "Is this…"]} → reads code → scriptedreview_reply {stepId:'s5', body:'…'}
  → thread shows reply (author: Copilot) → Agent ─► awaitHuman
```

If no waiter is pending, the event stays queued. The tree shows **Send to Copilot**, which opens chat with "Call scriptedreview_awaitHuman with waitSeconds 0 and continue the ScriptedReview tour." *Since v1.2 (DD-29), Ask, Answer and Check open the chat themselves with `continuePrompt()`; Send to Copilot remains for queued verdicts and comments.*

### 6.4 Finish

The last step is judged, so the session emits `tourDone`, and the agent may give a closing message. The user runs **Export review**, and `format.exportMarkdown(session)` opens the result in an untitled markdown editor. *Since v1.2 the report is the file `.pr/<key>/review.md`, and the walk ends with Finish Review (6.6a).*

### 6.5 Notes and check

```
User Alt+N on line 120 (PR diff)  → InputBox "Is the retry bounded?" → session.addNote(anchor, text) → 'note' event
Agent ◄─ {events:[note n1 "Is the retry bounded?"]} → reads code → scriptedreview_reply {stepId:'n1', body:'…'}
User "Check with Copilot"          → session.requestCheck() → 'check' event with every judged step
Agent ◄─ {events:[check: 6 items (accepted 3, modified 1, rejected 1, skipped 1)]}
Agent ─► scriptedreview_reply {stepId:'s2', body:'Agree with your wording…'} ×n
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
User opens ScriptedReview side bar → Reviews view: reviewStore.listReviews() → In progress / Completed
User clicks a review → loadReview(file, repoRoot) → SHA check → session.loadRecord(rec, 'resume')
  → same record id, verdicts, threads, notes, cursor → open step at cursor → no chat, no events
User clicks "Ask Copilot" on a step → session.ask() → no agent waiting → open chat with continuePrompt()
Agent ─► scriptedreview_awaitHuman {waitSeconds:0} ◄─ question line with step title, anchor and finding text
```

### 6.6b Own comment on any line (v1.2)

```
User "Add my comment" (thread link) / Add Comment (diff title, context menu, Alt+N) / gutter "+"
  → draft thread on 'scriptedreview-notes' (contextValue 'draft', reply box "Write your comment…")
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

*Revised in v1.3 (DD-38):* the outcome is picked first, with a suggestion. Submitting marks the review completed. The ids of the posted comments are read back and stored, so the posted items are shown from GitHub afterwards.

### 6.8 Refresh the inbox (v1.3)

```
Trigger: activation (silent) | view becomes visible | timer every scriptedreview.github.refreshMinutes while focused
         | window regains focus after the interval | Refresh button | after Post Reply, Resolve, Submit
refresh.ts → connection.token({silent:true})  → none? → Reviews: local records only + "Connect to GitHub…" row
          → githubApi.graphql(INBOX, {requested, reviewed, repos, localPrs})   (one request)
               requested: search "is:open is:pr archived:false review-requested:@me repo:o/r …"
               reviewed:  search "is:open is:pr archived:false reviewed-by:@me repo:o/r …"
               states:    repository(o,r){ p42: pullRequest(number:42){state mergedAt headRefOid} … }  (local records not in the lists)
               per PR:    latestReviews by viewer, reviewThreads{isResolved, viewer took part, newest comment author/time}
          → reviewStore.listReviews() + git merge-base --is-ancestor (branch reviews only)
          → inbox.build(remote, records, seen) → groups, descriptions, flags, attention count
          → Reviews view: tree + FileDecoration badges + view badge   (no message, no dialog)
          error? → one row "GitHub: <reason> · Retry" in Needs my review; the last good data stays
```

### 6.9 Open a pull request (v1.3)

```
User clicks #57 in Reviews | Find… "#57" | Find… "retry" → GitHub search → pick
  → close the open PR quietly (saved)                      (DD-32)
  → loadPR core: fetch refs/pull/57/head → merge-base → pin SHAs → session.setPr(pr)
  → local review at this head? yes → resume it (cursor, threads, notes)           (DD-28)
                               no  → session without a review; record created on the first comment or walk
  → Review view appears: About · [Walk with Copilot…] · Files · My comments · Conversation
  → conversation.load(pr): githubApi.graphql(PR_THREADS) → place threads at the pinned head
       → 'scriptedreview-github' threads on the diff documents; posted local items are hidden (DD-38)
  → About opens the PR page (markdown: title, author, base ← head, description, your earlier reviews)
```

### 6.10 Review without Copilot, submit with an outcome (v1.3)

```
User browses Files → diff → Add Comment (any line) → draft → Save Comment
  → no record yet → record created (tour: none, status open) → .pr/pr-57@<head7>/
User Submit to GitHub… (Review view row | completion message | Finish message)
  → QuickPick outcome:  Request changes (suggested: 1 accepted major) · Approve · Comment
  → InputBox "Summary for the author (optional)"
  → preview (each comment, placed or moved to the body; items not posted and why)
  → modal "Post review to #57: Request changes, 4 comments?" [Post Review]
  → POST /pulls/57/reviews → GET /pulls/57/reviews/{id}/comments → posted ids → record
  → record: submissions += {event, url, at, reviewId}; status completed → refresh
```

### 6.11 Follow up on replies (v1.3)

```
Inbox refresh: #42 has a thread the reviewer started; newest comment by bob, newer than seen
  → Reviews: "#42 Fix token refresh  ②  changes requested · 2 new commits"; activity-bar badge 1
User opens #42 → Conversation (5) · 2 new → clicks "● session.ts:88  bob: Fixed in 3c4d…"
  → diff at the current head, thread expanded, marked seen
  Accept the reply  → Resolve        → GraphQL resolveReviewThread → thread collapses, "Resolved"
  Reject the reply  → type in "Reply on GitHub…" → Post Reply → REST …/comments/{id}/replies (stays open)
  Close the comment → Resolve
  Ask Copilot       → "Draft reply with Copilot" (6.12)
```

### 6.12 Copilot drafts a reply (v1.3)

```
User "Draft reply with Copilot" on thread T → session.queue({kind:'thread', id:'gh:T', path, line, comments ≤ 6, ≤ 400 chars each})
  → agent waiting? no → open chat with continuePrompt()                           (DD-29)
Agent ─► awaitHuman ◄─ "thread gh:T session.ts:88 — you: 'token reused…' · bob: 'Fixed in 3c4d…'"
Agent reads code at the head ─► scriptedreview_reply {stepId:'gh:T', body:'…', assessment:'Fix looks right; test missing'}
  → draft comment in T: "Draft by Copilot — not posted" + assessment line; buttons Post · Edit · Discard
User Edit → Post → REST reply (the human posts; the agent cannot)
```

### 6.13 Changes since my review (v1.3)

```
PR #42: my review @1a2b3c4 (submitted), head now @9f8e7d6
Review view → About → "Changes since your review @1a2b3c4 (3 commits)" | Walk with Copilot… (offers the same range)
  → loadPR {base: 1a2b3c4, head: 9f8e7d6} → new record pr-42@9f8e7d6, basedOn = {key: pr-42@1a2b3c4}
  → the walk's loadPR summary lists my unresolved threads (≤ 10, 30 words each), so the agent checks whether they are fixed
```

### 6.14 Archive and clean (v1.3)

```
Refresh: PR of a local record is merged or closed | branch review's head is an ancestor of its base
  → item moves to Archive (merged / closed icon); it stays openable
User Archive → Clean Archive… → modal "Delete 7 archived reviews from .pr? Their PRs are merged or closed." [Delete]
  → reviewStore.deleteReview × 7 (DD-33 rules) → seenStore.prune(those PRs)
```

### 6.15 Run static analysis (v1.4)

```
User "Run Static Analysis…" (Review view row) → first time in this workspace? → consent modal naming tools that run repo code
  → plan = core.analysis.selectPresets(pr.files, markerExists, enabled, custom)  → resolve executables (toolRunner)
  → stdin tools:     per changed file: git show <head>:<path> → execFile(tool, args, {stdin}) → parse
  → workspace tools: git hash-object -- <paths>  vs  git ls-tree <head> -- <paths> → equal files only
                     → execFile(tool, args with ./paths or a file list) → parse → keep equal files
  → GitHub (connected GitHub PR): check-runs of <head> → annotations (≤ 10 runs); code-scanning alerts ?pr=N
                     → fetch refs/pull/N/merge → keep files whose blob equals the head's
  → normalise paths → filter (added | diffContext | file) → minLevel → maxPerRule → maxFindings
  → session.setAnalysis(runs, findings, 'replace')   (fingerprints keep earlier verdicts; record created)
  → 'scriptedreview-analysis' threads (collapsed) + marks + "Static analysis (12) · 12 pending" group
```

### 6.16 Judge a finding, ask Copilot (v1.4)

```
User clicks "F401 'os' imported but unused" → diff at app.py:3, finding thread expanded
  Accept / Reject (reason) / Modify / Skip  → session.setVerdict('sa:3', …) → no event, no deltas to the agent
  Ask Copilot "Is this import used by a plugin?" → session.ask('sa:3', text) → 'question' event → chat opens if no agent waits (DD-29)
Agent ─► awaitHuman ◄─ "question sa:3 ruff F401 warning app.py:3 — 'os' imported but unused: Is this import used…"
Agent ─► scriptedreview_reply {stepId:'sa:3', body:'…'}  → Copilot message in the finding's thread
Agent ─► scriptedreview_getDiff {file:'app.py'} ◄─ diff … then "analysis:" + "sa:3 L3 warning ruff F401 — 'os' imported but unused [pending]"
Submit → accepted/modified findings become review comments (with a suggestion block when the fix covers the lines)
```

## 7. Deployment view

The extension is packaged as a single `.vsix`: `dist/extension.js` plus `package.json`, the README, and media. It runs in the extension host (local or remote such as WSL/SSH, wherever git and the repo live). It needs the git CLI on PATH, or the `git.path` setting.

*(v1.4)* Static analyzers are not part of the package. They are found in `scriptedreview.analysis.paths`, the workspace (`node_modules`, `.venv`) or `PATH` of the extension host, so in a remote window (WSL, SSH, container) they must be installed on the remote side, next to git and the repository.

## 8. Cross-cutting concepts

- **Contracts:** all cross-module data types live in `core/types.ts`. Tool `inputSchema`s in `package.json` mirror them.
- **URI scheme:** `scriptedreview-git:/<posix path>?sha=<sha>&root=<encoded repo root>` serves git content. `scriptedreview-doc:/overview.md` holds the overview markdown. URIs are always built with `Uri.from`, never by string concatenation of Windows paths.
- **Error handling:** tools never throw to the LLM. They return `ERROR: <what>. FIX: <how>`. UI errors go through `window.showErrorMessage` with a short message, and details go to the `ScriptedReview` output channel.
- **Token economy:** tools return handles and counts. Details are fetched on demand. Each result type has a hard size cap.
- **Security:**
  - LLM-supplied refs, paths and URLs are validated.
  - The extension never spawns a shell.
  - Markdown trust is limited to `enabledCommands: ['scriptedreview.openLocation']`.
  - Tokens are stored in SecretStorage. The GitHub token comes from the VS Code session and is never written to a record or to settings.
  - Records contain no tokens and no diff text.
- **Context keys:** `scriptedreview.active`, `scriptedreview.waiting`, `scriptedreview.hasPendingEvents` and `scriptedreview.replaying` drive menus and keybindings.
- **Records:** `ReviewRecord` v3 JSON in `<repo>/.pr/<key>/review.json`, next to `review.md`. Written atomically (temp file, then rename). No absolute paths, no tokens, no diff text. v2 records are read and upgraded.
- **Messages (v1.2):** normal outcomes (complete, finished, saved, deleted) use information messages. Warnings are kept for real problems (stale commits, HEAD mismatch). Modal dialogs are used only for real choices: finishing with open findings, deleting a review, submitting.
- **Command links:** markdown in comment threads trusts only `ACTION_COMMANDS` and `scriptedreview.openLocation`.
- **Settings:** `scriptedreview.reviewFolder` (default `.pr`, v1.2), `scriptedreview.limits.{maxSteps,maxIssues,maxQuestions,maxBodyWords,maxContextWords}`, `scriptedreview.awaitTimeoutSeconds`, `scriptedreview.maxIdleMinutes`, `scriptedreview.host` (`auto|github|gitlab|git`), `scriptedreview.defaultRemote`, `scriptedreview.diffContextLines`, `scriptedreview.submitEvent` (`COMMENT|REQUEST_CHANGES|APPROVE`, default `COMMENT`; *v1.3: removed, the outcome is picked at submit with a suggestion*).
- **Settings (v1.3):** `scriptedreview.github.server` (default `https://github.com`; a GHES URL such as `https://ghe.example.com`), `scriptedreview.github.refreshMinutes` (default 5; 0 turns the timer off), `scriptedreview.github.notifyBadge` (default `true`). There is no token setting.
- **GitHub connection (v1.3, DD-40):**
  - The REST base is `https://api.github.com` for github.com and `<server>/api/v3` for GHES. The GraphQL endpoint is `https://api.github.com/graphql` and `<server>/api/graphql`.
  - The token is looked up in this order: a PAT saved for this server origin in SecretStorage, then a VS Code account session (`github` for github.com, `github-enterprise` when `github-enterprise.uri` equals the server). The scope is `repo`.
  - Background work always asks with `silent: true`. Only Connect to GitHub… and the reviewer's own GitHub actions may prompt.
  - `githubApi` sends the `Authorization` header only to the API origin. URLs from PR bodies or comments are never fetched.
  - The token is redacted from every error and log line.
- **Network budget (v1.3, DD-37):** one GraphQL request per inbox refresh, one per opened PR's conversation refresh, one per write. When `x-ratelimit-remaining` drops below 10%, the timer pauses until the reset time, and the view says so.
- **Seen state (v1.3):** `globalState` key `scriptedreview.seen`, a map from `<server origin>|<owner>/<repo>#<n>|<thread id>` to the time of the newest comment the reviewer has seen. It is per machine and never written to `.pr`. Entries are pruned when a PR is archived and cleaned.
- **Context keys (v1.3):** `scriptedreview.hasPr` (a PR is open), `scriptedreview.hasWalk` (it has a Copilot walk), `scriptedreview.github.connected`, and `scriptedreview.canSubmit` (an open GitHub PR whose review has items to post, or which may be approved).
- **Records v4 (v1.3):** `tour` is optional (a review without a walk). Each step and note may carry `posted: {commentId, url}`. `submissions[]` replaces `submitted` (a v3 `submitted` is read as one submission). `basedOn: {key}` links a review of the changes since an earlier one. Records of v2 and v3 are read and upgraded.
- **Untrusted GitHub text (v1.3):** comment bodies by anyone, PR titles and descriptions pass through `sanitizeMarkdown` (DD-33). They are rendered with no trusted commands. Avatars are not loaded. Authors are shown by login.
- **Analysis (v1.4, DD-46 … DD-50):**
  - Settings: `scriptedreview.analysis.tools` (enabled presets, default all), `scriptedreview.analysis.filter` (`added` | `diffContext` | `file`), `scriptedreview.analysis.minLevel` (`error` | `warning` | `note`, default `warning`), `scriptedreview.analysis.maxFindings` (50), `scriptedreview.analysis.maxPerRule` (5), `scriptedreview.analysis.timeoutSeconds` (120), `scriptedreview.analysis.github` (read CI results, default `true`), `scriptedreview.analysis.pmdRuleset`; machine scope only: `scriptedreview.analysis.paths` (preset → executable, `.jar`, `.js` or PMD folder) and `scriptedreview.analysis.custom`.
  - Ids: findings are `sa:<n>`, never reused; walk steps keep their ids, notes are `n<n>`, GitHub threads `gh:<id>`.
  - Context key: `scriptedreview.hasAnalysis` (the open review has findings or runs).
  - Theme colour: `scriptedreview.analysisAccent`.
  - Tool output, messages and help links are untrusted (DD-48). The `workspaceState` key `scriptedreview.analysis.consent` holds the consent per workspace.
- **UI rules (v1.3, DD-36):** every action has one home and at most one accelerator place. The words are fixed: *review* (mine, local until posted), *walk* (Copilot's guided steps inside a review), *comment* (mine, not posted), *thread* (on GitHub), *post* (send to GitHub, human only), *submit* (post my review with an outcome).

## 9. Architecture decisions

See `dd.md` (DD-01 … DD-54; DD-32 is the review lifecycle, DD-33 the integrity hardening). The v1.1 decisions are DD-16 (feasibility) to DD-23 (scope). The v1.2 decisions are DD-24 (visible controls) to DD-33. The v1.3 decisions are DD-34 (scope against the market) to DD-43 (delivery plan), and DD-44 raises the bundle budget. The v1.4 decisions are DD-45 (feasibility of static analysis) to DD-54 (delivery plan).

## 10. Quality requirements

The quality tree corresponds to QR-01 … QR-11 in `requirements.md`. These are the test scenarios:

| QR | Scenario | Verification |
|---|---|---|
| QR-01 | A cold window runs `ScriptedReview: Review a PR…` | Bundle size check in the build script, activation event list |
| QR-02 | The LLM passes `"; rm -rf ."` as a ref | Unit test: the ref is rejected and git is never invoked |
| QR-04 | A 50-file PR | Unit test: `prSummary` is under 3 KB |
| QR-05 | A renamed file, a binary file, and a `ü` path | Git-layer tests on a temporary repo |
| QR-07 | Core coverage | vitest run of `src/core`, `src/host` and `src/state` |
| QR-09 | A record is saved, reloaded and replayed | Unit test: JSON round trip gives the same steps, ids, anchors and verdicts |
| QR-10 | A PR with changed lines and a reviewed file | Unit test: `changedRanges`. Integration test: decorations exist on the head side |
| QR-11 | The reviewer submits | Unit test: the payload has no rejected or skipped items. The UI test checks that confirmation is asked before the POST |
| QR-12 | A first-time reviewer walks a review with the mouse only | Unit test: `actionBar` gives the right links per kind and verdict. Integration test: status bar items and title commands exist. Manual check of the full walk |
| QR-13 | A review is saved, VS Code restarts, and the review is reopened | Unit tests: `reviewStore` round trip (portable, v2 upgrade, collision suffix), resume restores the cursor and queues no events |
| QR-15 *(v1.3, proposed)* | Credential safety: a PR body contains a link to another host, and a request fails with the token in the URL | Unit tests: `githubApi` refuses a non-API origin and sends no `Authorization`; error text is redacted; the token never appears in a record or report |
| QR-16 *(v1.3, proposed)* | API economy: 30 PRs in the inbox, 4 of them with 40 threads each | Unit test: one refresh issues exactly one GraphQL request; the timer pauses while the window is unfocused and when the rate limit is low |
| QR-17 *(v1.3, proposed)* | One home per PR: a PR is requested again after my review, and it also has a local record | Unit test: `inbox.build` puts it once, in Needs my review, with "re-requested (you reviewed @1a2b3c4)" |
| QR-18 *(v1.3, proposed)* | One thread per comment: a submitted note and its GitHub thread on the same line | Unit test: `conversation.match` links them; integration test: only the GitHub thread is rendered |
| QR-19 *(v1.3, proposed)* | The LLM cannot post | Unit test: `scriptedreview_reply` on a `gh:` id creates a draft only; no tool reaches `githubWrite` |
| QR-20 *(v1.4)* | Analyzers run only when the reviewer asks: a PR file is named `--fix.py`, and a repository sets `scriptedreview.analysis.custom` in `.vscode/settings.json` | Unit tests: `{files}` gives `./--fix.py`; `.cmd`/`.bat` are refused; no tool handler imports the runner. `package.json` test: `paths` and `custom` are machine-scoped |
| QR-21 *(v1.4)* | Findings only on provable lines: the working tree is on another branch, CI ran on a merge commit that differs | Unit tests: the blob check drops differing files; findings outside the changed lines are filtered per mode |
| QR-22 *(v1.4)* | Noise: a tool reports 400 findings, 200 of them for one rule | Unit test: at most 5 per rule and 50 in total are kept, errors first; the run row counts the rest |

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
| `.pr` files are committed by accident | ScriptedReview never commits. The files hold no tokens and no absolute paths. The README explains how to ignore the folder |
| Two windows write the same review | Writes are atomic per file. The last writer wins; the Reviews view refreshes from the file watcher |
| Command links in comments are not rendered as links on some VS Code version | The same actions exist in the thread title, the status bar, the diff title bar and the palette |
| Agent, PR or record text carries a `command:` link that would run a trusted action (prompt injection, a cloned `.pr` file) | `sanitizeMarkdown` keeps only http, https and mailto links in untrusted text; only generated links carry `command:` (DD-33) |
| A save fails (read-only folder, full disk, a Windows file lock) | Renames are retried; a failure is shown once, and closing a review needs a successful save or an explicit Close Anyway (DD-33) |
| A hand-edited or merge-conflicted `review.json` | The record guard checks the shape; the file is skipped in the list, cannot be opened, and its folder is not reused (DD-33). Editing the file while its review is open is overwritten by the next save |
| *(v1.3)* GitHub changes or limits its GraphQL schema; GHES is older than github.com | Queries use long-standing fields only (`reviewThreads`, `isResolved`, `resolveReviewThread`, `latestReviews`). A missing field is shown as "not supported by this server" for that feature only. Tested with recorded responses |
| *(v1.3)* Rate limits with many PRs or a short timer | One request per refresh, a 1-minute floor, pausing while unfocused and when the remaining budget is low (DD-37) |
| *(v1.3)* A token leaks through a crafted URL or an error message | Origin-locked requests, no fetch of URLs from content, redaction, SecretStorage only (DD-40) |
| *(v1.3)* Thread lines no longer match after a force push | Threads are placed only when GitHub's head equals the pinned head, or at their original line when the original commit is the pinned head. Otherwise they are listed as outdated and open in a read-only page with Open on GitHub |
| *(v1.3)* Posted comments cannot be matched back (deleted on GitHub, read-back failed) | The local item stays visible with a "Posted" label and a link, so nothing disappears (DD-38) |
| *(v1.3)* Overlap with the GitHub Pull Requests extension | ScriptedReview renders threads only on its own `scriptedreview-git` documents, never on working-tree files, so the two extensions never show the same thread twice in one editor. The inbox lists only the reviewer's own work |
| *(v1.3)* The scope grows into a full GitHub client | DD-34 lists what is not built; new requests are judged against it |
| *(v1.4)* A tool's output format changes (ruff, ESLint, Dart JSON) | SARIF where the tool offers it; parsers ignore unknown fields; a parse failure fails only that tool, with its reason; recorded outputs in tests |
| *(v1.4)* A PR changes a config that a tool executes (`eslint.config.js`, `build.rs`) | Human-only runs and a consent that names those tools (DD-48); stdin mode uses the working tree's config |
| *(v1.4)* CI line numbers come from the merge commit | Findings are kept only for files whose blob at the merge commit equals the head (DD-46) |
| *(v1.4)* Workspace tools see no PR files because the PR is not checked out | The run row says how many files differ and which branch to check out; stdin tools and CI results still work |
| *(v1.4)* Analyzer noise buries the walk | Changed-line filter, level, per-rule and total caps, collapsed threads, bulk Reject All (DD-49, DD-50) |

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
| Walk *(v1.3)* | The UI word for the tour: Copilot's guided steps inside a review. A review may have no walk |
| Inbox *(v1.3)* | The Reviews view: Needs my review, My reviews, Archive |
| Thread *(v1.3)* | A review-comment conversation on GitHub, shown with the GitHub controller |
| Post *(v1.3)* | Send something to GitHub. Only the reviewer posts |
| Outcome *(v1.3)* | The GitHub review event: Approve, Request changes or Comment. "Reject" maps to Request changes |
| New reply *(v1.3)* | The newest comment of an unresolved thread the reviewer took part in is by someone else and newer than the reviewer last saw |
| Archive *(v1.3)* | Local reviews whose PR is merged or closed, or whose branch is merged |
| Changes since my review *(v1.3)* | A review of the range from the head of an earlier review to the current head |
| Finding *(v1.4)* | A static-analysis result on a changed line, id `sa:<n>`, judged like an issue |
| Preset *(v1.4)* | Built-in knowledge of one analyzer: files, mode, arguments, output format, marker |
| Mode *(v1.4)* | `stdin` (head content piped in, any head) or `workspace` (the tool reads the working tree; only files equal to the head count) |
| Blob check *(v1.4)* | Comparing a file's blob in the working tree or the merge commit with its blob at the pinned head |
