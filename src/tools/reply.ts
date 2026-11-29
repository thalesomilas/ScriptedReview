import { guarded, isRec, NO_PR, NO_TOUR, toolError, type Handler, type Prepare } from './common';

const GH = 'gh:';

export const handler: Handler = (deps, input) =>
  guarded(async () => {
    const r = isRec(input) ? input : {};
    const bad = typeof r.stepId !== 'string' || typeof r.body !== 'string' || !r.body.trim();
    // v1.3 (DD-39): a reply to a GitHub thread is a draft the reviewer edits and posts. It never goes to GitHub.
    if (typeof r.stepId === 'string' && r.stepId.startsWith(GH)) {
      if (!deps.session.pr) return NO_PR;
      if (bad) return toolError("'stepId' and a non-empty 'body' are required.", "pass {stepId: 'gh:<thread id>', body, assessment?} using the id from the thread event.");
      const assessment = typeof r.assessment === 'string' && r.assessment.trim() ? r.assessment.trim() : undefined;
      if (!deps.session.reply(r.stepId, (r.body as string).trim(), assessment)) {
        return toolError(`could not create a draft for '${r.stepId}'.`, "use the thread id exactly as given in the thread event (gh:<id>).");
      }
      return `OK: draft created in thread ${r.stepId}; the reviewer edits and posts it. next: call scriptedreview_awaitHuman again.`;
    }
    const tour = deps.session.tour;
    if (!tour && deps.session.notes.length === 0 && deps.session.findings.length === 0) return NO_TOUR;
    if (bad) {
      return toolError("'stepId' and a non-empty 'body' are required.", "pass {stepId, body} using a step id or note id (e.g. 'n1') from the awaitHuman event.");
    }
    if (!deps.session.reply(r.stepId as string, (r.body as string).trim())) {
      const found = deps.session.findings.filter((f) => !f.gone).slice(0, 5).map((f) => f.id);
      const ids = [...(tour?.steps ?? []).slice(0, 12).map((s) => s.id), ...deps.session.notes.map((n) => n.id), ...found].join(', ');
      return toolError(`unknown step, note or finding '${r.stepId}'.`, `use one of: ${ids}${(tour?.steps.length ?? 0) > 12 ? ', …' : ''}.`);
    }
    return `OK: reply posted on ${r.stepId}. next: call scriptedreview_awaitHuman again.`;
  });

export const prepareInvocation: Prepare = () => ({ invocationMessage: 'Replying in the ScriptedReview thread…' });
