import { isReviewRecord, newRecordId, submissionsOf } from './record';
import { isFindingId, mergeFindings } from './analysis';
import { settingMarkdown } from './render';
import type {
  AnalysisRun, AnalysisState, Anchor, AwaitResult, Finding, FindingInput, ReviewStatus, CheckItem, Disposable, EditOp, HumanEvent, ISession, Note, Posted, PrInfo, RejectReason, ReplyDraft,
  ReviewRecord, SessionChange, Setting, Step, StepInput, Submission, ThreadEventComment, Tour, TourInput, Verdict, VerdictDelta,
} from './types';

type Token = Parameters<ISession['awaitHuman']>[1];
type Listener = (c: SessionChange) => void;
type Submitted = ReviewRecord['submitted'];

interface Waiter { finish: (event: AwaitResult['event']) => void }

interface Persisted {
  v: 2;
  pr?: PrInfo;
  tour?: Tour;
  notes: Note[];
  cursor?: string;
  events: HumanEvent[];
  doneSections: number[];
  tourDone: boolean;
  reported: Array<[string, string]>;
  noteSeq?: number;
  recordId?: string;
  recordCreatedAt?: string;
  completedAt?: string;
  finishedComplete?: boolean;
  openAtFinish?: number;
  replayOf?: string;
  submitted?: Submitted;
  submissions?: Submission[];
  drafts?: ReplyDraft[];
  basedOn?: ReviewRecord['basedOn'];
  analysis?: AnalysisState;
}

const CHECK_TEXT_MAX = 400;
const ASSESSMENT_WORDS = 30;
const GH = 'gh:';
const bareThreadId = (id: string): string => (id.startsWith(GH) ? id.slice(GH.length) : id);
const CHECKED: Verdict[] = ['accepted', 'modified', 'rejected', 'skipped'];

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Upgrades v1 data in place: 'intent' becomes a setting, 'unsure' becomes 'skipped'. */
function migrateTour(tour: Tour): Tour {
  const t = tour as Tour & { intent?: string };
  if (!t.setting) t.setting = { domain: '', existingDesign: '', designChange: t.intent ?? '' };
  delete t.intent;
  for (const s of t.steps ?? []) if ((s.verdict as string) === 'unsure') s.verdict = 'skipped';
  return t;
}

/** A persisted analysis state with arrays and thread arrays; undefined when malformed. */
function validAnalysis(a: unknown): AnalysisState | undefined {
  if (typeof a !== 'object' || a === null) return undefined;
  const x = a as Partial<AnalysisState>;
  if (!Array.isArray(x.runs) || !Array.isArray(x.findings) || typeof x.headSha !== 'string') return undefined;
  const findings = x.findings.filter((f) => typeof f === 'object' && f !== null && typeof f.id === 'string' && typeof f.anchor === 'object' && f.anchor !== null);
  for (const f of findings) if (!Array.isArray(f.thread)) f.thread = [];
  const seq = Math.max(typeof x.seq === 'number' ? x.seq : 0, ...findings.map((f) => Number(/^sa:(\d+)$/.exec(f.id)?.[1] ?? 0)));
  return { headSha: x.headSha, seq, runs: x.runs, findings };
}

export class Session implements ISession {
  pr: PrInfo | undefined;
  tour: Tour | undefined;
  currentStepId: string | undefined;
  agentWaiting = false;
  recordId: string | undefined;
  replayOf: string | undefined;

  private noteList: Note[] = [];
  private noteSeq = 0; // highest note number ever used; ids are never reused (R5)
  private submissionList: Submission[] = [];
  private draftList: ReplyDraft[] = [];
  private basedOnValue: ReviewRecord['basedOn'];
  private analysisState: AnalysisState | undefined;
  private recordCreatedAt: string | undefined;
  private completedAt: string | undefined;
  private finishedComplete = false; // the reviewer finished it as completed, possibly with open findings (DD-32)
  private openAtFinish: number | undefined;
  private readonly now: () => Date;
  private readonly listeners = new Set<Listener>();
  private events: HumanEvent[] = [];
  private doneSections = new Set<number>();
  private tourDoneFired = false;
  private reported = new Map<string, string>();
  private readSet = new Set<string>(); // files the agent read with getDiff (3.4); copied into the walk as readFiles
  private waiter: Waiter | undefined;
  private lastActivity = 0; // ms epoch of the last human action; drives the idle hint in awaitHuman results

  constructor(opts?: { now?: () => Date }) {
    this.now = opts?.now ?? (() => new Date());
  }

  get notes(): readonly Note[] {
    return this.noteList;
  }

  get pendingEventCount(): number {
    return this.events.length;
  }

