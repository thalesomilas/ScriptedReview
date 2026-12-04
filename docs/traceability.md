# ScriptedReview traceability

Maps every requirement in `requirements.md` to the module that implements it (per `arch42.md` §5) and to the test that covers it.

Legend: **covered** = automated test exists. **partial** = some of the requirement is tested. **manual** = verified by hand (UI or host behaviour). **not covered** = no test yet. **v2** = Could-priority, out of v1 scope.

Test paths are relative to the repo root. Unit tests run with `npm test`; integration checks run with `npm run test:integration`.

## 4.1 PR acquisition

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-01 | M | `src/core/loader.ts` (`loadPr`), `src/core/git.ts` | `test/unit/loader.test.ts`: "pins both sides to SHAs and uses the merge-base as the diff base" | covered |
| FR-02 | M | `src/core/prSource.ts` (`parsePrInput`, `refspecFor`), `src/core/loader.ts` | `test/unit/loader.test.ts`: "fetches refs/pull/5/head into refs/scriptedreview/pr/5 and loads it"; `test/unit/prSource.test.ts`: "parses a GitHub pull URL" | covered |
| FR-03 | M | `src/core/prSource.ts` (`refspecFor`, `detectHost`), `src/core/loader.ts` | `test/unit/prSource.test.ts`: "builds the GitLab merge-request refspec", "parses a GitLab merge_requests URL with subgroups", "parses '!42' as a GitLab MR number" | covered |
| FR-04 | M | `src/core/loader.ts` (base resolution), `src/core/git.ts` (`mergeBase`, `defaultBranch`) | `test/unit/loader.test.ts`: "pins both sides to SHAs and uses the merge-base as the diff base" | partial: remote default-branch resolution is not tested |
| FR-05 | M | `src/core/loader.ts`, `src/core/git.ts` (read-only commands) | `test/unit/loader.test.ts`: "does not modify the working tree, index or current branch (FR-05)" | covered |
| FR-06 | S | `src/core/hostMeta.ts`, `src/tools/loadPR.ts` | `test/unit/hostMeta.test.ts`: GitHub mapping with/without token, GitLab URL-encoding and self-hosted API URL, `undefined` on HTTP/network/junk (the loader then uses commit subjects); VS Code GitHub auth session: manual | partial |
| FR-07 | M | `src/core/diffParse.ts` (`parseNumstatZ`, `parseNameStatusZ`, binary handling), `src/core/loader.ts` | `test/unit/diffParse.test.ts`: "parses a renamed file", "parses a pure rename", "marks binary files"; `test/unit/loader.test.ts`: "reports every changed file with the right status" | partial: very-large-file reporting is not tested |

## 4.2 LLM tools

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-10 | M | `src/core/format.ts` (`formatPrSummary`), `src/tools/loadPR.ts` | `test/unit/format.test.ts`: "a 50-file PR summary is under 3072 bytes", "does not include hunks"; `test/integration/index.ts`: "scriptedreview_loadPR lists the changed files of the fixture" | covered |
| FR-11 | M | `src/core/format.ts` (`formatFileDiff`), `src/core/loader.ts` (`getFileDiff`), `src/tools/getDiff.ts` | `test/unit/format.test.ts`: "renders each diff line as BASE\|HEAD\|op text", "pages a large diff and returns a nextCursor"; `test/unit/loader.test.ts`: "getFileDiff returns hunks with base/head numbers" | covered |
| FR-12 | M | `src/core/tourValidate.ts` (`validateTour`), `src/tools/startTour.ts` | `test/unit/tourValidate.test.ts` (all `validateTour` cases); `test/unit/format.test.ts`: "lists ERRORS with paths and messages"; `test/integration/index.ts`: "scriptedreview_startTour rejects an invalid tour with ERROR" | covered |
| FR-13 | M | `src/core/tourValidate.ts` (`validateEdits`), `src/core/session.ts` (`applyEdits`), `src/tools/editTour.ts` | `test/unit/tourValidate.test.ts`: "validateEdits" block (unknown id, withdraw reason, cap on add); `test/unit/session.test.ts`: "next and prev skip withdrawn steps"; `test/unit/render.test.ts`: "shows the reason of a withdrawn step" | covered |
| FR-14 | M | `src/core/session.ts` (`reply`), `src/tools/reply.ts` | `test/unit/replyTool.test.ts`: the `reply` tool cases (no PR, empty body, `gh:` draft, `NO_TOUR`, unknown id, `sa:` regression, null input); `test/unit/sessionV13.test.ts:99`: "reply on gh: creates a draft…"; `test/unit/session.test.ts`: "reply adds an llm thread message" | covered |
| FR-15 | M | `src/core/session.ts` (`awaitHuman`), `src/tools/awaitHuman.ts` | `test/unit/session.test.ts`: "awaitHuman resolves immediately when events are queued", "waitMs 0 returns the current state", "times out with event timeout", "a cancellation token resolves with event 'cancelled'", "a second await cancels the first", "reports 'noTour'"; `test/integration/index.ts`: "scriptedreview.accept then scriptedreview_awaitHuman{waitSeconds:0} reports the verdict" | covered |
| FR-16 | M | `src/core/format.ts`, all tool adapters | `test/unit/format.test.ts`: size checks for `formatPrSummary` and paging | partial: result sizes of the other tools are not measured |
| FR-17 | S | `package.json` (`toolReferenceName`, `icon`, `userDescription`), `src/tools/*` | `test/integration/index.ts`: "all six scriptedreview_* language model tools are registered" (registration only) | manual (`#scriptedreview…` references and icons are checked by hand) |

