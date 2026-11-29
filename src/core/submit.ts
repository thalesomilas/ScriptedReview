// Pure helpers for submitting a review to GitHub (DD-21, FR-62, QR-11).
// No vscode import, no network: the transport lives in host/github.ts.
import type { PostableItem } from './conversation';
import type { Anchor, Finding, ReviewEvent, ReviewRecord, Step } from './types';

export type { ReviewEvent } from './types';
export type { PostableItem } from './conversation';

export interface ReviewComment {
  path: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  start_line?: number;
  start_side?: 'RIGHT' | 'LEFT';
  body: string;
}

/** An item GitHub cannot anchor to a diff line; it is listed in the review body instead. */
export interface MovedItem {
  title: string;
  file: string;
  line: number;
  body: string;
}

export interface ReviewPayload {
  event: ReviewEvent;
  body: string;
  comments: ReviewComment[];
  /** v1.3: parallel to `comments` (same order): which step or note each one is. Never sent to GitHub. */
  items: PostableItem[];
  moved: MovedItem[];
  counts: {
    comments: number;
    moved: number;
    skippedRejected: number;
    skippedOpen: number;
    questions: number;
    notes: number;
    /** v1.4: analyzer findings placed in this payload / not posted (rejected, pending, skipped, gone). */
    findings: number;
    skippedFindings: number;
  };
}

export interface RemoteSlug {
  host: 'github' | 'other';
  owner: string;
  repo: string;
}

// ---------------------------------------------------------------- remote URL

const NAME = /^[A-Za-z0-9_.-]+$/;
const URL_FORM = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCP_FORM = /^(?:[^@\s/]+@)?([^\s/:]+):(.+)$/;
const URL_SCHEMES = new Set(['http:', 'https:', 'ssh:', 'git:', 'git+ssh:', 'ssh+git:']);
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

/** Splits "o/r", "o/r/", "/o/r.git" into owner and repo. Anything else is undefined. */
function slugFromPath(rawPath: string): { owner: string; repo: string } | undefined {
  const path = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = path.split('/');
  if (parts.length !== 2) return undefined;
  const owner = parts[0];
  let repo = parts[1];
  if (repo.endsWith('.git')) repo = repo.slice(0, -4);
  if (!NAME.test(owner) || !NAME.test(repo)) return undefined;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined;
  return { owner, repo };
}

function parseSlugUnsafe(input: string, githubHost?: string): RemoteSlug | undefined {
  const url = input.trim();
  if (!url || /\s/.test(url)) return undefined;

  let host: string;
  let path: string;
  if (URL_FORM.test(url)) {
    const u = new URL(url);
    if (!URL_SCHEMES.has(u.protocol)) return undefined;
    host = u.hostname.toLowerCase();
    path = u.pathname;
  } else {
    // scp-like syntax: [user@]host:owner/repo(.git)
    const m = SCP_FORM.exec(url);
    if (!m || m[1].length < 2) return undefined;
    host = m[1].toLowerCase();
    path = m[2];
  }
  if (!host) return undefined;

  const slug = slugFromPath(path);
  if (!slug) return undefined;
  const extra = githubHost?.trim().toLowerCase();
  return { host: GITHUB_HOSTS.has(host) || (!!extra && host === extra) ? 'github' : 'other', ...slug };
}

/**
 * Reads owner and repo from a git remote URL. Accepts https (with or without user info), ssh and
 * scp-style URLs, with or without ".git" and a trailing slash. Host matching is case-insensitive.
 * Returns undefined for anything else. Never throws. `githubHost` (v1.3, GitHub Enterprise Server) is one more host
 * that counts as GitHub.
 */
