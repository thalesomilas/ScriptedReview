// Pure markdown rendering for steps and overview. No vscode import.
import type { ChangedFile, PrInfo, Setting, Step, Tour, Verdict } from './types';

const SEV_ICON: Record<string, string> = { blocker: '🔴', major: '🟠', minor: '🟡', nit: '⚪' };

const EXT_LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', cs: 'csharp',
  c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', php: 'php', sh: 'bash', json: 'json', yml: 'yaml',
  yaml: 'yaml', md: 'markdown', css: 'css', html: 'html', sql: 'sql', swift: 'swift', xml: 'xml',
};

export function langOf(file: string | undefined): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(file ?? '');
  return m ? (EXT_LANG[m[1].toLowerCase()] ?? m[1].toLowerCase()) : '';
}

export function verdictIcon(step: Step): string {
  switch (step.verdict) {
    case 'accepted': return 'check';
    case 'rejected': return 'close';
    case 'modified': return 'edit';
    case 'skipped': return 'debug-step-over';
    case 'withdrawn': return 'eye-closed';
    default: break;
  }
  switch (step.kind) {
    case 'issue': return 'circle-outline';
    case 'question': return step.answer ? 'check' : 'comment-discussion';
    case 'overview': return 'info';
    case 'skim': return 'list-flat';
    default: return step.visited ? 'circle-filled' : 'circle-small';
  }
}

function fence(code: string, lang: string): string {
  let f = '```';
  while (code.includes(f)) f += '`';
  return `${f}${lang}\n${code.replace(/\n$/, '')}\n${f}`;
}

const NAMED_ENTITIES: Record<string, string> = {
  colon: ':', tab: '\t', newline: '\n', lpar: '(', rpar: ')', sol: '/', period: '.', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));?/g, (m, dec?: string, hex?: string, name?: string) => {
    try {
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
    } catch { return ''; }
    const named = NAMED_ENTITIES[(name ?? '').toLowerCase()];
    return named !== undefined ? named : m;
  });
}

