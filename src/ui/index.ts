import type { ExtensionDeps } from '../extension';
import { registerPersistence } from '../state/persist';
import { registerContentProviders } from './gitContent';
import { StepComments } from './comments';
import { TourTree } from './tree';
import { TourStatusBar } from './statusBar';
import { Walker } from './walker';
import { registerCommands } from './commands';
import { RecordWriter } from './recordWriter';
import { ChangesView } from './changes';
import { LineMarks } from './marks';
import { ReviewsView } from './reviews';
import { registerSubmit } from './submitUi';

export interface UiParts {
  walker: Walker; comments: StepComments; tree: TourTree; writer: RecordWriter; changes: ChangesView; marks: LineMarks; reviews: ReviewsView;
}

export function activateUi(deps: ExtensionDeps): UiParts | undefined {
  const { context, log } = deps;
  try {
    // Restore first so the views below build from the restored tour.
    registerPersistence(deps);
    registerContentProviders(deps);
    const walker = new Walker(deps);
    const comments = new StepComments(deps);
    const tree = new TourTree(deps);
    const status = new TourStatusBar(deps);
    const writer = new RecordWriter(deps);
    const changes = new ChangesView(deps);
    const marks = new LineMarks(deps);
    const reviews = new ReviewsView(deps, writer);
    deps.flushReview = () => writer.flush();
    context.subscriptions.push(comments, tree, status, writer, changes, marks, reviews);
    const parts = { walker, comments, tree, writer, changes, marks, reviews };
    registerCommands(deps, parts);
    registerSubmit(deps, changes.lines);
    return parts;
  } catch (e) {
    log.error(`activateUi failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    return undefined;
  }
}
