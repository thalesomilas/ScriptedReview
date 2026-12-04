import { formatValidation } from '../core/format';
import { validateTour } from '../core/tourValidate';
import { buildResolvers, getLimits, guarded, isRec, NO_PR, stepRefs, type Handler, type Prepare } from './common';

export const handler: Handler = (deps, input) =>
  guarded(async () => {
    const pr = deps.session.pr;
    if (!pr) return NO_PR;
    const sections = isRec(input) && Array.isArray(input.sections) ? input.sections : [];
    const steps = sections.flatMap((s) => (isRec(s) && Array.isArray(s.steps) ? s.steps : []));
    const git = await deps.getGit();
    const { lines, changed } = await buildResolvers(git, pr, steps.flatMap(stepRefs));
    const res = validateTour(input, getLimits(), lines, changed);
    if (!res.ok || !res.tour) return formatValidation(res);
    const tour = deps.session.startTour(res.tour);
    const ids = tour.steps.map((s) => s.id).join(',');
    const warn = res.warnings.length ? `\n${formatValidation(res).split('\n').slice(1).join('\n')}` : '';
    return `OK: tour started with ${tour.steps.length - 1} steps in ${tour.sections.length} sections. ids: ${ids}${warn}\n` +
      'next: call scriptedreview_awaitHuman and loop until tourDone.';
  });

export const prepareInvocation: Prepare = (input) => ({
  invocationMessage: `Starting review tour${isRec(input) && typeof input.title === 'string' ? `: ${input.title}` : ''}…`,
});
