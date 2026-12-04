// Shared contracts for ScriptedReview. Owned by the lead; change only by agreement.
// MUST NOT import 'vscode' — src/core is pure and unit-tested.

export type Side = 'base' | 'head';
export type Host = 'github' | 'gitlab' | 'git';

// ---------------------------------------------------------------- PR / diff

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'typechange';

export interface ChangedFile {
  path: string;            // head path (posix); for deleted files the base path
  oldPath?: string;        // base path when renamed/copied
  status: FileStatus;
  additions: number;       // -1 if binary
  deletions: number;       // -1 if binary
  binary: boolean;
  hunks?: number;          // filled lazily
}

export interface PrSpec {
  host: Host;
  number?: number;         // PR/MR number when applicable
  remote?: string;         // remote name used for fetching
  baseRef?: string;        // user-given or resolved base ref
  headRef?: string;        // user-given head ref (git mode) or fetched ref (refs/scriptedreview/...)
  url?: string;            // original URL if given
}

export interface PrInfo {
  id: string;              // stable key, e.g. "github#42" or "git:main..feature"
  spec: PrSpec;
  repoRoot: string;        // absolute fs path of the repo root
  baseSha: string;         // merge-base sha (diff base)
  headSha: string;
  title?: string;
  body?: string;           // may be truncated
  author?: string;
  webUrl?: string;
  commits: { sha: string; subject: string }[];
  files: ChangedFile[];
  loadedAt: string;        // ISO date
  /** v1.3: the GitHub PR this change set belongs to (GitHub host with a parsable remote). Portable: no local paths. */
  link?: PrLink;
}

export type DiffLineOp = ' ' | '+' | '-';

export interface DiffLine {
  op: DiffLineOp;
  text: string;
  baseLine?: number;       // 1-based, present for ' ' and '-'
  headLine?: number;       // 1-based, present for ' ' and '+'
}

export interface Hunk {
  baseStart: number;
  baseCount: number;
  headStart: number;
  headCount: number;
  header: string;          // text after @@ … @@
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: FileStatus;
  binary: boolean;
  hunks: Hunk[];
}

// ---------------------------------------------------------------- Tour

export type StepKind = 'overview' | 'context' | 'issue' | 'question' | 'skim';
export type Severity = 'blocker' | 'major' | 'minor' | 'nit';
export type Confidence = 'high' | 'medium' | 'low';
export type Category =
  | 'bug' | 'security' | 'performance' | 'design' | 'maintainability' | 'test' | 'readability';
export type TourMode = 'quick' | 'full';

export interface Anchor {
  file: string;            // posix path relative to repo root (head path; base path if side=base & renamed)
  line: number;            // 1-based
  endLine?: number;        // inclusive, >= line
  side?: Side;             // default 'head'
}

export interface Evidence {
  file: string;
  line: number;
  side?: Side;
  note?: string;
}

export interface StepInput {
  id?: string;             // optional; assigned "s1", "s2", ... if missing
  kind: StepKind;
  title: string;
  body: string;            // markdown
  anchor?: Anchor;         // required for context/issue/question; absent for overview/skim
  // issue-only
  severity?: Severity;
  confidence?: Confidence;
  category?: Category;
  why?: string;            // one-sentence consequence
  verify?: string;         // how the human can verify
  suggestion?: string;     // replacement code for the anchor range
  evidence?: Evidence[];
  // question-only
  question?: { text: string; options?: string[] };
  // skim-only
  files?: string[];
}

export interface SectionInput {
  title: string;
  steps: StepInput[];
}

/** Act I of the scenario: the context the reviewer needs before the first finding (overview step). */
export interface Setting {
  domain: string;          // what kind of system/feature the change lives in, 1-2 sentences
  existingDesign: string;  // how it works today, 2-4 sentences
  designChange: string;    // what the PR changes in that design and why, 2-4 sentences
}

export interface TourInput {
  title: string;
  setting: Setting;        // the scenario's opening context (overview step)
  mode: TourMode;
  sections: SectionInput[];
}

