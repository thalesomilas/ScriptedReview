import { submissionsOf } from './record';
import type {
  Anchor, AwaitResult, ChangedFile, FileDiff, FileStatus, Finding, HumanEvent, Note, Posted, PrInfo, ReviewEvent, ReviewRecord, Step, Tour, ValidationIssue, ValidationResult,
} from './types';

const STATUS_LETTER: Record<FileStatus, string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C', typechange: 'T' };
const BODY_PREVIEW = 600;
const COMMITS_SHOWN = 15;
const PLAIN_FILES_BUDGET = 1800;
const CHECK_TEXT_SHOWN = 120;

function fileLine(f: ChangedFile, name: string): string {
  const stat = f.binary ? 'binary' : `+${f.additions} -${f.deletions}`;
  const hunks = f.hunks !== undefined ? ` ${f.hunks}h` : '';
  return `${STATUS_LETTER[f.status]} ${name} ${stat}${hunks}`;
}

/** Longest common directory prefix (ending in '/') of the paths, or ''. */
function commonDir(paths: string[]): string {
  if (paths.length < 2) return '';
  let prefix = dirOf(paths[0]);
  for (const p of paths) while (prefix && !p.startsWith(prefix)) prefix = dirOf(prefix.slice(0, -1));
  return prefix;
}

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

/** Groups files by directory (in first-seen order) so shared prefixes are printed once. Renames keep full paths. */
function fileLines(files: ChangedFile[]): string[] {
  const groups = new Map<string, ChangedFile[]>();
  for (const f of files) {
    const d = f.oldPath ? '\0' : dirOf(f.path);
    const g = groups.get(d);
    if (g) g.push(f); else groups.set(d, [f]);
  }
  const out: string[] = [];
  for (const [dir, fs] of groups) {
    if (dir === '\0') { for (const f of fs) out.push(fileLine(f, `${f.oldPath} -> ${f.path}`)); continue; }
    if (fs.length === 1 || dir === '') { for (const f of fs) out.push(fileLine(f, f.path)); continue; }
    out.push(`${dir}`);
    for (const f of fs) out.push(` ${fileLine(f, f.path.slice(dir.length))}`);
  }
  return out;
}

export interface PrSummaryOptions {
  /** The reviewer's unresolved GitHub threads, for a "changes since your review" round (DD-42). */
  threads?: Array<{ id: string; path: string; line?: number; text: string }>;
  /** v1.4 (DD-51): the review's analyzer findings; gone ones are not counted. */
  findings?: readonly Finding[];
}

const THREADS_SHOWN = 10;
const THREAD_WORDS = 30;

const ANALYSIS_TOOLS_SHOWN = 4;
const TRAILER_MAX = 30;
const TRAILER_MESSAGE = 120;

/** DD-51: one line (under 200 characters) telling the agent that analyzer findings exist and must not be repeated. */
function analysisLine(findings: readonly Finding[]): string {
  const live = findings.filter((f) => !f.gone);
  if (live.length === 0) return '';
  const per = new Map<string, number>();
  for (const f of live) per.set(f.tool, (per.get(f.tool) ?? 0) + 1);
  const sorted = [...per].sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, ANALYSIS_TOOLS_SHOWN).map(([t, n]) => `${t.slice(0, 20)} ${n}`);
  if (sorted.length > ANALYSIS_TOOLS_SHOWN) shown.push(`+${sorted.length - ANALYSIS_TOOLS_SHOWN} more`);
  return `analysis: ${live.length} finding${live.length === 1 ? '' : 's'} on changed lines (${shown.join(', ')}); scriptedreview_getDiff lists them per file. The reviewer judges them separately: do not repeat them as issues.`;
}

/** DD-51: "analysis:" and one line per finding of the file, at most 30, messages cut to 120 characters. */
function analysisTrailer(findings: readonly Finding[]): string {
  const live = findings.filter((f) => !f.gone);
  if (live.length === 0) return '';
  const lines = [...live].sort((a, b) => a.anchor.line - b.anchor.line).slice(0, TRAILER_MAX).map((f) => {
    const msg = f.message.replace(/\s+/g, ' ').trim();
    const shown = msg.length > TRAILER_MESSAGE ? `${msg.slice(0, TRAILER_MESSAGE - 1)}…` : msg;
    return `${f.id} L${f.anchor.line} ${f.level} ${f.tool}${f.ruleId ? ` ${f.ruleId}` : ''} — ${shown} [${f.verdict}]`;
  });
  if (live.length > TRAILER_MAX) lines.push(`… ${live.length - TRAILER_MAX} more`);
  return `\nanalysis:\n${lines.join('\n')}`;
}

