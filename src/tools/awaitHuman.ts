import { formatAwait } from '../core/format';
import { cfg, guarded, isRec, type Handler, type Prepare } from './common';

const MAX_SECONDS = 1800;

export const handler: Handler = (deps, input, token) =>
  guarded(async () => {
    const fallback = cfg().get<number>('awaitTimeoutSeconds', 300);
    const asked = isRec(input) ? input.waitSeconds : undefined;
    const seconds = typeof asked === 'number' && Number.isFinite(asked) ? asked : fallback;
    const ms = Math.max(0, Math.min(MAX_SECONDS, seconds)) * 1000;
    const result = await deps.session.awaitHuman(ms, token);
    const maxIdleMinutes = cfg().get<number>('maxIdleMinutes', 15);
    return formatAwait(result, deps.session.tour, { maxIdleSeconds: Math.max(0, maxIdleMinutes) * 60, notes: deps.session.notes, findings: deps.session.findings });
  });

export const prepareInvocation: Prepare = () => ({ invocationMessage: 'Waiting for you in ScriptedReview…' });