## 4.3 Tour model and guardrails

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-20 | M | `src/core/types.ts` (`StepKind`), `src/core/tourValidate.ts`, `src/core/session.ts` | `test/unit/session.test.ts`: "starts with an overview step followed by s1, s2, ..."; `test/unit/tourValidate.test.ts`: "rejects kind 'overview' supplied by the LLM", "rejects a skim step without files", "rejects a question with more than 4 options" | covered |
| FR-21 | M | `src/core/tourValidate.ts`, `src/core/types.ts` (`Anchor`, `Evidence`) | `test/unit/tourValidate.test.ts`: "rejects an issue missing %s" (severity, confidence, category, why); `test/unit/render.test.ts`: "renders severity, confidence, category, why and verify" | covered |
| FR-22 | M | `src/core/tourValidate.ts` (`checkCaps`, word and count checks) | `test/unit/tourValidate.test.ts`: "caps" block, "rejects minor severity with low confidence", "rejects nit severity with low confidence" | covered |
| FR-23 | M | `src/core/tourValidate.ts` (anchor checks through the `LineCountResolver` and `ChangedRangesResolver`) | `test/unit/tourValidate.test.ts`: "anchors" block, including "warns, not errors, when an issue is far from the changed ranges" | covered |
| FR-24 | M | `src/core/tourValidate.ts`, `src/core/playbook.ts` | `test/unit/tourValidate.test.ts`: "validateTour: mode (FR-24)"; `test/unit/playbook.test.ts`: "renders the full mode when asked" | covered |

## 4.4 Walkthrough UI

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-30 | M | `src/ui/gitContent.ts`, `src/ui/walker.ts`, `src/ui/uris.ts` | `test/integration/index.ts`: "scriptedreview.next opens a scriptedreview-git editor" (scheme only); centring and highlight: manual | partial |
| FR-31 | M | `src/core/render.ts` (`stepMarkdown`, `locationLink`), `src/ui/comments.ts` | `test/unit/render.test.ts`: "renders severity…", "renders evidence as a scriptedreview.openLocation command link", "renders the suggestion as a fenced code block"; thread creation: manual | partial |
| FR-32 | M | `src/ui/comments.ts`, `src/ui/walker.ts` | manual | manual |
| FR-33 | M | `src/core/session.ts` (`setVerdict`, `ask`), `src/ui/commands.ts`, `src/ui/comments.ts` | `test/unit/session.test.ts`: "emits deltas only for changed steps", "ask emits a 'question' event"; `test/unit/agentLoop.test.ts`: cancelled/superseded waits keep events, timeouts report verdicts, idle hint; `test/integration/index.ts`: "scriptedreview.accept…", the three "agent loop" cases (long wait resolved by a question, reply in the thread, section/tour completion, cancellation); reject QuickPick and Unsure/Ask keys: manual | partial |
| FR-34 | M | `src/core/session.ts` (`answer`), `src/ui/commands.ts` (QuickPick) | `test/unit/format.test.ts`: "lists unsure items and answered questions" (answer stored and exported); picking an option: manual | partial |
| FR-35 | M | `src/ui/review.ts` (Walk group) | manual | manual |
| FR-36 | M | `src/ui/statusBar.ts`, `src/ui/commands.ts`, `package.json` (keybindings) | `test/integration/index.ts`: "scriptedreview.next…" (navigation); status text and context keys: manual | partial |
| FR-37 | M | `src/core/render.ts` (`overviewMarkdown`), `src/ui/walker.ts` (preview) | `test/unit/render.test.ts`: "lists the sections and the key hints"; the preview opening: manual | partial |
| FR-38 | S | `src/core/session.ts` (`editBody`), `src/ui/comments.ts` (in-place edit mode), `src/ui/commands.ts` (`editFinding`, `saveEdit`, `cancelEdit`), `src/core/format.ts` (`exportMarkdown`) | `test/unit/agentLoop.test.ts`: "exports the edited text instead of the original body"; `test/integration/index.ts`: "edit finding: in-place multi-line edit is saved and exported" | covered |
| FR-39 | S | `src/ui/commands.ts` (`openWorkingFile`) | manual | manual |
| FR-40 | C | none | none | v2 (not covered) |

