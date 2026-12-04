import { formatFileDiff } from '../core/format';
import { normalizePath } from '../core/git';
import { getFileDiff } from '../core/loader';
import { cfg, guarded, isRec, NO_PR, toolError, type Handler, type Prepare } from './common';

export const handler: Handler = (deps, input) =>
  guarded(async () => {
    const pr = deps.session.pr;
    if (!pr) return NO_PR;
    const r = isRec(input) ? input : {};
    if (typeof r.file !== 'string' || !r.file) {
      return toolError("'file' is required.", 'pass a path from the scriptedreview_loadPR file list.');
    }
    const fallback = cfg().get<number>('diffContextLines', 3);
    const ctx = typeof r.context === 'number' && Number.isFinite(r.context) ? r.context : fallback;
    const git = await deps.getGit();
    const fd = await getFileDiff(git, pr, r.file, ctx);
    const cursor = typeof r.cursor === 'string' ? r.cursor : undefined;
    const file = normalizePath(r.file);
    deps.session.noteRead(file);
    const findings = deps.session.findings.filter((f) => !f.gone && f.anchor.file === file);
    return formatFileDiff(fd, cursor, undefined, findings).text;
  });

export const prepareInvocation: Prepare = (input) => ({
  invocationMessage: `Reading diff of ${isRec(input) && typeof input.file === 'string' ? input.file : 'a file'}…`,
});
