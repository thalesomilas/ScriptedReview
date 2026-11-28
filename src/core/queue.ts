import type { Finding, Step } from './types';

export interface Need { kind: 'step' | 'finding' | 'thread'; id: string }

/** Same rule as `Session.openCount`: an undecided issue or an unanswered question. */
const isOpenStep = (s: Step): boolean => s.verdict === 'pending' && (s.kind === 'issue' || (s.kind === 'question' && s.answer === undefined));

/**
 * Everything that waits for the reviewer, in the order Next visits it: open walk steps (after the current one, then the
 * earlier ones), pending analyzer findings by file and line, then GitHub thread ids. Pass no tour when there is no walk or it is stale.
 */
export function needsYou(
  tour: { steps: readonly Step[] } | undefined,
  currentStepId: string | undefined,
  findings: readonly Finding[],
  threadIds: readonly string[],
): Need[] {
  const steps = tour?.steps ?? [];
  const at = steps.findIndex((s) => s.id === currentStepId);
  const open = steps.filter(isOpenStep).map((s) => s.id);
  const order = new Map(steps.map((s, i) => [s.id, i]));
  const after = open.filter((id) => (order.get(id) ?? 0) > at);
  const before = open.filter((id) => (order.get(id) ?? 0) <= at);
  const pending = findings
    .filter((f) => f.verdict === 'pending' && !f.gone)
    .sort((a, b) => a.anchor.file.localeCompare(b.anchor.file) || a.anchor.line - b.anchor.line);
  return [
    ...[...after, ...before].map((id): Need => ({ kind: 'step', id })),
    ...pending.map((f): Need => ({ kind: 'finding', id: f.id })),
    ...[...new Set(threadIds)].map((id): Need => ({ kind: 'thread', id })),
  ];
}