## 4.5 Human ↔ LLM loop

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-50 | M | `src/core/session.ts` (event queue, waiters) | `test/unit/session.test.ts`: "awaitHuman resolves immediately when events are queued", "emits sectionDone once per section and tourDone after the last one", "does not emit sectionDone while a context step is unvisited" | covered |
| FR-51 | M | `src/ui/commands.ts` (`sendToCopilot`), `src/ui/index.ts` (context keys) | manual | manual |
| FR-52 | M | `src/core/playbook.ts`, `src/ui/commands.ts` (`reviewPR`) | `test/unit/playbook.test.ts`: "mentions the target and the mode", "tells the agent to call scriptedreview_awaitHuman", "is under 350 words"; command flow: manual | partial |

## 4.6 Output

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-60 | M | `src/core/format.ts` (`exportMarkdown`), `src/ui/commands.ts` (`exportReview`) | `test/unit/format.test.ts`: "contains accepted findings in full with file:line", "omits the full text of rejected findings and counts rejects per reason", "lists unsure items and answered questions" | covered |
| FR-61 | M | `src/core/session.ts` (`toJSON`, `restore`), `src/state/persist.ts` | `test/unit/session.test.ts`: "toJSON and restore round-trip the tour and verdicts"; stale marking on missing SHAs and the workspaceState round trip: not covered | partial |
| FR-62 | M (v1.1) | `src/core/submit.ts` (`buildReviewPayload`, `parseRemoteSlug`), `src/host/github.ts`, `src/ui/submitUi.ts` | `test/unit/submit.test.ts`: the `buildReviewPayload` block ("posts accepted and modified findings…", "does not post rejected, skipped, pending or withdrawn steps…", "moves a line outside the diff into moved…"); `test/unit/github.test.ts` (stubbed fetch); real submission: manual | partial |
| FR-63 | C | none (the core is kept free of `vscode` for it) | none | v2 (not covered) |
| FR-64 | C | none | none | v2 (not covered) |

## 4.7 Record and replay (v1.1, revised in v1.2)

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-70 | M | `src/core/session.ts` (`toRecord`), `src/ui/recordWriter.ts`, `src/state/reviewStore.ts` | `test/unit/record.test.ts`: "toRecord survives a JSON round trip unchanged"; `test/integration/index.ts`: "a review file appears under .pr/<key>/review.json" | covered |
| FR-71 | M | superseded by FR-87 (the record is already a file in `.pr`); Reveal in File Explorer | see FR-87 | covered |
| FR-72 | M | `src/core/session.ts` (`loadRecord` 'replay'), `src/ui/commands.ts` (`scriptedreview.replayReview`) | `test/unit/record.test.ts`: "replay restores everything under the same record id, from the overview (DD-32)"; `test/unit/sessionV12.test.ts`: "replay keeps the id and status, starts at the overview and emits no completed" | covered |
| FR-73 | M | `src/core/record.ts` (`missingShas`), `src/ui/commands.ts` (SHA check before opening) | `test/unit/record.test.ts`: "newRecordId and missingShas"; the error message: manual | partial |
| FR-74 | — | dropped (DD-32) | — | — |