/**
 * Verdicts on a step. `accepted`, `modified` and `rejected` are the reviewer's answers; `skipped` means
 * "not decided now" (it replaces the former `unsure`); `modified` always carries `editedBody`.
 */
export type Verdict = 'pending' | 'accepted' | 'modified' | 'rejected' | 'skipped' | 'withdrawn';
export type RejectReason = 'false-positive' | 'already-handled' | 'out-of-scope' | 'nit' | 'disagree';

export interface ThreadMessage {
  author: 'llm' | 'human';
  body: string;            // markdown
  at: string;              // ISO date
}

export interface Step extends StepInput {
  id: string;
  sectionIndex: number;
  verdict: Verdict;
  rejectReason?: RejectReason;
  withdrawnReason?: string;
  editedBody?: string;     // reviewer's text when verdict is 'modified'
  answer?: string;         // human answer to a question step
  thread: ThreadMessage[]; // replies after the original step body (asks, LLM replies)
  visited: boolean;
  posted?: Posted;         // v1.3 (DD-38): set after submission when the GitHub comment was matched back
}

/** A reviewer's own comment on any line of the PR (not part of the scenario). */
export interface Note {
  id: string;              // "n1", "n2", ...
  anchor: Anchor;          // file, line(s), side; always pinned to the PR's SHAs
  body: string;            // markdown, as typed by the reviewer
  createdAt: string;
  thread: ThreadMessage[]; // LLM replies (and reviewer follow-ups)
  posted?: Posted;         // v1.3 (DD-38)
}

export interface Section {
  title: string;
  stepIds: string[];
}

export interface Tour {
  id: string;
  prId: string;
  title: string;
  setting: Setting;
  mode: TourMode;
  sections: Section[];
  steps: Step[];           // flat, in walk order
  createdAt: string;
  stale?: boolean;
  readFiles?: string[];    // paths the agent read with getDiff; absent in older walks
}

// editTour operations
export type EditOp =
  | { op: 'add'; afterId?: string; sectionIndex?: number; step: StepInput }
  | { op: 'update'; id: string; patch: Partial<StepInput> }
  | { op: 'withdraw'; id: string; reason: string };

// ---------------------------------------------------------------- Limits / validation

export interface Limits {
  maxSteps: number;        // 20
  maxIssues: number;       // 10
  maxQuestions: number;    // 3
  maxBodyWords: number;    // 100
  maxContextWords: number; // 60
  maxTitleWords: number;   // 12
  maxSuggestionLines: number; // 20
}

export const DEFAULT_LIMITS: Limits = {
  maxSteps: 20,
  maxIssues: 10,
  maxQuestions: 3,
  maxBodyWords: 100,
  maxContextWords: 60,
  maxTitleWords: 12,
  maxSuggestionLines: 20,
};

