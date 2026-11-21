// Shared contracts for PRWalker. Owned by the lead; change only by agreement.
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
  headRef?: string;        // user-given head ref (git mode) or fetched ref (refs/prwalker/...)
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
}

/** A reviewer's own comment on any line of the PR (not part of the scenario). */
export interface Note {
  id: string;              // "n1", "n2", ...
  anchor: Anchor;          // file, line(s), side; always pinned to the PR's SHAs
  body: string;            // markdown, as typed by the reviewer
  createdAt: string;
  thread: ThreadMessage[]; // LLM replies (and reviewer follow-ups)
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
  | { type: 'cancelled'; at: string };                                    // human ended the tour early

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
  reply(targetId: string, body: string): boolean;      // adds llm thread msg to a step or note; false if unknown id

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
  v: 3;
  recordId: string;
  parentId?: string;                        // the record this one was replayed from
  createdAt: string;
  updatedAt: string;
  status: ReviewStatus;                     // 'completed' once every section is done, or when the reviewer finished it
  completedAt?: string;                     // when the tour first became complete or was finished
  openAtFinish?: number;                    // DD-32: open findings left when the reviewer finished it as completed
  cursor?: string;                          // the step the reviewer was on (restored by 'resume')
  pr: PrInfo;
  tour: Tour;
  notes: Note[];
  submitted?: { url: string; at: string; event: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE' };
}

/** Git access (implemented by core/git.ts `Git` class, Dev 1). All methods are read-only except fetch into refs/prwalker/*. */
export interface IGit {
  readonly repoRoot: string;
  /** File content at sha, or undefined if the path does not exist there. Binary-safe enough for display (utf8). */
  show(sha: string, path: string): Promise<string | undefined>;
  /** Line count of file at sha (cached), undefined if missing. */
  lineCount(sha: string, path: string): Promise<number | undefined>;
  /** Raw git invocation with argument array (no shell). Rejects with stderr on non-zero exit. */
  run(args: string[]): Promise<string>;
}

/** Input of prwalker_loadPR (also used by the "Review a PR…" command). */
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