export function formatPrSummary(pr: PrInfo, maxFiles = 300, opts: PrSummaryOptions = {}): string {
  const add = pr.files.reduce((n, f) => n + Math.max(0, f.additions), 0);
  const del = pr.files.reduce((n, f) => n + Math.max(0, f.deletions), 0);
  const out: string[] = [];
  out.push(`PR ${pr.id}${pr.title ? ` "${pr.title}"` : ''}${pr.author ? ` by ${pr.author}` : ''}`);
  out.push(`base ${pr.baseSha.slice(0, 10)} (merge-base) head ${pr.headSha.slice(0, 10)}${pr.webUrl ? ` ${pr.webUrl}` : ''}`);
  if (pr.body) {
    const b = pr.body.trim();
    out.push(`body: ${b.length > BODY_PREVIEW ? `${b.slice(0, BODY_PREVIEW)}…` : b}`);
  }
  if (pr.commits.length) {
    out.push(`commits (${pr.commits.length}):`);
    for (const c of pr.commits.slice(0, COMMITS_SHOWN)) out.push(`- ${c.sha.slice(0, 7)} ${c.subject}`);
    if (pr.commits.length > COMMITS_SHOWN) out.push(`- … ${pr.commits.length - COMMITS_SHOWN} more`);
  }
  const shown = pr.files.slice(0, maxFiles);
  const plain = shown.map((f) => fileLine(f, f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path));
  // Full paths are unambiguous for the LLM; only compact when the plain list would blow the token budget (QR-04).
  if (plain.join('\n').length <= PLAIN_FILES_BUDGET) {
    out.push(`files (${pr.files.length}, +${add} -${del}):`, ...plain);
  } else {
    const root = commonDir(shown.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])));
    out.push(`files (${pr.files.length}, +${add} -${del})${root ? `, paths relative to ${root}` : ''}:`);
    const rel = (p: string): string => p.slice(root.length);
    out.push(...fileLines(shown.map((f) => ({ ...f, path: rel(f.path), oldPath: f.oldPath && rel(f.oldPath) }))));
    out.push('paths: indented names are inside the directory line above; always pass FULL repo paths (prefix + dir + name) to tools.');
  }
  if (pr.files.length > maxFiles) out.push(`… ${pr.files.length - maxFiles} more files not listed`);
  const threads = opts.threads ?? [];
  if (threads.length > 0) {
    out.push(`threads (${threads.length}, the reviewer's unresolved threads from the earlier review; check each against the new code, then suggest Resolve or a reply draft with scriptedreview_reply on its id):`);
    for (const t of threads.slice(0, THREADS_SHOWN)) {
      out.push(`- ${t.id} ${t.path}${t.line !== undefined ? `:${t.line}` : ''} — ${excerpt(t.text, THREAD_WORDS)}`);
    }
    if (threads.length > THREADS_SHOWN) out.push(`- … ${threads.length - THREADS_SHOWN} more`);
  }
  const analysis = analysisLine(opts.findings ?? []);
  if (analysis) out.push(analysis);
  out.push("next: scriptedreview_getDiff{file} for the files you need (binary files have no diff), then scriptedreview_startTour.");
  return out.join('\n');
}

function renderDiffLines(fd: FileDiff): string[] {
  let max = 1;
  for (const h of fd.hunks) max = Math.max(max, h.baseStart + h.baseCount, h.headStart + h.headCount);
  const w = Math.max(3, String(max).length);
  const pad = (n?: number) => (n === undefined ? ' '.repeat(w) : String(n).padStart(w));
  const out: string[] = [];
  for (const h of fd.hunks) {
    out.push(`@@ -${h.baseStart},${h.baseCount} +${h.headStart},${h.headCount} @@${h.header ? ` ${h.header}` : ''}`);
    for (const l of h.lines) out.push(`${pad(l.baseLine)}|${pad(l.headLine)}|${l.op} ${l.text}`);
  }
  return out;
}

