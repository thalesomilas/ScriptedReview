import { guarded, isRec, NO_TOUR, toolError, type Handler, type Prepare } from './common';

export const handler: Handler = (deps, input) =>
  guarded(async () => {
    const tour = deps.session.tour;
    if (!tour && deps.session.notes.length === 0) return NO_TOUR;
    const r = isRec(input) ? input : {};
    if (typeof r.stepId !== 'string' || typeof r.body !== 'string' || !r.body.trim()) {
      return toolError("'stepId' and a non-empty 'body' are required.", "pass {stepId, body} using a step id or note id (e.g. 'n1') from the awaitHuman event.");
    }
    if (!deps.session.reply(r.stepId, r.body.trim())) {
      const ids = [...(tour?.steps ?? []).slice(0, 12).map((s) => s.id), ...deps.session.notes.map((n) => n.id)].join(', ');
      return toolError(`unknown step or note '${r.stepId}'.`, `use one of: ${ids}${(tour?.steps.length ?? 0) > 12 ? ', …' : ''}.`);
    }
    return `OK: reply posted on ${r.stepId}. next: call prwalker_awaitHuman again.`;
  });

export const prepareInvocation: Prepare = () => ({ invocationMessage: 'Replying in the PRWalker thread…' });