  onDidChange(listener: Listener): Disposable {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  private emit(c: SessionChange): void {
    for (const l of [...this.listeners]) {
      try { l(c); } catch { /* listener errors must not break the session */ }
    }
  }

  /** Records human activity (navigation, verdicts, questions, edits). */
  private touch(): void {
    this.lastActivity = this.now().getTime();
  }

  private iso(): string {
    return this.now().toISOString();
  }

  // ------------------------------------------------------------ lifecycle

  /** DD-35: the same PR at the same head keeps the tour, notes, drafts and record; another PR or head starts over. */
  setPr(pr: PrInfo): void {
    if (this.pr && (this.pr.id !== pr.id || this.pr.headSha !== pr.headSha)) {
      this.resetRecord();
      if (this.tour) this.resetTour();
    }
    if (this.tour && this.tour.prId !== pr.id) this.resetTour();
    this.pr = pr;
    this.emit({ kind: 'pr' });
  }

  private resetRecord(): void {
    this.readSet.clear();
    this.noteList = [];
    this.noteSeq = 0;
    this.submissionList = [];
    this.draftList = [];
    this.basedOnValue = undefined;
    this.analysisState = undefined;
    this.recordId = undefined;
    this.recordCreatedAt = undefined;
    this.replayOf = undefined;
  }

  private resetTour(announce = true): void {
    const had = this.tour !== undefined;
    this.tour = undefined;
    this.currentStepId = undefined;
    this.events = [];
    this.doneSections.clear();
    this.tourDoneFired = false;
    this.completedAt = undefined;
    this.finishedComplete = false;
    this.openAtFinish = undefined;
    this.reported.clear();
    this.releaseWaiter('noTour');
    if (had && announce) this.emit({ kind: 'cleared' });
  }

  clear(): void {
    this.resetTour(false);
    this.resetRecord();
    this.pr = undefined;
    this.emit({ kind: 'cleared' });
  }

  startTour(input: TourInput): Tour {
    const taken = new Set<string>(['overview']);
    for (const s of input.sections.flatMap((x) => x.steps)) if (s.id) taken.add(s.id);
    const used = new Set<string>(['overview']);
    let n = 0;
    const nextId = (): string => {
      let id: string;
      do id = `s${++n}`; while (taken.has(id) || used.has(id));
      return id;
    };
    const setting: Setting = { ...input.setting };
    const steps: Step[] = [this.makeStep({ kind: 'overview', title: input.title, body: settingMarkdown(setting) }, 'overview', 0)];
    const sections = input.sections.map((sec, i) => ({ title: sec.title, stepIds: i === 0 ? ['overview'] : [] as string[] }));
    input.sections.forEach((sec, i) => {
      for (const st of sec.steps) {
        const id = st.id && !used.has(st.id) ? st.id : nextId();
        used.add(id);
        steps.push(this.makeStep(st, id, i));
        sections[i].stepIds.push(id);
      }
    });
    const hadTour = this.tour !== undefined;
    this.resetTourKeepWaiter();
    this.touch();
    this.tour = {
      id: `tour-${this.now().getTime().toString(36)}`,
      prId: this.pr?.id ?? '',
      title: input.title,
      setting,
      mode: input.mode,
      sections,
      steps,
      createdAt: this.iso(),
      readFiles: [...this.readSet],
    };
    // A record that exists only because of notes or drafts is kept; a replaced tour starts a new record (v1.2).
    if (hadTour) { this.recordId = undefined; this.submissionList = []; }
    this.replayOf = undefined;
    this.currentStepId = 'overview';
    this.ensureReview();
    this.emit({ kind: 'tour' });
    return this.tour;
  }

  /** 3.4: the agent read this file's diff. A walk that already records reads gains it once, and the overview refreshes. */
  noteRead(file: string): void {
    this.readSet.add(file);
    const t = this.tour;
    if (!t?.readFiles || t.readFiles.includes(file)) return;
    t.readFiles.push(file);
    this.emit({ kind: 'step', stepId: 'overview' });
  }

  private resetTourKeepWaiter(): void {
    this.events = [];
    this.doneSections.clear();
    this.tourDoneFired = false;
    this.completedAt = undefined;
    this.finishedComplete = false;
    this.openAtFinish = undefined;
    this.reported.clear();
  }

  private makeStep(input: StepInput, id: string, sectionIndex: number): Step {
    return { ...input, id, sectionIndex, verdict: 'pending', thread: [], visited: false };
  }

  // ------------------------------------------------------------ edits

  applyEdits(ops: EditOp[]): void {
    const tour = this.tour;
    if (!tour) return;
    for (const op of ops) {
      if (op.op === 'add') this.addStep(tour, op);
      else if (op.op === 'update') this.updateStep(tour, op.id, op.patch);
      else this.withdrawStep(tour, op.id, op.reason);
    }
    this.rebuildSections(tour);
    this.emit({ kind: 'tour' });
    this.checkCompletion();
  }

  private newId(tour: Tour): string {
    const ids = new Set(tour.steps.map((s) => s.id));
    let n = tour.steps.length;
    while (ids.has(`s${n}`)) n++;
    return `s${n}`;
  }

  private addStep(tour: Tour, op: Extract<EditOp, { op: 'add' }>): void {
    const after = op.afterId ? tour.steps.find((s) => s.id === op.afterId) : undefined;
    const sectionIndex = after?.sectionIndex ?? op.sectionIndex ?? tour.sections.length - 1;
    const id = op.step.id && !tour.steps.some((s) => s.id === op.step.id) ? op.step.id : this.newId(tour);
    const step = this.makeStep(op.step, id, sectionIndex);
    let at: number;
    if (after) at = tour.steps.indexOf(after) + 1;
    else {
      at = 0;
      tour.steps.forEach((s, i) => { if (s.sectionIndex <= sectionIndex) at = i + 1; });
    }
    tour.steps.splice(at, 0, step);
  }

  private updateStep(tour: Tour, id: string, patch: Partial<StepInput>): void {
    const step = tour.steps.find((s) => s.id === id);
    if (!step) return;
    const { id: _ignored, ...rest } = patch;
    Object.assign(step, rest);
    this.emit({ kind: 'step', stepId: id });
  }

  private withdrawStep(tour: Tour, id: string, reason: string): void {
    const step = tour.steps.find((s) => s.id === id);
    if (!step) return;
    step.verdict = 'withdrawn';
    step.withdrawnReason = reason;
  }

  private rebuildSections(tour: Tour): void {
    for (let i = 0; i < tour.sections.length; i++) {
      tour.sections[i].stepIds = tour.steps.filter((s) => s.sectionIndex === i).map((s) => s.id);
    }
  }

  // ------------------------------------------------------------ navigation

  getStep(id: string): Step | undefined {
    return this.tour?.steps.find((s) => s.id === id);
  }

  setCurrent(stepId: string): void {
    const step = this.getStep(stepId);
    if (!step) return;
    this.currentStepId = stepId;
    this.touch();
    const first = !step.visited;
    step.visited = true;
    this.emit({ kind: 'cursor' });
    if (first) {
      this.emit({ kind: 'step', stepId });
      this.checkCompletion();
    }
  }

  next(): Step | undefined {
    return this.move(1);
  }

  prev(): Step | undefined {
    return this.move(-1);
  }

  private move(dir: 1 | -1): Step | undefined {
    const steps = this.tour?.steps;
    if (!steps) return undefined;
    let i = steps.findIndex((s) => s.id === this.currentStepId);
    if (i < 0) i = dir === 1 ? -1 : steps.length;
    for (i += dir; i >= 0 && i < steps.length; i += dir) {
      if (steps[i].verdict !== 'withdrawn') {
        this.setCurrent(steps[i].id);
        return steps[i];
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------ human actions

  setVerdict(stepId: string, verdict: Exclude<Verdict, 'withdrawn' | 'modified'>, reason?: RejectReason): void {
    if (isFindingId(stepId)) { this.judgeFinding(stepId, verdict, reason); return; }
    const step = this.getStep(stepId);
    if (!step || step.verdict === 'withdrawn') return;
    step.verdict = verdict;
    this.touch();
    if (verdict === 'rejected' && reason) step.rejectReason = reason;
    else delete step.rejectReason;
    delete step.editedBody; // the reviewer's text only lives with verdict 'modified'
    this.checkCompletion();
    this.emit({ kind: 'step', stepId });
  }

  modify(stepId: string, body: string): void {
    if (isFindingId(stepId)) {
      const f = this.getFinding(stepId);
      const t = body.trim();
      if (!f || !t) return;
      f.editedBody = t;
      f.verdict = 'modified';
      delete f.rejectReason;
      this.touch();
      this.emit({ kind: 'finding', id: stepId });
      return;
    }
    const step = this.getStep(stepId);
    if (!step || step.verdict === 'withdrawn') return;
    const text = body.trim();
    if (!text || text === step.body.trim()) return;
    step.editedBody = text;
    step.verdict = 'modified';
    delete step.rejectReason;
    this.touch();
    this.checkCompletion();
    this.emit({ kind: 'step', stepId });
  }

  ask(targetId: string, text: string): void {
    const finding = isFindingId(targetId) ? this.getFinding(targetId) : undefined;
    if (finding) {
      this.touch();
      const at = this.iso();
      finding.thread.push({ author: 'human', body: text, at });
      this.enqueue({ type: 'question', stepId: targetId, text, at });
      this.emit({ kind: 'finding', id: targetId });
      return;
    }
    const step = this.getStep(targetId);
    const note = step ? undefined : this.noteList.find((n) => n.id === targetId);
    if (!step && !note) return;
    this.touch();
    const at = this.iso();
    (step ?? note)!.thread.push({ author: 'human', body: text, at });
    this.enqueue({ type: 'question', stepId: targetId, text, at });
    this.emit(step ? { kind: 'step', stepId: targetId } : { kind: 'notes' });
  }

  answer(stepId: string, text: string): void {
    const step = this.getStep(stepId);
    if (!step) return;
    this.touch();
    const at = this.iso();
    step.answer = text;
    step.visited = true;
    this.enqueue({ type: 'answer', stepId, text, at });
    this.checkCompletion();
    this.emit({ kind: 'step', stepId });
  }

  /** Next unused note id: one past the highest number ever used (notes, queued events, earlier deletions). */
  private freshNoteId(): string {
    this.noteSeq = Math.max(this.noteSeq, this.maxNoteNumber());
    return `n${++this.noteSeq}`;
  }

  private maxNoteNumber(): number {
    let max = 0;
    const see = (id: unknown): void => {
      const m = /^n(\d+)$/.exec(typeof id === 'string' ? id : '');
      if (m) max = Math.max(max, Number(m[1]));
    };
    for (const n of this.noteList) see(n.id);
    for (const e of this.events) if (e.type === 'note') see(e.noteId);
    return max;
  }

  addNote(anchor: Anchor, body: string): Note {
    this.touch();
    const at = this.iso();
    this.ensureReview();
    const note: Note = { id: this.freshNoteId(), anchor: { ...anchor }, body, createdAt: at, thread: [] };
    this.noteList.push(note);
    this.enqueue({ type: 'note', noteId: note.id, text: body, anchor: note.anchor, at });
    this.emit({ kind: 'notes' });
    return note;
  }

  requestCheck(): CheckItem[] {
    this.touch();
    const items: CheckItem[] = [];
    for (const s of this.tour?.steps ?? []) {
      if (!CHECKED.includes(s.verdict)) continue;
      const item: CheckItem = { stepId: s.id, title: s.title, verdict: s.verdict };
      if (s.rejectReason) item.reason = s.rejectReason;
      if (s.verdict === 'modified' && s.editedBody) item.text = s.editedBody.trim().slice(0, CHECK_TEXT_MAX);
      items.push(item);
    }
    if (items.length > 0) {
      this.enqueue({ type: 'check', items, at: this.iso() });
      this.emit({ kind: 'waiting' });
    }
    return items;
  }

  // ------------------------------------------------------------ v1.2: notes and finishing (DD-26, DD-30)

  get complete(): boolean {
    return this.tourDoneFired;
  }

  get openCount(): number {
    return (this.tour?.steps ?? []).filter((s) =>
      s.verdict === 'pending' && (s.kind === 'issue' || (s.kind === 'question' && s.answer === undefined))).length;
  }

  /** Drops queued events that no longer apply (undelivered), e.g. the old text of an edited note. */
  private dropEvents(match: (e: HumanEvent) => boolean): void {
    this.events = this.events.filter((e) => !match(e));
  }

  editNote(noteId: string, body: string): boolean {
    const note = this.noteList.find((n) => n.id === noteId);
    const text = body.trim();
    if (!note || !text || text === note.body.trim()) return false;
    note.body = text;
    this.touch();
    this.dropEvents((e) => e.type === 'note' && e.noteId === noteId);
    this.enqueue({ type: 'note', noteId, text, anchor: note.anchor, at: this.iso() });
    this.emit({ kind: 'notes' });
    return true;
  }

  deleteNote(noteId: string): Note | undefined {
    const i = this.noteList.findIndex((n) => n.id === noteId);
    if (i < 0) return undefined;
    const [note] = this.noteList.splice(i, 1);
    this.touch();
    this.dropEvents((e) => (e.type === 'note' && e.noteId === noteId) || (e.type === 'question' && e.stepId === noteId));
    this.emit({ kind: 'notes' });
    return note;
  }

  /** Undo of deleteNote. A taken id gets a fresh one (the note is still restored); returns the restored note. */
  restoreNote(note: Note): Note {
    const restored = this.noteList.some((n) => n.id === note.id) ? { ...note, id: this.freshNoteId() } : note;
    const m = /^n(\d+)$/.exec(restored.id);
    if (m) this.noteSeq = Math.max(this.noteSeq, Number(m[1]));
    const at = this.noteList.findIndex((n) => n.createdAt > restored.createdAt);
    this.noteList.splice(at < 0 ? this.noteList.length : at, 0, restored);
    this.touch();
    this.enqueue({ type: 'note', noteId: restored.id, text: restored.body, anchor: restored.anchor, at: this.iso() });
    this.emit({ kind: 'notes' });
    return restored;
  }

  /** Complete: nothing to tell the agent (tourDone was queued). Otherwise the agent hears 'cancelled'. */
  finish(mode: 'complete' | 'close' = 'complete'): ReviewStatus {
    if (mode === 'complete' && !this.finishedComplete && !this.tourDoneFired) {
      this.finishedComplete = true;
      this.completedAt ??= this.iso();
      if (this.openCount > 0) this.openAtFinish = this.openCount;
    }
    // A retry after a failed save (the review stays open) must not queue a second 'cancelled'.
    if ((this.tour || this.waiter) && !this.tourDoneFired && !this.events.some((e) => e.type === 'cancelled')) {
      this.enqueue({ type: 'cancelled', at: this.iso() });
      this.emit({ kind: 'waiting' });
    }
    return this.status;
  }

  get status(): ReviewStatus {
    return this.tourDoneFired || this.finishedComplete ? 'completed' : 'open';
  }

  reply(targetId: string, body: string, assessment?: string): boolean {
    if (targetId.startsWith(GH)) return this.setDraft(targetId, body, assessment);
    if (isFindingId(targetId)) {
      const f = this.getFinding(targetId);
      if (!f) return false;
      f.thread.push({ author: 'llm', body, at: this.iso() });
      this.emit({ kind: 'finding', id: targetId });
      return true;
    }
    const step = this.getStep(targetId);
    if (step) {
      step.thread.push({ author: 'llm', body, at: this.iso() });
      this.emit({ kind: 'step', stepId: targetId });
      return true;
    }
    const note = this.noteList.find((n) => n.id === targetId);
    if (!note) return false;
    note.thread.push({ author: 'llm', body, at: this.iso() });
    this.emit({ kind: 'notes' });
    return true;
  }

  // ------------------------------------------------------------ v1.3: review record, drafts, submissions (DD-35, DD-38, DD-39)

  get hasReview(): boolean {
    return this.recordId !== undefined || this.hasAnalysis();
  }

  get drafts(): readonly ReplyDraft[] {
    return this.draftList;
  }

  get submissions(): readonly Submission[] {
    return this.submissionList;
  }

  get basedOn(): ReviewRecord['basedOn'] {
    return this.basedOnValue;
  }

  ensureReview(): void {
    if (this.recordId) return;
    this.recordId = newRecordId(this.now());
    this.recordCreatedAt = this.iso();
    this.emit({ kind: 'review' });
  }

  setBasedOn(basedOn: ReviewRecord['basedOn']): void {
    this.ensureReview();
    this.basedOnValue = basedOn ? { ...basedOn } : undefined;
    this.emit({ kind: 'review' });
  }

  requestThreadDraft(ev: { threadId: string; path: string; line?: number; comments: ThreadEventComment[] }): void {
    if (!this.pr) return;
    this.touch();
    const threadId = ev.threadId.startsWith(GH) ? ev.threadId : `${GH}${ev.threadId}`;
    const e: HumanEvent = { type: 'thread', threadId, path: ev.path, comments: ev.comments.map((c) => ({ ...c })), at: this.iso() };
    if (ev.line !== undefined) e.line = ev.line;
    this.dropEvents((x) => x.type === 'thread' && x.threadId === threadId);
    this.enqueue(e);
    this.emit({ kind: 'waiting' });
  }

  /** Creates or replaces the draft of a thread; the LLM never posts (DD-39). */
  private setDraft(targetId: string, body: string, assessment?: string): boolean {
    const text = body.trim();
    const threadId = bareThreadId(targetId);
    if (!this.pr || !text || !threadId) return false;
    this.ensureReview();
    const draft: ReplyDraft = { threadId, body: text, at: this.iso() };
    const words = (assessment ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length > 0) draft.assessment = words.slice(0, ASSESSMENT_WORDS).join(' ');
    const i = this.draftList.findIndex((d) => d.threadId === threadId);
    if (i >= 0) this.draftList[i] = draft; else this.draftList.push(draft);
    this.emit({ kind: 'drafts' });
    return true;
  }

  updateDraft(threadId: string, body: string): boolean {
    const id = bareThreadId(threadId);
    const d = this.draftList.find((x) => x.threadId === id);
    const text = body.trim();
    if (!d || !text) return false;
    d.body = text;
    d.at = this.iso();
    this.emit({ kind: 'drafts' });
    return true;
  }

  removeDraft(threadId: string): ReplyDraft | undefined {
    const id = bareThreadId(threadId);
    const i = this.draftList.findIndex((x) => x.threadId === id);
    if (i < 0) return undefined;
    const [d] = this.draftList.splice(i, 1);
    this.emit({ kind: 'drafts' });
    return d;
  }

  setPosted(itemId: string, posted: Posted): void {
    const item: { posted?: Posted } | undefined = this.getStep(itemId) ?? this.noteList.find((n) => n.id === itemId) ?? this.getFinding(itemId);
    if (!item) return;
    this.ensureReview();
    item.posted = { ...posted };
    this.emit({ kind: 'review' });
  }

  addSubmission(sub: Submission): void {
    this.ensureReview();
    this.submissionList.push({ ...sub });
    this.finishedComplete = true;
    this.completedAt ??= this.iso();
    this.emit({ kind: 'review' });
  }

  markSubmitted(info: Submitted): void {
    if (info) this.addSubmission({ event: info.event, url: info.url, at: info.at });
  }

  // ------------------------------------------------------------ v1.4: static analysis (DD-49)

  get analysis(): AnalysisState | undefined {
    return this.analysisState;
  }

  get findings(): readonly Finding[] {
    return this.analysisState?.findings ?? [];
  }

  getFinding(id: string): Finding | undefined {
    return this.analysisState?.findings.find((f) => f.id === id);
  }

  private hasAnalysis(): boolean {
    const a = this.analysisState;
    return a !== undefined && (a.runs.length > 0 || a.findings.length > 0);
  }

  /** Verdict of one finding: no verdict delta and no event, but it counts as activity. */
  private applyVerdict(f: Finding, verdict: Finding['verdict'], reason?: RejectReason): void {
    f.verdict = verdict;
    if (verdict === 'rejected' && reason) f.rejectReason = reason;
    else delete f.rejectReason;
    delete f.editedBody;
  }

  private judgeFinding(id: string, verdict: Finding['verdict'], reason?: RejectReason): void {
    const f = this.getFinding(id);
    if (!f) return;
    this.applyVerdict(f, verdict, reason);
    this.touch();
    this.emit({ kind: 'finding', id });
  }

  setAnalysis(runs: AnalysisRun[], found: FindingInput[], mode: 'replace' | 'add'): void {
    if (!this.pr) return;
    this.analysisState = mergeFindings(this.analysisState, clone(runs), clone(found), mode, this.pr.headSha);
    if (this.hasAnalysis()) this.ensureReview();
    this.emit({ kind: 'analysis' });
  }

  setFindingVerdicts(ids: readonly string[], verdict: Exclude<Verdict, 'withdrawn' | 'modified'>, reason?: RejectReason): void {
    let changed = false;
    for (const id of ids) {
      const f = this.getFinding(id);
      if (!f) continue;
      this.applyVerdict(f, verdict, reason);
      changed = true;
    }
    if (!changed) return;
    this.touch();
    this.emit({ kind: 'analysis' });
  }

  clearAnalysis(): void {
    this.analysisState = undefined;
    this.emit({ kind: 'analysis' });
  }

  // ------------------------------------------------------------ completion

  private sectionSatisfied(tour: Tour, index: number): boolean {
    return tour.steps
      .filter((s) => s.sectionIndex === index && s.verdict !== 'withdrawn')
      .every((s) => {
        if (s.kind === 'issue') return s.verdict !== 'pending';
        if (s.kind === 'question') return s.answer !== undefined || s.verdict !== 'pending';
        return s.visited;
      });
  }

  /** Marks satisfied sections done; `silent` (loading a record) queues no events. */
  private checkCompletion(silent = false): void {
    const tour = this.tour;
    if (!tour || this.tourDoneFired) return;
    tour.sections.forEach((_, i) => {
      if (this.doneSections.has(i) || !this.sectionSatisfied(tour, i)) return;
      this.doneSections.add(i);
      if (!silent && tour.steps.some((s) => s.sectionIndex === i && s.verdict !== 'withdrawn')) {
        this.enqueue({ type: 'sectionDone', sectionIndex: i, at: this.iso() });
      }
    });
    if (tour.sections.length > 0 && this.doneSections.size === tour.sections.length) {
      this.tourDoneFired = true;
      if (!silent) {
        this.enqueue({ type: 'tourDone', at: this.iso() });
        this.completedAt ??= this.iso();
        this.emit({ kind: 'completed' });
      }
    }
  }

  // ------------------------------------------------------------ agent loop

  private enqueue(e: HumanEvent): void {
    this.events.push(e);
    if (!this.waiter) return;
    // Defer so events queued by one action (e.g. sectionDone + tourDone) are delivered together.
    queueMicrotask(() => { if (this.events.length > 0) this.releaseWaiter('events'); });
  }

  private releaseWaiter(event: AwaitResult['event']): void {
    this.waiter?.finish(event);
  }

  private sig(s: Step): string {
    return `${s.verdict}|${s.rejectReason ?? ''}|${s.editedBody !== undefined ? 'e' : ''}`;
  }

  private deltas(): VerdictDelta[] {
    const out: VerdictDelta[] = [];
    for (const s of this.tour?.steps ?? []) {
      if (s.verdict === 'withdrawn') continue;
      if ((this.reported.get(s.id) ?? 'pending||') === this.sig(s)) continue;
      const d: VerdictDelta = { stepId: s.id, verdict: s.verdict };
      if (s.rejectReason) d.reason = s.rejectReason;
      if (s.editedBody !== undefined) d.edited = true;
      out.push(d);
    }
    return out;
  }

  private commitDeltas(): void {
    for (const s of this.tour?.steps ?? []) this.reported.set(s.id, this.sig(s));
  }

  private progress(): AwaitResult['progress'] {
    const need = (this.tour?.steps ?? []).filter((s) => (s.kind === 'issue' || s.kind === 'question') && s.verdict !== 'withdrawn');
    const judged = need.filter((s) => s.verdict !== 'pending' || (s.kind === 'question' && s.answer !== undefined)).length;
    const idleSeconds = this.lastActivity ? Math.max(0, Math.floor((this.now().getTime() - this.lastActivity) / 1000)) : 0;
    return { judged, total: need.length, currentStepId: this.currentStepId, idleSeconds };
  }

  private snapshot(): AwaitResult {
    const events = this.events;
    this.events = [];
    const verdicts = this.deltas();
    this.commitDeltas();
    const event = events.some((e) => e.type === 'cancelled') ? 'cancelled' : events.length ? 'events' : 'timeout';
    const result: AwaitResult = { event, events, verdicts, progress: this.progress() };
    if (events.length > 0) this.emit({ kind: 'waiting' }); // pending-event count changed: let the UI re-sync
    return result;
  }

  private empty(event: AwaitResult['event']): AwaitResult {
    return { event, events: [], verdicts: [], progress: this.progress() };
  }

  awaitHuman(waitMs: number, token?: Token): Promise<AwaitResult> {
    this.releaseWaiter('cancelled');
    if (!this.pr && !this.tour) return Promise.resolve(this.empty('noTour'));
    if (this.events.length > 0 || waitMs <= 0) return Promise.resolve(this.snapshot());
    if (token?.isCancellationRequested) return Promise.resolve(this.empty('cancelled'));
    return new Promise<AwaitResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let sub: Disposable | void;
      const waiter: Waiter = {
        finish: (event) => {
          if (this.waiter !== waiter) return;
          this.waiter = undefined;
          if (timer) clearTimeout(timer);
          if (sub) sub.dispose();
          this.agentWaiting = false;
          this.emit({ kind: 'waiting' });
          // A cancelled or superseded wait never consumes events: its result may never reach the
          // agent, so queued events stay for the next awaitHuman call. A timeout reports the
          // verdict changes made so far.
          if (event === 'events' || event === 'timeout') resolve(this.snapshot());
          else resolve(this.empty(event));
        },
      };
      this.waiter = waiter;
      timer = setTimeout(() => waiter.finish('timeout'), waitMs);
      sub = token?.onCancellationRequested(() => waiter.finish('cancelled'));
      this.agentWaiting = true;
      this.emit({ kind: 'waiting' });
    });
  }

  // ------------------------------------------------------------ review record

  toRecord(now?: Date): ReviewRecord {
    if (!this.pr) throw new Error('No PR is loaded, so there is nothing to record. Load a PR first.');
    if (!this.recordId) { this.recordId = newRecordId(this.now()); this.recordCreatedAt ??= this.iso(); }
    const updatedAt = (now ?? this.now()).toISOString();
    const rec: ReviewRecord = {
      v: 4,
      recordId: this.recordId,
      createdAt: this.recordCreatedAt ?? this.tour?.createdAt ?? this.iso(),
      updatedAt,
      status: this.status,
      pr: this.pr,
      notes: this.noteList,
    };
    if (this.tour) rec.tour = this.tour;
    if (this.completedAt) rec.completedAt = this.completedAt;
    if (this.openAtFinish) rec.openAtFinish = this.openAtFinish;
    if (this.currentStepId) rec.cursor = this.currentStepId;
    if (this.replayOf) rec.parentId = this.replayOf;
    if (this.submissionList.length > 0) rec.submissions = this.submissionList;
    if (this.draftList.length > 0) rec.drafts = this.draftList;
    if (this.basedOnValue) rec.basedOn = this.basedOnValue;
    if (this.hasAnalysis()) rec.analysis = this.analysisState;
    return clone(rec);
  }

  loadRecord(rec: ReviewRecord, mode: 'resume' | 'replay'): void {
    if (!isReviewRecord(rec)) throw new Error('This review record is damaged or incomplete, so it cannot be loaded.');
    const data = clone(rec); // validated first: a bad record leaves the session untouched
    for (const s of data.tour?.steps ?? []) if (!Array.isArray(s.thread)) s.thread = [];
    if (Array.isArray(data.notes)) for (const n of data.notes) if (!Array.isArray(n.thread)) n.thread = [];
    this.releaseWaiter('cancelled');
    this.pr = data.pr;
    this.tour = data.tour ? migrateTour(data.tour) : undefined;
    this.readSet = new Set(this.tour?.readFiles ?? []);
    this.noteList = Array.isArray(data.notes) ? data.notes : [];
    this.noteSeq = this.maxNoteNumber();
    this.submissionList = submissionsOf(data);
    this.draftList = Array.isArray(data.drafts) ? data.drafts : [];
    this.basedOnValue = data.basedOn;
    const hadAnalysis = this.hasAnalysis();
    this.analysisState = validAnalysis(data.analysis);
    this.events = [];
    this.reported.clear();
    this.doneSections.clear();
    this.tourDoneFired = false;
    this.currentStepId = this.tour ? 'overview' : undefined;
    // Both modes keep the record: replay only moves the cursor back to the overview (DD-32).
    this.recordId = data.recordId;
    this.recordCreatedAt = data.createdAt;
    this.replayOf = undefined;
    this.completedAt = data.completedAt;
    this.finishedComplete = data.status === 'completed';
    this.openAtFinish = data.openAtFinish;
    if (mode === 'resume' && data.cursor && this.getStep(data.cursor)) this.currentStepId = data.cursor;
    this.checkCompletion(true);
    // Pre-filled verdicts can complete the tour while loading: stamp it silently (a v2 record has no stamp).
    if (this.tourDoneFired && !this.completedAt) this.completedAt = data.updatedAt;
    this.touch();
    this.emit({ kind: 'pr' });
    this.emit({ kind: 'tour' });
    this.emit({ kind: 'notes' });
    this.emit({ kind: 'drafts' });
    if (hadAnalysis || this.hasAnalysis()) this.emit({ kind: 'analysis' });
  }

  // ------------------------------------------------------------ persistence

  toJSON(): unknown {
    const data: Persisted = {
      v: 2,
      pr: this.pr,
      tour: this.tour,
      notes: this.noteList,
      noteSeq: this.noteSeq,
      cursor: this.currentStepId,
      events: this.events,
      doneSections: [...this.doneSections],
      tourDone: this.tourDoneFired,
      reported: [...this.reported],
      recordId: this.recordId,
      recordCreatedAt: this.recordCreatedAt,
      completedAt: this.completedAt,
      finishedComplete: this.finishedComplete,
      openAtFinish: this.openAtFinish,
      replayOf: this.replayOf,
      submissions: this.submissionList,
      drafts: this.draftList,
      basedOn: this.basedOnValue,
      analysis: this.analysisState,
    };
    return JSON.parse(JSON.stringify(data));
  }

  /** Accepts v2 data and older v1 data (no notes/record fields, 'unsure', 'intent'). */
  restore(data: unknown): void {
    if (typeof data !== 'object' || data === null) return;
    const d = data as Partial<Persisted>;
    this.releaseWaiter('cancelled');
    this.pr = d.pr;
    this.tour = d.tour ? migrateTour(d.tour) : undefined;
    this.readSet = new Set(this.tour?.readFiles ?? []);
    this.noteList = Array.isArray(d.notes) ? d.notes : [];
    this.noteSeq = Math.max(typeof d.noteSeq === 'number' ? d.noteSeq : 0, this.maxNoteNumber());
    this.currentStepId = d.cursor;
    this.events = Array.isArray(d.events) ? d.events : [];
    this.doneSections = new Set(Array.isArray(d.doneSections) ? d.doneSections : []);
    this.tourDoneFired = d.tourDone === true;
    this.reported = new Map(Array.isArray(d.reported) ? d.reported : []);
    this.recordId = typeof d.recordId === 'string' ? d.recordId : undefined;
    this.recordCreatedAt = typeof d.recordCreatedAt === 'string' ? d.recordCreatedAt : undefined;
    this.replayOf = typeof d.replayOf === 'string' ? d.replayOf : undefined;
    this.completedAt = typeof d.completedAt === 'string' ? d.completedAt : undefined;
    this.finishedComplete = d.finishedComplete === true;
    this.openAtFinish = typeof d.openAtFinish === 'number' ? d.openAtFinish : undefined;
    this.submissionList = submissionsOf({ submitted: d.submitted, submissions: d.submissions });
    this.draftList = Array.isArray(d.drafts) ? d.drafts : [];
    this.basedOnValue = d.basedOn;
    this.analysisState = validAnalysis(d.analysis);
    const hasContent = this.hasAnalysis() || this.tour || this.noteList.length > 0 || this.draftList.length > 0 || this.submissionList.length > 0 || this.basedOnValue;
    if (hasContent && !this.recordId) this.recordId = newRecordId(this.now());
    this.emit({ kind: 'pr' });
    this.emit({ kind: 'tour' });
    this.emit({ kind: 'notes' });
  }
}