export interface ValidationIssue {
  path: string;            // e.g. "sections[0].steps[3].body"
  message: string;         // what is wrong + how to fix it (instructive)
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

/** Returns number of lines of `file` at the given side's sha, or undefined if the file does not exist there. */
export type LineCountResolver = (side: Side, file: string) => number | undefined;

/** Returns changed head/base line ranges for a file (to warn if an issue is far from the diff). */
export type ChangedRangesResolver = (side: Side, file: string) => Array<[number, number]> | undefined;

// ---------------------------------------------------------------- Human events / session

export type HumanEvent =
  | { type: 'question'; stepId: string; text: string; at: string }        // human asked the LLM (step or note id)
  | { type: 'answer'; stepId: string; text: string; at: string }          // human answered an LLM question step
  | { type: 'note'; noteId: string; text: string; anchor?: Anchor; at: string }         // human added a comment on the PR
  | { type: 'check'; items: CheckItem[]; at: string }                     // human asked Copilot to check the verdicts
  | { type: 'sectionDone'; sectionIndex: number; at: string }
  | { type: 'tourDone'; at: string }
  | { type: 'cancelled'; at: string }                                     // human ended the tour early
  // v1.3 (DD-39): the reviewer asked Copilot to draft a reply to a GitHub thread. id = "gh:<thread node id>".
  | { type: 'thread'; threadId: string; path: string; line?: number; comments: ThreadEventComment[]; at: string };

/** v1.3: one comment of a GitHub thread in a 'thread' event. author is "you" for the reviewer, else the login. body ≤ 400 chars. */
export interface ThreadEventComment { author: string; body: string }

/** One judged step in a 'check' request: what the human decided and the text they chose. */
export interface CheckItem {
  stepId: string;
  title: string;
  verdict: Verdict;        // accepted | modified | rejected | skipped
  reason?: RejectReason;
  text?: string;           // the reviewer's modified text (verdict 'modified'), at most 400 characters
}

export interface VerdictDelta {
  stepId: string;
  verdict: Verdict;
  reason?: RejectReason;
  edited?: boolean;
}

export interface AwaitResult {
  event: 'events' | 'timeout' | 'noTour' | 'cancelled';
  events: HumanEvent[];
  verdicts: VerdictDelta[];   // changed since the previous awaitHuman result
  /** idleSeconds: time since the last human action (navigation, verdict, question, edit). */
  progress: { judged: number; total: number; currentStepId?: string; idleSeconds?: number };
}

export type SessionChange =
  | { kind: 'pr' }
  | { kind: 'tour' }               // tour started/replaced/edited (structure changed)
  | { kind: 'step'; stepId: string } // verdict/thread/edit on one step
  | { kind: 'cursor' }             // current step moved
  | { kind: 'notes' }              // a note was added, answered or loaded
  | { kind: 'waiting' }            // agent waiting state changed
  | { kind: 'completed' }          // v1.2: the tour just became complete (live only, never on load/restore)
  | { kind: 'drafts' }             // v1.3: a Copilot reply draft was added, edited or removed
  | { kind: 'review' }             // v1.3: the review record came into being, or posted/submission/basedOn changed
  | { kind: 'analysis' }           // v1.4: findings or runs were replaced, added or cleared (structure changed)
  | { kind: 'finding'; id: string } // v1.4: verdict/thread/edit on one finding ("sa:<n>")
  | { kind: 'cleared' };

export interface Disposable { dispose(): void }

/**
 * Session — single source of truth (one active PR + tour per window).
 * Implemented in core/session.ts (Dev 1). Consumed by tools (Dev 1) and UI (Dev 2).
 * Pure TS; uses its own tiny event emitter.
 */
export interface ISession {
  readonly pr: PrInfo | undefined;
  readonly tour: Tour | undefined;
  readonly notes: readonly Note[];          // reviewer's own comments, in creation order
  readonly currentStepId: string | undefined;
  readonly agentWaiting: boolean;           // an awaitHuman call is pending
  readonly pendingEventCount: number;       // queued events not yet delivered
  readonly recordId: string | undefined;    // id of the review record this session writes to
  readonly replayOf: string | undefined;    // set when the session replays an earlier record
  readonly complete: boolean;               // v1.2: every section is done (tourDone reached; also true after loading a complete record)
  readonly status: ReviewStatus;            // v1.2 (DD-32): 'completed' when complete OR finished with mode 'complete'; else 'open'
  readonly openCount: number;               // v1.2: non-withdrawn issues still 'pending' + questions with no answer and no verdict

  onDidChange(listener: (c: SessionChange) => void): Disposable;

  setPr(pr: PrInfo): void;                  // clears an existing tour if pr.id differs
  startTour(input: TourInput): Tour;        // assumes validated input; assigns ids; replaces existing tour
  applyEdits(ops: EditOp[]): void;          // assumes validated ops
  clear(): void;

  // navigation
  setCurrent(stepId: string): void;         // marks visited
  next(): Step | undefined;                 // skips withdrawn steps
  prev(): Step | undefined;
  getStep(id: string): Step | undefined;

