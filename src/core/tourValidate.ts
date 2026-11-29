import { normalizePath } from './git';
import type {
  Anchor, ChangedRangesResolver, EditOp, Evidence, LineCountResolver, Limits, Setting, Side, StepInput, StepKind, Tour,
  TourInput, ValidationIssue, ValidationResult,
} from './types';

const KINDS: StepKind[] = ['context', 'issue', 'question', 'skim'];
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
const CONFIDENCES = ['high', 'medium', 'low'];
const CATEGORIES = ['bug', 'security', 'performance', 'design', 'maintainability', 'test', 'readability'];
const NEAR_LINES = 10;
const STEP_FIELDS = ['id', 'kind', 'title', 'body', 'anchor', 'severity', 'confidence', 'category', 'why', 'verify', 'suggestion', 'evidence', 'question', 'files'];

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;
const oneOf = (list: string[], v: unknown): v is string => typeof v === 'string' && list.includes(v);
const list = (xs: string[]) => xs.join('|');

class Ctx {
  errors: ValidationIssue[] = [];
  warnings: ValidationIssue[] = [];
  constructor(
    readonly limits: Limits,
    readonly lines: LineCountResolver,
    readonly changed?: ChangedRangesResolver,
  ) {}
  err(path: string, message: string): void { this.errors.push({ path, message }); }
  warn(path: string, message: string): void { this.warnings.push({ path, message }); }
  result(): ValidationResult { return { ok: this.errors.length === 0, errors: this.errors, warnings: this.warnings }; }
}

function reqString(c: Ctx, path: string, v: unknown, hint: string): v is string {
  if (typeof v === 'string' && v.trim()) return true;
  c.err(path, `missing or empty — ${hint}`);
  return false;
}

function checkTitle(c: Ctx, path: string, v: unknown): void {
  if (!reqString(c, path, v, 'give a short title')) return;
  const n = words(v);
  if (n > c.limits.maxTitleWords) c.err(path, `${n} words, max ${c.limits.maxTitleWords} — shorten the title`);
}

function normFile(c: Ctx, path: string, v: unknown): string | undefined {
  if (typeof v !== 'string') { c.err(path, "must be a string — use a repo-relative path from scriptedreview_loadPR"); return undefined; }
  try {
    return normalizePath(v);
  } catch (e) {
    c.err(path, `${(e as Error).message}`);
    return undefined;
  }
}

function parseSide(c: Ctx, path: string, v: unknown): Side {
  if (v === undefined) return 'head';
  if (v === 'head' || v === 'base') return v;
  c.err(path, `'${String(v)}' is not a side — use 'head' (default) or 'base' (deleted code)`);
  return 'head';
}

function checkLine(c: Ctx, path: string, side: Side, file: string, line: unknown, label: string): line is number {
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
    c.err(path, `${label} must be a positive integer — use ${side.toUpperCase()} line numbers from scriptedreview_getDiff`);
    return false;
  }
  const count = c.lines(side, file);
  if (count === undefined) {
    c.err(`${path}`, `file '${file}' does not exist at ${side} — use a path from scriptedreview_loadPR${side === 'head' ? " (side 'base' for deleted code)" : ''}`);
    return false;
  }
  if (line > count) {
    c.err(path, `${label} ${line} is past the end of '${file}' at ${side} (${count} lines) — use ${side.toUpperCase()} line numbers from scriptedreview_getDiff`);
    return false;
  }
  return true;
}

function parseAnchor(c: Ctx, path: string, v: unknown): Anchor | undefined {
  if (!isRec(v)) { c.err(path, "missing — add {file, line, endLine?, side?} using line numbers from scriptedreview_getDiff"); return undefined; }
  const file = normFile(c, `${path}.file`, v.file);
  const side = parseSide(c, `${path}.side`, v.side);
  if (file === undefined) return undefined;
  const okLine = checkLine(c, `${path}.line`, side, file, v.line, 'line');
  const anchor: Anchor = { file, line: v.line as number, side };
  if (v.endLine !== undefined) {
    const okEnd = checkLine(c, `${path}.endLine`, side, file, v.endLine, 'endLine');
    if (okEnd && okLine && (v.endLine as number) < (v.line as number)) {
      c.err(`${path}.endLine`, `${String(v.endLine)} is before line ${String(v.line)} — endLine must be >= line`);
    }
    anchor.endLine = v.endLine as number;
  }
  return anchor;
}