export function formatFileDiff(fd: FileDiff, cursor?: string, pageLines = 400, findings?: readonly Finding[]): { text: string; nextCursor?: string } {
  let start = 0;
  if (cursor !== undefined && cursor !== '') {
    const m = /^L(\d+)$/.exec(cursor);
    if (!m) throw new Error(`Invalid cursor '${cursor}' — pass the cursor exactly as returned, or omit it for the first page.`);
    start = Number(m[1]);
  }
  const head = `# ${fd.path} (${fd.status}${fd.oldPath ? ` from ${fd.oldPath}` : ''}) format BASE|HEAD|op text`;
  if (fd.binary) return { text: `${head}\nbinary file — no textual diff` };
  const all = renderDiffLines(fd);
  if (all.length === 0) return { text: `${head}\nno content changes (rename or mode change only)` };
  const page = all.slice(start, start + pageLines);
  const end = start + page.length;
  const next = end < all.length ? `L${end}` : undefined;
  const tail = next ? `\n… more: call scriptedreview_getDiff again with cursor "${next}" (lines ${end + 1}-${all.length} of ${all.length})` : '';
  const trailer = start === 0 && findings ? analysisTrailer(findings) : '';
  return { text: `${head}${start ? ` (continued from line ${start + 1})` : ''}\n${page.join('\n')}${tail}${trailer}`, nextCursor: next };
}

function issueLines(label: string, items: ValidationIssue[]): string[] {
  if (items.length === 0) return [];
  return [`${label} (${items.length}):`, ...items.map((i) => `- ${i.path ? `${i.path}: ` : ''}${i.message}`)];
}

export function formatValidation(r: ValidationResult): string {
  const head = r.ok ? 'OK' : 'FAILED — nothing was applied. Fix every error below, then call the tool again.';
  return [head, ...issueLines('ERRORS', r.errors), ...issueLines('WARNINGS', r.warnings)].join('\n');
}

function where(step: Step | undefined): string {
  if (!step) return '';
  const a = step.anchor;
  const loc = a ? ` (${a.file}:${a.line}${a.endLine ? `-${a.endLine}` : ''}${a.side === 'base' ? ' base' : ''})` : '';
  return ` "${step.title}"${loc}`;
}

function anchorText(a: Anchor): string {
  return `${a.file}:${a.line}${a.endLine ? `-${a.endLine}` : ''}${a.side === 'base' ? ' base' : ''}`;
}

const QUESTION_WORDS = 60;

/** First `max` words on one line, so a cold agent sees what the question is about without a tool call. */
function excerpt(text: string, max = QUESTION_WORDS): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > max ? `${words.slice(0, max).join(' ')}…` : words.join(' ');
}

function questionLine(e: Extract<HumanEvent, { type: 'question' }>, step: Step | undefined, note: Note | undefined, finding?: Finding): string {
  if (finding) {
    return `- question ${finding.id} ${finding.tool}${finding.ruleId ? ` ${finding.ruleId}` : ''} ${finding.level} ${anchorText(finding.anchor)} — ${excerpt(finding.message)}: ${e.text}`;
  }
  if (step) {
    const about = [step.question ? `asked: ${step.question.text}` : '', excerpt(step.editedBody ?? step.body)].filter(Boolean).join(' | ');
    return `- question on ${e.stepId}${where(step)} [${step.kind}: ${about}]: ${e.text}`;
  }
  if (note) return `- question on ${e.stepId} (note ${anchorText(note.anchor)}) [note: ${excerpt(note.body)}]: ${e.text}`;
  return `- question on ${e.stepId}: ${e.text}`;
}