/** Reduces a link destination to what a renderer would resolve it to, for the scheme check. */
function normalizeDest(raw: string): string {
  let d = raw.trim();
  for (let i = 0; i < 3; i++) {
    let next = decodeEntities(d);
    try { next = decodeURIComponent(next); } catch { /* keep partially decoded text */ }
    next = next.replace(/\\(?=[!-/:-@[-`{-~])/g, '');
    if (next === d) break;
    d = next;
  }
  // eslint-disable-next-line no-control-regex
  return d.replace(/[\s\u0000-\u001f\u007f-\u009f​-‍⁠﻿]/g, '').replace(/^<|>$/g, '').toLowerCase();
}

const safeDest = (raw: string): boolean => /^(https?:|mailto:)/.test(normalizeDest(raw));

/**
 * Neutralizes links in untrusted text (agent bodies, thread messages, PR text, notes): inline links, autolinks
 * and reference definitions whose destination is not http(s) or mailto become plain text; a bare `command:`
 * gets a zero-width space so no renderer turns it into a link.
 */
export function sanitizeMarkdown(text: string): string {
  if (!text) return text;
  let out = text.replace(/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(<[^>\n]*>|\S*)[^\n]*(\r?\n|$)/gm, (m, dest: string) => (safeDest(dest) ? m : ''));
  out = out.replace(/(!?)\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(\s*(<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:[^()\n]|\([^()\n]*\))*\)/g,
    (m, _bang: string, label: string, dest: string) => (safeDest(dest) ? m : label));
  out = out.replace(/<([^\s<>]*:[^\s<>]*)>/g, (m, dest: string) => (safeDest(dest) ? m : dest));
  return out.replace(/command(?=:)/gi, (m) => `${m}​`);
}

export function locationLink(file: string, line: number, side: string | undefined, label?: string): string {
  // encodeURIComponent leaves ( ) unencoded; a ")" in a path would end the link destination early.
  const args = encodeURIComponent(JSON.stringify({ file, line, side: side ?? 'head' })).replace(/\(/g, '%28').replace(/\)/g, '%29');
  const text = (label ?? `${file}:${line}`).replace(/([\[\]])/g, '\\$1');
  return `[${text}](command:scriptedreview.openLocation?${args})`;
}

export function stepMarkdown(step: Step, tour: Tour): string {
  const total = tour.steps.length;
  const idx = tour.steps.findIndex((s) => s.id === step.id) + 1;
  const out: string[] = [];

  if (step.verdict === 'withdrawn') {
    out.push(`~~${sanitizeMarkdown(step.title)}~~`);
    out.push(`*Withdrawn by Copilot${step.withdrawnReason ? `: ${sanitizeMarkdown(step.withdrawnReason)}` : ''}*`);
    return out.join('\n\n');
  }

  const badges: string[] = [];
  if (step.kind === 'issue') {
    const sev = step.severity ?? 'minor';
    badges.push(`${SEV_ICON[sev] ?? ''} **${sev.toUpperCase()}**`.trim());
    if (step.category) badges.push(step.category);
    if (step.confidence) badges.push(`confidence: ${step.confidence}`);
  } else {
    badges.push(`**${step.kind.toUpperCase()}**`);
  }
  if (idx > 0) badges.push(`step ${idx}/${total}`);
  out.push(badges.join(' · '));

  if (step.kind === 'question' && step.question) {
    out.push(`**${sanitizeMarkdown(step.question.text)}**`);
    if (step.question.options?.length) {
      out.push(step.question.options.map((o, i) => `${i + 1}. ${sanitizeMarkdown(o)}`).join('\n'));
    }
    if (step.answer) out.push(`*Your answer:* ${sanitizeMarkdown(step.answer)}`); // a record from a cloned repo is untrusted too
  }

  const body = sanitizeMarkdown((step.editedBody ?? step.body ?? '').trim());
  if (body) out.push(body + (step.editedBody ? '\n\n*(modified)*' : ''));
  if (step.why) out.push(`**Why it matters:** ${sanitizeMarkdown(step.why)}`);
  if (step.verify) out.push(`**Verify:** ${sanitizeMarkdown(step.verify)}`);
  if (step.suggestion) {
    out.push(`**Suggestion**\n\n${fence(step.suggestion, langOf(step.anchor?.file))}`);
  }
  if (step.evidence?.length) {
    const links = step.evidence.map((e) =>
      `- ${locationLink(e.file, e.line, e.side)}${e.note ? ` — ${sanitizeMarkdown(e.note)}` : ''}`);
    out.push(`**Evidence**\n\n${links.join('\n')}`);
  }
  if (step.verdict !== 'pending') {
    out.push(`*Verdict: ${step.verdict}${step.rejectReason ? ` (${step.rejectReason})` : ''}*`);
  }
  return out.join('\n\n');
}

/**
 * v1.2 (DD-24): commands that the thread action bar links to. Comment markdown trusts exactly these
 * plus 'scriptedreview.openLocation'.
 */
export const ACTION_COMMANDS: readonly string[] = [
  'scriptedreview.accept', 'scriptedreview.reject', 'scriptedreview.modify', 'scriptedreview.skip', 'scriptedreview.answer',
  'scriptedreview.prev', 'scriptedreview.next', 'scriptedreview.ask', 'scriptedreview.addNote',
];

interface ActionLink { command: string; icon: string; label: string; key?: string; verdict?: Verdict }

const VERDICT_LINKS: ActionLink[] = [
  { command: 'scriptedreview.accept', icon: 'check', label: 'Accept', key: 'Alt+A', verdict: 'accepted' },
  { command: 'scriptedreview.reject', icon: 'close', label: 'Reject', key: 'Alt+R', verdict: 'rejected' },
  { command: 'scriptedreview.modify', icon: 'edit', label: 'Modify', key: 'Alt+M', verdict: 'modified' },
  { command: 'scriptedreview.skip', icon: 'debug-step-over', label: 'Skip', key: 'Alt+S', verdict: 'skipped' },
];
const ANSWER_LINK: ActionLink = { command: 'scriptedreview.answer', icon: 'reply', label: 'Answer' };
const NAV_LINKS: ActionLink[] = [
  { command: 'scriptedreview.prev', icon: 'arrow-left', label: 'Previous', key: 'Alt+[' },
  { command: 'scriptedreview.next', icon: 'arrow-right', label: 'Next', key: 'Alt+]' },
];
const STEP_LINKS: ActionLink[] = [
  { command: 'scriptedreview.ask', icon: 'comment-discussion', label: 'Ask Copilot', key: 'Alt+Q' },
  { command: 'scriptedreview.addNote', icon: 'comment', label: 'Add my comment', key: 'Alt+N' },
];

function actionLink(link: ActionLink, step: Step): string {
  const args = encodeURIComponent(JSON.stringify([step.id]));
  const bold = link.verdict && step.verdict === link.verdict;
  const label = bold ? `**${link.label}**` : link.label;
  const title = (link.key ? `${link.label} (${link.key})` : link.label).replace(/"/g, '\\"');
  return `[$(${link.icon}) ${label}](command:${link.command}?${args} "${title}")`;
}

/**
 * v1.2 (DD-24): labelled command links with theme icons, appended to the first comment of a step
 * thread. Each link passes the step id (JSON array, URI-encoded) so it acts on that step.
 * The tour is not needed for the links; it is kept so that callers pass the same arguments as stepMarkdown.
 */
export function actionBar(step: Step, _tour: Tour): string {
  if (step.kind === 'overview') return '';
  const line = (links: ActionLink[]) => links.map((l) => actionLink(l, step)).join(' · ');
  const lines: string[] = [];
  if (step.verdict !== 'withdrawn') {
    if (step.kind === 'issue') lines.push(line(VERDICT_LINKS));
    if (step.kind === 'question') lines.push(line([ANSWER_LINK]));
  }
  lines.push(step.verdict === 'withdrawn' ? line(NAV_LINKS) : line([...NAV_LINKS, ...STEP_LINKS]));
  return lines.join('\n\n');
}

export function settingMarkdown(s: Setting): string {
  return [
    `## Domain\n\n${s.domain}`,
    `## Existing design\n\n${s.existingDesign}`,
    `## Design change\n\n${s.designChange}`,
  ].join('\n\n');
}

export type Coverage = 'walk' | 'read' | 'unread' | 'unknown';

/** 3.4: per changed file, whether a step covers it ('walk'), Copilot read its diff ('read'), did not ('unread'), or the walk does not record reads ('unknown'). */
export function coverageOf(files: readonly ChangedFile[], tour: Tour): Map<string, Coverage> {
  const walk = new Set(tour.steps.filter((s) => s.verdict !== 'withdrawn')
    .flatMap((s) => [...(s.anchor ? [s.anchor.file] : []), ...(s.files ?? [])]));
  const read = tour.readFiles && new Set(tour.readFiles);
  const has = (set: Set<string>, f: ChangedFile) => set.has(f.path) || (!!f.oldPath && set.has(f.oldPath));
  return new Map(files.map((f): [string, Coverage] =>
    [f.path, has(walk, f) ? 'walk' : !read ? 'unknown' : has(read, f) ? 'read' : 'unread']));
}

const NOT_IN_WALK_LINES = 20;

function notInWalk(pr: PrInfo, tour: Tour): string | undefined {
  const cov = coverageOf(pr.files, tour);
  const left = pr.files.filter((f) => { const c = cov.get(f.path); return c === 'unread' || c === 'unknown'; });
  if (left.length === 0) return undefined;
  const lines = (f: ChangedFile) => Math.max(0, f.additions) + Math.max(0, f.deletions);
  const total = pr.files.reduce((n, f) => n + lines(f), 0);
  const some = `${left.length} of ${pr.files.length} changed files (${left.reduce((n, f) => n + lines(f), 0)} of ${total} changed lines)`;
  const read = [...cov.values()].filter((c) => c === 'read').length;
  const head = tour.readFiles
    ? `Copilot did not read the diff of ${some}. They are marked ○ under **Files**.${read ? ` Copilot read ${read} more and raised nothing.` : ''}`
    : `No step covers ${some}. They are marked ○ under **Files**.`;
  const list = left.slice(0, NOT_IN_WALK_LINES).map((f) => `- \`${f.path}\` +${Math.max(0, f.additions)} −${Math.max(0, f.deletions)}`);
  if (left.length > NOT_IN_WALK_LINES) list.push(`and ${left.length - NOT_IN_WALK_LINES} more`);
  return `## Not in this walk\n\n${head}\n\n${list.join('\n')}`;
}

export function overviewMarkdown(pr: PrInfo | undefined, tour: Tour): string {
  const out: string[] = [];
  out.push(`# ${sanitizeMarkdown(tour.title || pr?.title || 'Review')}`);
  out.push(sanitizeMarkdown(settingMarkdown(tour.setting)));
  if (pr) {
    const meta: string[] = [];
    meta.push(pr.spec.number ? `${pr.spec.host === 'gitlab' ? '!' : '#'}${pr.spec.number}` : pr.id);
    if (pr.author) meta.push(`by ${pr.author}`);
    meta.push(`${pr.files.length} files`);
    meta.push(`${pr.commits.length} commits`);
    meta.push(`\`${pr.baseSha.slice(0, 8)}..${pr.headSha.slice(0, 8)}\``);
    out.push(`**${meta.join(' · ')}**` + (pr.webUrl ? `\n\n${pr.webUrl}` : ''));
  }
  out.push(`## Map\n`);
  const lines: string[] = [];
  const byId = new Map(tour.steps.map((s) => [s.id, s]));
  tour.sections.forEach((sec, i) => {
    lines.push(`### ${i + 1}. ${sec.title}\n`);
    for (const id of sec.stepIds) {
      const s = byId.get(id);
      if (!s || s.kind === 'overview') continue;
      const loc = s.anchor ? ` — \`${s.anchor.file}:${s.anchor.line}\`` : '';
      const title = sanitizeMarkdown(s.title);
      const t = s.verdict === 'withdrawn' ? `~~${title}~~` : title;
      lines.push(`- **${s.kind}** ${t}${loc}`);
    }
    lines.push('');
  });
  out.push(lines.join('\n'));
  const skim = tour.steps.filter((s) => s.kind === 'skim' && s.verdict !== 'withdrawn');
  if (skim.length) {
    out.push('## Skim\n\n' + skim.map((s) => `**${s.title}**\n\n` + (s.files ?? []).map((f) => `- \`${f}\``).join('\n')).join('\n\n'));
  }
  const blind = pr && notInWalk(pr, tour);
  if (blind) out.push(blind);
  out.push('## How to walk\n\nUse **Next** and **Previous** in the status bar at the bottom, in the title bar of the diff, or under each comment. Judge each finding with the links under it: **Accept**, **Reject**, **Modify** or **Skip**. To add your own comment on any line, click **Add Comment** in the title bar of the diff. When you are done, click **Finish Review**.');
  return out.join('\n\n');
}