function parseEvidence(c: Ctx, path: string, v: unknown): Evidence[] | undefined {
  if (!Array.isArray(v)) { c.err(path, 'must be an array of {file, line, side?, note?}'); return undefined; }
  const out: Evidence[] = [];
  v.forEach((e, i) => {
    const p = `${path}[${i}]`;
    if (!isRec(e)) { c.err(p, 'must be {file, line, side?, note?}'); return; }
    const file = normFile(c, `${p}.file`, e.file);
    const side = parseSide(c, `${p}.side`, e.side);
    if (file === undefined || !checkLine(c, `${p}.line`, side, file, e.line, 'line')) return;
    const ev: Evidence = { file, line: e.line as number, side };
    if (typeof e.note === 'string') ev.note = e.note;
    out.push(ev);
  });
  return out;
}

function checkBody(c: Ctx, path: string, kind: StepKind, body: unknown): void {
  const needsBody = kind === 'context' || kind === 'issue';
  if (typeof body !== 'string') { c.err(`${path}.body`, "must be a string — explain in <=100 words"); return; }
  if (needsBody && !body.trim()) { c.err(`${path}.body`, 'missing or empty — explain the step in a few sentences'); return; }
  const max = kind === 'context' ? c.limits.maxContextWords : c.limits.maxBodyWords;
  const n = words(body);
  if (n > max) c.err(`${path}.body`, `${n} words, max ${max} — move detail into 'evidence' or split the step`);
}

function checkIssue(c: Ctx, path: string, s: Rec, anchor: Anchor | undefined): void {
  if (!oneOf(SEVERITIES, s.severity)) c.err(`${path}.severity`, `required for issues — one of ${list(SEVERITIES)}`);
  if (!oneOf(CONFIDENCES, s.confidence)) c.err(`${path}.confidence`, `required for issues — one of ${list(CONFIDENCES)}`);
  if (!oneOf(CATEGORIES, s.category)) c.err(`${path}.category`, `required for issues — one of ${list(CATEGORIES)}`);
  reqString(c, `${path}.why`, s.why, 'state the concrete consequence in one sentence');
  if (s.severity === 'nit' || s.severity === 'minor') {
    if (s.confidence === 'low') {
      c.err(`${path}.confidence`, `${String(s.severity)} with low confidence is noise — drop the step or turn it into a question`);
    }
  }
  if (s.verify !== undefined && typeof s.verify !== 'string') c.err(`${path}.verify`, 'must be a string');
  if (typeof s.suggestion === 'string') {
    const n = s.suggestion.split('\n').length;
    if (n > c.limits.maxSuggestionLines) {
      c.err(`${path}.suggestion`, `${n} lines, max ${c.limits.maxSuggestionLines} — suggest only the changed lines`);
    }
  } else if (s.suggestion !== undefined) c.err(`${path}.suggestion`, 'must be a string of replacement code');
  if (anchor) checkProximity(c, `${path}.anchor`, anchor);
}

function checkProximity(c: Ctx, path: string, a: Anchor): void {
  const side = a.side ?? 'head';
  const ranges = c.changed?.(side, a.file);
  if (!ranges) return;
  const end = a.endLine ?? a.line;
  let best = Infinity;
  for (const [s, e] of ranges) best = Math.min(best, a.line > e ? a.line - e : end < s ? s - end : 0);
  if (best === Infinity) {
    c.warn(path, `'${a.file}' has no changed lines at ${side} — anchor an issue to changed code, or make it a context step`);
  } else if (best > NEAR_LINES) {
    c.warn(path, `${best} lines away from the nearest change — anchor the changed lines or explain the link in 'why'`);
  }
}

function checkQuestion(c: Ctx, path: string, q: unknown): StepInput['question'] | undefined {
  if (!isRec(q)) { c.err(`${path}.question`, 'required for question steps — {text, options?: up to 4 strings}'); return undefined; }
  reqString(c, `${path}.question.text`, q.text, 'ask one concrete question');
  const out: NonNullable<StepInput['question']> = { text: typeof q.text === 'string' ? q.text : '' };
  if (q.options !== undefined) {
    if (!Array.isArray(q.options) || q.options.some((o) => typeof o !== 'string' || !o.trim())) {
      c.err(`${path}.question.options`, 'must be an array of non-empty strings');
    } else {
      if (q.options.length > 4) c.err(`${path}.question.options`, `${q.options.length} options, max 4 — keep the most likely answers`);
      out.options = q.options as string[];
    }
  }
  return out;
}