function eventLine(e: HumanEvent, tour?: Tour, notes: readonly Note[] = [], findings: readonly Finding[] = []): string {
  const step = (id: string) => tour?.steps.find((s) => s.id === id);
  switch (e.type) {
    case 'question':
      return questionLine(e, step(e.stepId), notes.find((n) => n.id === e.stepId), findings.find((f) => f.id === e.stepId));
    case 'answer': {
      const s = step(e.stepId);
      return `- answer to ${e.stepId}${where(s)}${s?.question ? ` [asked: ${s.question.text}]` : ''}: ${e.text}`;
    }
    case 'note':
      return `- note ${e.noteId}${e.anchor ? ` on ${anchorText(e.anchor)}` : ''}: "${e.text}"`;
    case 'check': {
      const c = { accepted: 0, modified: 0, rejected: 0, skipped: 0 };
      for (const i of e.items) if (i.verdict in c) c[i.verdict as keyof typeof c]++;
      const head = `- check: ${e.items.length} judged (accepted ${c.accepted}, modified ${c.modified}, rejected ${c.rejected}, skipped ${c.skipped}); see items:`;
      const lines = e.items.map((i) => {
        const shown = i.text && i.text.length > CHECK_TEXT_SHOWN ? `${i.text.slice(0, CHECK_TEXT_SHOWN)}…` : i.text;
        return `  ${i.stepId} ${i.verdict}${i.reason ? ` (${i.reason})` : ''}${shown ? `: "${shown}"` : ''}`;
      });
      return [head, ...lines].join('\n');
    }
    case 'sectionDone':
      return `- sectionDone: ${e.sectionIndex} "${tour?.sections[e.sectionIndex]?.title ?? ''}"`;
    case 'tourDone':
      return '- tourDone';
    case 'cancelled':
      return '- cancelled: the human ended the tour';
    case 'thread': {
      const head = `- thread ${e.threadId} ${e.path}${e.line !== undefined ? `:${e.line}` : ''}:`;
      return [head, ...e.comments.map((c) => `  ${c.author}: ${c.body.replace(/\s+/g, ' ').trim()}`)].join('\n');
    }
  }
}

export interface AwaitFormatOptions {
  /** After this much human inactivity a timeout tells the agent to stop polling (0 = never). */
  maxIdleSeconds?: number;
  /** The reviewer's notes, so a question on a note can show the note's anchor and text. */
  notes?: readonly Note[];
  /** v1.4: the analyzer findings, so a question on an sa: id names the tool, rule, level, anchor and message. */
  findings?: readonly Finding[];
}

function nextAction(r: AwaitResult, opts: AwaitFormatOptions): string {
  const types = new Set(r.events.map((e) => e.type));
  if (r.event === 'noTour') return 'no tour is running — call scriptedreview_startTour (after scriptedreview_loadPR) to begin.';
  if (types.has('cancelled') || r.event === 'cancelled') return 'the human ended the tour (or another wait replaced this one) — stop unless asked to continue.';
  if (types.has('tourDone') && !types.has('thread')) return 'tour finished — summarize the accepted findings in 3-5 lines and stop; do not call more tools.';
  const replies: string[] = [];
  if (types.has('thread')) replies.push('for each thread, read the code at the PR head with your own tools, then call scriptedreview_reply{stepId: the thread id (gh:…), body, assessment?}; the reply becomes a draft the reviewer edits and posts, you never post');
  if (types.has('question')) replies.push('answer each question with scriptedreview_reply{stepId, body}');
  if (types.has('note')) replies.push('answer with scriptedreview_reply on the note id');
  if (types.has('check')) replies.push('answer each check item with scriptedreview_reply on its id, agreeing or explaining why not; you may update the scenario with scriptedreview_editTour');
  if (replies.length) return `${replies.join('. Also ')}, then call scriptedreview_awaitHuman again.`;
  if (types.has('answer')) return 'reconsider steps that depend on the answer (scriptedreview_editTour), then call scriptedreview_awaitHuman again.';
  if (types.has('sectionDone')) return 'adapt remaining steps to the verdicts via scriptedreview_editTour if warranted, then call scriptedreview_awaitHuman again.';
  const idle = r.progress.idleSeconds ?? 0;
  if (r.event === 'timeout' && opts.maxIdleSeconds && idle >= opts.maxIdleSeconds) {
    return `the human has been inactive for ${Math.round(idle / 60)} min — stop polling. End your turn with ONE short line: the tour stays open, and "Send to Copilot" in ScriptedReview (or any chat message) resumes the review.`;
  }
  return 'nothing new — call scriptedreview_awaitHuman again (or finish if the user is done).';
}

