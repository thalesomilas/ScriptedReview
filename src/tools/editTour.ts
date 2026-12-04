import { formatValidation } from '../core/format';
import { validateEdits } from '../core/tourValidate';
import type { Tour } from '../core/types';
import { buildResolvers, getLimits, guarded, isRec, NO_PR, NO_TOUR, stepRefs, type Handler, type Prepare, type Ref } from './common';

function opRefs(op: unknown, tour: Tour): Ref[] {
  if (!isRec(op)) return [];
  const refs = [...stepRefs(op.step), ...stepRefs(op.patch)];
  if (op.op === 'update' && typeof op.id === 'string') {
    const existing = tour.steps.find((s) => s.id === op.id);
    if (existing) refs.push(...stepRefs(existing));
  }
  return refs;
}

export const handler: Handler = (deps, input) =>
  guarded(async () => {
    const pr = deps.session.pr;
    if (!pr) return NO_PR;
    const tour = deps.session.tour;
    if (!tour) return NO_TOUR;
    const ops = isRec(input) ? input.ops : undefined;
    const git = await deps.getGit();
    const refs = Array.isArray(ops) ? ops.flatMap((o) => opRefs(o, tour)) : [];
    const { lines, changed } = await buildResolvers(git, pr, refs);
    const res = validateEdits(ops, tour, getLimits(), lines, changed);
    if (!res.ok || !res.ops) return formatValidation(res);
    deps.session.applyEdits(res.ops);
    const ids = deps.session.tour?.steps.map((s) => s.id).join(',') ?? '';
    const warn = res.warnings.length ? `\n${formatValidation(res).split('\n').slice(1).join('\n')}` : '';
    return `OK: ${res.ops.length} edit(s) applied. ids: ${ids}${warn}\nnext: call scriptedreview_awaitHuman again.`;
  });

export const prepareInvocation: Prepare = (input) => ({
  invocationMessage: `Updating the tour (${isRec(input) && Array.isArray(input.ops) ? input.ops.length : 0} edits)…`,
});