function checkSkim(c: Ctx, path: string, files: unknown): string[] | undefined {
  if (!Array.isArray(files) || files.length === 0) {
    c.err(`${path}.files`, 'required for skim steps — list the mechanical/generated files, and say why in body');
    return undefined;
  }
  const out: string[] = [];
  files.forEach((f, i) => {
    const file = normFile(c, `${path}.files[${i}]`, f);
    if (file === undefined) return;
    if (c.lines('head', file) === undefined && c.lines('base', file) === undefined) {
      c.err(`${path}.files[${i}]`, `'${file}' is not in the repo at base or head — use paths from scriptedreview_loadPR`);
    } else out.push(file);
  });
  return out;
}

/** Validates one step; returns a cleaned copy (fields that failed are omitted). */
function validateStep(c: Ctx, path: string, s: unknown): StepInput | undefined {
  if (!isRec(s)) { c.err(path, 'must be an object with kind, title, body'); return undefined; }
  if (s.kind === 'overview') {
    c.err(`${path}.kind`, "'overview' is generated from 'setting' — remove this step and put the summary into setting {domain, existingDesign, designChange}");
    return undefined;
  }
  if (!oneOf(KINDS, s.kind)) { c.err(`${path}.kind`, `'${String(s.kind)}' is not valid — use one of ${list(KINDS)}`); return undefined; }
  const kind = s.kind as StepKind;
  const out: StepInput = { kind, title: typeof s.title === 'string' ? s.title : '', body: typeof s.body === 'string' ? s.body : '' };
  checkTitle(c, `${path}.title`, s.title);
  checkBody(c, path, kind, s.body);
  if (s.id !== undefined) {
    if (typeof s.id !== 'string' || !s.id.trim()) c.err(`${path}.id`, 'must be a non-empty string — or omit it');
    else out.id = s.id;
  }
  if (kind !== 'skim') out.anchor = parseAnchor(c, `${path}.anchor`, s.anchor);
  if (kind === 'issue') {
    checkIssue(c, path, s, out.anchor);
    if (oneOf(SEVERITIES, s.severity)) out.severity = s.severity as StepInput['severity'];
    if (oneOf(CONFIDENCES, s.confidence)) out.confidence = s.confidence as StepInput['confidence'];
    if (oneOf(CATEGORIES, s.category)) out.category = s.category as StepInput['category'];
    for (const k of ['why', 'verify', 'suggestion'] as const) if (typeof s[k] === 'string') out[k] = s[k] as string;
    if (s.evidence !== undefined) out.evidence = parseEvidence(c, `${path}.evidence`, s.evidence);
  }
  if (kind === 'question') out.question = checkQuestion(c, path, s.question);
  if (kind === 'skim') out.files = checkSkim(c, path, s.files);
  return out;
}

interface Counted { kind: StepKind }

function checkCaps(c: Ctx, path: string, steps: Counted[], mode?: string): void {
  const n = steps.length;
  const issues = steps.filter((s) => s.kind === 'issue').length;
  const questions = steps.filter((s) => s.kind === 'question').length;
  const L = c.limits;
  if (n > L.maxSteps) c.err(path, `${n} steps, max ${L.maxSteps} — drop the weakest findings or merge related steps`);
  if (issues > L.maxIssues) c.err(path, `${issues} issues, max ${L.maxIssues} — keep the highest-severity, highest-confidence findings`);
  if (questions > L.maxQuestions) c.err(path, `${questions} questions, max ${L.maxQuestions} — keep only questions that block a judgement`);
  if (mode === 'quick' && n > 10) c.warn(path, `${n} steps in quick mode — ≤10 recommended; drop context steps or weak findings`);
}

function checkIds(c: Ctx, path: string, id: string | undefined, seen: Set<string>): void {
  if (id === undefined) return;
  if (id === 'overview') c.err(path, "'overview' is reserved — choose another id or omit it");
  else if (seen.has(id)) c.err(path, `duplicate id '${id}' — ids must be unique; change it or omit it`);
  seen.add(id);
}