export function formatAwait(r: AwaitResult, tour?: Tour, opts: AwaitFormatOptions = {}): string {
  const p = r.progress;
  const out = [`event: ${r.event} | judged ${p.judged}/${p.total}${p.currentStepId ? ` | current ${p.currentStepId}` : ''}`];
  if (r.events.length) out.push('events:', ...r.events.map((e) => eventLine(e, tour, opts.notes, opts.findings)));
  if (r.verdicts.length) {
    out.push('verdicts:');
    for (const v of r.verdicts) out.push(`- ${v.stepId} ${v.verdict}${v.reason ? `(${v.reason})` : ''}`);
  }
  out.push(`next: ${nextAction(r, opts)}`);
  return out.join('\n');
}

function stepText(s: Step): string {
  return (s.editedBody ?? s.body).trim();
}

function loc(s: Step): string {
  return s.anchor ? `\`${s.anchor.file}:${s.anchor.line}${s.anchor.endLine ? `-${s.anchor.endLine}` : ''}\`` : '';
}

const EVENT_LABEL: Record<ReviewEvent, string> = { APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes', COMMENT: 'Comment' };

function postedLink(p: Posted | undefined): string {
  return p ? ` — [posted](${p.url})` : '';
}

function findingMd(s: Step, showPosted = false): string[] {
  const badge = [s.severity, s.category, s.confidence].filter(Boolean).join(' · ');
  const mod = (s.verdict === 'modified' ? ' _(modified by reviewer)_' : '') + (showPosted ? postedLink(s.posted) : '');
  const out = [`- **${s.title}** ${loc(s)}${badge ? ` — ${badge}` : ''}${mod}`, `  ${stepText(s).replace(/\n/g, '\n  ')}`];
  if (s.why) out.push(`  Why: ${s.why}`);
  if (s.suggestion) out.push('  Suggestion:', '  ```', ...s.suggestion.split('\n').map((l) => `  ${l}`), '  ```');
  return out;
}

const stripRef = (ref: string): string => ref.replace(/^refs\/(?:heads|scriptedreview|remotes\/[^/]+)\//, '');

/** Where the PR lives, without any local path: its URL, "PR #n" / "MR !n", or "base..head". */
function prFact(pr: PrInfo): string {
  const { host, number, baseRef, headRef } = pr.spec;
  if (pr.webUrl) return pr.webUrl;
  if (number !== undefined) return host === 'gitlab' ? `MR !${number}` : `PR #${number}`;
  const range = [baseRef, headRef].filter(Boolean).map((r) => stripRef(r!)).join('..');
  return range || pr.id;
}

function statusFact(rec: ReviewRecord): string {
  if (rec.status !== 'completed') return 'In progress';
  const on = rec.completedAt ? ` on ${rec.completedAt.slice(0, 16).replace('T', ' ')} UTC` : '';
  const left = rec.openAtFinish ? ` with ${rec.openAtFinish} finding${rec.openAtFinish === 1 ? '' : 's'} left open` : '';
  return `Completed${on}${left}`;
}

const isOpen = (s: Step): boolean => s.verdict === 'pending' && (s.kind === 'issue' || (s.kind === 'question' && s.answer === undefined));

function titleLine(s: Step): string {
  return `- **${s.title}**${s.anchor ? ` ${loc(s)}` : ''}`;
}

const RUN_LABEL: Record<string, string> = { ok: 'ok', failed: 'failed', skipped: 'skipped', notFound: 'not found', unavailable: 'unavailable', cancelled: 'cancelled' };

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** DD-52: the "Static analysis" section of the report: one line per run, then the findings grouped by verdict. */
function analysisMd(rec: ReviewRecord): string[] {
  const a = rec.analysis;
  if (!a || (a.runs.length === 0 && a.findings.length === 0)) return [];
  const out: string[] = ['', `## Static analysis`, ''];
  for (const r of a.runs) {
    out.push(`- ${r.tool} (${r.source}): ${RUN_LABEL[r.status] ?? r.status} · ${r.reported} reported, ${r.kept} kept${r.detail ? ` — ${oneLine(r.detail)}` : ''}`);
  }
  const groups: Array<[string, Finding['verdict']]> = [['Accepted', 'accepted'], ['Modified', 'modified'], ['Rejected', 'rejected'], ['Skipped', 'skipped'], ['Pending', 'pending']];
  for (const [title, verdict] of groups) {
    const list = a.findings.filter((f) => f.verdict === verdict);
    if (list.length === 0) continue;
    out.push('', `### ${title} (${list.length})`, '');
    for (const f of list) {
      const head = `- \`${f.anchor.file}:${f.anchor.line}\` **${f.tool}${f.ruleId ? ` ${f.ruleId}` : ''}** (${f.level}) — ${oneLine(verdict === 'modified' && f.editedBody ? f.editedBody : f.message)}`;
      const extra = (verdict === 'rejected' && f.rejectReason ? ` (${f.rejectReason})` : '') + (f.gone ? ' _(no longer reported)_' : '');
      out.push(head + extra + postedLink(f.posted));
    }
  }
  return out;
}

/**
 * v1.2 (FR-95, DD-31): the report written next to the record as .pr/<key>/review.md.
 * `key` is the folder name (reviewKey plus any collision suffix). Never prints a local path.
 */
export function reportMarkdown(rec: ReviewRecord, key?: string): string {
  const { pr, tour, notes } = rec;
  const live = (tour?.steps ?? []).filter((s) => s.verdict !== 'withdrawn');
  const issues = live.filter((s) => s.kind === 'issue');
  const judgeable = live.filter((s) => s.kind === 'issue' || s.kind === 'question');
  const accepted = issues.filter((s) => s.verdict === 'accepted');
  const modified = issues.filter((s) => s.verdict === 'modified');
  const kept = issues.filter((s) => s.verdict === 'accepted' || s.verdict === 'modified');
  const skipped = judgeable.filter((s) => s.verdict === 'skipped');
  const rejected = judgeable.filter((s) => s.verdict === 'rejected');
  const open = live.filter(isOpen);
  const answered = live.filter((s) => s.kind === 'question' && s.answer !== undefined);
  const context = live.filter((s) => s.kind === 'context' || s.kind === 'skim');
  const read = context.filter((s) => s.visited).length;
  const submissions = submissionsOf(rec);

  const out: string[] = [`# Review: ${tour?.title || pr.title || pr.id}`, ''];
  out.push(`- PR: ${prFact(pr)}${pr.title ? ` — ${pr.title}` : ''}`);
  out.push(`- Commits: \`${pr.baseSha.slice(0, 7)}..${pr.headSha.slice(0, 7)}\``);
  if (key) out.push(`- Review key: \`${key}\``);
  if (rec.basedOn) out.push(`- Changes since review \`@${rec.basedOn.headSha.slice(0, 7)}\``);
  out.push(`- Status: ${statusFact(rec)}`);
  if (tour) {
    out.push(`- ${accepted.length} accepted · ${modified.length} modified · ${rejected.length} rejected · ${skipped.length} skipped · ${open.length} open · ${read}/${context.length} context steps read · ${notes.length} comments`, '');
  } else {
    out.push(`- ${notes.length} comments (no walk with Copilot)`, '');
  }

  if (submissions.length > 0) {
    out.push(`## Submissions (${submissions.length})`, '');
    for (const s of submissions) out.push(`- ${s.at.slice(0, 16).replace('T', ' ')} UTC · ${EVENT_LABEL[s.event]} · ${s.url}`);
    out.push('');
  }

  if (tour) {
    const st = tour.setting;
    out.push('## Setting', '', `- Domain: ${st.domain}`, `- Existing design: ${st.existingDesign}`, `- Design change: ${st.designChange}`, '');

    out.push(`## Accepted and modified findings (${kept.length})`, '');
    if (kept.length) for (const s of kept) out.push(...findingMd(s, true));
    else out.push('None.');
  }

  const list = (title: string, steps: Step[]): void => {
    if (steps.length) out.push('', `## ${title} (${steps.length})`, '', ...steps.map(titleLine));
  };
  list('Open findings', open);
  list('Skipped', skipped);
  if (answered.length) {
    out.push('', `## Answered questions (${answered.length})`, '');
    for (const s of answered) out.push(`- ${s.question?.text ?? s.title} → ${s.answer}`);
  }
  if (notes.length) {
    out.push('', `## Your comments (${notes.length})`, '');
    for (const n of notes) {
      out.push(`- \`${anchorText(n.anchor)}\` ${n.body.trim().replace(/\n/g, '\n  ')}${postedLink(n.posted)}`);
      for (const m of n.thread) out.push(`  - ${m.author === 'llm' ? 'Copilot' : 'You'}: ${m.body.trim().replace(/\n/g, '\n    ')}`);
    }
  }
  if (rejected.length) {
    const byReason = new Map<string, Step[]>();
    for (const s of rejected) byReason.set(s.rejectReason ?? 'no reason', [...(byReason.get(s.rejectReason ?? 'no reason') ?? []), s]);
    out.push('', `## Rejected (${rejected.length})`, '');
    for (const [reason, steps] of byReason) out.push(`- ${reason} (${steps.length}): ${steps.map((s) => s.title).join('; ')}`);
  }
  out.push(...analysisMd(rec));
  if (context.length) {
    out.push('', `## Context read (${read}/${context.length})`, '');
    for (const s of context) out.push(`- ${s.visited ? '✓ ' : ''}${s.title}${s.anchor ? ` — ${loc(s)}` : ''}`);
  }
  return `${out.join('\n')}\n`;
}

/** Compact review export: setting, accepted/modified findings, skipped titles, answers, notes, reject counts. */
export function exportMarkdown(pr: PrInfo, tour: Tour, notes: readonly Note[] = []): string {
  const live = tour.steps.filter((s) => s.verdict !== 'withdrawn');
  const issues = live.filter((s) => s.kind === 'issue');
  const accepted = issues.filter((s) => s.verdict === 'accepted' || s.verdict === 'modified');
  const skipped = live.filter((s) => s.verdict === 'skipped');
  const rejected = live.filter((s) => s.verdict === 'rejected');
  const answered = live.filter((s) => s.kind === 'question' && s.answer !== undefined);
  const out: string[] = [`# Review: ${pr.title ?? pr.id}`, ''];
  out.push(`- PR: ${pr.webUrl ?? pr.id}${pr.author ? ` by ${pr.author}` : ''}`);
  out.push(`- Range: \`${pr.baseSha.slice(0, 10)}..${pr.headSha.slice(0, 10)}\` · ${pr.files.length} files`, '');
  const st = tour.setting;
  out.push('## Setting', '', `- Domain: ${st.domain}`, `- Existing design: ${st.existingDesign}`, `- Design change: ${st.designChange}`, '');
  out.push(`## Accepted (${accepted.length})`, '');
  if (accepted.length) for (const s of accepted) out.push(...findingMd(s));
  else out.push('None.');
  if (skipped.length) {
    out.push('', `## Skipped (${skipped.length})`, '');
    for (const s of skipped) out.push(`- ${s.title}`);
  }
  if (answered.length) {
    out.push('', `## Answered questions (${answered.length})`, '');
    for (const s of answered) out.push(`- ${s.question?.text ?? s.title} → ${s.answer}`);
  }
  if (notes.length) {
    out.push('', `## Your notes (${notes.length})`, '');
    for (const n of notes) {
      out.push(`- \`${anchorText(n.anchor)}\` ${n.body.trim().replace(/\n/g, '\n  ')}`);
      for (const m of n.thread) out.push(`  - ${m.author === 'llm' ? 'Copilot' : 'You'}: ${m.body.trim().replace(/\n/g, '\n    ')}`);
    }
  }
  if (rejected.length) {
    const counts = new Map<string, number>();
    for (const s of rejected) counts.set(s.rejectReason ?? 'no reason', (counts.get(s.rejectReason ?? 'no reason') ?? 0) + 1);
    out.push('', `## Rejected (${rejected.length})`, '');
    for (const [reason, n] of counts) out.push(`- ${reason}: ${n}`);
  }
  const pending = issues.filter((s) => s.verdict === 'pending').length;
  if (pending) out.push('', `_${pending} finding(s) were not judged._`);
  return `${out.join('\n')}\n`;
}