## 4.8 Reviewer ergonomics and review history (v1.2)

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-80 | M | `src/core/render.ts` (`actionBar`, `overviewMarkdown`), `package.json` (menus) | `test/unit/render.test.ts`: the `actionBar` block; "has a \"How to walk\" section that names the buttons and no shortcut" | partial: rendering of the links is manual |
| FR-81 | M | `src/core/render.ts` (`actionBar`, `ACTION_COMMANDS`), `src/ui/comments.ts` | `test/unit/render.test.ts`: "issue: verdict links in order…", "makes the current verdict bold", "question: Answer link…", "withdrawn step: only Previous and Next", "passes the step id…", "ACTION_COMMANDS is exactly the set…" | partial: clicking the links in a thread is manual |
| FR-82 | M | `src/ui/statusBar.ts`, `package.json` (`editor/title`) | `test/integration/index.ts`: "v1.2 commands are registered and the old ones are gone"; the visible items: manual | manual |
| FR-83 | S | `src/ui/commands.ts` (one-time offer, `globalState`) | manual | manual |
| FR-84 | M | `src/ui/marks.ts`, `package.json` (colours) | manual (three themes, `docs/manual-test.md`) | manual |
| FR-85 | M | `src/ui/comments.ts` (two controllers, drafts), `src/ui/commands.ts` (`addNote`, `saveNote`, `cancelDraft`) | `test/integration/index.ts`: "scriptedreview.addNote creates a note thread and the agent loop sees a note event"; draft and gutter flow: manual | partial |
| FR-86 | M | `src/core/session.ts` (`editNote`, `deleteNote`, `restoreNote`), `src/ui/comments.ts` | `test/unit/sessionV12.test.ts`: the "notes: edit, delete, restore" block; buttons and Undo: manual | partial |
| FR-87 | M | `src/state/reviewStore.ts` (`reviewKey`, `saveReview`), `src/ui/recordWriter.ts` | `test/unit/reviewStore.test.ts`: the `reviewKey` block, "saves a portable review.json and review.md", "writes the same record to the same folder…", "gives another record with the same key a numbered folder"; `test/integration/index.ts`: "a review file appears under .pr/<key>/review.json" | covered |
| FR-88 | M | `src/core/record.ts` (`portableRecord`, `restoreRecord`), `src/state/reviewStore.ts` (`loadReview`) | `test/unit/reportFormat.test.ts`: the "portableRecord and restoreRecord" block; `test/unit/reviewStore.test.ts`: "loads a v3 review with repoRoot and the overview rebuilt", "loads a v2 legacy file as an open v3 record" | covered |
| FR-89 | M | `src/state/reviewStore.ts` (`listReviews`), `src/ui/inbox.ts` | `test/unit/reviewStore.test.ts`: "lists reviews and legacy records, newest first", "shows completed status and time", "lists nothing for a missing folder"; the tree and watcher: manual | partial |
| FR-90 | M | `src/core/session.ts` (`loadRecord` 'resume'), `src/ui/commands.ts` (`openReview`), `src/ui/recordWriter.ts` (`markSaved`) | `test/unit/sessionV12.test.ts`: "resume keeps id, completedAt and cursor, and emits and queues nothing", "resume falls back to the overview when the cursor step is gone" | partial: reopening in the UI is manual |
| FR-91 | M | `src/state/reviewStore.ts` (`deleteReview`), `src/ui/commands.ts` (`deleteReview`, multi-select) | `test/unit/reviewStore.test.ts`: "deletes the review folder and forgets it", "deletes only the file of a legacy record", "refuses to delete a folder that does not match the review file" | partial: confirmation and multi-select are manual |
| FR-92 | M | `src/core/playbook.ts` (`continuePrompt`), `src/core/format.ts` (question lines), `src/ui/commands.ts` (Ask opens chat) | `test/unit/reportFormat.test.ts`: the "awaitHuman question lines" block, "tells a cold agent what to do" | partial: chat opening is manual |
| FR-93 | M | `src/core/session.ts` (`finish`), `src/ui/commands.ts` (`scriptedreview.finish`) | `test/unit/sessionV12.test.ts`: the "finish (DD-30)" block; `test/integration/index.ts`: "finishing a complete tour asks nothing (no modal) and closes the walkthrough" | covered |
| FR-94 | M | `src/core/session.ts` (`completed` change), `src/ui/commands.ts` | `test/unit/sessionV12.test.ts`: "emits completed once, live, and stamps completedAt"; the message: manual | partial |
| FR-95 | S | `src/core/format.ts` (`reportMarkdown`) | `test/unit/reportFormat.test.ts`: the `reportMarkdown` block, "says how many findings were left open and still lists them" | covered |
| FR-96 | M | `src/ui/commands.ts` (`closeSession`, `closeReview`), `src/state/persist.ts` | `test/integration/index.ts`: "finishing a complete tour asks nothing (no modal) and closes the walkthrough"; `test/unit/sessionV12.test.ts`: "finish(close) leaves the status unchanged" | covered |
| FR-97 | M | `src/state/reviewStore.ts` (`stepTitles`), `src/ui/commands.ts` (`searchReviews`) | manual | manual |

## 4.9 Review manager (v1.3)

