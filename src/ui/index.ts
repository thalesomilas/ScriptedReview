import type { ExtensionDeps } from '../extension';
import { registerPersistence } from '../state/persist';
import { SeenStore } from '../state/seenStore';
import { registerContentProviders, type DocHooks } from './gitContent';
import { StepComments } from './comments';
import { ReviewView } from './review';
import { InboxView } from './inbox';
import { TourStatusBar } from './statusBar';
import { Walker } from './walker';
import { registerCommands } from './commands';
import { RecordWriter } from './recordWriter';
import { ChangesView } from './changes';
import { LineMarks } from './marks';
import { registerSubmit } from './submitUi';
import { GitHubConnection } from './connection';
import { RefreshScheduler } from './refresh';
import { GitHubThreads } from './conversation';
import { PrActions } from './openPr';
import { registerFind } from './find';
import { AnalysisController } from './analysis';
import { FindingThreads } from './analysisThreads';
import { prPageMarkdown, type EarlierReview } from './prPage';

export interface UiParts {
  walker: Walker; comments: StepComments; review: ReviewView; writer: RecordWriter; changes: ChangesView; marks: LineMarks;
  inbox: InboxView; conversation: GitHubThreads; connection: GitHubConnection; scheduler: RefreshScheduler; actions: PrActions;
  analysis: AnalysisController; findings: FindingThreads; status: TourStatusBar;
}

export function activateUi(deps: ExtensionDeps): UiParts | undefined {
  const { context, log, session } = deps;
  try {
    // Restore first so the views below build from the restored review.
    registerPersistence(deps);
    const connection = new GitHubConnection(deps);
    deps.githubClient = (o) => connection.client(o);
    deps.githubServer = () => { const e = connection.endpoint(); return { server: e.server, webHost: e.webHost }; };
    const seen = new SeenStore(context.globalState);

    const docs: DocHooks = { prPage: () => '', threadPage: () => undefined };
    const docApi = registerContentProviders(deps, docs);
    const walker = new Walker(deps);
    const comments = new StepComments(deps);
    const writer = new RecordWriter(deps);
    const changes = new ChangesView(deps);
    const marks = new LineMarks(deps);
    const findings = new FindingThreads(deps);
    const analysis = new AnalysisController(deps);
    const inbox = new InboxView(deps, connection, seen, writer);
    const conversation = new GitHubThreads(deps, connection, seen, comments);
    const status = new TourStatusBar(deps, conversation);
    const review = new ReviewView(deps, conversation, inbox);
    const scheduler = new RefreshScheduler(async (reason) => {
      const result = await inbox.run(reason);
      if (session.pr) { try { await conversation.load(); } catch (e) { log.debug(`conversation refresh failed: ${String(e)}`); } }
      return result;
    }, log);
    inbox.attach(scheduler);
    conversation.attach({ scheduler, inbox, marks, findings });

    docs.prPage = () => {
      const pr = session.pr;
      if (!pr) return '';
      const link = inbox.linkOf(pr);
      const item = link ? inbox.itemOfLink(link) : undefined;
      const earlier: EarlierReview[] = (link ? inbox.reviewsOfPr(link) : [])
        .filter((r) => r.summary.recordId !== session.recordId)
        .map((r) => ({ headSha: r.summary.headSha, status: r.summary.status, event: r.summary.submissions[r.summary.submissions.length - 1]?.event, updatedAt: r.summary.updatedAt }));
      return prPageMarkdown(pr, session.tour, item?.remote, earlier);
    };
    docs.threadPage = (id) => conversation.threadPage(id);
    context.subscriptions.push(inbox.onDidChangeModel(() => docApi.refreshPrPage()));

    deps.flushReview = () => writer.flush();
    deps.openThreadsForSummary = () => conversation.unresolvedOwn();
    context.subscriptions.push(comments, findings, status, writer, changes, marks, inbox, conversation, review, scheduler, connection);

    const actions = new PrActions(deps, { walker, comments, review, writer, inbox, connection });
    const parts: UiParts = { walker, comments, review, writer, changes, marks, inbox, conversation, connection, scheduler, actions, analysis, findings, status };
    registerCommands(deps, parts);
    registerFind(deps, { connection, inbox, actions });
    registerSubmit(deps, changes.lines, { connection, inbox, scheduler, conversation });
    scheduler.request('activation');
    return parts;
  } catch (e) {
    log.error(`activateUi failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    return undefined;
  }
}