export function parseRemoteSlug(url: string, githubHost?: string): RemoteSlug | undefined {
  try {
    return parseSlugUnsafe(url, githubHost);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- payload

const NOTE_TITLE_MAX = 80;

function fenceFor(code: string): string {
  let longest = 0;
  for (const run of code.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

function findingText(step: Step): string {
  const text = step.verdict === 'modified' ? (step.editedBody ?? step.body) : step.body;
  return text.trim();
}

function findingBody(step: Step): string {
  const parts = [step.severity, step.category].filter((p): p is NonNullable<typeof p> => !!p);
  const head = parts.length > 0 ? `**${parts.join(' · ')}** — ${step.title}` : step.title;
  let out = `${head}\n${findingText(step)}`;

  const tail: string[] = [];
  if (step.why) tail.push(`**Why:** ${step.why}`);
  if (step.verify) tail.push(`**Verify:** ${step.verify}`);
  if (tail.length > 0) out += `\n\n${tail.join('\n')}`;

  if (step.suggestion) {
    const code = step.suggestion.replace(/\n+$/, '');
    const fence = fenceFor(code);
    out += `\n\n**Suggested change:**\n${fence}\n${code}\n${fence}`;
  }
  return out;
}

/** DD-52: "**tool · rule** (level) — text", rule link, then a suggestion block when it covers exactly the anchor lines. */
function analysisBody(f: Finding, withSuggestion: boolean): string {
  const head = `**${f.ruleId ? `${f.tool} · ${f.ruleId}` : f.tool}** (${f.level}) — ${f.verdict === 'modified' ? (f.editedBody ?? f.message).trim() : f.message}`;
  let out = head;
  if (f.helpUri) out += `\n\n[Rule documentation](${f.helpUri})`;
  if (withSuggestion && f.suggestion !== undefined) {
    const code = f.suggestion.replace(/\n+$/, '');
    const fence = fenceFor(code);
    out += `\n\n${fence}suggestion\n${code}\n${fence}`;
  }
  return out;
}

function noteTitle(body: string): string {
  const first = body.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  if (!first) return 'Comment';
  return first.length > NOTE_TITLE_MAX ? `${first.slice(0, NOTE_TITLE_MAX - 1)}…` : first;
}

/**
 * Builds the GitHub review for a record: accepted and modified findings, plus every reviewer note.
 * Items whose line is not in the diff are moved to the review body. Deterministic for a given record.
 */
export function buildReviewPayload(
  rec: ReviewRecord,
  opts: { event: ReviewEvent; lineInDiff: (path: string, side: 'base' | 'head', line: number) => boolean },
): ReviewPayload {
  const comments: ReviewComment[] = [];
  const items: PostableItem[] = [];
  const moved: MovedItem[] = [];
  const counts = { comments: 0, moved: 0, skippedRejected: 0, skippedOpen: 0, questions: 0, notes: 0, findings: 0, skippedFindings: 0 };
  let findings = 0;

  const place = (id: string, anchor: Anchor | undefined, title: string, body: string): void => {
    if (!anchor) {
      moved.push({ title, file: '', line: 0, body });
      return;
    }
    const diffSide: 'base' | 'head' = anchor.side === 'base' ? 'base' : 'head';
    const ghSide: 'LEFT' | 'RIGHT' = diffSide === 'base' ? 'LEFT' : 'RIGHT';
    if (!opts.lineInDiff(anchor.file, diffSide, anchor.line)) {
      moved.push({ title, file: anchor.file, line: anchor.line, body });
      return;
    }
    if (anchor.endLine !== undefined && anchor.endLine > anchor.line && opts.lineInDiff(anchor.file, diffSide, anchor.endLine)) {
      comments.push({
        path: anchor.file,
        start_line: anchor.line,
        start_side: ghSide,
        line: anchor.endLine,
        side: ghSide,
        body,
      });
      items.push({ id, path: anchor.file, line: anchor.endLine, side: ghSide, body });
      return;
    }
    comments.push({ path: anchor.file, line: anchor.line, side: ghSide, body });
    items.push({ id, path: anchor.file, line: anchor.line, side: ghSide, body });
  };

  for (const step of rec.tour?.steps ?? []) {
    if (step.posted) continue; // already on GitHub (DD-38)
    if (step.kind === 'question') {
      if (step.verdict !== 'withdrawn') counts.questions++;
      continue;
    }
    if (step.kind !== 'issue') continue;
    if (step.verdict === 'rejected') {
      counts.skippedRejected++;
      continue;
    }
    if (step.verdict === 'pending' || step.verdict === 'skipped') {
      counts.skippedOpen++;
      continue;
    }
    if (step.verdict !== 'accepted' && step.verdict !== 'modified') continue; // withdrawn
    findings++;
    place(step.id, step.anchor, step.title, findingBody(step));
  }

  for (const note of rec.notes) {
    if (note.posted) continue;
    counts.notes++;
    const body = note.body.trim();
    place(note.id, note.anchor, noteTitle(body), body);
  }

  for (const f of rec.analysis?.findings ?? []) {
    if (f.posted) continue;
    if (f.gone || (f.verdict !== 'accepted' && f.verdict !== 'modified')) {
      counts.skippedFindings++;
      continue;
    }
    const a = f.anchor;
    // A multi-line suggestion needs its whole range in the diff; otherwise GitHub would replace the wrong lines.
    const rangeOk = a.endLine === undefined || a.endLine <= a.line || opts.lineInDiff(a.file, a.side === 'base' ? 'base' : 'head', a.endLine);
    counts.findings++;
    place(f.id, a, `${f.tool}${f.ruleId ? ` ${f.ruleId}` : ''}`, analysisBody(f, rangeOk));
  }

  counts.comments = comments.length;
  counts.moved = moved.length;

  const paragraphs = [`ScriptedReview review of ${rec.tour?.title || rec.pr.title || rec.pr.id}: ${findings} findings, ${counts.notes} notes${counts.findings > 0 ? `, ${counts.findings} analyzer findings` : ''}.`];
  if (moved.length > 0) {
    const lines = moved.map((m) => `- \`${m.file}:${m.line}\` — ${m.title}`);
    paragraphs.push(['Comments outside the diff:', ...lines].join('\n'));
  }
  const designChange = (rec.tour?.setting.designChange ?? '').trim();
  if (designChange) paragraphs.push(`Design change: ${designChange.slice(0, 300)}`);

  return {
    event: opts.event,
    body: paragraphs.join('\n\n'),
    comments,
    items,
    moved,
    counts,
  };
}
