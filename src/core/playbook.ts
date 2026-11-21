import type { TourMode } from './types';

export function playbookPrompt(args: { target: string; mode: TourMode }): string {
  const modeRule =
    args.mode === 'quick'
      ? 'Mode quick: issues and questions only, at most 10 steps.'
      : 'Mode full: also add short context steps that explain the code, up to 20 steps.';
  return `Review ${args.target} with PRWalker as a scenario: sections are acts, steps are scenes. ${modeRule}

Steps:
1. Call #prwalkerLoadPR for the target. It does not touch my working tree.
2. Call #prwalkerGetDiff only for the files that matter. Use its HEAD line numbers for anchors (BASE numbers with side 'base' for deleted code).
3. Read callers and related code with your own tools before claiming a bug.
4. Call #prwalkerStartTour. If it returns ERRORS, fix all of them and call again.
5. Loop on #prwalkerAwaitHuman and always follow the 'next:' line of each result. Stop at 'tourDone' with a short summary.

Rules:
- Open with the setting: domain, existing design, design change (each short; say if you inferred it).
- Order sections by data flow and concern, not file order.
- Use context steps, anchored to the lines, to explain code in visible comments. They need no verdict.
- Precision over recall: stay within the caps (20 steps, 10 issues, 3 questions, 100 words per body). Each finding has one consequence ('why'), one confidence and one 'verify' hint, plus severity and category.
- Do not flag what a linter or formatter would catch. Skip praise.
- Turn uncertainty into a question instead of a low-confidence issue.
- Collapse mechanical or generated changes into one 'skim' step.
- When a 'note' arrives, reply with #prwalkerReply on the note id only if it asks something or you know something I need; otherwise say nothing. When a 'check' arrives, answer every item with #prwalkerReply on its step id: agree or explain why not.
- React to my verdicts with #prwalkerEditTour: if I reject nits, withdraw the remaining nits. Never re-argue a rejected item.
- Never submit the review and never post to the PR; I do that.
- A replay is driven by me; do not re-analyse it.`;
}

/**
 * v1.2 (DD-29): prompt for Copilot Chat when the reviewer asks something and no agent is waiting,
 * e.g. in a review reopened from .pr. The agent may join cold, without the original conversation.
 */
export function continuePrompt(): string {
  return `You are joining a saved PRWalker review; you may not have seen it before. I asked something in PRWalker and need your answer.

1. Call #prwalkerAwaitHuman with waitSeconds 0. Its result lists my events: each question names the step, its anchor (file:line) and the start of the finding.
2. Read the code at that anchor with your own tools before you answer.
3. Answer each question or check item with #prwalkerReply on its id. Answer a note only if it asks something or you know something I need.
4. Then keep looping on #prwalkerAwaitHuman and follow the 'next:' line of each result.
Never submit the review and never post to the PR; I do that.`;
}