const SETTING_FIELDS: Array<{ key: keyof Setting; max: number; hint: string }> = [
  { key: 'domain', max: 40, hint: 'say what kind of system or feature this is in 1-2 sentences' },
  { key: 'existingDesign', max: 80, hint: 'say how it works today in 2-4 sentences' },
  { key: 'designChange', max: 80, hint: 'say what changes and why in 2-4 sentences' },
];

function checkSetting(c: Ctx, v: unknown): Setting | undefined {
  if (!isRec(v)) {
    c.err('setting', "missing — add setting: {domain: 'what kind of system/feature this is (1-2 sentences)', existingDesign: 'how it works today (2-4 sentences)', designChange: 'what the PR changes and why (2-4 sentences)'}");
    return undefined;
  }
  let ok = true;
  const out: Partial<Setting> = {};
  for (const f of SETTING_FIELDS) {
    const val = v[f.key];
    if (!reqString(c, `setting.${f.key}`, val, f.hint)) { ok = false; continue; }
    const n = words(val);
    if (n > f.max) { c.err(`setting.${f.key}`, `${n} words, max ${f.max} — ${f.hint}`); ok = false; }
    out[f.key] = val;
  }
  return ok ? (out as Setting) : undefined;
}

export function validateTour(
  input: unknown,
  limits: Limits,
  lines: LineCountResolver,
  changed?: ChangedRangesResolver,
): ValidationResult & { tour?: TourInput } {
  const c = new Ctx(limits, lines, changed);
  if (!isRec(input)) {
    c.err('', 'tour must be an object {title, setting:{domain, existingDesign, designChange}, mode, sections[]} — see the tool schema');
    return c.result();
  }
  checkTitle(c, 'title', input.title);
  const setting = checkSetting(c, input.setting);
  if (input.mode !== 'quick' && input.mode !== 'full') c.err('mode', "must be 'quick' or 'full'");
  const sections: TourInput['sections'] = [];
  const counted: Counted[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(input.sections) || input.sections.length === 0) {
    c.err('sections', 'must be a non-empty array of {title, steps[]}');
  } else {
    input.sections.forEach((sec, i) => {
      const sp = `sections[${i}]`;
      if (!isRec(sec)) { c.err(sp, 'must be {title, steps[]}'); return; }
      checkTitle(c, `${sp}.title`, sec.title);
      const steps: StepInput[] = [];
      if (!Array.isArray(sec.steps) || sec.steps.length === 0) c.err(`${sp}.steps`, 'must be a non-empty array — remove empty sections');
      else {
        sec.steps.forEach((st, j) => {
          const step = validateStep(c, `${sp}.steps[${j}]`, st);
          if (!step) return;
          checkIds(c, `${sp}.steps[${j}].id`, step.id, seen);
          steps.push(step);
          counted.push(step);
        });
      }
      sections.push({ title: typeof sec.title === 'string' ? sec.title : '', steps });
    });
  }
  checkCaps(c, 'sections', counted, String(input.mode));
  const res = c.result();
  if (!res.ok) return res;
  return { ...res, tour: { title: input.title as string, setting: setting as Setting, mode: input.mode as 'quick' | 'full', sections } };
}

function pickStepFields(raw: Rec): Rec {
  const out: Rec = {};
  for (const k of STEP_FIELDS) if (raw[k] !== undefined) out[k] = raw[k];
  return out;
}

function stepAsInput(step: Tour['steps'][number]): Rec {
  return pickStepFields(step as unknown as Rec);
}

export function validateEdits(
  ops: unknown,
  tour: Tour,
  limits: Limits,
  lines: LineCountResolver,
  changed?: ChangedRangesResolver,
): ValidationResult & { ops?: EditOp[] } {
  const c = new Ctx(limits, lines, changed);
  if (!Array.isArray(ops) || ops.length === 0) {
    c.err('ops', "must be a non-empty array of {op:'add'|'update'|'withdraw', ...}");
    return c.result();
  }
  const live = new Map<string, { kind: StepKind }>();
  const known = new Set<string>();
  for (const s of tour.steps) {
    known.add(s.id);
    if (s.verdict !== 'withdrawn' && s.kind !== 'overview') live.set(s.id, s);
  }
  const clean: EditOp[] = [];
  ops.forEach((raw, i) => {
    const p = `ops[${i}]`;
    const op = isRec(raw) ? validateOp(c, p, raw, tour, known, live) : (c.err(p, "must be {op, ...}"), undefined);
    if (op) clean.push(op);
  });
  checkCaps(c, 'ops', [...live.values()]);
  const res = c.result();
  return res.ok ? { ...res, ops: clean } : res;
}

