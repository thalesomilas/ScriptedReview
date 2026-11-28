// v1.3 (DD-38): suggested review outcome. Pure.
import type { ReviewEvent, ReviewRecord } from './types';

/**
 * REQUEST_CHANGES if an accepted or modified blocker/major issue or error-level analyzer finding (DD-52) would be posted (not posted yet);
 * APPROVE if nothing would be posted and no finding is open; otherwise COMMENT.
 * `postableIds` are the ids the payload would post now.
 */
export function suggestOutcome(rec: Pick<ReviewRecord, 'tour' | 'notes' | 'analysis'>, postableIds: ReadonlySet<string>): ReviewEvent {
  const steps = rec.tour?.steps ?? [];
  const blocking = steps.some((s) =>
    s.kind === 'issue' && !s.posted && postableIds.has(s.id)
    && (s.verdict === 'accepted' || s.verdict === 'modified')
    && (s.severity === 'blocker' || s.severity === 'major'));
  const errorFinding = (rec.analysis?.findings ?? []).some((f) =>
    !f.posted && !f.gone && postableIds.has(f.id) && f.level === 'error' && (f.verdict === 'accepted' || f.verdict === 'modified'));
  if (blocking || errorFinding) return 'REQUEST_CHANGES';
  const open = steps.some((s) => s.verdict === 'pending' && (s.kind === 'issue' || (s.kind === 'question' && s.answer === undefined)));
  if (postableIds.size === 0 && !open) return 'APPROVE';
  return 'COMMENT';
}