Design references are in the module column (DD-34 … DD-43). The `test/unit/v13spec.*.test.ts` files check the pure modules against the design text, with fixtures and stubbed fetch, and no network.

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-100 | M | DD-37: `src/core/inbox.ts` (`buildInbox`), `src/host/githubQueries.ts` (`inboxQuery`, `parseInbox`), `src/ui/inbox.ts`, `src/ui/refresh.ts` | `test/unit/v13spec.inbox.test.ts`: "puts a PR that is in both the requested and reviewed lists once", "sorts needsReview by updatedAt, newest first"; the GraphQL parser on recorded responses and the refresh triggers: manual | partial |
| FR-101 | M | DD-35, DD-36: `src/host/githubQueries.ts` (`searchPrs`), `src/ui/inbox.ts` (Find…), `src/ui/commands.ts` (open) | manual (the search needs GitHub; the open flow needs VS Code) | manual |
| FR-102 | M | DD-35: `src/core/session.ts` (tour optional), `src/core/record.ts` (v4) | manual (a review with no walk, through the UI) | manual |
| FR-103 | M | DD-34, DD-38: `src/core/outcome.ts` (`suggestOutcome`), `src/host/github.ts` (`submitReview`), `src/ui/submitUi.ts` | `test/unit/v13spec.outcome.test.ts`: "suggests REQUEST_CHANGES…", "suggests APPROVE…", "suggests COMMENT…", "standalone comments"; the picker and the preview: manual | partial |
| FR-104 | M | DD-38: `src/core/conversation.ts` (`matchPosted`, `postedIds`), `src/host/githubWrite.ts` (`listReviewComments`) | `test/unit/v13spec.conversation.test.ts`: "matchPosted" block, "postedIds" block; the read-back on GitHub: manual | partial |
| FR-105 | M | DD-36, DD-37: `src/core/inbox.ts` (`buildInbox`, `newCommits`), `src/ui/inbox.ts` | `test/unit/v13spec.inbox.test.ts`: "keeps a re-requested PR in needsReview", "shows new commits in the description", "gives one item for several local records"; the About page: manual | partial |
| FR-106 | M | DD-37: `src/core/inbox.ts` (`isNewReply`), `src/core/conversation.ts` (`placeThreads` isNew), `src/state/seenStore.ts`, `src/ui/decorations.ts` (`countBadge`) | `test/unit/v13spec.inbox.test.ts`: "isNewReply (DD-37 new-reply rule)" block, "counts a new reply per thread", "attention counts"; `test/unit/v13spec.seen.test.ts`: "keeps the newer time…"; `test/unit/v13spec.conversation.test.ts`: "sets isNew by the DD-37 rule"; the badge and the activity bar: manual | partial |
| FR-107 | M | DD-39: `src/host/githubWrite.ts` (`replyToComment`, `setThreadResolved`), `src/ui/conversation.ts` | manual (the writes need GitHub) | manual |
| FR-108 | S | DD-39: `src/core/conversation.ts` (`threadEventComments`), `src/core/types.ts` (`thread` event), `src/tools/reply.ts`, `src/ui/conversation.ts` (drafts) | `test/unit/v13spec.conversation.test.ts`: "threadEventComments" (six newest, 400 characters, "you"); the draft buttons and the `gh:` route: manual | partial |
| FR-109 | M | DD-39: `src/ui/conversation.ts` (Resolve, Unresolve, Post Reply) | manual | manual |
| FR-110 | M | DD-42: `src/core/session.ts` (`basedOn`), `src/core/format.ts` (summary), `src/tools/loadPR.ts` | manual (not covered by a unit test) | manual |
| FR-111 | S | DD-41: `src/core/inbox.ts` (archive group), `src/state/reviewStore.ts` (`deleteReview`), `src/state/seenStore.ts` (`prune`), `src/ui/inbox.ts` (Clean Archive…) | `test/unit/v13spec.inbox.test.ts`: "puts a merged PR with a local review in archive", "archives a branch review whose branch is in mergedBranches"; `test/unit/v13spec.seen.test.ts`: "prunes by PR prefix…", "does not prune a PR whose number only starts with the same digits"; the modal and the ref removal: manual | partial |
| FR-112 | S | DD-40: `src/host/githubApi.ts` (`endpointFor`), `src/ui/connection.ts` (`endpoint`, `workspaceRepos`) | `test/unit/v13spec.github.test.ts`: "endpointFor (DD-40 server setting)" block; the remote host match on a real GHES: manual | partial |
| FR-113 | M | DD-40: `src/ui/connection.ts` (`connect`, `client`, `disconnect`), `src/host/githubApi.ts` (`redact`) | `test/unit/v13spec.github.test.ts`: "redact (DD-40, QR-15)" block; the QuickPick, the account session and the PAT prompt: manual | partial |
| FR-114 | M | DD-36: `src/ui/review.ts`, `src/ui/inbox.ts`, `package.json` (views, `when` clauses) | manual (the views and their titles are checked by hand) | manual |