  // human actions (each may enqueue events; verdicts are queued as deltas, not events)
  setVerdict(stepId: string, verdict: Exclude<Verdict, 'withdrawn' | 'modified'>, reason?: RejectReason): void;
  modify(stepId: string, body: string): void;          // verdict 'modified' with the reviewer's text (empty or unchanged text: no-op)
  ask(stepId: string, text: string): void;             // adds human thread msg + 'question' event
  answer(stepId: string, text: string): void;          // question step answer + 'answer' event
  addNote(anchor: Anchor, body: string): Note;         // reviewer comment on the PR + 'note' event
  editNote(noteId: string, body: string): boolean;     // v1.2: new text + 'note' event (replaces an undelivered one); false if unknown/empty/unchanged
  deleteNote(noteId: string): Note | undefined;        // v1.2: removes the note and its undelivered 'note' event; returns it for Undo
  restoreNote(note: Note): void;                       // v1.2: Undo of deleteNote: same id, original position, 'note' event again
  requestCheck(): CheckItem[];                         // 'check' event with every judged step
  /**
   * v1.2 (DD-30, DD-32; replaces endTour). 'complete' (default) marks the review completed even with open findings
   * (sets completedAt if unset); 'close' pauses it (status unchanged). Queues 'cancelled' only when the tour is not
   * complete. Returns the resulting status. The UI then saves the record and calls clear().
   */
  finish(mode?: 'complete' | 'close'): ReviewStatus;

  // LLM actions
  /**
   * Adds an llm thread msg to a step or note; false if unknown id.
   * v1.3 (DD-39): a targetId "gh:<thread id>" never posts: it creates or replaces the ReplyDraft for that thread
   * (with the optional assessment, ≤ 30 words) and emits 'drafts'. Returns true.
   */
  reply(targetId: string, body: string, assessment?: string): boolean;

  // v1.3 (DD-35, DD-38, DD-39, DD-42)
  /** A review record exists for the open PR: a tour, a note, a draft, a submission, or a loaded record. Saving is skipped while false. */
  readonly hasReview: boolean;
  readonly drafts: readonly ReplyDraft[];
  readonly submissions: readonly Submission[];
  readonly basedOn: ReviewRecord['basedOn'];
  /** Starts the review record now (lazy creation, DD-35) if it does not exist; emits 'review'. */
  ensureReview(): void;
  setBasedOn(basedOn: ReviewRecord['basedOn']): void;
  /** Queues a 'thread' event (Draft reply with Copilot). Needs an open PR. Does not create a review. */
  requestThreadDraft(ev: { threadId: string; path: string; line?: number; comments: ThreadEventComment[] }): void;
  /** Reviewer edited a draft. false if there is no draft for the thread or the body is empty. */
  updateDraft(threadId: string, body: string): boolean;
  removeDraft(threadId: string): ReplyDraft | undefined;
  /** Stores the GitHub comment a step or note was posted as (DD-38); emits 'review'. */
  setPosted(itemId: string, posted: Posted): void;
  /** Records a submission; status becomes 'completed' (completedAt set if unset); emits 'review'. Replaces markSubmitted. */
  addSubmission(s: Submission): void;

  // v1.4 static analysis (DD-49). Finding ids are "sa:<n>". setVerdict, modify, ask and reply accept them too:
  // a finding verdict queues NO verdict delta and NO event; ask queues the usual 'question' event (stepId = "sa:<n>");
  // reply adds an llm message to the finding's thread. Findings never count in openCount, complete or progress.
  readonly analysis: AnalysisState | undefined;
  readonly findings: readonly Finding[];
  getFinding(id: string): Finding | undefined;
  /**
   * 'replace' (Run / Run Again): fingerprints reported again keep id, verdict, thread; pending ones not reported are
   * removed; judged ones not reported stay with gone=true. runs replace the previous runs.
   * 'add' (Import SARIF): new fingerprints are appended, known ones are left as they are; runs are appended.
   * Needs an open PR. Sets analysis.headSha = pr.headSha. Calls ensureReview() when the result has a finding or a run.
   * Emits 'analysis'. Findings must already be filtered and capped (core/analysis.ts).
   */
  setAnalysis(runs: AnalysisRun[], found: FindingInput[], mode: 'replace' | 'add'): void;
  /** Bulk verdict (Accept All / Reject All of one tool). Unknown ids are ignored. Emits 'analysis' once. */
  setFindingVerdicts(ids: readonly string[], verdict: Exclude<Verdict, 'withdrawn' | 'modified'>, reason?: RejectReason): void;
  /** Removes every finding and run. Emits 'analysis'. */
  clearAnalysis(): void;

