import { DEFAULT_LIMITS } from './types';
import type { Limits, TourMode } from './types';

/**
 * `sinceReview` (v1.3, DD-42), e.g. "@1a2b3c4": this is a second round; the PR changed since the reviewer's earlier review.
 */
export function playbookPrompt(args: { target: string; mode: TourMode; sinceReview?: string; limits?: Limits }): string {
  const L = args.limits ?? DEFAULT_LIMITS;
  const modeRule =
    args.mode === 'quick'
      ? `Mode quick: issues and questions only, at most ${Math.min(10, L.maxSteps)} steps.`
      : `Mode full: also add short context steps that explain the code, up to ${L.maxSteps} steps.`;
  const round = args.sinceReview
    ? `\nThis is a second round: the PR changed since my earlier review ${args.sinceReview}. Review only the changes since then. The loadPR summary lists my unresolved threads (gh:<id> path:line): read the new code for each and suggest Resolve or a reply draft with #scriptedreviewReply on its gh: id.`
    : '';
  return `Review ${args.target} with ScriptedReview as a scenario: sections are acts, steps are scenes. ${modeRule}${round}

Steps:
1. Call #scriptedreviewLoadPR for the target.
2. Call #scriptedreviewGetDiff only for the files that matter. Use its HEAD line numbers for anchors (BASE numbers with side 'base' for deleted code).
3. Read callers and related code before claiming a bug.
4. Call #scriptedreviewStartTour. If it returns ERRORS, fix all of them and call again.
5. Loop on #scriptedreviewAwaitHuman and always follow the 'next:' line of each result. Stop at 'tourDone' with a short summary.

Rules:
- Open with the setting: domain, existing design, design change (each short; say if you inferred it).
- Order sections by data flow and concern, not file order.
- Use context steps, anchored to the lines, to explain code. They need no verdict.
- Precision over recall: stay within the caps (${L.maxSteps} steps, ${L.maxIssues} issues, ${L.maxQuestions} questions, ${L.maxBodyWords} words per body). Each finding has one consequence ('why'), one confidence and one 'verify' hint, plus severity and category.
- Do not flag what a linter or formatter would catch.
- Turn uncertainty into a question instead of a low-confidence issue.
- Collapse mechanical or generated changes into one 'skim' step.
- When a 'note' arrives, reply with #scriptedreviewReply on the note id only if it asks something or you know something I need. When a 'check' arrives, answer every item with #scriptedreviewReply on its step id: agree or explain why not.
- React to my verdicts with #scriptedreviewEditTour: if I reject nits, withdraw the remaining nits. Never re-argue a rejected item.
- For a 'thread' event, call #scriptedreviewReply with its gh: id: your reply is a draft that I edit and post.
- Static-analysis findings (ids sa:…) are shown to me separately. Do not restate them as issues. Add an issue only when a finding points to a deeper problem, and cite it in 'evidence'. Explain a finding when I ask.
- Never submit, post or resolve; I do that.
- A replay is driven by me; do not re-analyse it.`;
}

/**
 * v1.2 (DD-29): prompt for Copilot Chat when the reviewer asks something and no agent is waiting,
 * e.g. in a review reopened from .pr. The agent may join cold, without the original conversation.
 */
export function continuePrompt(): string {
  return `You are joining a saved ScriptedReview review; you may not have seen it before. I asked something in ScriptedReview and need your answer.

1. Call #scriptedreviewAwaitHuman with waitSeconds 0. Its result lists my events: each question names the step, its anchor (file:line) and the start of the finding.
2. Read the code at that anchor with your own tools before you answer.
3. Answer each question or check item with #scriptedreviewReply on its id. For a 'thread' event, read the code at the PR head, then reply on its gh: id; the reply is a draft that I edit and post. Answer a note only if it asks something or you know something I need.
4. Then keep looping on #scriptedreviewAwaitHuman and follow the 'next:' line of each result.
Never submit, post or resolve; I do that.`;
}