## 4.10 Static analysis (v1.4)

Test files named `test/unit/v14spec.*.test.ts` are the spec checks written from `docs/dd.md` DD-45 to DD-54. `analysis.test.ts`, `analysisParse.test.ts`, `sessionAnalysis.test.ts`, `toolRunner.test.ts` and `githubChecks.test.ts` are the implementers' unit tests; `test/integration/index.ts` checks that the controller, the group and the commands are registered.

| ID | Pri | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| FR-120 | M | DD-45, DD-47: `src/core/analysis.ts` (`PRESETS`, `selectPresets`), `src/host/toolRunner.ts` (`resolveTool`, `runTool`), `src/ui/analysis.ts` (Run row, progress) | `test/unit/v14spec.paths.test.ts`: "selectPresets", "PRESETS"; `test/unit/v14spec.runner.test.ts`: "resolveTool"; `test/unit/analysis.test.ts`, `test/unit/toolRunner.test.ts`; the real tools on a PR: `docs/manual-test.md` | partial: the run on real tools is manual |
| FR-121 | M | DD-46: `src/core/analysis.ts` (`lineRanges`, `normalizeFindings`, `toRepoPath`), `src/core/git.ts` (`blobsAt`, `workingBlobs`, `sameBlobs`), `src/ui/analysis.ts` (blob check, "files differ" rows) | `test/unit/v14spec.filter.test.ts`: "lineRanges", "normalizeFindings"; `test/unit/v14spec.paths.test.ts`: "toRepoPath"; `test/unit/gitBlobs.test.ts`; the "files differ" row on a checked-out and an unchecked-out PR: manual | partial |
| FR-122 | S | DD-46: `src/host/githubChecks.ts` (`parseAnnotations`, `parseCodeScanningAlerts`, `fetchCiFindings`) | `test/unit/v14spec.github.test.ts`: "parseAnnotations", "parseCodeScanningAlerts", "fetchCiFindings"; `test/unit/githubChecks.test.ts`; a real PR with annotations and a repository without code scanning: manual | partial |
| FR-123 | S | DD-46: `src/core/analysisParse.ts` (`parseSarif`), `src/core/session.ts` (`setAnalysis` in `add` mode), `src/ui/analysis.ts` (Import SARIF…) | `test/unit/v14spec.parse.test.ts`: "SARIF parser"; `test/unit/v14spec.merge.test.ts`: "mergeFindings add"; the skip for another commit (`versionControlProvenance`): `test/unit/analysis.test.ts`; the file picker: manual | partial |
| FR-124 | M | DD-50: `src/ui/analysis.ts` (comment controller `scriptedreview-analysis`), `src/core/render.ts` (finding body) | `test/unit/v14spec.submit.test.ts`: "the comment body names the tool, the rule, the level and the rule link"; `test/integration/index.ts`: the controller exists; threads, collapsed start and the second thread on a Copilot line: manual | partial |
| FR-125 | M | DD-49: `src/core/session.ts` (`setVerdict`, `modify`, `setFindingVerdicts`, `clearAnalysis`), `src/ui/commands.ts` (Accept All, Reject All…) | `test/unit/v14spec.session.test.ts`: "verdicts and asks on findings"; `test/unit/sessionAnalysis.test.ts`; `test/integration/index.ts`: the new commands are registered; Finish not blocked by findings: manual | partial |
| FR-126 | M | DD-51: `src/core/format.ts` (`formatPrSummary`, `formatFileDiff`), `src/core/playbook.ts`, `src/tools/getDiff.ts`, `src/tools/reply.ts` | `test/unit/v14spec.format.test.ts`: "formatPrSummary analysis line", "formatFileDiff analysis trailer"; `test/unit/v14spec.session.test.ts`: "ask on a finding", "reply on a finding"; `test/unit/replyTool.test.ts`: "sa:1 with a PR and findings but no tour posts the reply" (the walk-less route); the agent does not restate findings: manual | covered |
| FR-127 | M | DD-52: `src/core/submit.ts` (`buildReviewPayload`), `src/core/outcome.ts` (`suggestOutcome`), `src/core/format.ts` (`reportMarkdown`) | `test/unit/v14spec.submit.test.ts`: "buildReviewPayload with findings", "suggestOutcome with findings"; `test/unit/v14spec.format.test.ts`: "reportMarkdown static analysis section"; the suggestion block on GitHub: manual | partial |
| FR-128 | M | DD-49: `src/core/analysis.ts` (`capFindings`, `mergeFindings`, `fingerprintOf`) | `test/unit/v14spec.filter.test.ts`: "capFindings", "fingerprintOf"; `test/unit/v14spec.merge.test.ts`: "mergeFindings replace"; collapsed threads: manual | covered |
| FR-129 | M | DD-48: `src/host/toolRunner.ts` (`REFUSED_EXTENSIONS`, `runTool`), `src/core/analysis.ts` (`buildArgs`), `package.json` (machine scope), `src/ui/analysis.ts` (consent) | `test/unit/v14spec.runner.test.ts`: "runTool", ".cmd refused", "resolveTool"; `test/unit/v14spec.paths.test.ts`: "buildArgs"; `test/unit/v14spec.package.test.ts`: "v1.4 settings", "language-model tools"; the consent modal and Reset Analyzer Consent: manual | partial |