function validateOp(
  c: Ctx, p: string, raw: Rec, tour: Tour, known: Set<string>, live: Map<string, { kind: StepKind }>,
): EditOp | undefined {
  if (raw.op === 'add') return validateAdd(c, p, raw, tour, known, live);
  if (raw.op === 'update' || raw.op === 'withdraw') {
    const id = raw.id;
    if (typeof id !== 'string' || !known.has(id)) {
      c.err(`${p}.id`, `unknown step id '${String(id)}' — use an id from the tour (${[...known].slice(0, 8).join(', ')}…)`);
      return undefined;
    }
    const step = tour.steps.find((s) => s.id === id);
    if (id === 'overview') { c.err(`${p}.id`, "the overview is generated and cannot be changed — start a new tour to change the setting"); return undefined; }
    if (!live.has(id)) { c.err(`${p}.id`, `step '${id}' is already withdrawn — pick an active step`); return undefined; }
    return raw.op === 'withdraw' ? validateWithdraw(c, p, id, raw, live) : validateUpdate(c, p, id, raw, step as Tour['steps'][number], live);
  }
  c.err(`${p}.op`, "must be 'add', 'update' or 'withdraw'");
  return undefined;
}

function validateWithdraw(c: Ctx, p: string, id: string, raw: Rec, live: Map<string, { kind: StepKind }>): EditOp | undefined {
  if (!reqString(c, `${p}.reason`, raw.reason, 'say why the step is withdrawn (shown to the human)')) return undefined;
  live.delete(id);
  return { op: 'withdraw', id, reason: raw.reason as string };
}

function validateUpdate(c: Ctx, p: string, id: string, raw: Rec, step: Tour['steps'][number], live: Map<string, { kind: StepKind }>): EditOp | undefined {
  if (!isRec(raw.patch) || Object.keys(raw.patch).length === 0) {
    c.err(`${p}.patch`, 'must be an object with the step fields to change');
    return undefined;
  }
  const patch = pickStepFields(raw.patch);
  if (patch.kind !== undefined && patch.kind !== step.kind) {
    c.err(`${p}.patch.kind`, `cannot change kind from '${step.kind}' — withdraw the step and add a new one`);
    return undefined;
  }
  delete patch.id;
  const merged = validateStep(c, `${p}.patch`, { ...stepAsInput(step), ...patch });
  if (!merged) return undefined;
  live.set(id, merged);
  return { op: 'update', id, patch: patchFrom(patch, merged) };
}

function patchFrom(patch: Rec, merged: StepInput): Partial<StepInput> {
  const out: Rec = {};
  for (const k of Object.keys(patch)) {
    if (k !== 'kind' && (merged as unknown as Rec)[k] !== undefined) out[k] = (merged as unknown as Rec)[k];
  }
  return out as Partial<StepInput>;
}

function validateAdd(
  c: Ctx, p: string, raw: Rec, tour: Tour, known: Set<string>, live: Map<string, { kind: StepKind }>,
): EditOp | undefined {
  if (raw.afterId !== undefined && (typeof raw.afterId !== 'string' || !known.has(raw.afterId))) {
    c.err(`${p}.afterId`, `unknown step id '${String(raw.afterId)}' — use an id from the tour, or omit it to append`);
  }
  if (raw.sectionIndex !== undefined) {
    const n = tour.sections.length;
    if (typeof raw.sectionIndex !== 'number' || !Number.isInteger(raw.sectionIndex) || raw.sectionIndex < 0 || raw.sectionIndex >= n) {
      c.err(`${p}.sectionIndex`, `must be an integer 0..${n - 1} — or omit it to append to the last section`);
    }
  }
  const step = validateStep(c, `${p}.step`, raw.step);
  if (!step) return undefined;
  const id = step.id;
  if (id !== undefined) {
    if (known.has(id)) c.err(`${p}.step.id`, `duplicate id '${id}' — ids must be unique; change it or omit it`);
    known.add(id);
  }
  live.set(id ?? `new:${live.size}:${known.size}`, step);
  const op: EditOp = { op: 'add', step };
  if (typeof raw.afterId === 'string') op.afterId = raw.afterId;
  if (typeof raw.sectionIndex === 'number') op.sectionIndex = raw.sectionIndex;
  return op;
}