  // agent loop
  awaitHuman(waitMs: number, token?: { isCancellationRequested: boolean; onCancellationRequested(cb: () => void): Disposable | void }): Promise<AwaitResult>;

  // review record (see ReviewRecord)
  toRecord(now?: Date): ReviewRecord;                  // snapshot of the scenario, verdicts, notes, PR, status and cursor
  /**
   * DD-32: both modes keep the record id (one review = one record; no copies). 'resume' (Open) restores the cursor;
   * 'replay' (Replay from Start) puts the cursor on the overview. Verdicts, threads, notes and status come back as saved.
   * Neither queues events or emits 'completed'.
   */
  loadRecord(rec: ReviewRecord, mode: 'resume' | 'replay'): void;
  /** @deprecated v1.3: use addSubmission. Kept as a wrapper. */
  markSubmitted(info: ReviewRecord['submitted']): void;

  // persistence of the window state (workspaceState); same content as a record
  toJSON(): unknown;
  restore(data: unknown): void;
}

/**
 * A recorded review: the scenario as authored (with ids), every verdict, edited text, answer, thread and
 * note, and the PR snapshot with pinned SHAs. Replaying it needs no LLM: the same steps come back in the
 * same order, and the reviewer can change answers and save a new record.
 */
export type ReviewStatus = 'open' | 'completed';

/**
 * v3 (v1.2) adds status, completedAt and cursor. v2 records are upgraded on load (status 'open').
 * On disk in .pr (reviewStore): pr.repoRoot is ".", files[].hunks is omitted and the overview body is ""
 * (rebuilt from tour.setting on load). In memory the record is always complete.
 */
export interface ReviewRecord {
  v: 4;                                     // v1.3; v2 and v3 are read and upgraded
  recordId: string;
  parentId?: string;                        // the record this one was replayed from
  createdAt: string;
  updatedAt: string;
  status: ReviewStatus;                     // 'completed' once every section is done, or when the reviewer finished it
  completedAt?: string;                     // when the tour first became complete or was finished
  openAtFinish?: number;                    // DD-32: open findings left when the reviewer finished it as completed
  cursor?: string;                          // the step the reviewer was on (restored by 'resume')
  pr: PrInfo;
  tour?: Tour;                              // v1.3 (DD-35): absent for a review without a walk
  notes: Note[];
  /** @deprecated v3 only; read as one entry of `submissions` on upgrade, never written by v4. */
  submitted?: { url: string; at: string; event: ReviewEvent };
  submissions?: Submission[];               // v1.3 (DD-38), oldest first
  drafts?: ReplyDraft[];                    // v1.3 (DD-39): Copilot reply drafts not posted yet
  basedOn?: { key: string; headSha: string }; // v1.3 (DD-42): this review covers the changes since that review
  analysis?: AnalysisState;                 // v1.4 (DD-49): static-analysis runs and findings; optional, record stays v4
}

// ---------------------------------------------------------------- v1.4 static analysis (DD-45 … DD-52)

export type FindingLevel = 'error' | 'warning' | 'note';
export type FindingSource = 'local' | 'github' | 'sarif';

/** Output formats understood by core/analysisParse.ts (DD-47). */
export type AnalyzerFormat = 'sarif' | 'gcc' | 'tsc' | 'eslint-json' | 'cargo-json' | 'dart-json';

/** One edit proposed by a tool. Lines and columns are 1-based; endColumn is exclusive. Used to build a whole-line suggestion. */
export interface FindingEdit { startLine: number; startColumn: number; endLine: number; endColumn: number; text: string }

/** A finding as parsed from a tool, before path normalisation, filtering and capping. */
export interface RawFinding {
  tool: string;            // "ruff", "clang-tidy", the check-run name, or the SARIF driver name
  ruleId?: string;
  level: FindingLevel;
  message: string;         // plain text, untrusted
  file: string;            // as the tool printed it (absolute, relative, ./, file://, backslashes) — normalised later
  line: number;            // 1-based
  endLine?: number;
  column?: number;
  helpUri?: string;        // kept only when http(s)
  edits?: FindingEdit[];   // machine-applicable fix, when the tool gives one
}

/** A finding ready for the session: repository path, head-side anchor, fingerprint, optional whole-line suggestion. */
export interface FindingInput {
  fingerprint: string;     // tool|rule|file|line|message (core/analysis.fingerprintOf)
  tool: string;
  source: FindingSource;
  ruleId?: string;
  level: FindingLevel;
  message: string;
  anchor: Anchor;          // side 'head', file = repository-relative posix path
  helpUri?: string;
  suggestion?: string;     // replacement text for exactly anchor.line..(endLine ?? line), when the edits allow it
}

/** A static-analysis finding in the review (DD-49). Judged like an issue step; never part of the walk. */
export interface Finding extends FindingInput {
  id: string;              // "sa:<n>", never reused
  verdict: Exclude<Verdict, 'withdrawn'>;
  rejectReason?: RejectReason;
  editedBody?: string;     // reviewer's text when verdict is 'modified'
  thread: ThreadMessage[]; // asks and Copilot replies
  posted?: Posted;
  gone?: boolean;          // judged earlier, not reported by the latest Run Again
}

export type AnalysisRunStatus = 'ok' | 'failed' | 'skipped' | 'notFound' | 'unavailable' | 'cancelled';

/** One tool or source of one run, shown as a row under "Static analysis" and in the report. */
export interface AnalysisRun {
  tool: string;            // preset or custom name, "GitHub checks", "GitHub code scanning", or the SARIF file name
  source: FindingSource;
  status: AnalysisRunStatus;
  detail?: string;         // reason or note, e.g. "7 files differ from the PR head — check out feature/x to analyze them", "lines not checked"
  reported: number;        // findings the tool reported for PR files (after path normalisation)
  kept: number;            // findings stored after filter and caps
  at: string;              // ISO time
  durationMs?: number;
}

export interface AnalysisState {
  headSha: string;         // the head the findings belong to
  seq: number;             // highest finding number used
  runs: AnalysisRun[];
  findings: Finding[];
}

export type AnalysisFilter = 'added' | 'diffContext' | 'file';

export interface AnalysisLimits {
  filter: AnalysisFilter;  // default 'added'
  minLevel: FindingLevel;  // default 'warning'
  maxFindings: number;     // default 50
  maxPerRule: number;      // default 5 (per tool + rule)
}

export const DEFAULT_ANALYSIS_LIMITS: AnalysisLimits = { filter: 'added', minLevel: 'warning', maxFindings: 50, maxPerRule: 5 };

/** A preset or custom analyzer (DD-47). Data only; core/analysis.ts holds the built-in list. */
export interface AnalyzerSpec {
  name: string;
  /** File extensions (with the dot, lower case). '*' matches every file. */
  extensions: string[];
  mode: 'stdin' | 'workspace';
  /** workspace mode: 'files' passes the analyzed files; 'project' runs on the whole project and keeps PR files. */
  scope?: 'files' | 'project';
  /** Executable name looked up by the runner (e.g. 'ruff', 'cargo', 'java'); for npm tools the package name in npmPackage. */
  command: string;
  npmPackage?: string;     // e.g. 'eslint', 'typescript', '@biomejs/biome' (bin resolved from node_modules)
  npmBin?: string;         // bin name inside the package when it has several (e.g. 'tsc')
  /** Arguments with placeholders {file} {files} {fileList} {config} {jar} {pmdRuleset} {semgrepConfig}. */
  args: string[];
  format: AnalyzerFormat;
  /** Repository-relative paths; the preset applies only if one exists (glob-free; first match wins and fills {config}). */
  markers?: string[];
  /** Executes code from the repository (config as code, build scripts): named in the consent (DD-48). */
  runsRepoCode?: boolean;
  /** Needs scriptedreview.analysis.paths.<name> to be set (e.g. checkstyle's jar). */
  needsPath?: boolean;
}

/** Which analyzers apply to the open PR, and why the others do not (core/analysis.selectPresets). */
export interface AnalyzerPlanItem {
  spec: AnalyzerSpec;
  files: string[];         // PR head paths (added/modified/renamed/copied, not deleted, not binary) matching the extensions
  config?: string;         // the marker found, repository-relative
}

export interface AnalyzerPlan {
  run: AnalyzerPlanItem[];
  /** Presets whose marker exists but that cannot run (filled later by the runner when the executable is missing). */
  skipped: Array<{ name: string; reason: string }>;
}

// ---------------------------------------------------------------- v1.3 GitHub review manager (DD-34 … DD-42)

export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';

/** Identifies a GitHub PR across machines. server is the web origin, e.g. "https://github.com" or "https://ghe.example.com". */
export interface PrLink { server: string; owner: string; repo: string; number: number }

/** "https://github.com|owner/repo#42": the key used for seen state, inbox items and record linking. */
export type PrLinkKey = string;

/** A posted GitHub review comment (DD-38). */
export interface Posted { commentId: number; url: string }

export interface Submission { event: ReviewEvent; reviewId?: number; url: string; at: string }

/** A Copilot draft reply to a GitHub thread (DD-39). Never posted by the LLM. */
export interface ReplyDraft { threadId: string; body: string; assessment?: string; at: string }

export type RemotePrState = 'OPEN' | 'MERGED' | 'CLOSED';
export type RemoteReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';

/** Compact thread info used by the inbox (DD-37). */
export interface RemoteThreadSummary {
  id: string;                     // GraphQL node id
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line?: number;
  viewerTookPart: boolean;        // the viewer wrote the first comment or one of the five newest
  newest?: { author: string; at: string; byViewer: boolean };
}

/** A PR from the inbox query (DD-37). */
export interface RemotePr {
  link: PrLink;
  title: string;
  url: string;                    // web URL
  author: string;                 // login
  isDraft: boolean;
  state: RemotePrState;
  headSha: string;
  baseRef: string;
  headRef: string;
  updatedAt: string;
  mergedAt?: string;
  closedAt?: string;
  additions: number;
  deletions: number;
  reviewRequested: boolean;       // a review is requested from the viewer (or a team of theirs) now
  myReview?: { state: RemoteReviewState; commitSha?: string; at: string };
  threads: RemoteThreadSummary[];
  threadsTruncated: boolean;      // more than 100 threads
}

/** State of a PR that has a local record but is in neither inbox list. */
export interface RemotePrStatus { link: PrLink; state: RemotePrState; headSha: string; mergedAt?: string; closedAt?: string }

export interface RateLimitInfo { remaining: number; limit: number; resetAt: string }

/** Result of the single INBOX query. */
export interface InboxSnapshot {
  viewer: string;                 // login
  fetchedAt: string;
  requested: RemotePr[];
  reviewed: RemotePr[];
  states: RemotePrStatus[];
  rateLimit?: RateLimitInfo;
}

/** A local review as the inbox sees it (built from reviewStore.ReviewSummary). */
export interface LocalReviewInfo {
  recordId: string;
  key: string;                    // folder key, e.g. "pr-42@1a2b3c4"
  file: string;                   // absolute path of review.json (to open it)
  title: string;                  // walk title, or the PR title for reviews without a walk
  link?: PrLink;                  // GitHub PR, if any
  branch?: string;                // head branch for git-range reviews
  headSha: string;
  status: ReviewStatus;
  updatedAt: string;
  judged: number;
  total: number;
  submissions: Submission[];
  legacy: boolean;
}

export type InboxGroup = 'needsReview' | 'mine' | 'archive';
export type InboxIcon = 'pr' | 'pr-draft' | 'branch' | 'merged' | 'closed';

export interface InboxItem {
  id: string;                     // PrLinkKey for PRs, "branch:<name>" for branch reviews
  group: InboxGroup;
  label: string;                  // "#42 Fix token refresh" or the branch name
  description: string;            // at most three parts joined by " · " (DD-36)
  tooltip: string;                // markdown (untrusted parts sanitized by the UI)
  icon: InboxIcon;
  newReplies: number;             // threads with a new reply (DD-37)
  link?: PrLink;
  remote?: RemotePr;
  reviews: LocalReviewInfo[];     // local reviews of this PR or branch, newest first
  newCommits?: number;            // commits after the newest local review's head, when known
}

export interface InboxModel {
  needsReview: InboxItem[];
  mine: InboxItem[];
  archive: InboxItem[];
  attention: { requests: number; replies: number };  // badge = requests + replies (DD-37)
}

/** last-seen ISO time per "<PrLinkKey>|<thread id>". */
export type SeenMap = Readonly<Record<string, string>>;

/** A full GitHub review thread (DD-39). */
export interface RemoteComment {
  id: string;                     // node id
  databaseId: number;             // REST id (reply target, posted matching)
  author: string;
  byViewer: boolean;
  body: string;                   // raw markdown, untrusted
  createdAt: string;
  url: string;
}

export interface RemoteThread {
  id: string;
  path: string;
  line?: number;                  // at GitHub's current head; absent when outdated
  startLine?: number;
  originalLine?: number;
  originalStartLine?: number;
  side: Side;                     // RIGHT → 'head', LEFT → 'base'
  isResolved: boolean;
  isOutdated: boolean;
  originalCommit?: string;        // sha of the first comment's original commit
  diffHunk?: string;              // excerpt for outdated threads
  comments: RemoteComment[];
  url: string;                    // web URL of the first comment
}

export interface PrThreads { headSha: string; viewer: string; threads: RemoteThread[]; truncated: boolean }

export type ThreadPlacement =
  | { kind: 'line'; side: Side; line: number; endLine?: number }
  | { kind: 'outdated' };

export interface PlacedThread {
  thread: RemoteThread;
  placement: ThreadPlacement;
  isNew: boolean;
  postedFrom?: string;            // step or note id this thread was posted from (DD-38)
}

/** Git access (implemented by core/git.ts `Git` class, Dev 1). All methods are read-only except fetch into refs/scriptedreview/*. */
export interface IGit {
  readonly repoRoot: string;
  /** File content at sha, or undefined if the path does not exist there. Binary-safe enough for display (utf8). */
  show(sha: string, path: string): Promise<string | undefined>;
  /** Line count of file at sha (cached), undefined if missing. */
  lineCount(sha: string, path: string): Promise<number | undefined>;
  /** Raw git invocation with argument array (no shell). Rejects with stderr on non-zero exit. */
  run(args: string[]): Promise<string>;
}

/** Input of scriptedreview_loadPR (also used by the "Review a PR…" command). */
export interface LoadPrInput {
  pr?: string;
  head?: string;
  base?: string;
  remote?: string;
}

/**
 * Section completion rule: a section is "done" when every non-withdrawn step in it that needs a verdict
 * (issue) has verdict != 'pending', every question step has an answer or a verdict, and every
 * context/overview/skim step was visited. Emitted once per section. 'tourDone' when all sections done.
 */