## 4b. LLM readiness

| Check | Test file: case | Status |
|---|---|---|
| Tool definitions accepted by every agent-mode model (name pattern, description ≤ 1024 chars, object schema, arrays with `items`, no `$ref`/`oneOf`) | `test/unit/toolSchemas.test.ts` | covered |
| Every `#tool` reference in the playbook exists | `test/unit/toolSchemas.test.ts`: "every #reference in the playbook names a contributed tool" | covered |
| A real model follows the playbook and stays within the caps | `docs/manual-test.md` | manual |

## 5. Quality requirements

| ID | Quality | Implementing module(s) | Test file: case | Status |
|---|---|---|---|---|
| QR-01 | Lightweight: no runtime deps, bundle < 384 KB (DD-53), .vsix < 750 KB, lazy activation | `esbuild.mjs` (size gate), `scripts/checkVsix.mjs`, `package.json` (`activationEvents`) | `npm run build` fails over 384 KB; `npm run package` fails over 750 KB; activation timing: manual | partial |
| QR-02 | Safety: `execFile`, validated refs and paths, `--` before paths | `src/core/git.ts` (`assertSafeRef`, `assertSafePath`, `Git.run`), `src/core/prSource.ts` | `test/unit/git.test.ts`: "assertSafeRef" and "assertSafePath" blocks; `test/unit/prSource.test.ts`: invalid input cases | covered (the "git never invoked on bad refs" property is not asserted) |
| QR-03 | Speed for the human (under 10 s per step) | UI and tour design | manual | manual |
| QR-04 | Token economy: `loadPR` < 3 KB for 50 files, `getDiff` pages ≈ 400 lines, other tools < 1 KB | `src/core/format.ts` | `test/unit/format.test.ts`: "a 50-file PR summary is under 3072 bytes", "pages a large diff and returns a nextCursor" | partial: other tools' sizes not asserted |
| QR-05 | Robustness: Windows paths, non-ASCII paths, renames, binary, added and deleted files | `src/core/git.ts`, `src/core/diffParse.ts`, `src/core/loader.ts` | `test/unit/git.test.ts`: "show handles a non-ASCII path"; `test/unit/loader.test.ts`: "lists non-ASCII paths unescaped", "reports every changed file with the right status"; `test/unit/diffParse.test.ts`: added, deleted, renamed, binary | covered (Windows-specific path handling is only exercised on the Windows host) |
| QR-06 | Privacy: no network calls except git fetch and optional metadata, no telemetry | `src/core/hostMeta.ts`, `src/core/loader.ts` | manual (code review) | manual |
| QR-07 | Testability: pure core, unit tests, UI covered by integration smoke | `src/core/*` (no `vscode` import); `test/unit/**`; `test/integration/index.ts` | the whole unit suite (`npm test`) and the smoke test (`npm run test:integration`) | covered |
| QR-08 | Compatibility: VS Code ≥ 1.100, any agent-mode model | `package.json` (`engines.vscode`), `test/integration/index.ts` | the smoke test runs against the cached VS Code 1.147; other versions: manual | partial |
| QR-12 | Discoverability (v1.2): every action has a visible, labelled control; normal outcomes never look like errors | `src/core/render.ts`, `src/ui/statusBar.ts`, `src/ui/commands.ts`, `package.json` | `test/unit/render.test.ts`: `actionBar` block; `test/integration/index.ts`: "finishing a complete tour asks nothing (no modal)…"; the full mouse-only walk: manual | partial |
| QR-13 | Resumability (v1.2): reopen gives the same state with no LLM call | `src/core/session.ts`, `src/state/reviewStore.ts` | `test/unit/sessionV12.test.ts`: "resume keeps id, completedAt and cursor, and emits and queues nothing"; `test/unit/reviewStore.test.ts`: the on-disk block | covered |
| QR-14 | Integrity (v1.2 hardening): saves never fail silently; untrusted text cannot trigger commands | `src/state/reviewStore.ts`, `src/core/render.ts` (`sanitizeMarkdown`), `src/core/session.ts`, `package.json` (`when` clauses) | `test/unit/reviewStore.test.ts`: write failure throws, `settled()` and privacy scrub; `test/unit/render.test.ts`: `sanitizeMarkdown` (inline link, autolink, reference definition, entity-encoded and percent-encoded `command:`, mixed case, https and mailto kept); `test/unit/sessionV12.test.ts`: `loadRecord` validates before mutating, `cleared` event; `test/unit/packageJson.test.ts`: Reviews menu `when` clauses, internal commands hidden from the palette; the read-only `.pr` error and Close Anyway prompt: manual (`docs/manual-test.md`, "v1.2 hardening") | partial |
| QR-15 | Credential safety (v1.3): the token goes only to the API origin; never in a record, report, setting or error; links are not fetched | `src/host/githubApi.ts` (origin lock, `redact`), `src/ui/connection.ts` | `test/unit/v13spec.github.test.ts`: "GitHubClient origin lock (QR-15)" block, "keeps the token out of a network error message thrown by fetch"; "the token is not in a record or report": manual | covered |
| QR-16 | API economy (v1.3): one GraphQL request per refresh; timer and focus refresh paused when unfocused or when the rate limit is low | `src/ui/refresh.ts` (`RefreshScheduler`), `src/host/githubQueries.ts` | manual: the scheduler reads the window state, so it has no unit test; the request count and the pause: manual | manual |
| QR-17 | One home per PR (v1.3): a PR that is requested again and has a local review is listed once | `src/core/inbox.ts` (`buildInbox`) | `test/unit/v13spec.inbox.test.ts`: "puts a PR that is in both the requested and reviewed lists once", "keeps a re-requested PR in needsReview, not in mine" | covered |
| QR-18 | One thread per comment (v1.3): a posted comment is shown once, as its GitHub thread | `src/core/conversation.ts` (`matchPosted`, `placeThreads`), `src/ui/conversation.ts` | `test/unit/v13spec.conversation.test.ts`: "matchPosted" block, "postedFrom when the first comment is a posted item"; the integration check that only the GitHub thread renders: not covered | partial |
| QR-19 | The LLM cannot post (v1.3): a reply to a `gh:` thread is a local draft | `src/tools/reply.ts`, `src/core/session.ts`; `src/host/githubWrite.ts` is called from the UI only | `test/unit/replyTool.test.ts`: "gh:T1 with a PR and an assessment creates a draft" (the text never says posted); `test/unit/sessionV13.test.ts:99`: "reply on gh: creates a draft…"; the Post button: manual | covered |
| QR-20 *(v1.4)* | Human-run analyzers: no analyzer runs without the reviewer; no language-model tool reaches the runner; a PR file name never becomes an option; the analyzer paths and custom analyzers are machine-scoped | `src/core/analysis.ts` (`buildArgs`, `toRepoPath`), `src/host/toolRunner.ts`, `package.json` | `test/unit/v14spec.paths.test.ts`: "buildArgs"; `test/unit/v14spec.package.test.ts`: "machine scope", "no language-model tool describes running an analyzer"; `test/unit/v14spec.runner.test.ts`: refused launchers; no tool call from Copilot in the integration run: manual | partial |
| QR-21 *(v1.4)* | Provable lines: a finding is placed only on a line whose analyzed content equals the pinned head | `src/core/analysis.ts` (`lineRanges`, `normalizeFindings` with `keepFile`), `src/core/git.ts` (`sameBlobs`), `src/ui/analysis.ts` | `test/unit/v14spec.filter.test.ts`: "normalizeFindings" (drops rejected files); `test/unit/gitBlobs.test.ts`; the merge-commit blob check: manual | partial |
| QR-22 *(v1.4)* | Signal over noise: at most 50 kept, at most 5 per tool and rule, errors first; the rest counted per run | `src/core/analysis.ts` (`capFindings`) | `test/unit/v14spec.filter.test.ts`: "capFindings (DD-49, QR-22)", including 400 reported findings; `test/unit/analysis.test.ts` | covered |
